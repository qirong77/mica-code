/**
 * Session Service load laboratory.
 *
 * This is intentionally a scenario runner rather than another one-off stress
 * script.  Every scenario runs against the same Backend contract, so the same
 * seeded workload can exercise:
 *
 *   - an in-memory mock service (fast protocol/fault checks), and
 *   - a real Session Service process backed by a throw-away SQLite database
 *     and the real read/write worker pools.
 *
 * The runner records enough information to replay a failure: profile, seed,
 * backend, scenario, request samples and invariant violations.  It never uses
 * the configured production data root; the real backend always creates a
 * temporary test database and removes it unless LOADLAB_KEEP_DATA=1.
 *
 * Examples:
 *   bun apps/session-service/scripts/loadlab.ts --profile=smoke --backend=both
 *   bun apps/session-service/scripts/loadlab.ts --profile=deep --backend=real --seed=42
 *   LOADLAB_REPORT_DIR=/tmp/loadlab bun apps/session-service/scripts/loadlab.ts --profile=stress
 */

import { createHash, randomUUID } from 'node:crypto';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CloudSessionClient } from '../../../packages/mica-session/cloudSession.js';
import {
  decodeMicaWireRequestBody,
  encodeMicaWire,
  MICA_WIRE_ENCODING_HEADER,
  MICA_WIRE_ENCODING_BR,
  MICA_WIRE_HEADER,
  MICA_WIRE_JSON_TYPE,
  MICA_WIRE_VERSION,
} from '../../../packages/mica-common/wireObfuscation.js';
import { openUserDatabase } from '../src/storage/connection.js';

const ROOT = resolve(import.meta.dir, '../../..');

type Json = Record<string, unknown>;
type BackendKind = 'mock' | 'real';
type ProfileName = 'smoke' | 'stress' | 'deep' | 'soak';

type ApiResult = {
  status: number;
  body: any;
  headers: Headers;
  ms: number;
  error?: string;
};

type Backend = {
  readonly kind: BackendKind;
  readonly baseUrl: string;
  request(path: string, init?: RequestInit): Promise<ApiResult>;
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  close(): Promise<void>;
  cleanup(): Promise<void>;
  restartHard?(): Promise<void>;
  inspectDatabase?(sessionIds: string[]): Promise<Record<string, unknown>>;
  debugInfo?(): Record<string, unknown>;
};

type Sample = {
  operation: string;
  status: number;
  ms: number;
  accepted: boolean;
  trace?: string;
  error?: string;
};

type SessionState = {
  id: string;
  leaseId: string;
  revision: number;
  messages: Message[];
  lastKey?: string;
  lastEtag?: string;
};

type Message = {
  role: 'user' | 'assistant' | 'toolResult';
  parts: Array<{ partType: 'text' | 'tool_result'; inlinePayload: string; compressible?: boolean }>;
};

type Config = {
  profile: ProfileName;
  backends: BackendKind[];
  seed: number;
  sessions: number;
  concurrency: number;
  iterations: number;
  durationMs: number;
  seedHistory: number;
  largeHistory: number;
  payloadBytes: number;
  largePayloadBytes: number;
  readWorkers: number;
  contentionClients: number;
  idempotencyClients: number;
  largeReads: number;
  keepData: boolean;
  reportDir: string;
};

type Violation = {
  invariant: string;
  detail: string;
  scenario: string;
};

type ScenarioResult = {
  name: string;
  ok: boolean;
  startedAt: string;
  durationMs: number;
  detail?: Record<string, unknown>;
  error?: string;
};

const PROFILE_DEFAULTS: Record<
  ProfileName,
  Omit<Config, 'profile' | 'backends' | 'seed' | 'keepData' | 'reportDir'>
> = {
  smoke: {
    sessions: 4,
    concurrency: 4,
    iterations: 4,
    durationMs: 0,
    seedHistory: 8,
    largeHistory: 128,
    payloadBytes: 128,
    largePayloadBytes: 512,
    readWorkers: 2,
    contentionClients: 8,
    idempotencyClients: 8,
    largeReads: 8,
  },
  stress: {
    sessions: 24,
    concurrency: 16,
    iterations: 0,
    durationMs: 15_000,
    seedHistory: 24,
    largeHistory: 768,
    payloadBytes: 512,
    largePayloadBytes: 2048,
    readWorkers: 2,
    contentionClients: 24,
    idempotencyClients: 24,
    largeReads: 32,
  },
  deep: {
    sessions: 64,
    concurrency: 32,
    iterations: 0,
    durationMs: 30_000,
    seedHistory: 48,
    largeHistory: 2_000,
    payloadBytes: 1024,
    largePayloadBytes: 4096,
    readWorkers: 4,
    contentionClients: 48,
    idempotencyClients: 48,
    largeReads: 64,
  },
  soak: {
    sessions: 32,
    concurrency: 24,
    iterations: 0,
    durationMs: 180_000,
    seedHistory: 24,
    largeHistory: 1_000,
    payloadBytes: 1024,
    largePayloadBytes: 4096,
    readWorkers: 4,
    contentionClients: 32,
    idempotencyClients: 32,
    largeReads: 48,
  },
};

function arg(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.find((value) => value.startsWith(prefix))?.slice(prefix.length);
}

function numberArg(name: string, fallback: number): number {
  const raw = arg(name) ?? process.env[`LOADLAB_${name.replaceAll('-', '_').toUpperCase()}`];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be a non-negative number`);
  return Math.floor(value);
}

function stringArg(name: string, fallback: string): string {
  return arg(name) ?? process.env[`LOADLAB_${name.replaceAll('-', '_').toUpperCase()}`] ?? fallback;
}

function booleanArg(name: string, fallback: boolean): boolean {
  const raw = stringArg(name, fallback ? '1' : '0');
  return ['1', 'true', 'yes', 'on'].includes(raw.toLowerCase());
}

function parseConfig(): Config {
  const profile = stringArg('profile', 'smoke') as ProfileName;
  if (!PROFILE_DEFAULTS[profile]) throw new Error(`Unknown profile ${profile}; use smoke, stress, deep or soak`);
  const defaults = PROFILE_DEFAULTS[profile];
  const backend = stringArg('backend', 'both');
  const backends = backend === 'both' ? (['mock', 'real'] as BackendKind[]) : (backend.split(',') as BackendKind[]);
  if (backends.some((value) => !['mock', 'real'].includes(value)))
    throw new Error(`Unknown backend ${backend}; use mock, real or both`);
  return {
    profile,
    backends,
    seed: numberArg('seed', 1337),
    sessions: numberArg('sessions', defaults.sessions),
    concurrency: Math.max(1, numberArg('concurrency', defaults.concurrency)),
    iterations: numberArg('iterations', defaults.iterations),
    durationMs: numberArg('duration-ms', defaults.durationMs),
    seedHistory: numberArg('seed-history', defaults.seedHistory),
    largeHistory: numberArg('large-history', defaults.largeHistory),
    payloadBytes: numberArg('payload-bytes', defaults.payloadBytes),
    largePayloadBytes: numberArg('large-payload-bytes', defaults.largePayloadBytes),
    readWorkers: Math.max(1, numberArg('read-workers', defaults.readWorkers)),
    contentionClients: Math.max(2, numberArg('contention-clients', defaults.contentionClients)),
    idempotencyClients: Math.max(2, numberArg('idempotency-clients', defaults.idempotencyClients)),
    largeReads: Math.max(1, numberArg('large-reads', defaults.largeReads)),
    keepData: booleanArg('keep-data', false),
    reportDir: stringArg('report-dir', join(tmpdir(), 'mica-loadlab-reports')),
  };
}

class Rng {
  private state: number;
  constructor(seed: number) {
    this.state = seed >>> 0 || 0x9e3779b9;
  }
  next(): number {
    let x = this.state;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.state = x >>> 0;
    return this.state / 0x1_0000_0000;
  }
  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }
  pick<T>(values: readonly T[]): T {
    return values[this.int(0, values.length - 1)]!;
  }
}

function sha256(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function percentile(values: number[], fraction: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)]!;
}

function metric(samples: Sample[]) {
  const values = samples.map((sample) => sample.ms);
  const accepted = samples.filter((sample) => sample.accepted).length;
  return {
    count: samples.length,
    accepted,
    failures: samples.length - accepted,
    successRate: samples.length ? Number(((accepted / samples.length) * 100).toFixed(4)) : 100,
    p50: Math.round(percentile(values, 0.5)),
    p90: Math.round(percentile(values, 0.9)),
    p95: Math.round(percentile(values, 0.95)),
    p99: Math.round(percentile(values, 0.99)),
    max: Math.round(Math.max(0, ...values)),
    statusCodes: Object.fromEntries(
      [...new Set(samples.map((sample) => sample.status))]
        .sort((a, b) => a - b)
        .map((status) => [status, samples.filter((sample) => sample.status === status).length]),
    ),
  };
}

class Metrics {
  readonly samples: Sample[] = [];
  add(sample: Sample): void {
    this.samples.push(sample);
  }
  report(): Record<string, ReturnType<typeof metric>> {
    return Object.fromEntries(
      [...new Set(this.samples.map((sample) => sample.operation))]
        .sort()
        .map((operation) => [operation, metric(this.samples.filter((sample) => sample.operation === operation))]),
    );
  }
  overall() {
    return metric(this.samples);
  }
  failures() {
    return this.samples.filter((sample) => !sample.accepted).slice(0, 50);
  }
}

function jsonBody(init?: RequestInit): any {
  if (init?.body === undefined || init.body === null) return undefined;
  if (typeof init.body === 'string') return JSON.parse(init.body);
  if (init.body instanceof Uint8Array) return JSON.parse(new TextDecoder().decode(init.body));
  return undefined;
}

async function requestBody(init?: RequestInit): Promise<any> {
  if (init?.body === undefined || init.body === null) return undefined;
  const headers = new Headers(init.headers);
  if (headers.get(MICA_WIRE_HEADER) === MICA_WIRE_VERSION) {
    const raw =
      init.body instanceof Uint8Array
        ? init.body
        : typeof init.body === 'string'
          ? Buffer.from(init.body)
          : new Uint8Array(await new Response(init.body as BodyInit).arrayBuffer());
    return JSON.parse((await decodeMicaWireRequestBody(raw, headers)).toString('utf8'));
  }
  return jsonBody(init);
}

function ok(status: number, data: unknown, headers: Record<string, string> = {}): ApiResult {
  return { status, body: { ok: status < 400, data }, headers: new Headers(headers), ms: 0 };
}

function errorResult(status: number, code: string, message: string, details?: unknown): ApiResult {
  return {
    status,
    body: { ok: false, error: { code, message, ...(details === undefined ? {} : { details }) } },
    headers: new Headers(),
    ms: 0,
  };
}

type MockLease = { id: string; ownerId: string; expiresAt: number; createdAt: number; updatedAt: number };
type MockSession = {
  id: string;
  title: string;
  cwd: string;
  revision: number;
  updatedAt: number;
  messages: Message[];
  metadata: Json;
  lease?: MockLease;
};

class MockBackend implements Backend {
  readonly kind = 'mock' as const;
  // CloudSessionClient intentionally rejects explicit non-loopback HTTP. The
  // mock fetch never opens this port, but using loopback keeps the transport
  // contract identical to the real test service.
  readonly baseUrl = 'http://127.0.0.1:1';
  private readonly sessions = new Map<string, MockSession>();
  private readonly receipts = new Map<
    string,
    { sessionId: string; revision: number; hash: string; createdAt: number }
  >();
  private readonly changes: Array<{ cursor: number; sessionId: string; revision: number }> = [];
  private nextLease = 0;
  private nextCursor = 0;
  private requestNo = 0;
  private readonly rng: Rng;

  constructor(seed: number) {
    this.rng = new Rng(seed ^ 0x51f15e);
  }

  async request(path: string, init: RequestInit = {}): Promise<ApiResult> {
    const started = performance.now();
    const url = new URL(path, this.baseUrl);
    const method = (init.method ?? (init.body === undefined ? 'GET' : 'POST')).toUpperCase();
    const headers = new Headers(init.headers);
    let body: Json = {};
    if (init.body !== undefined && init.body !== null) {
      if (headers.get(MICA_WIRE_HEADER) === MICA_WIRE_VERSION) {
        const raw =
          init.body instanceof Uint8Array
            ? init.body
            : typeof init.body === 'string'
              ? Buffer.from(init.body)
              : new Uint8Array(await new Response(init.body as BodyInit).arrayBuffer());
        body = JSON.parse((await decodeMicaWireRequestBody(raw, headers)).toString('utf8')) as Json;
      } else {
        body = jsonBody(init) ?? {};
      }
    }
    this.requestNo += 1;
    const jitter = this.rng.int(0, 3);
    if (jitter) await Bun.sleep(jitter);
    let result: ApiResult;
    try {
      result = this.route(url, method, body, headers);
    } catch (error) {
      result = errorResult(500, 'mock_error', error instanceof Error ? error.message : String(error));
    }
    result.ms = performance.now() - started;
    return result;
  }

  async fetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const result = await this.request(url, init);
    if (result.status === 304) return new Response(null, { status: 304, headers: result.headers });
    const encoded = await encodeMicaWire(Buffer.from(JSON.stringify(result.body)));
    const headers = new Headers(result.headers);
    headers.set(MICA_WIRE_HEADER, MICA_WIRE_VERSION);
    headers.set('content-type', MICA_WIRE_JSON_TYPE);
    if (encoded.compressed) headers.set(MICA_WIRE_ENCODING_HEADER, MICA_WIRE_ENCODING_BR);
    return new Response(encoded.body, { status: result.status, headers });
  }

  async close(): Promise<void> {}
  async cleanup(): Promise<void> {}
  debugInfo(): Record<string, unknown> {
    return { requestCount: this.requestNo };
  }

  private route(url: URL, method: string, body: Json, requestHeaders: Headers): ApiResult {
    const path = url.pathname;
    if (method === 'GET' && path === '/health') return ok(200, undefined);
    if (method === 'POST' && path === '/v1/machines/register') {
      return ok(200, {
        machineId: String(body.machineId ?? 'loadlab-machine'),
        machineName: String(body.machineName ?? 'loadlab'),
      });
    }
    if (method === 'GET' && path === '/v1/machines') return ok(200, { machines: [] });
    if (method === 'GET' && path === '/v1/stats') return ok(200, { sessions: this.sessions.size, turns: 0, usage: 0 });
    if (method === 'GET' && path === '/v1/changes')
      return ok(200, { changes: this.changes.slice(-Number(url.searchParams.get('limit') ?? 100)) });
    if (method === 'GET' && path.startsWith('/v1/settings/'))
      return ok(200, { key: path.slice('/v1/settings/'.length), value: null, revision: 0 });
    if (path === '/v1/sessions' && method === 'POST') return this.create(body);
    if (path === '/v1/sessions' && method === 'GET') return this.list();
    const match = /^\/v1\/sessions\/([^/]+)(?:\/([^/]+))?$/.exec(path);
    if (!match) return errorResult(404, 'not_found', 'Route not found');
    const id = decodeURIComponent(match[1]!);
    const action = match[2];
    if (action === undefined && method === 'GET') return this.get(id);
    if (action === 'lease' && method === 'POST') return this.lease(id, body);
    if (action === 'checkpoint' && method === 'POST') return this.checkpoint(id, body);
    if (action === 'checkpoint-receipt' && method === 'GET')
      return this.receipt(id, url.searchParams.get('idempotencyKey') ?? '');
    if (action === 'diagnostics' && method === 'GET') return this.diagnostics(id);
    if (action === 'meta' && method === 'GET') return this.meta(id);
    if (action === 'history' && method === 'GET') return this.history(id, requestHeaders);
    return errorResult(404, 'not_found', 'Route not found');
  }

  private get(id: string): ApiResult {
    const session = this.sessions.get(id);
    return session ? ok(200, this.metaData(session)) : errorResult(404, 'not_found', 'Session not found');
  }

  private create(body: Json): ApiResult {
    const id = String(body.id ?? '');
    if (!id || this.sessions.has(id)) return errorResult(409, 'conflict', 'Session already exists');
    const session: MockSession = {
      id,
      title: String(body.title ?? id),
      cwd: String(body.cwd ?? '/tmp'),
      revision: 0,
      updatedAt: Date.now(),
      messages: [],
      metadata: {},
    };
    this.sessions.set(id, session);
    return ok(201, this.metaData(session));
  }

  private list(): ApiResult {
    return ok(200, { sessions: [...this.sessions.values()].map((session) => this.metaData(session)) });
  }

  private lease(id: string, body: Json): ApiResult {
    const session = this.sessions.get(id);
    if (!session) return errorResult(404, 'not_found', 'Session not found');
    const ownerId = String(body.ownerId ?? '');
    const ttlMs = Math.max(1, Number(body.ttlMs ?? 30_000));
    const now = Date.now();
    const current = session.lease;
    if (current && current.expiresAt > now && current.ownerId !== ownerId) {
      return errorResult(409, 'lease_conflict', 'Another writer holds the session lease', {
        sessionId: id,
        lease: { kind: 'turn', expiresAt: current.expiresAt },
      });
    }
    if (current && current.ownerId === ownerId && current.expiresAt > now) {
      current.expiresAt = now + ttlMs;
      current.updatedAt = now;
      return ok(200, { id: current.id, revision: session.revision, expiresAt: current.expiresAt });
    }
    const lease: MockLease = {
      id: `mock-lease-${++this.nextLease}`,
      ownerId,
      expiresAt: now + ttlMs,
      createdAt: now,
      updatedAt: now,
    };
    session.lease = lease;
    return ok(200, { id: lease.id, revision: session.revision, expiresAt: lease.expiresAt });
  }

  private checkpoint(id: string, body: Json): ApiResult {
    const session = this.sessions.get(id);
    if (!session) return errorResult(404, 'not_found', 'Session not found');
    const key = typeof body.idempotencyKey === 'string' ? body.idempotencyKey : '';
    const hash = sha256(body);
    if (key) {
      const receipt = this.receipts.get(`${id}:${key}`);
      if (receipt) {
        if (receipt.hash !== hash)
          return errorResult(409, 'checkpoint_conflict', 'Idempotency key was reused with a different body');
        return ok(200, { revision: receipt.revision });
      }
    }
    const lease = session.lease;
    if (!lease || lease.expiresAt <= Date.now() || lease.id !== body.leaseId)
      return errorResult(409, 'lease_required', 'A valid lease is required');
    const expected = Number(body.expectedRevision ?? -1);
    if (expected !== session.revision)
      return errorResult(409, 'revision_conflict', `Content revision is ${session.revision}; expected ${expected}`);
    const keep = Number(body.keepMessages ?? 0);
    const suffix = Array.isArray(body.messages) ? (body.messages as Message[]) : [];
    if (keep < 0 || keep > session.messages.length)
      return errorResult(422, 'invalid_checkpoint', 'Invalid keepMessages');
    session.messages = [...session.messages.slice(0, keep), ...suffix];
    if (body.metadata && typeof body.metadata === 'object') session.metadata = body.metadata as Json;
    session.revision += 1;
    session.updatedAt = Date.now();
    this.changes.push({ cursor: ++this.nextCursor, sessionId: id, revision: session.revision });
    if (key)
      this.receipts.set(`${id}:${key}`, { sessionId: id, revision: session.revision, hash, createdAt: Date.now() });
    if (body.release === true) delete session.lease;
    return ok(200, { revision: session.revision });
  }

  private metaData(session: MockSession): Json {
    return {
      id: session.id,
      title: session.title,
      cwd: session.cwd,
      revision: session.revision,
      contentRevision: session.revision,
      messageCount: session.messages.length,
      updatedAt: session.updatedAt,
      createdAt: session.updatedAt,
      ...(session.metadata.model ? { model: session.metadata.model } : {}),
    };
  }

  private meta(id: string): ApiResult {
    const session = this.sessions.get(id);
    return session ? ok(200, this.metaData(session)) : errorResult(404, 'not_found', 'Session not found');
  }

  private history(id: string, headers: Headers): ApiResult {
    const session = this.sessions.get(id);
    if (!session) return errorResult(404, 'not_found', 'Session not found');
    const etag = `"history-${id}-${session.revision}-${session.updatedAt}"`;
    if (headers.get('if-none-match') === etag)
      return { status: 304, body: null, headers: new Headers({ etag }), ms: 0 };
    return ok(
      200,
      {
        revision: session.revision,
        // Keep the mock's first-paint projection identical to the real storage
        // adapter: toolResult/reasoning rows remain in the durable model but are
        // not part of the lightweight history response.
        messages: session.messages.filter((item) => ['user', 'assistant'].includes(item.role)),
        usageEvents: [],
        plugins: {},
      },
      { etag },
    );
  }

  private receipt(id: string, key: string): ApiResult {
    if (!this.sessions.has(id)) return errorResult(404, 'not_found', 'Session not found');
    const receipt = this.receipts.get(`${id}:${key}`);
    return ok(200, receipt ? { revision: receipt.revision, createdAt: receipt.createdAt } : null);
  }

  private diagnostics(id: string): ApiResult {
    const session = this.sessions.get(id);
    if (!session) return errorResult(404, 'not_found', 'Session not found');
    const receipt = [...this.receipts.values()].filter((item) => item.sessionId === id).at(-1);
    return ok(200, {
      session: {
        id,
        revision: session.revision,
        status: 'active',
        turnState: session.metadata.turnState ?? 'completed',
        updatedAt: session.updatedAt,
      },
      lease: session.lease
        ? {
            id: session.lease.id,
            kind: 'turn',
            expiresAt: session.lease.expiresAt,
            expired: session.lease.expiresAt <= Date.now(),
          }
        : null,
      turns: [],
      latestChange: this.changes.filter((change) => change.sessionId === id).at(-1) ?? null,
      latestCheckpointReceipt: receipt ? { revision: receipt.revision, createdAt: receipt.createdAt } : null,
    });
  }
}

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close((error) => (error ? reject(error) : resolvePort(port)));
    });
  });
}

async function stopChild(child: ChildProcessWithoutNullStreams | undefined): Promise<void> {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  await Promise.race([
    new Promise<void>((resolveExit) => child.once('exit', () => resolveExit())),
    Bun.sleep(5_000).then(() => undefined),
  ]);
  if (child.exitCode === null) child.kill('SIGKILL');
}

class HttpBackend implements Backend {
  readonly kind = 'real' as const;
  readonly baseUrl: string;
  readonly root: string;
  readonly userId = 'loadlab-user';
  private readonly port: number;
  private readonly config: Config;
  private child?: ChildProcessWithoutNullStreams;
  private logs = '';

  private constructor(root: string, port: number, config: Config) {
    this.root = root;
    this.port = port;
    this.config = config;
    this.baseUrl = `http://127.0.0.1:${port}`;
  }

  static async create(config: Config): Promise<HttpBackend> {
    const root = await mkdtemp(join(tmpdir(), 'mica-loadlab-db-'));
    const backend = new HttpBackend(root, await freePort(), config);
    await backend.start();
    return backend;
  }

  private async start(): Promise<void> {
    this.child = spawn(process.execPath, ['apps/session-service/src/main.ts'], {
      cwd: ROOT,
      env: {
        ...process.env,
        DATA_ROOT: this.root,
        HOST: '127.0.0.1',
        PORT: String(this.port),
        USER_ID: this.userId,
        MICA_SERVICE_VERSION: 'loadlab',
        MICA_SESSION_READ_WORKERS: String(this.config.readWorkers),
        MAX_BODY_BYTES: String(Math.max(2 * 1024 * 1024, this.config.largeHistory * this.config.largePayloadBytes * 4)),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.child.stdout.on('data', (chunk) => {
      this.logs = `${this.logs}${chunk}`.slice(-50_000);
    });
    this.child.stderr.on('data', (chunk) => {
      this.logs = `${this.logs}${chunk}`.slice(-50_000);
    });
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      if (this.child.exitCode !== null) throw new Error(`Session Service exited during startup\n${this.logs}`);
      try {
        if ((await fetch(`${this.baseUrl}/health`, { signal: AbortSignal.timeout(1_000) })).ok) return;
      } catch {
        // Wait for workers and the HTTP listener.
      }
      await Bun.sleep(100);
    }
    throw new Error(`Session Service did not become healthy\n${this.logs}`);
  }

  async request(path: string, init: RequestInit = {}): Promise<ApiResult> {
    const started = performance.now();
    try {
      const response = await fetch(`${this.baseUrl}${path}`, {
        ...init,
        headers: { ...(init.body ? { 'content-type': 'application/json' } : {}), ...(init.headers ?? {}) },
        signal: init.signal ?? AbortSignal.timeout(70_000),
      });
      const text = await response.text();
      let body: any = null;
      if (text) {
        try {
          body = JSON.parse(text);
        } catch {
          body = { raw: text };
        }
      }
      return { status: response.status, body, headers: response.headers, ms: performance.now() - started };
    } catch (error) {
      return {
        status: 0,
        body: null,
        headers: new Headers(),
        ms: performance.now() - started,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    return fetch(input, init);
  }

  async restartHard(): Promise<void> {
    await stopChild(this.child);
    this.child = undefined;
    await this.start();
  }

  async close(): Promise<void> {
    await stopChild(this.child);
    this.child = undefined;
  }

  async cleanup(): Promise<void> {
    if (this.config.keepData) return;
    await rm(this.root, { recursive: true, force: true });
  }

  debugInfo(): Record<string, unknown> {
    return { serviceLogs: this.logs.slice(-50_000), dataRoot: this.root };
  }

  async inspectDatabase(sessionIds: string[]): Promise<Record<string, unknown>> {
    const db = await openUserDatabase(this.root, this.userId);
    try {
      const sessions = db.sessions.listSessions({ limit: Math.max(100, sessionIds.length + 10) });
      const checks = sessionIds.map((id) => {
        try {
          const contents = db.sessions.getSessionContents(id);
          return { id, revision: contents.session.contentRevision, messageCount: contents.messages.length, ok: true };
        } catch (error) {
          return { id, ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      });
      return {
        sessionCount: sessions.length,
        checked: checks.length,
        failures: checks.filter((item) => !item.ok),
        checks: checks.slice(0, 100),
      };
    } finally {
      db.close();
    }
  }
}

class Context {
  readonly metrics = new Metrics();
  readonly violations: Violation[] = [];
  readonly scenarios: ScenarioResult[] = [];
  readonly states: SessionState[] = [];
  readonly databaseIds = new Set<string>();
  readonly startedAt = new Date().toISOString();
  private scenarioName = 'setup';

  constructor(
    readonly backend: Backend,
    readonly config: Config,
    readonly rng: Rng,
  ) {}

  fail(invariant: string, detail: string): void {
    this.violations.push({ invariant, detail, scenario: this.scenarioName });
  }

  async scenario<T>(name: string, work: () => Promise<T>): Promise<T | undefined> {
    const started = performance.now();
    const previous = this.scenarioName;
    this.scenarioName = name;
    try {
      const value = await work();
      this.scenarios.push({
        name,
        ok: true,
        startedAt: new Date().toISOString(),
        durationMs: Math.round(performance.now() - started),
        ...(value && typeof value === 'object' ? { detail: value as Record<string, unknown> } : {}),
      });
      return value;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.violations.push({ invariant: 'scenario_completed', detail: message, scenario: name });
      this.scenarios.push({
        name,
        ok: false,
        startedAt: new Date().toISOString(),
        durationMs: Math.round(performance.now() - started),
        error: message,
      });
      return undefined;
    } finally {
      this.scenarioName = previous;
    }
  }

  async request(
    operation: string,
    path: string,
    init: RequestInit = {},
    expected: number[] = [200],
  ): Promise<ApiResult> {
    const headers = new Headers(init.headers);
    headers.set('x-mica-trace', randomUUID());
    headers.set('x-operation-id', `${this.scenarioName}:${operation}:${randomUUID()}`);
    const requestInit = { ...init, headers };
    const result = await this.backend.request(path, requestInit);
    const accepted = expected.includes(result.status);
    this.metrics.add({
      operation,
      status: result.status,
      ms: result.ms,
      accepted,
      ...(result.headers.get('x-mica-trace') ? { trace: result.headers.get('x-mica-trace')! } : {}),
      ...(result.error ? { error: result.error } : {}),
    });
    if (!accepted && result.status !== 409)
      this.fail(
        'request_success',
        `${operation} returned ${result.status}: ${result.error ?? JSON.stringify(result.body).slice(0, 500)}`,
      );
    return result;
  }
}

function metadata(model = 'loadlab-model', turnState = 'completed'): Json {
  return {
    codecVersion: 1,
    messageFormat: 'pi-ai-v1',
    providerId: 'loadlab',
    protocol: 'openai_responses',
    model,
    effort: 'medium',
    role: 'default',
    turnState,
  };
}

function message(worker: string, index: number, bytes: number, role?: Message['role']): Message {
  const selectedRole = role ?? (index % 2 === 0 ? 'user' : 'assistant');
  const payload = `${worker}-${index}-${'x'.repeat(bytes)}`;
  return {
    role: selectedRole,
    parts: [
      {
        partType: selectedRole === 'toolResult' ? 'tool_result' : 'text',
        inlinePayload: payload,
        ...(selectedRole === 'toolResult' ? { compressible: true } : {}),
      },
    ],
  };
}

function makeMessages(worker: string, count: number, bytes: number, rng: Rng): Message[] {
  return Array.from({ length: count }, (_, index) => {
    const role = index > 0 && index % 11 === 0 ? 'toolResult' : undefined;
    return message(worker, index + rng.int(0, 3), bytes, role);
  });
}

function logicalMessage(value: any): Message {
  return {
    role: value.role,
    parts: Array.isArray(value.parts)
      ? value.parts.map((part: any) => ({
          partType: part.partType,
          inlinePayload: part.inlinePayload,
          ...(part.compressible === true ? { compressible: true } : {}),
        }))
      : [],
  };
}

async function mapLimit<T>(
  values: T[],
  concurrency: number,
  work: (value: T, index: number) => Promise<void>,
): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, values.length) }, async () => {
      while (next < values.length) {
        const index = next++;
        await work(values[index]!, index);
      }
    }),
  );
}

function bodyForCheckpoint(
  state: SessionState,
  fullMessages: Message[],
  key: string,
  options: { keep?: number; release?: boolean; expected?: number } = {},
): Json {
  const keep = options.keep ?? state.messages.length;
  return {
    leaseId: state.leaseId,
    expectedRevision: options.expected ?? state.revision,
    idempotencyKey: key,
    keepMessages: keep,
    messages: fullMessages.slice(keep),
    metadata: metadata(),
    usage: [],
    plugins: {},
    ...(options.release ? { release: true } : {}),
  };
}

async function createState(ctx: Context, index: number, seedHistory: boolean, ttlMs = 600_000): Promise<SessionState> {
  const id = `loadlab-${index}`;
  const created = await ctx.request(
    'session.create',
    '/v1/sessions',
    {
      method: 'POST',
      body: JSON.stringify({ id, title: id, cwd: '/tmp/loadlab' }),
    },
    [201],
  );
  if (created.status !== 201) throw new Error(`create ${id} failed: ${created.status}`);
  const leased = await ctx.request('lease.acquire', `/v1/sessions/${id}/lease`, {
    method: 'POST',
    body: JSON.stringify({ ownerId: `loadlab-owner-${index}`, ttlMs }),
  });
  if (leased.status !== 200) throw new Error(`lease ${id} failed: ${leased.status}`);
  const state: SessionState = {
    id,
    leaseId: String(leased.body.data.id),
    revision: Number(leased.body.data.revision ?? 0),
    messages: [],
  };
  if (seedHistory) {
    const messages = makeMessages(id, ctx.config.seedHistory, ctx.config.payloadBytes, ctx.rng);
    const key = `${id}-seed`;
    const written = await ctx.request('checkpoint.seed', `/v1/sessions/${id}/checkpoint?ack=revision`, {
      method: 'POST',
      body: JSON.stringify(bodyForCheckpoint(state, messages, key, { keep: 0 })),
    });
    if (written.status !== 200) throw new Error(`seed checkpoint ${id} failed: ${written.status}`);
    state.messages = messages;
    state.revision = Number(written.body.data.revision);
    state.lastKey = key;
  }
  return state;
}

async function checkpoint(
  ctx: Context,
  state: SessionState,
  operation: string,
  fullMessages: Message[],
  key: string,
  keep = state.messages.length,
  expected = state.revision,
  release = false,
  accepted: number[] = [200],
): Promise<ApiResult> {
  const result = await ctx.request(
    operation,
    `/v1/sessions/${state.id}/checkpoint?ack=revision`,
    {
      method: 'POST',
      body: JSON.stringify(bodyForCheckpoint(state, fullMessages, key, { keep, expected, release })),
    },
    accepted,
  );
  if (result.status === 200) {
    const revision = Number(result.body.data.revision);
    if (!Number.isSafeInteger(revision) || revision < state.revision)
      ctx.fail('revision_monotonic', `${state.id} moved from ${state.revision} to ${revision}`);
    state.revision = revision;
    state.messages = fullMessages;
    state.lastKey = key;
    if (release) state.leaseId = '';
  }
  return result;
}

async function verifyState(ctx: Context, state: SessionState, label: string): Promise<void> {
  const meta = await ctx.request(`${label}.meta`, `/v1/sessions/${state.id}/meta`);
  const history = await ctx.request(`${label}.history`, `/v1/sessions/${state.id}/history`);
  const diagnostics = await ctx.request(`${label}.diagnostics`, `/v1/sessions/${state.id}/diagnostics`);
  if (meta.status !== 200 || history.status !== 200 || diagnostics.status !== 200)
    throw new Error(`verify ${state.id} failed`);
  const metaRevision = Number(meta.body.data.revision);
  const historyRevision = Number(history.body.data.revision);
  const diagnosticRevision = Number(diagnostics.body.data.session.revision);
  const actual = history.body.data.messages as Message[];
  // The history endpoint is a first-paint projection by design. It excludes
  // toolResult/reasoning/attachment rows; the full DB contents still retain
  // them and the meta endpoint's messageCount includes them. Compare each
  // endpoint against its own contract instead of treating that projection as
  // data loss.
  const expectedHistory = state.messages.filter((item) => ['user', 'assistant'].includes(item.role));
  if (metaRevision !== state.revision)
    ctx.fail('meta_revision_matches_model', `${state.id}: ${metaRevision} != ${state.revision}`);
  if (historyRevision !== state.revision)
    ctx.fail('history_revision_matches_model', `${state.id}: ${historyRevision} != ${state.revision}`);
  if (diagnosticRevision !== state.revision)
    ctx.fail('diagnostic_revision_matches_model', `${state.id}: ${diagnosticRevision} != ${state.revision}`);
  if (actual.length !== expectedHistory.length)
    ctx.fail('history_projection_length_matches_model', `${state.id}: ${actual.length} != ${expectedHistory.length}`);
  if (sha256(actual.map(logicalMessage)) !== sha256(expectedHistory))
    ctx.fail('history_projection_checksum_matches_model', `${state.id}: checksum differs`);
  if (Number(meta.body.data.messageCount) !== state.messages.length)
    ctx.fail(
      'meta_message_count_matches_full_model',
      `${state.id}: ${meta.body.data.messageCount} != ${state.messages.length}`,
    );
}

async function runSeed(ctx: Context): Promise<void> {
  const indexes = Array.from({ length: ctx.config.sessions }, (_, index) => index);
  await mapLimit(indexes, ctx.config.concurrency, async (index) => {
    const state = await createState(ctx, index, true);
    ctx.states.push(state);
  });
  ctx.states.sort((a, b) => a.id.localeCompare(b.id));
}

async function runLargeRead(ctx: Context): Promise<void> {
  const state = ctx.states[0];
  if (!state) throw new Error('no seeded state');
  const large = makeMessages(`${state.id}-large`, ctx.config.largeHistory, ctx.config.largePayloadBytes, ctx.rng);
  await checkpoint(ctx, state, 'checkpoint.large-replace', large, `${state.id}-large`, 0);
  const warm = await ctx.request('large.history.warm', `/v1/sessions/${state.id}/history`);
  const etag = warm.headers.get('etag');
  if (!etag) throw new Error('large history did not return an ETag');
  state.lastEtag = etag;
  await Promise.all([
    ...Array.from({ length: ctx.config.largeReads }, () =>
      ctx.request(
        'large.history.concurrent',
        `/v1/sessions/${state.id}/history`,
        { headers: { 'if-none-match': etag } },
        [200, 304],
      ),
    ),
    ...Array.from({ length: Math.max(2, Math.floor(ctx.config.largeReads / 4)) }, () =>
      ctx.request('large.meta.concurrent', `/v1/sessions/${state.id}/meta`),
    ),
    ...Array.from({ length: Math.max(2, Math.floor(ctx.config.largeReads / 4)) }, () =>
      ctx.request('large.diagnostics.concurrent', `/v1/sessions/${state.id}/diagnostics`),
    ),
    ...Array.from({ length: Math.max(2, Math.floor(ctx.config.largeReads / 4)) }, () =>
      ctx.request('large.list.concurrent', '/v1/sessions?limit=500'),
    ),
  ]);
  await verifyState(ctx, state, 'large.verify');
}

async function runMixed(ctx: Context): Promise<void> {
  const deadline = ctx.config.durationMs > 0 ? Date.now() + ctx.config.durationMs : 0;
  const perWorker = Math.max(1, Math.ceil(ctx.states.length / ctx.config.concurrency));
  await Promise.all(
    Array.from({ length: Math.min(ctx.config.concurrency, ctx.states.length) }, async (_, worker) => {
      const assigned = ctx.states.filter(
        (_, index) => index % Math.min(ctx.config.concurrency, ctx.states.length) === worker,
      );
      let iteration = 0;
      while (deadline ? Date.now() < deadline : iteration < ctx.config.iterations * perWorker) {
        const state = assigned[iteration % Math.max(1, assigned.length)] ?? ctx.states[worker % ctx.states.length]!;
        const choice = (iteration++ + worker) % 10;
        if (choice < 4) {
          const append = makeMessages(`${state.id}-mixed`, ctx.rng.int(1, 3), ctx.config.payloadBytes, ctx.rng);
          let next = [...state.messages, ...append];
          let keep = state.messages.length;
          if (next.length > Math.max(ctx.config.seedHistory * 4, 64)) {
            next = [...next.slice(-Math.floor(next.length / 2)), ...append];
            keep = 0;
          }
          await checkpoint(ctx, state, 'mixed.checkpoint', next, `${state.id}-mixed-${iteration}`, keep);
        } else if (choice === 4) {
          await ctx.request('mixed.list', '/v1/sessions?limit=500');
        } else if (choice === 5) {
          await ctx.request('mixed.meta', `/v1/sessions/${state.id}/meta`);
        } else if (choice === 6) {
          const result = await ctx.request(
            'mixed.history',
            `/v1/sessions/${state.id}/history`,
            state.lastEtag ? { headers: { 'if-none-match': state.lastEtag } } : {},
            [200, 304],
          );
          const etag = result.headers.get('etag');
          if (etag) state.lastEtag = etag;
        } else if (choice === 7) {
          await ctx.request('mixed.diagnostics', `/v1/sessions/${state.id}/diagnostics`);
        } else if (choice === 8) {
          await ctx.request('mixed.changes', '/v1/changes?limit=100');
        } else {
          await ctx.request('mixed.stats', '/v1/stats');
        }
      }
    }),
  );
}

async function runExtendedApiSurface(ctx: Context): Promise<Record<string, unknown>> {
  // The in-memory backend is a compact protocol oracle for the consistency
  // scenarios. The auxiliary API matrix intentionally runs on the real server
  // so it exercises object storage, FTS, plugin/settings/thread repositories
  // and the change-log projection together with the HTTP worker split.
  if (ctx.backend.kind !== 'real') return { skipped: 'mock backend uses the compact core protocol oracle' };
  const startedSamples = ctx.metrics.samples.length;
  const state = await createState(ctx, 50_000 + ctx.rng.int(0, 1000), false);
  ctx.databaseIds.add(state.id);
  const sync = async () => {
    const meta = await ctx.request('surface.meta', `/v1/sessions/${state.id}/meta`);
    if (meta.status !== 200) throw new Error(`surface meta failed: ${meta.status}`);
    state.revision = Number(meta.body.data.revision);
  };

  await ctx.request('surface.machine.register', '/v1/machines/register', {
    method: 'POST',
    body: JSON.stringify({
      machineId: randomUUID(),
      machineName: `loadlab-${ctx.config.seed}`,
      previousIds: [],
    }),
  });
  await ctx.request('surface.machines.list', '/v1/machines');

  const turn = await ctx.request('surface.turn.create', `/v1/sessions/${state.id}/turns`, {
    method: 'POST',
    body: JSON.stringify({
      leaseId: state.leaseId,
      expectedRevision: state.revision,
      operationId: `${state.id}-turn`,
      status: 'running',
      kind: 'normal',
      provider: 'loadlab',
      model: 'loadlab-model',
    }),
  });
  if (turn.status !== 200) throw new Error(`surface turn failed: ${turn.status}`);
  await sync();

  const messageId = 'surface-message';
  const appendedMessage = await ctx.request('surface.append.message', `/v1/sessions/${state.id}/append`, {
    method: 'POST',
    body: JSON.stringify({
      leaseId: state.leaseId,
      expectedRevision: state.revision,
      message: { id: messageId, role: 'user', turnId: turn.body.data.id },
    }),
  });
  if (appendedMessage.status !== 200) throw new Error(`surface message append failed: ${appendedMessage.status}`);
  await sync();
  const appendedPart = await ctx.request('surface.append.part', `/v1/sessions/${state.id}/append`, {
    method: 'POST',
    body: JSON.stringify({
      leaseId: state.leaseId,
      expectedRevision: state.revision,
      messageId,
      part: { partType: 'text', inlinePayload: 'loadlab-surface-search-marker' },
    }),
  });
  if (appendedPart.status !== 200) throw new Error(`surface part append failed: ${appendedPart.status}`);
  await sync();

  await ctx.request('surface.usage', `/v1/sessions/${state.id}/usage`, {
    method: 'POST',
    body: JSON.stringify({
      idempotencyKey: `${state.id}-usage`,
      totalTokens: 7,
      outputTokens: 4,
      provider: 'loadlab',
      model: 'loadlab-model',
    }),
  });
  await ctx.request('surface.usage.read', `/v1/usage?sessionId=${encodeURIComponent(state.id)}`);
  const pluginPut = await ctx.request('surface.plugin.put', `/v1/sessions/${state.id}/plugins/loadlab/overrides`, {
    method: 'PUT',
    body: JSON.stringify({ expectedVersion: 0, value: { enabled: true, seed: ctx.config.seed } }),
  });
  if (pluginPut.status !== 200) throw new Error(`surface plugin put failed: ${pluginPut.status}`);
  await ctx.request('surface.plugin.get', `/v1/sessions/${state.id}/plugins/loadlab/overrides`);
  await sync();

  const objectPayload = `loadlab-object-${ctx.config.seed}`;
  const uploaded = await ctx.request(
    'surface.object.put',
    '/v1/objects',
    {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: objectPayload,
    },
    [201],
  );
  if (uploaded.status !== 201) throw new Error(`surface object upload failed: ${uploaded.status}`);
  const objectHash = uploaded.body.data.hash as string;
  const attachedObject = await ctx.request('surface.object.attach', `/v1/sessions/${state.id}/append`, {
    method: 'POST',
    body: JSON.stringify({
      leaseId: state.leaseId,
      expectedRevision: state.revision,
      messageId,
      part: { partType: 'text', objectHash, mimeType: 'text/plain' },
    }),
  });
  if (attachedObject.status !== 200) throw new Error(`surface object attach failed: ${attachedObject.status}`);
  await sync();
  const objectRead = await ctx.request('surface.object.get', `/v1/objects/${objectHash}`);
  if (objectRead.status !== 200 || objectRead.body.raw !== objectPayload)
    ctx.fail('object_round_trip', `object body mismatch for ${objectHash}`);
  await ctx.request('surface.search', '/v1/sessions/search?q=loadlab-surface-search-marker&limit=20');

  const initialSync = await ctx.request('surface.sync.full', '/v1/sessions?limit=5000&sync=1&since=');
  const version = initialSync.body.data.version as string;
  await sync();
  const patched = await ctx.request('surface.lifecycle.patch', `/v1/sessions/${state.id}`, {
    method: 'PATCH',
    body: JSON.stringify({
      leaseId: state.leaseId,
      expectedRevision: state.revision,
      title: 'loadlab-renamed',
      titleSource: 'manual',
    }),
  });
  if (patched.status !== 200) throw new Error(`surface patch failed: ${patched.status}`);
  await sync();
  const delta = await ctx.request(
    'surface.sync.delta',
    `/v1/sessions?limit=5000&sync=1&since=${encodeURIComponent(version)}`,
  );
  if (delta.status !== 200 || delta.body.data.delta !== true)
    ctx.fail('sync_delta_after_patch', JSON.stringify(delta.body));

  const forkId = `${state.id}-fork`;
  const fork = await ctx.request(
    'surface.lifecycle.fork',
    `/v1/sessions/${state.id}/fork`,
    {
      method: 'POST',
      body: JSON.stringify({ id: forkId }),
    },
    [201],
  );
  if (fork.status !== 201) throw new Error(`surface fork failed: ${fork.status}`);
  ctx.databaseIds.add(forkId);
  await ctx.request('surface.fork.read', `/v1/sessions/${forkId}`);

  const threadId = `loadlab-thread-${ctx.config.seed}`;
  const thread = await ctx.request('surface.thread.put', `/v1/threads/${threadId}`, {
    method: 'PUT',
    body: JSON.stringify({ document: { version: 1, files: { 'thread.md': 'loadlab' } }, expectedRevision: 0 }),
  });
  if (thread.status !== 200) throw new Error(`surface thread put failed: ${thread.status}`);
  await ctx.request('surface.thread.get', `/v1/threads/${threadId}`);
  const deletedThread = await ctx.request('surface.thread.delete', `/v1/threads/${threadId}?expectedRevision=1`, {
    method: 'DELETE',
  });
  if (deletedThread.status !== 200) throw new Error(`surface thread delete failed: ${deletedThread.status}`);

  await ctx.request('surface.account-usage', '/v1/usage', {
    method: 'POST',
    body: JSON.stringify({
      idempotencyKey: `${state.id}-helper`,
      source: 'helper',
      helperId: 'loadlab',
      totalTokens: 1,
    }),
  });
  await ctx.request('surface.account-usage.read', '/v1/usage?standalone=true&limit=20');
  return { executed: true, requests: ctx.metrics.samples.length - startedSamples };
}

async function createBare(ctx: Context, id: string): Promise<void> {
  const result = await ctx.request(
    'scenario.create',
    '/v1/sessions',
    {
      method: 'POST',
      body: JSON.stringify({ id, title: id, cwd: '/tmp/loadlab' }),
    },
    [201],
  );
  if (result.status !== 201) throw new Error(`create ${id} failed`);
}

async function runLeaseContention(ctx: Context): Promise<void> {
  const id = `loadlab-lease-contention-${ctx.rng.int(1, 1_000_000)}`;
  await createBare(ctx, id);
  const results = await Promise.all(
    Array.from({ length: ctx.config.contentionClients }, (_, index) =>
      ctx.request(
        'lease.contention',
        `/v1/sessions/${id}/lease`,
        {
          method: 'POST',
          body: JSON.stringify({ ownerId: `contender-${index}`, ttlMs: 60_000 }),
        },
        [200, 409],
      ),
    ),
  );
  const winners = results.filter((result) => result.status === 200).length;
  if (winners !== 1) ctx.fail('lease_exclusive', `expected one lease winner, got ${winners}`);
}

async function runSameSessionRace(ctx: Context): Promise<void> {
  const state = await createState(ctx, 10_000 + ctx.rng.int(0, 1000), false);
  const base = makeMessages(`${state.id}-race`, 2, ctx.config.payloadBytes, ctx.rng);
  const results = await Promise.all(
    Array.from({ length: ctx.config.contentionClients }, (_, index) =>
      checkpoint(
        ctx,
        state,
        'checkpoint.same-session-race',
        base,
        `${state.id}-race-${index}`,
        0,
        0,
        false,
        [200, 409],
      ),
    ),
  );
  const winners = results.filter((result) => result.status === 200).length;
  if (winners !== 1) ctx.fail('revision_cas_exclusive', `expected one CAS winner, got ${winners}`);
  const history = await ctx.request('same-session.verify', `/v1/sessions/${state.id}/history`);
  if (history.status === 200 && history.body.data.messages.length !== base.length)
    ctx.fail('race_has_one_history', `same-session race wrote ${history.body.data.messages.length} messages`);
}

async function runIdempotencyStorm(ctx: Context): Promise<void> {
  const state = await createState(ctx, 20_000 + ctx.rng.int(0, 1000), false);
  const messages = makeMessages(`${state.id}-idempotent`, 3, ctx.config.payloadBytes, ctx.rng);
  const key = `${state.id}-same-key`;
  const results = await Promise.all(
    Array.from({ length: ctx.config.idempotencyClients }, () =>
      checkpoint(ctx, state, 'checkpoint.idempotency-storm', messages, key, 0, 0),
    ),
  );
  const statuses = new Set(results.map((result) => result.status));
  const revisions = new Set(
    results.filter((result) => result.status === 200).map((result) => Number(result.body.data.revision)),
  );
  if (statuses.size !== 1 || !statuses.has(200))
    ctx.fail('idempotency_all_success', `idempotency statuses=${JSON.stringify([...statuses])}`);
  if (revisions.size !== 1)
    ctx.fail('idempotency_same_revision', `idempotency revisions=${JSON.stringify([...revisions])}`);
  const receipt = await ctx.request(
    'idempotency.receipt',
    `/v1/sessions/${state.id}/checkpoint-receipt?idempotencyKey=${encodeURIComponent(key)}`,
  );
  if (receipt.status !== 200 || Number(receipt.body.data?.revision) !== 1)
    ctx.fail('idempotency_receipt', `bad receipt ${JSON.stringify(receipt.body)}`);
}

async function runAckLoss(ctx: Context): Promise<void> {
  const state = await createState(ctx, 30_000 + ctx.rng.int(0, 1000), false);
  const key = `${state.id}-ack-loss`;
  const messages = makeMessages(`${state.id}-ack-loss`, 3, ctx.config.payloadBytes, ctx.rng);
  let drops = 0;
  const transport = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const response = await ctx.backend.fetch(input, init);
    const url = typeof input === 'string' ? new URL(input) : input instanceof URL ? input : new URL(input.url);
    if (url.pathname.endsWith('/checkpoint') && (init?.method ?? 'GET') === 'POST' && drops < 2) {
      const body = await requestBody(init);
      if (body?.idempotencyKey === key && response.ok) {
        drops += 1;
        throw new TypeError('loadlab simulated socket reset after commit');
      }
    }
    return response;
  };
  const client = new CloudSessionClient(ctx.backend.baseUrl, '', transport as typeof fetch);
  const started = performance.now();
  let revision: number;
  try {
    revision = await client.checkpoint(state.id, bodyForCheckpoint(state, messages, key, { keep: 0 }));
  } catch (error) {
    ctx.fail('ack_loss_reconciles', error instanceof Error ? error.message : String(error));
    return;
  }
  ctx.metrics.add({ operation: 'client.ack-loss', status: 200, ms: performance.now() - started, accepted: true });
  if (drops !== 2 || revision !== 1) ctx.fail('ack_loss_receipt_path', `drops=${drops} revision=${revision}`);
  const receipt = await ctx.request(
    'ack-loss.receipt',
    `/v1/sessions/${state.id}/checkpoint-receipt?idempotencyKey=${encodeURIComponent(key)}`,
  );
  if (receipt.status !== 200 || Number(receipt.body.data?.revision) !== 1)
    ctx.fail('ack_loss_receipt_exists', JSON.stringify(receipt.body));
}

async function runClientReadRetry(ctx: Context): Promise<void> {
  const state = ctx.states[0];
  if (!state) throw new Error('no seeded state');
  let drops = 0;
  const transport = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? new URL(input) : input instanceof URL ? input : new URL(input.url);
    if (url.pathname.endsWith(`/sessions/${encodeURIComponent(state.id)}/history`) && drops === 0) {
      drops += 1;
      throw new TypeError('loadlab simulated read connection reset before headers');
    }
    return ctx.backend.fetch(input, init);
  };
  const client = new CloudSessionClient(ctx.backend.baseUrl, '', transport as typeof fetch);
  const started = performance.now();
  try {
    const history = (await client.history(state.id)) as { messages?: unknown[] };
    ctx.metrics.add({ operation: 'client.read-retry', status: 200, ms: performance.now() - started, accepted: true });
    if (drops !== 1 || !Array.isArray(history.messages)) ctx.fail('read_retry_reconciles', `drops=${drops}`);
  } catch (error) {
    ctx.metrics.add({
      operation: 'client.read-retry',
      status: 0,
      ms: performance.now() - started,
      accepted: false,
      error: error instanceof Error ? error.message : String(error),
    });
    ctx.fail('read_retry_reconciles', error instanceof Error ? error.message : String(error));
  }
}

async function runHardRestart(ctx: Context): Promise<void> {
  if (!ctx.backend.restartHard) return;
  const state = await createState(ctx, 40_000 + ctx.rng.int(0, 1000), true, 300);
  const originalRevision = state.revision;
  await ctx.backend.restartHard();
  const history = await ctx.request('restart.history', `/v1/sessions/${state.id}/history`);
  const meta = await ctx.request('restart.meta', `/v1/sessions/${state.id}/meta`);
  if (history.status !== 200 || meta.status !== 200) throw new Error('post-restart reads failed');
  if (Number(history.body.data.revision) !== originalRevision || Number(meta.body.data.revision) !== originalRevision)
    ctx.fail('hard_restart_revision', `revision changed after restart`);
  await Bun.sleep(650);
  const reacquired = await ctx.request(
    'restart.lease-reacquire',
    `/v1/sessions/${state.id}/lease`,
    {
      method: 'POST',
      body: JSON.stringify({ ownerId: `after-restart-${state.id}`, ttlMs: 60_000 }),
    },
    [200],
  );
  if (reacquired.status !== 200) ctx.fail('hard_restart_lease_reclaim', `status=${reacquired.status}`);
}

async function runSuite(ctx: Context): Promise<Record<string, unknown>> {
  await ctx.scenario('seed', () => runSeed(ctx));
  await ctx.scenario('large-history-read-pressure', () => runLargeRead(ctx));
  await ctx.scenario('mixed-read-write', () => runMixed(ctx));
  await ctx.scenario('extended-api-surface', () => runExtendedApiSurface(ctx));
  await ctx.scenario('lease-contention', () => runLeaseContention(ctx));
  await ctx.scenario('same-session-CAS-race', () => runSameSessionRace(ctx));
  await ctx.scenario('idempotency-storm', () => runIdempotencyStorm(ctx));
  await ctx.scenario('checkpoint-ACK-loss-reconciliation', () => runAckLoss(ctx));
  await ctx.scenario('client-read-retry', () => runClientReadRetry(ctx));
  await ctx.scenario('hard-crash-restart', () => runHardRestart(ctx));
  await ctx.scenario('final-invariant-verification', async () => {
    await mapLimit(ctx.states.slice(0, Math.min(ctx.states.length, 100)), ctx.config.concurrency, (state) =>
      verifyState(ctx, state, 'final'),
    );
  });
  return {
    scenarios: ctx.scenarios,
    metrics: { overall: ctx.metrics.overall(), byOperation: ctx.metrics.report() },
    failures: ctx.metrics.failures(),
    violations: ctx.violations,
    sessions: ctx.states.length,
  };
}

async function runBackend(kind: BackendKind, config: Config): Promise<Record<string, unknown>> {
  const backend: Backend = kind === 'mock' ? new MockBackend(config.seed) : await HttpBackend.create(config);
  const ctx = new Context(backend, config, new Rng(config.seed));
  let suite: Record<string, unknown> = {};
  let fatal: string | undefined;
  try {
    suite = await runSuite(ctx);
  } catch (error) {
    fatal = error instanceof Error ? (error.stack ?? error.message) : String(error);
    ctx.fail('suite_completed', fatal);
    suite = {
      scenarios: ctx.scenarios,
      metrics: { overall: ctx.metrics.overall(), byOperation: ctx.metrics.report() },
      failures: ctx.metrics.failures(),
      violations: ctx.violations,
      sessions: ctx.states.length,
    };
  }
  await backend.close();
  let database: Record<string, unknown> | undefined;
  const debug = backend.debugInfo?.();
  if (backend.inspectDatabase) {
    try {
      database = await backend.inspectDatabase([...ctx.states.map((state) => state.id), ...ctx.databaseIds]);
    } catch (error) {
      database = { error: error instanceof Error ? error.message : String(error) };
    }
  }
  await backend.cleanup();
  return {
    backend: kind,
    profile: config.profile,
    seed: config.seed,
    baseUrl: backend.baseUrl,
    ...suite,
    ...(fatal ? { fatal } : {}),
    ...(database ? { testDatabase: database } : {}),
    ...(debug ? { debug } : {}),
  };
}

const config = parseConfig();
const reports: Record<string, unknown>[] = [];
for (const backend of config.backends) {
  reports.push(await runBackend(backend, config));
}
const report = {
  tool: 'mica-session-loadlab',
  generatedAt: new Date().toISOString(),
  config,
  reports,
  ok: reports.every((item) => {
    const violations = Array.isArray(item.violations) ? item.violations : [];
    const fatal = typeof item.fatal === 'string';
    return !fatal && violations.length === 0;
  }),
};
await mkdir(config.reportDir, { recursive: true });
const reportPath = join(config.reportDir, `loadlab-${Date.now()}-${config.seed}.json`);
await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ ...report, reportPath }, null, 2));
if (!report.ok) process.exitCode = 1;
