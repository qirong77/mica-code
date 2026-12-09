import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '../../..');

type Sample = { status: number; ms: number };
type Result = { name: string; samples: Sample[]; detail?: Record<string, unknown> };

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

function percentile(values: number[], fraction: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)]!;
}

function summary(samples: Sample[], expected = (status: number) => status >= 200 && status < 300) {
  const values = samples.map(({ ms }) => ms);
  return {
    count: samples.length,
    failures: samples.filter(({ status }) => !expected(status)).length,
    p50: Math.round(percentile(values, 0.5)),
    p90: Math.round(percentile(values, 0.9)),
    p95: Math.round(percentile(values, 0.95)),
    p99: Math.round(percentile(values, 0.99)),
    max: Math.round(Math.max(0, ...values)),
  };
}

async function request(base: string, path: string, init: RequestInit = {}) {
  const started = performance.now();
  let status = 0;
  let body: any = null;
  const headers = new Headers(init.headers);
  if (init.body) headers.set('content-type', 'application/json');
  let responseHeaders = new Headers();
  try {
    const response = await fetch(`${base}${path}`, {
      ...init,
      headers,
      signal: AbortSignal.timeout(70_000),
    });
    responseHeaders = response.headers;
    status = response.status;
    const text = await response.text();
    body = text ? JSON.parse(text) : null;
  } finally {
    return {
      status,
      ms: performance.now() - started,
      body,
      headers: responseHeaders,
      sample: { status, ms: performance.now() - started },
    };
  }
}

async function waitHealthy(base: string, child: ChildProcessWithoutNullStreams) {
  const deadline = Date.now() + 30_000;
  let logs = '';
  child.stdout.on('data', (chunk) => { logs += chunk.toString(); });
  child.stderr.on('data', (chunk) => { logs += chunk.toString(); });
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Session Service exited\n${logs}`);
    try {
      if ((await fetch(`${base}/health`, { signal: AbortSignal.timeout(1000) })).ok) return;
    } catch {
      // Waiting for bind.
    }
    await Bun.sleep(100);
  }
  throw new Error(`Session Service did not become healthy\n${logs}`);
}

function payload(worker: string, index: number, bytes = 2_048) {
  return `${worker}-${index}-${'x'.repeat(bytes)}`;
}

function history(
  worker: string,
  count: number,
  options: { bytes?: number; objectEvery?: number; compactEvery?: number; variant?: string } = {},
) {
  return Array.from({ length: count }, (_, index) => {
    const object = options.objectEvery && index > 0 && index % options.objectEvery === 0;
    const tool = options.compactEvery && index > 0 && index % options.compactEvery === 0;
    return {
      role: tool ? 'toolResult' : index % 2 === 0 ? 'user' : 'assistant',
      parts: [{
        partType: tool ? 'tool_result' : 'text',
        inlinePayload: `${options.variant ?? ''}${object ? 'large-' : ''}${payload(worker, index, object ? 80_000 : options.bytes ?? 2_048)}`,
        ...(tool ? { compressible: true } : {}),
      }],
    };
  });
}

function metadata() {
  return {
    codecVersion: 1,
    messageFormat: 'pi-ai-v1',
    providerId: 'bigdata',
    protocol: 'openai_responses',
    model: 'bigdata-model',
    effort: 'medium',
    role: 'default',
    turnState: 'completed',
  };
}

async function createLeased(base: string, id: string) {
  const created = await request(base, '/v1/sessions', {
    method: 'POST',
    body: JSON.stringify({ id, title: id, cwd: '/tmp' }),
  });
  if (created.status !== 201) throw new Error(`create ${id}: ${created.status}`);
  const leased = await request(base, `/v1/sessions/${id}/lease`, {
    method: 'POST',
    body: JSON.stringify({ ownerId: `owner-${id}`, ttlMs: 3_600_000 }),
  });
  if (leased.status !== 200) throw new Error(`lease ${id}: ${leased.status}`);
  return { id, leaseId: leased.body.data.id as string, revision: Number(leased.body.data.revision ?? 0) };
}

async function createMany(base: string, count: number, prefix: string, concurrency = 16) {
  const states: Awaited<ReturnType<typeof createLeased>>[] = [];
  for (let start = 0; start < count; start += concurrency) {
    const end = Math.min(count, start + concurrency);
    states.push(...await Promise.all(
      Array.from({ length: end - start }, (_, offset) =>
        createLeased(base, `${prefix}-${start + offset}`)
      ),
    ));
  }
  return states;
}

async function checkpoint(
  base: string,
  state: { id: string; leaseId: string; revision: number },
  messages: ReturnType<typeof history>,
  key: string,
  keepMessages = 0,
) {
  const result = await request(base, `/v1/sessions/${state.id}/checkpoint?ack=revision`, {
    method: 'POST',
    body: JSON.stringify({
      leaseId: state.leaseId,
      expectedRevision: state.revision,
      idempotencyKey: key,
      keepMessages,
      messages: messages.slice(keepMessages),
      metadata: metadata(),
      usage: [],
      plugins: {},
    }),
  });
  if (result.status === 200) state.revision = Number(result.body.data.revision);
  return result;
}

async function runConcurrent(
  name: string,
  count: number,
  concurrency: number,
  work: (index: number) => Promise<Sample>,
): Promise<Result> {
  const samples: Sample[] = [];
  let next = 0;
  const workers = Array.from({ length: concurrency }, async () => {
    while (next < count) {
      const index = next++;
      samples.push(await work(index));
    }
  });
  await Promise.all(workers);
  return { name, samples };
}

const root = await mkdtemp(join(tmpdir(), 'mica-session-bigdata-'));
const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, ['apps/session-service/src/main.ts'], {
  cwd: ROOT,
  env: {
    ...process.env,
    DATA_ROOT: root,
    HOST: '127.0.0.1',
    PORT: String(port),
    USER_ID: 'bigdata-user',
    MICA_SERVICE_VERSION: 'bigdata',
    MAX_BODY_BYTES: String(32 * 1024 * 1024),
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

try {
  await waitHealthy(base, child);
  const seedStarted = performance.now();
  const small = await createMany(base, 200, 'small');
  for (const [index, state] of small.entries()) {
    const result = await checkpoint(base, state, history(state.id, 20, { bytes: 2_048 }), `seed-${index}`);
    if (result.status !== 200) throw new Error(`seed small ${index}: ${result.status}`);
  }

  const medium = await createMany(base, 12, 'medium');
  const mediumHistories = medium.map((state) => history(state.id, 1_000, { bytes: 4_096, objectEvery: 499 }));
  await Promise.all(medium.map((state, index) => checkpoint(base, state, mediumHistories[index]!, `medium-seed-${index}`)));

  const large = await createLeased(base, 'large-5000');
  const largeHistory = history('large', 5_000, { bytes: 4_096, objectEvery: 997, compactEvery: 13 });
  const largeSeed = await checkpoint(base, large, largeHistory, 'large-seed');
  const seedMs = performance.now() - seedStarted;
  if (largeSeed.status !== 200) throw new Error(`large seed: ${largeSeed.status}`);

  const results: Result[] = [];
  results.push(await runConcurrent('list-500', 200, 32, async () =>
    (await request(base, '/v1/sessions?limit=500')).sample
  ));
  results.push(await runConcurrent('meta', 200, 32, async () =>
    (await request(base, `/v1/sessions/${small[Math.floor(Math.random() * small.length)]!.id}/meta`)).sample
  ));
  results.push(await runConcurrent('history-small', 100, 16, async () => {
    const state = small[Math.floor(Math.random() * small.length)]!;
    return (await request(base, `/v1/sessions/${state.id}/history`)).sample;
  }));
  results.push(await runConcurrent('history-5000', 40, 8, async () =>
    (await request(base, `/v1/sessions/${large.id}/history`)).sample
  ));
  const historyWarm = await request(base, `/v1/sessions/${large.id}/history`);
  const historyEtag = historyWarm.headers.get('etag');
  if (!historyEtag) throw new Error('History response did not include an ETag');
  const conditionalHistory = await runConcurrent('history-5000-conditional', 300, 32, async () =>
    (await request(base, `/v1/sessions/${large.id}/history`, {
      headers: { 'if-none-match': historyEtag },
    })).sample
  );

  const mediumAppend = await runConcurrent('checkpoint-1000x12', 12, 12, async (index) => {
    const state = medium[index]!;
    const next = [...mediumHistories[index]!, ...history(state.id, 1, { bytes: 4_096, variant: 'append-' })];
    mediumHistories[index] = next;
    return (await checkpoint(base, state, next, `medium-append-${index}`, next.length - 1)).sample;
  });
  results.push(mediumAppend);

  const mediumRewrite = await runConcurrent('rewrite-1000x12', 12, 12, async (index) => {
    const state = medium[index]!;
    const next = history(state.id, 1_000, { bytes: 4_096, variant: `rewrite-${index}-` });
    mediumHistories[index] = next;
    return (await checkpoint(base, state, next, `medium-rewrite-${index}`)).sample;
  });
  results.push(mediumRewrite);

  const largeRewrite = await checkpoint(
    base,
    large,
    history('large', 5_000, { bytes: 4_096, variant: 'rewrite-', compactEvery: 13 }),
    'large-rewrite',
  );
  results.push({ name: 'rewrite-5000', samples: [largeRewrite.sample] });

  const compact = await request(base, `/v1/sessions/${large.id}/compact`, {
    method: 'POST',
    body: JSON.stringify({
      leaseId: large.leaseId,
      expectedRevision: large.revision,
    }),
  });
  if (compact.status === 200) large.revision = Number(compact.body.data.revision);
  results.push({
    name: 'compact-5000',
    samples: [compact.sample],
    detail: { status: compact.status, revision: compact.body?.data?.revision },
  });

  const replay = await createLeased(base, 'idempotent-replay');
  const replayMessages = history('replay', 40, { bytes: 2_048 });
  const replayBody = {
    leaseId: replay.leaseId,
    expectedRevision: replay.revision,
    idempotencyKey: 'same-replay-request',
    keepMessages: 0,
    messages: replayMessages,
    metadata: metadata(),
    usage: [],
    plugins: {},
  };
  const replayFirst = await request(base, `/v1/sessions/${replay.id}/checkpoint?ack=revision`, {
    method: 'POST',
    body: JSON.stringify(replayBody),
  });
  if (replayFirst.status !== 200) throw new Error(`replay seed: ${replayFirst.status}`);
  const replayResults = await Promise.all(
    Array.from({ length: 20 }, () =>
      request(base, `/v1/sessions/${replay.id}/checkpoint?ack=revision`, {
        method: 'POST',
        body: JSON.stringify(replayBody),
      })
    ),
  );

  const conflicted = await createLeased(base, 'same-session-race');
  const raceMessages = history('race', 20, { bytes: 2_048 });
  const raceResults = await Promise.all(
    Array.from({ length: 8 }, (_, index) =>
      request(base, `/v1/sessions/${conflicted.id}/checkpoint?ack=revision`, {
        method: 'POST',
        body: JSON.stringify({
          leaseId: conflicted.leaseId,
          expectedRevision: conflicted.revision,
          idempotencyKey: `race-${index}`,
          keepMessages: 0,
          messages: raceMessages,
          metadata: metadata(),
          usage: [],
          plugins: {},
        }),
      })
    ),
  );

  const mixedHistoryWarm = await request(base, `/v1/sessions/${large.id}/history`);
  const mixedHistoryEtag = mixedHistoryWarm.headers.get('etag');
  if (!mixedHistoryEtag) throw new Error('Mixed history response did not include an ETag');
  const mixedStarted = Date.now();
  const mixedUntil = mixedStarted + 60_000;
  const mixedWriteSamples: Sample[] = [];
  const mixedHistorySamples: Sample[] = [];
  const mixedSmallReadSamples: Sample[] = [];
  const mixedWorkers = [
    ...medium.map((state, index) => async () => {
      while (Date.now() < mixedUntil) {
        const next = [...mediumHistories[index]!, ...history(state.id, 1, { bytes: 4_096, variant: 'mixed-' })];
        mediumHistories[index] = next;
        mixedWriteSamples.push(
          (await checkpoint(base, state, next, `mixed-${index}-${Date.now()}`, next.length - 1)).sample,
        );
      }
    }),
    ...Array.from({ length: 12 }, (_, index) => async () => {
      let iteration = 0;
      while (Date.now() < mixedUntil) {
        const choice = (iteration++ + index) % 3;
        const path = choice === 0
          ? `/v1/sessions/${large.id}/history`
          : choice === 1
            ? '/v1/sessions?limit=500'
            : `/v1/sessions/${large.id}/meta`;
        const sample = (await request(base, path, choice === 0
          ? { headers: { 'if-none-match': mixedHistoryEtag } }
          : {})).sample;
        if (choice === 0) mixedHistorySamples.push(sample);
        else mixedSmallReadSamples.push(sample);
      }
    }),
  ];
  await Promise.all(mixedWorkers.map((work) => work()));

  const replayRevisions = replayResults.map((result) => result.body?.data?.revision);
  const raceStatuses = raceResults.map(({ status }) => status);
  const mixedFailures = [...mixedWriteSamples, ...mixedHistorySamples, ...mixedSmallReadSamples]
    .filter(({ status }) => (status < 200 || status >= 300) && status !== 304).length;

  const report = results.map((result) => ({
    name: result.name,
    ...summary(result.samples),
    ...(result.detail ?? {}),
  }));
  console.log(JSON.stringify({
    seedMs: Math.round(seedMs),
    sessions: 213,
    bodyBytesApprox: 80 * 1024 * 1024,
    scenarios: report,
    failures: report.reduce((sum, result) => sum + result.failures, 0),
    consistency: {
      idempotentReplayStatuses: [...new Set(replayResults.map(({ status }) => status))],
      idempotentReplayRevisions: [...new Set(replayRevisions)],
      sameSessionRaceStatuses: raceStatuses.sort(),
      conditionalHistoryStatuses: [...new Set(conditionalHistory.samples.map(({ status }) => status))],
      conditionalHistory: summary(conditionalHistory.samples, (status) => status === 304),
    },
    mixedBigData60s: {
      writes: summary(mixedWriteSamples),
      history5000: summary(mixedHistorySamples, (status) => status === 304),
      listAndMeta: summary(mixedSmallReadSamples),
      failureCount: mixedFailures,
    },
  }, null, 2));
  if (report.some((result) => result.failures) || mixedFailures)
    throw new Error('Big-data matrix had unexpected failed requests');
  if (replayResults.some(({ status }) => status !== 200) || new Set(replayRevisions).size !== 1)
    throw new Error('Idempotent replay did not converge on one revision');
  if (raceStatuses.filter((status) => status === 200).length !== 1 ||
      raceStatuses.filter((status) => status === 409).length !== 7)
    throw new Error(`Same-session race returned unexpected statuses: ${raceStatuses}`);
} finally {
  child.kill('SIGTERM');
  await Promise.race([
    new Promise((resolveExit) => child.once('exit', resolveExit)),
    Bun.sleep(5_000),
  ]);
  if (child.exitCode === null) child.kill('SIGKILL');
  await rm(root, { recursive: true, force: true });
}
