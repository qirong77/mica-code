import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { availableParallelism } from 'node:os'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { NotFoundError } from './types.js'
import { timings } from '../request-timing.js'
import type { SessionReadRepository } from '../application/read-repository.js'
import type { UsagePageInput } from './usage.js'

const MAX_PENDING_PER_WORKER = 4

type Reply = {
  id: number
  ok: boolean
  queueMs: number
  executionMs: number
  result?: unknown
  error?: {
    name?: string
    message?: string
    code?: string
    entity?: string
    entityId?: string
    status?: number
  }
}

type Pending = {
  started: number
  poolMs: number
  method: string
  trace?: string
  resolve(value: unknown): void
  reject(error: unknown): void
  timer: ReturnType<typeof setTimeout>
}

type Slot = {
  child: ChildProcessWithoutNullStreams
  pending: Map<number, Pending>
  exited: boolean
  closing: boolean
  stderr: string
  restarting: Promise<void> | null
  dbPath: string
  userId: string
  lane: 'heavy' | 'light'
  cacheSizeKb: number
  notify?: () => void
}

/**
 * 轻查询（几十字节到几 KB、毫秒级）走单独的读进程：它们和大查询（全量 sync 列表、
 * stats、整份会话正文，单个 0.4–2.6s）抢同一个同步执行的 worker 时，会被队头阻塞成
 * 3–12s。重活仍然排进通用 worker 池；轻量读有一个随时空着的专用进程。
 */
const LIGHT_METHODS = new Set([
  'liveLeaseSessions',
  'getSessionMeta',
  'getCheckpointReceipt',
  'getSessionDiagnostics',
  'settings.get',
  'machines.list',
  'pluginData.get',
  'threads.list',
  'threads.get',
  'objectState',
  'listChanges',
])

export function isLightRequest(method: string, args: unknown[]): boolean {
  if (LIGHT_METHODS.has(method)) return true
  if (method === 'listSessions') {
    const options = args[0] as { limit?: number } | undefined
    return (options?.limit ?? 100) <= 200
  }
  return false
}

/**
 * SQLite reads are synchronous in Bun. Running them on the HTTP thread means
 * one cold list/stats/search blocks every conversation request. This pool
 * keeps read-only connections in separate Bun processes while mutations stay
 * on the primary connection. A crashed reader is replaced before the next
 * request is accepted.
 */
export class SessionReadWorkerPool implements SessionReadRepository {
  private sequence = 0
  private closing = false
  private readonly waiters: Array<() => void> = []

  private constructor(private readonly slots: Slot[]) {}

  static async open(dbPath: string, userId: string, count = defaultWorkerCount()): Promise<SessionReadWorkerPool> {
    const workers = Math.max(1, Math.min(4, Math.floor(count)))
    const slots: Slot[] = []
    try {
      for (let index = 0; index < workers; index += 1) {
        const slot = createSlot(dbPath, userId, 'heavy', 32_768)
        slots.push(slot)
        await attach(slot)
      }
      // 轻量读专用进程：小缓存（轻查询只碰少数索引页），不占太多内存。
      const light = createSlot(dbPath, userId, 'light', 8_192)
      slots.push(light)
      await attach(light)
      const pool = new SessionReadWorkerPool(slots)
      for (const slot of slots) slot.notify = () => pool.notifyAvailability()
      return pool
    } catch (error) {
      await Promise.allSettled(slots.map((slot) => terminate(slot)))
      throw error
    }
  }

  listSessions(options: { limit?: number; offset?: number }) {
    return this.request('listSessions', [options]) as Promise<Awaited<ReturnType<SessionReadRepository['listSessions']>>>
  }
  syncSessionList(since?: string) {
    return this.request('syncSessionList', [since]) as ReturnType<SessionReadRepository['syncSessionList']>
  }
  liveLeaseSessions(at?: number) {
    return this.request('liveLeaseSessions', [at]) as Promise<
      Awaited<ReturnType<SessionReadRepository['liveLeaseSessions']>>
    >
  }
  accountStats(range?: Parameters<SessionReadRepository['accountStats']>[0]) {
    return this.request('accountStats', [range]) as Promise<Awaited<ReturnType<SessionReadRepository['accountStats']>>>
  }
  getSessionMeta(sessionId: string, includeTurnTimings = false, includeSystemPrompt = false) {
    return this.request('getSessionMeta', [sessionId, includeTurnTimings, includeSystemPrompt]) as Promise<
      Awaited<ReturnType<SessionReadRepository['getSessionMeta']>>
    >
  }
  getCheckpointReceipt(sessionId: string, idempotencyKey: string) {
    return this.request('getCheckpointReceipt', [sessionId, idempotencyKey]) as Promise<
      Awaited<ReturnType<NonNullable<SessionReadRepository['getCheckpointReceipt']>>>
    >
  }
  getSessionDiagnostics(sessionId: string) {
    return this.request('getSessionDiagnostics', [sessionId]) as Promise<
      Awaited<ReturnType<NonNullable<SessionReadRepository['getSessionDiagnostics']>>>
    >
  }
  getSessionContents(sessionId: string) {
    return this.request('getSessionContents', [sessionId]) as Promise<Awaited<ReturnType<SessionReadRepository['getSessionContents']>>>
  }
  getSessionUsageContents(sessionId: string) {
    return this.request('getSessionUsageContents', [sessionId]) as Promise<
      Awaited<ReturnType<SessionReadRepository['getSessionUsageContents']>>
    >
  }
  getSessionHistoryContents(sessionId: string) {
    return this.request('getSessionHistoryContents', [sessionId]) as Promise<
      Awaited<ReturnType<SessionReadRepository['getSessionHistoryContents']>>
    >
  }
  searchContents(query: string, limit: number) {
    return this.request('searchContents', [query, limit]) as Promise<
      Awaited<ReturnType<SessionReadRepository['searchContents']>>
    >
  }
  listAccountUsage(input?: UsagePageInput) {
    return this.request('listAccountUsage', [input]) as Promise<
      Awaited<ReturnType<SessionReadRepository['listAccountUsage']>>
    >
  }
  listChanges(options?: Parameters<SessionReadRepository['listChanges']>[0]) {
    return this.request('listChanges', [options]) as Promise<
      Awaited<ReturnType<SessionReadRepository['listChanges']>>
    >
  }
  objectState(hash: string) {
    return this.request('objectState', [hash]) as Promise<'live' | 'retired' | 'unlinked'>
  }
  getSetting(key: string) {
    return this.request('settings.get', [key]) as Promise<
      Awaited<ReturnType<NonNullable<SessionReadRepository['getSetting']>>>
    >
  }
  listMachines() {
    return this.request('machines.list', []) as Promise<
      Awaited<ReturnType<NonNullable<SessionReadRepository['listMachines']>>>
    >
  }
  getPluginData(sessionId: string, pluginId: string, kind: 'state' | 'overrides') {
    return this.request('pluginData.get', [sessionId, pluginId, kind]) as Promise<
      Awaited<ReturnType<NonNullable<SessionReadRepository['getPluginData']>>>
    >
  }
  listThreads() {
    return this.request('threads.list', []) as Promise<
      Awaited<ReturnType<NonNullable<SessionReadRepository['listThreads']>>>
    >
  }
  getThread(id: string) {
    return this.request('threads.get', [id]) as Promise<
      Awaited<ReturnType<NonNullable<SessionReadRepository['getThread']>>>
    >
  }

  invalidateReadCaches(): void {
    for (const slot of this.slots) {
      if (slot.exited) continue
      try {
        send(slot, { type: 'invalidate' })
      } catch {
        // Cache invalidation is a best-effort hint. A worker that disappeared
        // between the guard and the write must not make the committed mutation
        // look like it failed; its normal restart path will restore freshness.
        markSlotExited(slot)
        scheduleRestart(slot)
      }
    }
  }

  async close(): Promise<void> {
    this.closing = true
    this.notifyAvailability()
    await Promise.allSettled(this.slots.map((slot) => terminate(slot)))
  }

  private async request(method: string, args: unknown[]): Promise<unknown> {
    const started = performance.now()
    const trace = timings.getStore()?.trace
    let slot: Slot
    const light = isLightRequest(method, args)
    for (;;) {
      if (this.closing) throw new Error('Session read worker pool is closed')
      let live = this.slots.filter((candidate) => !candidate.exited)
      if (!live.length) {
        await Promise.allSettled(this.slots.map((candidate) => candidate.restarting).filter(Boolean))
        if (this.closing) throw new Error('Session read worker pool is closed')
        live = this.slots.filter((candidate) => !candidate.exited)
      }
      if (!live.length) throw new Error('Session read workers are unavailable')
      let candidates: Slot[]
      if (light) {
        const lightSlot = live.find(
          (candidate) => candidate.lane === 'light' && candidate.pending.size < MAX_PENDING_PER_WORKER,
        )
        candidates = lightSlot ? [lightSlot] : live
      } else {
        const heavy = live.filter((candidate) => candidate.lane === 'heavy')
        candidates = heavy.length ? heavy : live
      }
      candidates.sort((left, right) => left.pending.size - right.pending.size)
      const candidate = candidates[0]!
      if (candidate.pending.size < MAX_PENDING_PER_WORKER) {
        slot = candidate
        break
      }
      // The workers execute synchronously. Sending an unbounded burst only
      // buffers large history/list responses in the main process; wait for a
      // slot to drain instead of trading throughput for memory pressure.
      await new Promise<void>((resolve) => this.waiters.push(resolve))
    }
    const id = ++this.sequence
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!slot.pending.delete(id)) return
        const error = new Error(
          `Session read worker ${method} exceeded ${readTimeoutMs()}ms; restarting the worker`,
        )
        // Fence the slot synchronously, before SIGKILL/exit is delivered. The
        // old code waited for the child `exit` callback, leaving a small window
        // in which the dead worker could be selected again.
        markSlotExited(slot)
        failPending(slot, error)
        this.notifyAvailability()
        slot.child.kill('SIGKILL')
        reject(error)
      }, readTimeoutMs())
      timer.unref?.()
      slot.pending.set(id, { resolve, reject, timer, method, trace, started, poolMs: performance.now() - started })
      try {
        send(slot, { type: 'request', id, method, args, sentAt: Date.now() })
      } catch (error) {
        clearTimeout(timer)
        slot.pending.delete(id)
        markSlotExited(slot)
        scheduleRestart(slot)
        this.notifyAvailability()
        reject(error)
      }
    })
  }

  private notifyAvailability(): void {
    for (const resolve of this.waiters.splice(0)) resolve()
  }
}

function defaultWorkerCount(): number {
  const configured = Number(process.env.MICA_SESSION_READ_WORKERS)
  if (Number.isSafeInteger(configured) && configured > 0) return configured
  return Math.max(1, Math.min(2, availableParallelism()))
}

function createSlot(
  dbPath: string,
  userId: string,
  lane: Slot['lane'],
  cacheSizeKb: number,
): Slot {
  return {
    child: undefined as unknown as ChildProcessWithoutNullStreams,
    pending: new Map(),
    exited: true,
    closing: false,
    stderr: '',
    restarting: null,
    dbPath,
    userId,
    lane,
    cacheSizeKb
  }
}

function attach(slot: Slot): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('./read-worker.ts', import.meta.url))], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env
    })
    slot.child = child
    slot.exited = false
    slot.stderr = ''
    let settled = false
    const ready = setTimeout(() => {
      if (settled) return
      settled = true
      void terminate(slot)
      reject(new Error(`Session read worker startup timed out: ${slot.stderr.slice(-1000)}`))
    }, 10_000)
    ready.unref?.()
    const finish = (error?: unknown) => {
      if (settled) return
      settled = true
      clearTimeout(ready)
      if (error) reject(error)
      else resolve()
    }
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
      let reply: Reply | { ready?: boolean }
      try {
        reply = JSON.parse(line)
      } catch {
        return
      }
      if ('ready' in reply) {
        slot.notify?.()
        finish()
        return
      }
      if (!('id' in reply)) return
      const pending = slot.pending.get(reply.id)
      if (!pending) return
      slot.pending.delete(reply.id)
      slot.notify?.()
      clearTimeout(pending.timer)
      const elapsed = performance.now() - pending.started
      if (elapsed >= 200) {
        console.error(`[read] ${pending.method} ${elapsed.toFixed(0)}ms lane=${slot.lane} ` +
          `poolMs=${pending.poolMs.toFixed(0)} queueMs=${reply.queueMs} executionMs=${reply.executionMs} trace=${pending.trace ?? '-'}`)
      }
      if (reply.ok) pending.resolve(reply.result)
      else pending.reject(workerError(reply.error))
    })
    child.stderr.on('data', (chunk) => {
      slot.stderr = `${slot.stderr}${chunk}`.slice(-4000)
      process.stderr.write(chunk)
    })
    child.on('error', (error) => {
      markSlotExited(slot)
      failPending(slot, error)
      finish(error)
      scheduleRestart(slot)
    })
    child.on('exit', (code) => {
      const error = new Error(
        `Session read worker exited with code ${code}: ${slot.stderr.slice(-1000)}`
      )
      markSlotExited(slot)
      failPending(slot, error)
      finish(error)
      scheduleRestart(slot)
    })
    send(slot, { type: 'open', dbPath: slot.dbPath, userId: slot.userId, cacheSizeKb: slot.cacheSizeKb })
  })
}

function scheduleRestart(slot: Slot): void {
  if (slot.closing || slot.restarting) return
  slot.exited = true
  slot.restarting = new Promise((resolve) => setTimeout(resolve, 100))
    .then(() => attach(slot))
    .catch((error) => console.error('session-service: read worker restart failed', error))
    .finally(() => {
      slot.restarting = null
    })
}

function failPending(slot: Slot, error: unknown): void {
  for (const pending of slot.pending.values()) {
    clearTimeout(pending.timer)
    pending.reject(error)
  }
  slot.pending.clear()
  slot.notify?.()
}

/** Mark a worker unavailable before any asynchronous child-process event. */
function markSlotExited(slot: Slot): void {
  slot.exited = true
}

function readTimeoutMs(): number {
  const configured = Number(process.env.MICA_SESSION_READ_TIMEOUT_MS)
  return Number.isSafeInteger(configured) && configured > 0 ? configured : 20_000
}

function send(slot: Slot, value: unknown): void {
  if (slot.exited || slot.child.exitCode !== null || slot.child.stdin.destroyed || !slot.child.stdin.writable)
    throw new Error('Session read worker is unavailable')
  slot.child.stdin.write(`${JSON.stringify(value)}\n`)
}

async function terminate(slot: Slot): Promise<void> {
  slot.closing = true
  const child = slot.child
  if (!child || child.exitCode !== null) return
  await new Promise<void>((resolve) => {
    child.once('exit', () => resolve())
    child.stdin.end()
    const timer = setTimeout(() => child.kill('SIGKILL'), 2000)
    timer.unref?.()
  })
}

function workerError(value: Reply['error']): Error {
  if (value?.name === 'NotFoundError' && value.entity && value.entityId)
    return new NotFoundError(value.entity, value.entityId)
  const error = new Error(value?.message || 'Session read worker failed') as Error & {
    code?: string
    status?: number
  }
  error.name = value?.name || 'Error'
  if (value?.code) error.code = value.code
  if (value?.status !== undefined) error.status = value.status
  return error
}
