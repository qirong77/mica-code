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
let walMaintenance: ReturnType<typeof setInterval> | undefined
let ftsMaintenance: ReturnType<typeof setInterval> | undefined
const walSoftLimitPages = Math.max(1, Math.floor(32 * 1024 * 1024 / database.pageSize))

// WAL auto-checkpoint can repeatedly observe a concurrent reader and defer
// forever under a read-heavy workload. Retry passive checkpointing while the
// writer is otherwise idle; readers are never blocked and a successful pass
// lets journal_size_limit reclaim already-consumed WAL frames.
walMaintenance = setInterval(() => {
  if (closing) return
  try {
    const passive = database.checkpointWal()
    if (passive.log >= walSoftLimitPages) {
      const started = performance.now()
      const forced = database.checkpointWal('TRUNCATE')
      const elapsed = performance.now() - started
      if (forced.busy) {
        console.error(
          `session-service: WAL truncate remained busy at ${forced.log} pages after ${elapsed.toFixed(0)}ms`,
        )
      } else if (elapsed >= 200) {
        console.error(`session-service: WAL truncate took ${elapsed.toFixed(0)}ms`)
      }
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
  const limits = indexBatch(outstanding, started - lastForeground, started - lastDrain)
  if (!limits) return
  lastDrain = started
  try {
    const result = database.drainSearchIndex(limits)
    const elapsed = performance.now() - started
    if (result.applied > 0 && elapsed >= 200)
      console.error(`[fts] applied ${result.applied} (${result.bytes}B) ${elapsed.toFixed(0)}ms`)
  } catch (error) {
    console.error(
      `session-service: FTS maintenance failed: ${error instanceof Error ? error.message : String(error)}`,
    )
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
})
lines.on('close', () => {
  void chain.finally(() => {
    if (!closing) database.close()
  })
})

reply({ ready: true })
