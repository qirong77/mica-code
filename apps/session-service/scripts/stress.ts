import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '../../..');
const CONCURRENCY = 24;

type Timed = { status: number; ms: number; body: any };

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

async function waitForHealth(base: string, child: ChildProcessWithoutNullStreams): Promise<void> {
  const deadline = Date.now() + 30_000;
  let logs = '';
  child.stdout.on('data', (chunk) => { logs += chunk.toString(); });
  child.stderr.on('data', (chunk) => { logs += chunk.toString(); });
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Session Service exited early\n${logs}`);
    try {
      const response = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1000) });
      if (response.ok) return;
    } catch {
      // Still binding its port.
    }
    await Bun.sleep(100);
  }
  throw new Error(`Session Service did not become healthy\n${logs}`);
}

async function request(base: string, path: string, init: RequestInit = {}): Promise<Timed> {
  const started = performance.now();
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: {
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...(init.headers || {}),
    },
    signal: AbortSignal.timeout(70_000),
  });
  const text = await response.text();
  return {
    status: response.status,
    ms: performance.now() - started,
    body: text ? JSON.parse(text) : null,
  };
}

function p95(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]!;
}

function messages(count: number, revision: number) {
  return Array.from({ length: count }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    parts: [{
      partType: 'text',
      inlinePayload: `${index === Math.floor(count / 2) ? `rev-${revision}-` : ''}${'x'.repeat(256)}`,
    }],
  }));
}

function metadata() {
  return {
    codecVersion: 1,
    messageFormat: 'pi-ai-v1',
    providerId: 'stress',
    protocol: 'openai_responses',
    model: 'stress-model',
    effort: 'medium',
    role: 'default',
    turnState: 'completed',
  };
}

async function createLeased(base: string, id: string, owner: string) {
  const created = await request(base, '/v1/sessions', {
    method: 'POST',
    body: JSON.stringify({ id, title: id, cwd: '/tmp' }),
  });
  if (created.status !== 201) throw new Error(`create ${id}: ${created.status} ${JSON.stringify(created.body)}`);
  const leased = await request(base, `/v1/sessions/${id}/lease`, {
    method: 'POST',
    body: JSON.stringify({ ownerId: owner, ttlMs: 60_000 }),
  });
  if (leased.status !== 200) throw new Error(`lease ${id}: ${leased.status} ${JSON.stringify(leased.body)}`);
  return {
    sessionId: id,
    leaseId: leased.body.data.id as string,
    revision: Number(leased.body.data.revision ?? 0),
  };
}

async function checkpoint(
  base: string,
  sessionId: string,
  leaseId: string,
  expectedRevision: number,
  list: ReturnType<typeof messages>,
  idempotencyKey: string,
) {
  return request(base, `/v1/sessions/${sessionId}/checkpoint?ack=revision`, {
    method: 'POST',
    body: JSON.stringify({
      leaseId,
      expectedRevision,
      idempotencyKey,
      keepMessages: 0,
      messages: list,
      metadata: metadata(),
      usage: [],
      plugins: {},
    }),
  });
}

const root = await mkdtemp(join(tmpdir(), 'mica-session-stress-'));
const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, ['apps/session-service/src/main.ts'], {
  cwd: ROOT,
  env: {
    ...process.env,
    DATA_ROOT: root,
    HOST: '127.0.0.1',
    PORT: String(port),
    USER_ID: 'stress-user',
    MICA_SERVICE_VERSION: 'stress',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

try {
  await waitForHealth(base, child);

  const large = await createLeased(base, 'large', 'large-owner');
  const largeHistory = messages(1_200, 1);
  const firstLarge = await checkpoint(base, large.sessionId, large.leaseId, large.revision, largeHistory, 'large-1');
  if (firstLarge.status !== 200) throw new Error(`large first checkpoint: ${firstLarge.status}`);

  const unchangedLarge = await checkpoint(
    base,
    large.sessionId,
    large.leaseId,
    1,
    largeHistory,
    'large-unchanged',
  );
  if (unchangedLarge.status !== 200) throw new Error(`large unchanged checkpoint: ${unchangedLarge.status}`);

  const smallSessions = await Promise.all(
    Array.from({ length: CONCURRENCY }, (_, index) =>
      createLeased(base, `small-${index}`, `owner-${index}`)
    ),
  );
  const changedHistory = messages(1_200, 2);
  const smallHistory = messages(8, 2);
  const writeJobs = [
    checkpoint(base, large.sessionId, large.leaseId, 2, changedHistory, 'large-changed'),
    ...smallSessions.map((session, index) =>
      checkpoint(
        base,
        session.sessionId,
        session.leaseId,
        session.revision,
        smallHistory,
        `small-${index}-1`,
      )
    ),
  ];
  const readJobs = Array.from({ length: 40 }, (_, index) =>
    request(base, index % 2 === 0 ? '/v1/sessions?limit=100' : '/v1/sessions/large/meta')
  );
  const [writeResults, readResults] = await Promise.all([
    Promise.all(writeJobs),
    Promise.all(readJobs),
  ]);

  const failedWrites = writeResults.filter((result) => result.status !== 200);
  const failedReads = readResults.filter((result) => result.status !== 200);
  if (failedWrites.length || failedReads.length) {
    throw new Error(`request failures: writes=${failedWrites.length} reads=${failedReads.length}`);
  }

  const contention = await createLeased(base, 'contention', 'owner-a');
  const competing = await request(base, `/v1/sessions/${contention.sessionId}/lease`, {
    method: 'POST',
    body: JSON.stringify({ ownerId: 'owner-b', ttlMs: 60_000 }),
  });
  if (competing.status !== 409) throw new Error(`lease contention returned ${competing.status}`);

  const smallWriteMs = writeResults.slice(1).map((result) => result.ms);
  const readMs = readResults.map((result) => result.ms);
  const report = {
    concurrency: CONCURRENCY,
    largeFirstCheckpointMs: Math.round(firstLarge.ms),
    unchangedLargeCheckpointMs: Math.round(unchangedLarge.ms),
    changedLargeCheckpointMs: Math.round(writeResults[0]!.ms),
    smallCheckpointMs: {
      p50: Math.round(smallWriteMs.sort((a, b) => a - b)[Math.floor(smallWriteMs.length / 2)]!),
      p95: Math.round(p95(smallWriteMs)),
      max: Math.round(Math.max(...smallWriteMs)),
    },
    mixedReadMs: {
      p95: Math.round(p95(readMs)),
      max: Math.round(Math.max(...readMs)),
    },
    leaseConflictStatus: competing.status,
    failures: 0,
  };
  console.log(JSON.stringify(report, null, 2));

  if (report.mixedReadMs.p95 > 2_000) throw new Error('Read p95 exceeded 2s under write load');
  if (report.smallCheckpointMs.p95 > 50_000) throw new Error('Small checkpoint p95 exceeded 50s');
  if (report.unchangedLargeCheckpointMs > 2_000) throw new Error('Unchanged full checkpoint exceeded 2s');
} finally {
  child.kill('SIGTERM');
  await Promise.race([
    new Promise((resolveExit) => child.once('exit', resolveExit)),
    Bun.sleep(5_000),
  ]);
  if (child.exitCode === null) child.kill('SIGKILL');
  await rm(root, { recursive: true, force: true });
}
