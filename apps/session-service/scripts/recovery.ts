import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dir, '../../..')
const SESSION_COUNT = 24
const MESSAGE_COUNT = 120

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
  return { status: response.status, body: text ? JSON.parse(text) : null }
}

async function start(root: string, port: number) {
  const child = spawn(process.execPath, ['apps/session-service/src/main.ts'], {
    cwd: ROOT,
    env: {
      ...process.env,
      DATA_ROOT: root,
      HOST: '127.0.0.1',
      PORT: String(port),
      USER_ID: 'recovery-user',
      MICA_SERVICE_VERSION: 'recovery',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let logs = ''
  child.stdout.on('data', (chunk) => { logs = `${logs}${chunk}`.slice(-20_000) })
  child.stderr.on('data', (chunk) => { logs = `${logs}${chunk}`.slice(-20_000) })
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`service exited during startup\n${logs}`)
    try {
      if ((await fetch(`http://127.0.0.1:${port}/health`, {
        signal: AbortSignal.timeout(1000),
      })).ok) return { child, logs: () => logs }
    } catch {
      // Keep waiting for the worker processes to open the database.
    }
    await Bun.sleep(100)
  }
  child.kill('SIGKILL')
  throw new Error(`service did not become healthy\n${logs}`)
}

async function stop(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals) {
  if (child.exitCode !== null) return
  child.kill(signal)
  await Promise.race([
    new Promise((resolveExit) => child.once('exit', resolveExit)),
    Bun.sleep(5_000),
  ])
  if (child.exitCode === null) child.kill('SIGKILL')
}

function message(index: number, generation: string) {
  return {
    role: index % 2 === 0 ? 'user' : 'assistant',
    parts: [{ partType: 'text', inlinePayload: `${generation}-${index}-${'x'.repeat(1024)}` }],
  }
}

function metadata() {
  return {
    codecVersion: 1,
    messageFormat: 'pi-ai-v1',
    providerId: 'recovery',
    protocol: 'openai_responses',
    model: 'recovery-model',
    effort: 'medium',
    role: 'default',
    turnState: 'completed',
  }
}

const root = await mkdtemp(join(tmpdir(), 'mica-session-recovery-'))
const port = await freePort()
const base = `http://127.0.0.1:${port}`
let service: Awaited<ReturnType<typeof start>> | undefined

try {
  service = await start(root, port)
  const messages = Array.from({ length: MESSAGE_COUNT }, (_, index) => message(index, 'before'))
  const states: Array<{ id: string; leaseId: string }> = []
  for (let index = 0; index < SESSION_COUNT; index += 1) {
    const id = `recovery-${index}`
    const created = await request(base, '/v1/sessions', {
      method: 'POST',
      body: JSON.stringify({ id, title: id, cwd: '/tmp' }),
    })
    if (created.status !== 201) throw new Error(`create ${id}: ${created.status}`)
    const leased = await request(base, `/v1/sessions/${id}/lease`, {
      method: 'POST',
      body: JSON.stringify({ ownerId: `before-${index}`, ttlMs: 1_000 }),
    })
    if (leased.status !== 200) throw new Error(`lease ${id}: ${leased.status}`)
    const checked = await request(base, `/v1/sessions/${id}/checkpoint?ack=revision`, {
      method: 'POST',
      body: JSON.stringify({
        leaseId: leased.body.data.id,
        expectedRevision: 0,
        idempotencyKey: `before-${index}`,
        keepMessages: 0,
        messages,
        metadata: metadata(),
        usage: [],
        plugins: {},
      }),
    })
    if (checked.status !== 200) throw new Error(`checkpoint ${id}: ${checked.status}`)
    states.push({ id, leaseId: leased.body.data.id })
  }

  // Hard-crash the service so recovery has to replay the real WAL, not a
  // graceful shutdown checkpoint.
  await stop(service.child, 'SIGKILL')
  await Bun.sleep(1_100)
  service = await start(root, port)

  const listed = await request(base, '/v1/sessions?limit=100')
  if (listed.status !== 200 || listed.body.data.sessions.length !== SESSION_COUNT)
    throw new Error(`post-restart list expected ${SESSION_COUNT}, got ${listed.body?.data?.sessions?.length}`)

  for (const [index, state] of states.entries()) {
    const meta = await request(base, `/v1/sessions/${state.id}/meta`)
    if (meta.status !== 200 || meta.body.data.revision !== 1 || meta.body.data.messageCount !== MESSAGE_COUNT)
      throw new Error(`post-restart meta mismatch for ${state.id}`)
    const history = await request(base, `/v1/sessions/${state.id}/history`)
    const tail = history.body?.data?.messages?.at(-1)?.parts?.[0]?.inlinePayload
    if (history.status !== 200 || !tail?.startsWith(`before-${MESSAGE_COUNT - 1}-`))
      throw new Error(`post-restart history mismatch for ${state.id}`)

    const lease = await request(base, `/v1/sessions/${state.id}/lease`, {
      method: 'POST',
      body: JSON.stringify({ ownerId: `after-${index}`, ttlMs: 30_000 }),
    })
    if (lease.status !== 200) throw new Error(`post-expiry lease ${state.id}: ${lease.status}`)
    const appended = await request(base, `/v1/sessions/${state.id}/checkpoint?ack=revision`, {
      method: 'POST',
      body: JSON.stringify({
        leaseId: lease.body.data.id,
        expectedRevision: 1,
        idempotencyKey: `after-${index}`,
        keepMessages: MESSAGE_COUNT,
        messages: [message(MESSAGE_COUNT, 'after')],
        metadata: metadata(),
        usage: [],
        plugins: {},
      }),
    })
    if (appended.status !== 200 || appended.body.data.revision !== 2)
      throw new Error(`post-restart append ${state.id}: ${appended.status}`)
  }

  console.log(JSON.stringify({
    hardCrashRecovered: true,
    sessions: SESSION_COUNT,
    messagesPerSession: MESSAGE_COUNT,
    expiredLeaseReacquired: true,
    postRestartAppend: true,
  }, null, 2))
} finally {
  if (service) await stop(service.child, 'SIGTERM')
  await rm(root, { recursive: true, force: true })
}
