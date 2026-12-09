import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '../../..');
const CONCURRENCY = positiveEnv('STRESS_CONCURRENCY', 32);
const DURATION_MS = positiveEnv('STRESS_DURATION_MS', 180_000);
const IDLE_MS = positiveEnv('STRESS_IDLE_MS', 30_000);

type Sample = { operation: string; status: number; ms: number };
type State = {
  sessionId: string;
  leaseId: string;
  revision: number;
  messages: ReturnType<typeof message>[];
  serial: number;
};

function positiveEnv(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close((error) => error ? reject(error) : resolvePort(port));
    });
  });
}

async function request(
  base: string,
  path: string,
  operation: string,
  init: RequestInit = {},
): Promise<{ status: number; ms: number; body: any; sample: Sample }> {
  const started = performance.now();
  let status = 0;
  let body: any = null;
  try {
    const response = await fetch(`${base}${path}`, {
      ...init,
      headers: {
        ...(init.body ? { 'content-type': 'application/json' } : {}),
        ...(init.headers || {}),
      },
      signal: AbortSignal.timeout(60_000),
    });
    status = response.status;
    const text = await response.text();
    body = text ? JSON.parse(text) : null;
  } finally {
    const ms = performance.now() - started;
    return { status, ms, body, sample: { operation, status, ms } };
  }
}

function percentile(values: number[], fraction: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)]!;
}

function metric(values: number[]) {
  return {
    count: values.length,
    p50: Math.round(percentile(values, 0.5)),
    p90: Math.round(percentile(values, 0.9)),
    p95: Math.round(percentile(values, 0.95)),
    p99: Math.round(percentile(values, 0.99)),
    max: Math.round(Math.max(0, ...values)),
  };
}

function latencyBuckets(values: number[]) {
  const thresholds = [100, 500, 1_000, 2_000, 5_000];
  return Object.fromEntries(thresholds.map((threshold) => {
    const count = values.filter((value) => value > threshold).length;
    return [`over${threshold}ms`, {
      count,
      rate: values.length === 0 ? 0 : Number((count / values.length * 100).toFixed(4)),
    }];
  }));
}

function metadata() {
  return {
    codecVersion: 1,
    messageFormat: 'pi-ai-v1',
    providerId: 'soak',
    protocol: 'openai_responses',
    model: 'soak-model',
    effort: 'medium',
    role: 'default',
    turnState: 'completed',
  };
}

function message(index: number, worker: number, large: boolean) {
  return {
    role: index % 2 === 0 ? 'user' : 'assistant',
    parts: [{
      partType: 'text',
      inlinePayload: `w${worker}-m${index}-${'x'.repeat(large ? 70_000 : 512)}`,
    }],
  };
}

async function createState(base: string, worker: number): Promise<State> {
  const sessionId = `soak-${worker}`;
  const created = await request(base, '/v1/sessions', 'session.create', {
    method: 'POST',
    body: JSON.stringify({ id: sessionId, title: sessionId, cwd: '/tmp' }),
  });
  if (created.status !== 201) throw new Error(`create ${worker}: ${created.status}`);
  const leased = await request(base, `/v1/sessions/${sessionId}/lease`, 'lease.acquire', {
    method: 'POST',
    body: JSON.stringify({ ownerId: `soak-owner-${worker}`, ttlMs: 600_000 }),
  });
  if (leased.status !== 200) throw new Error(`lease ${worker}: ${leased.status}`);
  return {
    sessionId,
    leaseId: leased.body.data.id,
    revision: Number(leased.body.data.revision ?? 0),
    messages: [],
    serial: 0,
  };
}

async function mapLimit<T, R>(
  values: T[],
  concurrency: number,
  work: (value: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, values.length) }, async () => {
    while (next < values.length) {
      const index = next++;
      results[index] = await work(values[index]!, index);
    }
  });
  await Promise.all(workers);
  return results;
}

async function validateState(base: string, state: State) {
  const meta = await request(base, `/v1/sessions/${state.sessionId}/meta`, 'verify.meta');
  if (meta.status !== 200) throw new Error(`verify ${state.sessionId}: meta ${meta.status}`);
  if (Number(meta.body.data.revision) !== state.revision)
    throw new Error(`verify ${state.sessionId}: revision ${meta.body.data.revision} != ${state.revision}`);
  if (Number(meta.body.data.messageCount) !== state.messages.length)
    throw new Error(
      `verify ${state.sessionId}: messageCount ${meta.body.data.messageCount} != ${state.messages.length}`,
    );
}

async function validateHistory(base: string, state: State) {
  const history = await request(base, `/v1/sessions/${state.sessionId}/history`, 'verify.history');
  if (history.status !== 200) throw new Error(`verify ${state.sessionId}: history ${history.status}`);
  const messages = history.body.data.messages;
  if (!Array.isArray(messages) || messages.length !== state.messages.length)
    throw new Error(`verify ${state.sessionId}: history length mismatch`);
  const expected = state.messages.at(-1)?.parts[0]?.inlinePayload;
  const actual = messages.at(-1)?.parts?.[0]?.inlinePayload;
  if (actual !== expected) throw new Error(`verify ${state.sessionId}: history tail mismatch`);
}

async function checkpoint(base: string, state: State, worker: number) {
  const keepMessages = state.messages.length;
  const nextIndex = state.messages.length;
  const large = (state.serial + worker) % 37 === 0;
  state.messages.push(message(nextIndex, worker, large));
  if (state.serial % 3 === 0) state.messages.push(message(nextIndex + 1, worker, false));
  const result = await request(
    base,
    `/v1/sessions/${state.sessionId}/checkpoint?ack=revision`,
    large ? 'checkpoint.large' : 'checkpoint',
    {
      method: 'POST',
      body: JSON.stringify({
        leaseId: state.leaseId,
        expectedRevision: state.revision,
        idempotencyKey: `${state.sessionId}-${state.serial++}`,
        keepMessages,
        messages: state.messages.slice(keepMessages),
        metadata: metadata(),
        usage: [],
        plugins: {},
      }),
    },
  );
  if (result.status === 200) state.revision = Number(result.body.data.revision);
  return result.sample;
}

const root = await mkdtemp(join(tmpdir(), 'mica-session-soak-'));
const database = join(root, 'users', 'soak-user', 'session.sqlite3');
const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, ['apps/session-service/src/main.ts'], {
  cwd: ROOT,
  env: {
    ...process.env,
    DATA_ROOT: root,
    HOST: '127.0.0.1',
    PORT: String(port),
    USER_ID: 'soak-user',
    MICA_SERVICE_VERSION: 'soak',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

const samples: Sample[] = [];
const memorySamples: { at: number; main: number; total: number; wal: number }[] = [];
let maxWalBytes = 0;
let serviceLogs = '';
child.stdout.on('data', (chunk) => { serviceLogs = `${serviceLogs}${chunk}`.slice(-20_000); });
child.stderr.on('data', (chunk) => { serviceLogs = `${serviceLogs}${chunk}`.slice(-20_000); });

const monitor = setInterval(() => {
  const processes = spawnSync('ps', ['-axo', 'pid=,ppid=,rss='], { encoding: 'utf8' }).stdout || '';
  const rows = processes.split('\n').flatMap((line) => {
    const [pid, ppid, rss] = line.trim().split(/\s+/).map(Number);
    return pid && ppid && rss ? [{ pid, ppid, rss: rss * 1024 }] : [];
  });
  const descendants = new Set<number>([child.pid]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) {
      if (descendants.has(row.ppid) && !descendants.has(row.pid)) {
        descendants.add(row.pid);
        changed = true;
      }
    }
  }
  const main = rows.find((row) => row.pid === child.pid)?.rss ?? 0;
  const total = rows.filter((row) => descendants.has(row.pid)).reduce((sum, row) => sum + row.rss, 0);
  const wal = `${database}-wal`;
  const walBytes = existsSync(wal) ? statSync(wal).size : 0;
  maxWalBytes = Math.max(maxWalBytes, walBytes);
  memorySamples.push({ at: Date.now(), main, total, wal: walBytes });
}, 2_000);
monitor.unref();

try {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Session Service exited early\n${serviceLogs}`);
    try {
      if ((await fetch(`${base}/health`, { signal: AbortSignal.timeout(1000) })).ok) break;
    } catch {
      // Wait for the child.
    }
    await Bun.sleep(100);
  }

  const states = await Promise.all(Array.from({ length: CONCURRENCY }, (_, worker) => createState(base, worker)));
  const until = Date.now() + DURATION_MS;
  const workers = states.map(async (state, worker) => {
    let iteration = 0;
    while (Date.now() < until) {
      const choice = (iteration++ + worker) % 10;
      if (choice < 5) {
        samples.push(await checkpoint(base, state, worker));
      } else if (choice < 7) {
        const path = choice === 5
          ? '/v1/sessions?limit=500'
          : `/v1/sessions/${state.sessionId}/meta`;
        samples.push((await request(base, path, choice === 5 ? 'session.list' : 'session.meta')).sample);
      } else if (choice < 8) {
        samples.push((await request(base, `/v1/sessions/${state.sessionId}/history`, 'session.history')).sample);
      } else if (choice < 9) {
        samples.push((await request(base, '/v1/settings/projects', 'settings.get')).sample);
      } else {
        samples.push((await request(base, '/v1/machines', 'machines.list')).sample);
      }
    }
  });
  await Promise.all(workers);

  await mapLimit(states, 8, (state) => validateState(base, state));
  await mapLimit(
    states.filter((_, index) => index % 16 === 0),
    4,
    (state) => validateHistory(base, state),
  );
  const loadFinishedAt = Date.now();
  await Bun.sleep(IDLE_MS);

  const failures = samples.filter(({ status }) => status < 200 || status >= 300);
  const successful = samples.filter(({ status }) => status >= 200 && status < 300);
  const latencies = samples.map(({ ms }) => ms);
  const first = memorySamples[0];
  const warm = memorySamples.find((sample) => sample.at - (first?.at ?? 0) >= 60_000) ?? first;
  const last = memorySamples.at(-1);
  const byOperation = Object.fromEntries(
    [...new Set(samples.map(({ operation }) => operation))]
      .sort()
      .map((operation) => {
        const operationSamples = samples.filter((item) => item.operation === operation);
        const operationFailures = operationSamples.filter(({ status }) => status < 200 || status >= 300);
        return [operation, {
          ...metric(operationSamples.map(({ ms }) => ms)),
          failures: operationFailures.length,
          successRate: Number((
            (operationSamples.length - operationFailures.length) /
            operationSamples.length * 100
          ).toFixed(4)),
        }];
      }),
  );
  const report = {
    durationMs: DURATION_MS,
    concurrency: CONCURRENCY,
    requests: samples.length,
    successfulRequests: successful.length,
    failedRequests: failures.length,
    successRate: Number((successful.length / samples.length * 100).toFixed(4)),
    statusCodes: Object.fromEntries(
      [...new Set(samples.map(({ status }) => status))]
        .sort()
        .map((status) => [status, samples.filter((sample) => sample.status === status).length]),
    ),
    throughputPerSecond: Math.round(samples.length / (DURATION_MS / 1000)),
    latency: metric(latencies),
    latencyBuckets: latencyBuckets(latencies),
    byOperation,
    verification: {
      metadataSessions: states.length,
      fullHistories: states.filter((_, index) => index % 16 === 0).length,
      loadFinishedAt,
    },
    memoryStartBytes: first?.total ?? null,
    memoryWarmBytes: warm?.total ?? null,
    memoryPeakBytes: Math.max(0, ...memorySamples.map(({ total }) => total)),
    memoryGrowthAfterWarmBytes: warm && last ? Math.max(0, last.total - warm.total) : 0,
    memoryAfterIdleBytes: last?.total ?? null,
    walAfterIdleBytes: last?.wal ?? null,
    memoryTimeline: memorySamples.filter((_, index) => index % 15 === 0 || index === memorySamples.length - 1),
    maxWalBytes,
  };
  console.log(JSON.stringify(report, null, 2));
  if (failures.length) {
    console.error(JSON.stringify(failures.slice(0, 20), null, 2));
    throw new Error(`Soak test had ${failures.length} failed requests`);
  }
  if (report.successRate !== 100) throw new Error(`Soak success rate was ${report.successRate}%`);
  if (report.latency.p99 > 2_000) throw new Error('Soak p99 exceeded 2s');
  if (report.memoryGrowthAfterWarmBytes > 256 * 1024 * 1024)
    throw new Error('Service memory kept growing by more than 256 MiB after warm-up');
  if (report.maxWalBytes > 128 * 1024 * 1024) throw new Error('WAL exceeded 128 MiB');
} finally {
  clearInterval(monitor);
  child.kill('SIGTERM');
  await Promise.race([
    new Promise((resolveExit) => child.once('exit', resolveExit)),
    Bun.sleep(5_000),
  ]);
  if (child.exitCode === null) child.kill('SIGKILL');
  await rm(root, { recursive: true, force: true });
}
