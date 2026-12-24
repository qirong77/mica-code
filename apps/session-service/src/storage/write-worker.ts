import { createInterface } from 'node:readline'
import { AccountObjects } from '../application/account-objects.js'
import { StorageRepositoryAdapter } from '../application/storage-adapter.js'
import { timings } from '../request-timing.js'
import { openUserDatabase } from './connection.js'
import { indexBatch } from './fts-schedule.js'
import { ObjectStore } from './object-store.js'

type Request = {
  id: number
  method: string
  args: unknown[]
  sentAt: number
  trace?: string
}

const root = process.env.DATA_ROOT
const userId = process.env.USER_ID
if (!root || !userId) {
  console.error('Session write worker requires DATA_ROOT and USER_ID')
  process.exit(1)
}

const database = await openUserDatabase(root, userId)
const files = new AccountObjects(database.sessions, new ObjectStore(root, userId))
const repository = new StorageRepositoryAdapter(database.sessions, files)
let closing = false
let outstanding = 0
let lastForeground = 0
let lastDrain = performance.now()
let lastDrainCost = 0
let walMaintenance: ReturnType<typeof setInterval> | undefined
let ftsMaintenance: ReturnType<typeof setInterval> | undefined
const walSoftLimitPages = Math.max(1, Math.floor(32 * 1024 * 1024 / database.pageSize))
// wal_checkpoint(TRUNCATE) normally waits up to busy_timeout (15s) for readers
// to move past the end of the WAL. Waiting that long on the only writer blocks
// every lease/checkpoint queued behind it: one long-lived read snapshot used to
// stall the whole service for seconds and could trip the write watchdog. Give
// the forced truncate a tiny budget instead, and back off while a reader still
// needs the WAL. Each retry costs one quick busy answer, and the WAL is
// reclaimed on the first tick after the reader lets go.
const TRUNCATE_WAIT_MS = 25
const TRUNCATE_BACKOFF_MIN_MS = 1_000
const TRUNCATE_BACKOFF_MAX_MS = 10_000
let truncateRetryAt = 0
let truncateBackoffMs = 0
let truncateBusyLogged = false

// WAL auto-checkpoint can repeatedly observe a concurrent reader and defer
// forever under a read-heavy workload. Retry passive checkpointing while the
// writer is otherwise idle; readers are never blocked and a successful pass
// lets journal_size_limit reclaim already-consumed WAL frames.
walMaintenance = setInterval(() => {
  if (closing) return
  try {
    const passiveAt = performance.now()
    const passive = database.checkpointWal()
    const passiveMs = performance.now() - passiveAt
    if (passiveMs >= 200) console.error(`[wal] passive ${passiveMs.toFixed(0)}ms pages=${passive.log} checkpointed=${passive.checkpointed}`)
    if (passive.log < walSoftLimitPages) return
    if (performance.now() < truncateRetryAt) return
    const started = performance.now()
    const forced = database.checkpointWal('TRUNCATE', { busyTimeoutMs: TRUNCATE_WAIT_MS })
    const elapsed = performance.now() - started
    if (forced.busy) {
      truncateBackoffMs = Math.min(TRUNCATE_BACKOFF_MAX_MS, Math.max(TRUNCATE_BACKOFF_MIN_MS, truncateBackoffMs * 2))
      truncateRetryAt = performance.now() + truncateBackoffMs
      if (!truncateBusyLogged) {
        truncateBusyLogged = true
        console.error(
          `session-service: WAL truncate deferred at ${forced.log} pages (a reader still needs the WAL); next try in ${truncateBackoffMs}ms`,
        )
      }
      return
    }
    truncateBusyLogged = false
    truncateBackoffMs = 0
    truncateRetryAt = 0
    if (elapsed >= 200) {
      console.error(`session-service: WAL truncate took ${elapsed.toFixed(0)}ms`)
    }
  } catch (error) {
    console.error(
      `session-service: WAL maintenance failed: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}, 500)
walMaintenance.unref()

// Trigram FTS updates are applied here, between client requests, instead of
// inside the checkpoint transaction. The batch is bounded by jobs and text so
// an arriving checkpoint waits at most one small batch rather than the whole
// tool result that caused it.
ftsMaintenance = setInterval(() => {
  if (closing) return
  const started = performance.now()
  const limits = indexBatch(outstanding, started - lastForeground, started - lastDrain, lastDrainCost)
  if (!limits) return
  try {
    const result = database.drainSearchIndex(limits)
    const elapsed = performance.now() - started
    if (result.applied > 0 && elapsed >= 200)
      console.error(`[fts] applied ${result.applied} (${result.bytes}B) ${elapsed.toFixed(0)}ms more=${result.hasMore}`)
  } catch (error) {
    console.error(
      `session-service: FTS maintenance failed: ${error instanceof Error ? error.message : String(error)}`,
    )
  } finally {
    lastDrain = performance.now()
    lastDrainCost = lastDrain - started
  }
}, 150)
ftsMaintenance.unref()

function shutdown(): void {
  if (closing) return
  closing = true
  if (walMaintenance) clearInterval(walMaintenance)
  if (ftsMaintenance) clearInterval(ftsMaintenance)
  try {
    database.close()
  } finally {
    process.exit(0)
  }
}

process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)

function reply(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`)
}

async function handle(request: Request): Promise<unknown> {
  const [first, second] = request.args
  switch (request.method) {
    case 'createSession':
      return repository.createSession(first as Record<string, unknown>)
    case 'acquireLease':
      return repository.acquireLease(first as never)
    case 'appendTurn':
      return repository.appendTurn(first as never)
    case 'append':
      return repository.append(first as never)
    case 'recordUsage':
      return repository.recordUsage(first as never)
    case 'compact':
      return repository.compact(first as never)
    case 'checkpoint':
      return repository.checkpoint(first as never, second as 'detail' | 'revision' | undefined)
    case 'forkSession':
      return repository.forkSession(String(first), second as Record<string, unknown>)
    case 'patchSession':
      return repository.patchSession(String(first), second as Record<string, unknown>)
    case 'deleteSession':
      return repository.deleteSession(String(first), second as Record<string, unknown>)
    case 'recordAccountUsage':
      return repository.recordAccountUsage(first as Record<string, unknown>)
    case 'pluginData.get':
      return database.pluginData.get(String(first), String(second), request.args[2] as never)
    case 'pluginData.put':
      return database.pluginData.put(
        String(first),
        String(second),
        request.args[2] as never,
        request.args[3],
        Number(request.args[4]),
      )
    case 'settings.get':
      return database.settings.getSetting(String(first))
    case 'settings.put':
      return database.settings.putSetting(
        String(first),
        second,
        request.args[2] == null ? undefined : Number(request.args[2]),
      )
    case 'machines.register':
      return database.machines.register(first as never, String(second))
    case 'machines.list':
      return database.machines.list()
    case 'threads.list':
      return database.threads.listThreads()
    case 'threads.get':
      return database.threads.getThread(String(first))
    case 'threads.put':
      return database.threads.putThread(
        String(first),
        second as never,
        request.args[2] == null ? undefined : Number(request.args[2]),
      )
    case 'threads.delete':
      return database.threads.deleteThread(
        String(first),
        request.args[1] == null ? undefined : Number(request.args[1]),
      )
    case 'object.forgetRetired':
      database.sessions.forgetRetired(String(first))
      return { forgotten: true }
    case 'maintain':
      await files.maintain()
      return { maintained: true }
    case 'reconcileStaleTurns':
      return { reconciled: database.reconcileStaleTurns() }
    case 'close':
      closing = true
      if (walMaintenance) clearInterval(walMaintenance)
      if (ftsMaintenance) clearInterval(ftsMaintenance)
      await files.exclusive(async () => database.close())
      return { closed: true }
    default:
      throw new Error(`Unknown Session write worker method: ${request.method}`)
  }
}

function writeError(id: number, error: unknown): void {
  const value = error as Error & {
    status?: number
    code?: string
    details?: unknown
    entity?: string
    id?: string
    expected?: number
    actual?: number
    expectedRevision?: number
    actualRevision?: number
  }
  reply({
    id,
    ok: false,
    error: {
      name: value?.name || 'Error',
      message: value instanceof Error ? value.message : String(error),
      status: value?.status,
      code: value?.code,
      details: value?.details,
      // NotFoundError 的 entity/id 要过这条进程边界：丢了的话 HTTP 层就只剩
      // 一句笼统的 404，客户端分不清缺的是会话还是消息（与读 worker 同一口径）。
      entity: value?.entity,
      entityId: value?.id,
      expected: value?.expected,
      actual: value?.actual,
      expectedRevision: value?.expectedRevision,
      actualRevision: value?.actualRevision,
    },
  })
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
let chain = Promise.resolve()
lines.on('line', (line) => {
  outstanding++
  chain = chain
    .then(async () => {
      const request = JSON.parse(line) as Request
      const startedAt = performance.now()
      const queuedMs = Math.max(0, Date.now() - request.sentAt)
      try {
        const result = await timings.run({ trace: request.trace ?? '-' }, () => handle(request))
        reply({ id: request.id, ok: true, result })
        if (request.method === 'close') {
          closing = true
          if (walMaintenance) clearInterval(walMaintenance)
          if (ftsMaintenance) clearInterval(ftsMaintenance)
          setTimeout(() => process.exit(0), 0)
        }
      } catch (error) {
        writeError(request.id, error)
      } finally {
        lastForeground = performance.now()
        const elapsed = lastForeground - startedAt
        if (elapsed + queuedMs >= 200)
          console.error(`[write] ${request.method} ${elapsed.toFixed(0)}ms queueMs=${queuedMs} trace=${request.trace ?? '-'}`)
      }
    })
    .catch((error) => {
      console.error(error instanceof Error ? error.message : String(error))
      process.exitCode = 1
    })
    .finally(() => { outstanding-- })
    // 请求之间让出一次事件循环：stdin 里排着的一串写请求原本靠微任务链一口气跑完，
    // 期间 WAL 维护 / FTS 维护的定时器一次都轮不到（autocheckpoint 已关，折回只能
    // 靠这里的定时器），WAL 就会在这些突发里越长越大。每次请求后过一轮 macrotask，
    // 让定时器按 500ms/150ms 的节奏插进请求之间做小步折回。
    .then(() => new Promise<void>((resolve) => setImmediate(resolve)))
})
lines.on('close', () => {
  void chain.finally(() => {
    if (!closing) database.close()
  })
})

reply({ ready: true })
