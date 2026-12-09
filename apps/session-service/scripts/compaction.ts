import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dir, '../../..')
const SESSIONS_PER_MODE = 10
const MESSAGES = 220

type Sample = { operation: string; ms: number }

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close((error) => error ? reject(error) : resolvePort(port))
    })
  })
}

async function request(base: string, path: string, init: RequestInit = {}) {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: {
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...(init.headers || {}),
    },
    signal: AbortSignal.timeout(30_000),
  })
  const text = await response.text()
  return {
    status: response.status,
    headers: response.headers,
    body: text ? JSON.parse(text) : null,
  }
}

async function timed<T>(operation: string, work: () => Promise<T>) {
  const started = performance.now()
  const result = await work()
  return { result, sample: { operation, ms: performance.now() - started } }
}

function percentile(values: number[], fraction: number) {
  const sorted = [...values].sort((left, right) => left - right)
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)] ?? 0
}

function metrics(samples: Sample[], operation: string) {
  const values = samples.filter((sample) => sample.operation === operation).map(({ ms }) => ms)
  return {
    count: values.length,
    p50: Math.round(percentile(values, 0.5)),
    p95: Math.round(percentile(values, 0.95)),
    max: Math.round(Math.max(0, ...values)),
  }
}

function history() {
  return Array.from({ length: MESSAGES }, (_, index) => {
    const tool = index > 0 && index % 4 === 0
    return {
      role: tool ? 'toolResult' : index % 2 === 0 ? 'user' : 'assistant',
      parts: [{
        partType: tool ? 'tool_result' : 'text',
        inlinePayload: tool
          ? `tool-${index}-${'z'.repeat(16_000)}`
          : `message-${index}-${'x'.repeat(1_024)}`,
        ...(tool ? { compressible: true } : {}),
      }],
    }
  })
}

function metadata(turnState: 'running' | 'completed', model: string) {
  return {
    codecVersion: 1,
    messageFormat: 'pi-ai-v1',
    providerId: 'compaction',
    protocol: 'openai_responses',
    model,
    effort: 'medium',
    role: 'default',
    turnState,
  }
}

async function waitHealthy(base: string, child: ReturnType<typeof spawn>) {
  let logs = ''
  child.stdout?.on('data', (chunk) => { logs = `${logs}${chunk}`.slice(-20_000) })
  child.stderr?.on('data', (chunk) => { logs = `${logs}${chunk}`.slice(-20_000) })
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Session Service exited early\n${logs}`)
    try {
      if ((await fetch(`${base}/health`, { signal: AbortSignal.timeout(1000) })).ok) return
    } catch {
      // Wait for worker startup.
    }
    await Bun.sleep(100)
  }
  throw new Error(`Session Service did not become healthy\n${logs}`)
}

const root = await mkdtemp(join(tmpdir(), 'mica-session-compaction-'))
const port = await freePort()
const base = `http://127.0.0.1:${port}`
const child = spawn(process.execPath, ['apps/session-service/src/main.ts'], {
  cwd: ROOT,
  env: {
    ...process.env,
    DATA_ROOT: root,
    HOST: '127.0.0.1',
    PORT: String(port),
    USER_ID: 'compaction-user',
    MICA_SERVICE_VERSION: 'compaction',
    MICA_SESSION_READ_WORKERS: '2',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})

const samples: Sample[] = []
const isolatedSamples: Sample[] = []

try {
  await waitHealthy(base, child)
  const seed = history()

  async function exercise(mode: 'quick' | 'strong', index: number | string, sink = samples) {
    const id = `${mode}-after-${index}`
    const created = await request(base, '/v1/sessions', {
      method: 'POST',
      body: JSON.stringify({ id, title: id, cwd: '/tmp' }),
    })
    if (created.status !== 201) throw new Error(`create ${id}: ${created.status}`)
    const leased = await request(base, `/v1/sessions/${id}/lease`, {
      method: 'POST',
      body: JSON.stringify({ ownerId: `owner-${id}`, ttlMs: 60_000 }),
    })
    if (leased.status !== 200) throw new Error(`lease ${id}: ${leased.status}`)
    let revision = Number(leased.body.data.revision ?? 0)
    const seeded = await request(base, `/v1/sessions/${id}/checkpoint?ack=revision`, {
      method: 'POST',
      body: JSON.stringify({
        leaseId: leased.body.data.id,
        expectedRevision: revision,
        idempotencyKey: `seed-${id}`,
        keepMessages: 0,
        messages: seed,
        metadata: metadata('running', 'before-model'),
        usage: [],
        plugins: {},
      }),
    })
    if (seeded.status !== 200) throw new Error(`seed ${id}: ${seeded.status}`)
    revision = Number(seeded.body.data.revision)

    const compact = await timed(`compact.${mode}`, () => request(base, `/v1/sessions/${id}/compact`, {
      method: 'POST',
      body: JSON.stringify({
        leaseId: leased.body.data.id,
        expectedRevision: revision,
        ...(mode === 'quick' ? { toolResultsOnly: true } : {}),
      }),
    }))
    sink.push(compact.sample)
    if (compact.result.status !== 200) throw new Error(`compact ${id}: ${compact.result.status}`)
    revision = Number(compact.result.body.data.revision)

    const refreshed = await timed('history.afterCompact', () =>
      request(base, `/v1/sessions/${id}/history`)
    )
    sink.push(refreshed.sample)
    if (refreshed.result.status !== 200) throw new Error(`history ${id}: ${refreshed.result.status}`)
    const keptMessages = refreshed.result.body.data.messages.length
    const etag = refreshed.result.headers.get('etag')
    if (!etag) throw new Error(`history ${id} had no ETag`)
    const conditional = await timed('history.conditional', () =>
      request(base, `/v1/sessions/${id}/history`, { headers: { 'if-none-match': etag } })
    )
    sink.push(conditional.sample)
    if (conditional.result.status !== 304) throw new Error(`conditional history ${id}: ${conditional.result.status}`)

    const continued = await timed('checkpoint.afterCompact', () =>
      request(base, `/v1/sessions/${id}/checkpoint?ack=revision`, {
        method: 'POST',
        body: JSON.stringify({
          leaseId: leased.body.data.id,
          expectedRevision: revision,
          idempotencyKey: `continue-${id}`,
          keepMessages: keptMessages,
          messages: [
            { role: 'user', parts: [{ partType: 'text', inlinePayload: `continue-${id}` }] },
            { role: 'assistant', parts: [{ partType: 'text', inlinePayload: `answer-${id}` }] },
          ],
          metadata: metadata('completed', 'after-model'),
          usage: [],
          plugins: {},
        }),
      })
    )
    sink.push(continued.sample)
    if (continued.result.status !== 200) throw new Error(`continue ${id}: ${continued.result.status}`)

    const meta = await request(base, `/v1/sessions/${id}/meta`)
    if (meta.status !== 200 || meta.body.data.model !== 'after-model')
      throw new Error(`model switch was not persisted for ${id}`)
    const finalHistory = await request(base, `/v1/sessions/${id}/history`)
    const tail = finalHistory.body?.data?.messages?.at(-1)?.parts?.[0]?.inlinePayload
    if (tail !== `answer-${id}`) throw new Error(`post-compact continuation missing for ${id}`)
    if (mode === 'quick') {
      const tools = finalHistory.body.data.messages.filter((message: any) => message.role === 'toolResult')
      if (tools.some((message: any) => message.parts?.[0]?.inlinePayload !== '[Tool output cleared]'))
        throw new Error(`quick compaction did not clear tool output for ${id}`)
    }
  }

  // Isolate the user-perceived cost from queueing behind other accounts.
  await exercise('quick', 'isolated', isolatedSamples)
  await exercise('strong', 'isolated', isolatedSamples)

  await Promise.all([
    ...Array.from({ length: SESSIONS_PER_MODE }, (_, index) => exercise('quick', index)),
    ...Array.from({ length: SESSIONS_PER_MODE }, (_, index) => exercise('strong', index)),
  ])

  const report = {
    sessions: SESSIONS_PER_MODE * 2,
    seedMessagesPerSession: MESSAGES,
    scenarios: {
      quickAfterFinished: SESSIONS_PER_MODE,
      strongAfterStoppedMidTurn: SESSIONS_PER_MODE,
      compactThenHistory: true,
      compactThenContinue: true,
      compactThenSwitchModel: true,
    },
    latency: Object.fromEntries(
      ['compact.quick', 'compact.strong', 'history.afterCompact', 'history.conditional', 'checkpoint.afterCompact']
        .map((operation) => [operation, metrics(samples, operation)]),
    ),
    isolatedUserFlow: Object.fromEntries(
      ['compact.quick', 'compact.strong', 'history.afterCompact', 'history.conditional', 'checkpoint.afterCompact']
        .map((operation) => [operation, metrics(isolatedSamples, operation)]),
    ),
  }
  console.log(JSON.stringify(report, null, 2))
  if (report.latency['compact.quick'].p95 > 2_000)
    throw new Error('Quick compaction p95 exceeded 2s')
  if (report.latency['compact.strong'].p95 > 2_000)
    throw new Error('Strong compaction p95 exceeded 2s')
  if (report.isolatedUserFlow['compact.quick'].p95 > 500)
    throw new Error('Isolated quick compaction p95 exceeded 500ms')
  if (report.isolatedUserFlow['compact.strong'].p95 > 500)
    throw new Error('Isolated strong compaction p95 exceeded 500ms')
  if (report.latency['checkpoint.afterCompact'].p95 > 500)
    throw new Error('First checkpoint after compaction p95 exceeded 500ms')
} finally {
  child.kill('SIGTERM')
  await Promise.race([
    new Promise((resolveExit) => child.once('exit', resolveExit)),
    Bun.sleep(5_000),
  ])
  if (child.exitCode === null) child.kill('SIGKILL')
  await rm(root, { recursive: true, force: true })
}
