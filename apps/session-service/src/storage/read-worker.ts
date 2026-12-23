import { Database } from 'bun:sqlite'
import { createInterface } from 'node:readline'
import { SqliteRepository } from './repository.js'
import { SqlitePluginDataRepository } from './plugin-data.js'
import { SqliteSettingsRepository } from './settings.js'
import { SqliteMachineRepository } from './machines.js'
import { SqliteThreadsRepository } from './threads.js'

type WorkerInput =
  | { type: 'open'; dbPath: string; userId: string; cacheSizeKb?: number }
  | { type: 'invalidate' }
  | {
      type: 'request'
      id: number
      sentAt: number
      method:
        | 'listSessions'
        | 'syncSessionList'
        | 'liveLeaseSessions'
        | 'accountStats'
        | 'getSessionMeta'
        | 'getCheckpointReceipt'
        | 'getSessionDiagnostics'
        | 'getSessionContents'
        | 'getSessionUsageContents'
        | 'getSessionHistoryContents'
        | 'searchContents'
        | 'listAccountUsage'
        | 'listChanges'
        | 'objectState'
        | 'settings.get'
        | 'machines.list'
        | 'pluginData.get'
        | 'threads.list'
        | 'threads.get'
      args: unknown[]
    }

let db: Database | undefined
let repo: SqliteRepository | undefined
let pluginData: SqlitePluginDataRepository | undefined
let settings: SqliteSettingsRepository | undefined
let machines: SqliteMachineRepository | undefined
let threads: SqliteThreadsRepository | undefined

async function handle(input: WorkerInput): Promise<void> {
  if (input.type === 'open') {
    db = new Database(input.dbPath, { readonly: true, strict: true })
    // 通用读进程 32MB 页缓存，能把热的会话/FTS 页留在进程里，不必每次 search/list
    // 都回几 GB 的库文件里重读；轻量读专用进程只需要小缓存（见 read-worker-pool）。
    const cacheSizeKb =
      typeof input.cacheSizeKb === 'number' && Number.isSafeInteger(input.cacheSizeKb) && input.cacheSizeKb > 0
        ? input.cacheSizeKb
        : 32_768
    db.exec(`PRAGMA busy_timeout=5000; PRAGMA query_only=ON; PRAGMA cache_size=-${cacheSizeKb};`)
    repo = new SqliteRepository(db, input.userId)
    pluginData = new SqlitePluginDataRepository(db, input.userId)
    settings = new SqliteSettingsRepository(db, input.userId)
    machines = new SqliteMachineRepository(db)
    threads = new SqliteThreadsRepository(db, input.userId)
    write({ ready: true })
    return
  }
  if (!repo) throw new Error('Session read worker received a request before open')
  if (input.type === 'invalidate') {
    repo.invalidateReadCaches()
    return
  }
  const queueMs = Math.max(0, Date.now() - input.sentAt)
  const started = performance.now()
  try {
    const result = await read(input.method, input.args)
    write({ id: input.id, ok: true, result, queueMs, executionMs: Math.round(performance.now() - started) })
  } catch (error) {
    const value = error as Error & { code?: string; entity?: string; id?: string; status?: number }
    write({
      id: input.id,
      ok: false,
      queueMs,
      executionMs: Math.round(performance.now() - started),
      error: {
        name: value?.name || 'Error',
        message: value instanceof Error ? value.message : String(value),
        code: value?.code,
        entity: value?.entity,
        entityId: value?.id,
        status: value?.status
      }
    })
  }
}

async function read(
  method: Exclude<WorkerInput, { type: 'open' } | { type: 'invalidate' }>['method'],
  args: unknown[]
) {
  if (!repo) throw new Error('Session read worker is not open')
  switch (method) {
    case 'listSessions':
      return repo.listSessions(args[0] as { limit?: number; offset?: number })
    case 'syncSessionList':
      return repo.syncSessionList(typeof args[0] === 'string' ? args[0] : undefined)
    case 'liveLeaseSessions':
      return repo.liveLeaseSessions(typeof args[0] === 'number' ? args[0] : undefined)
    case 'accountStats':
      return repo.accountStats(args[0] as Parameters<SqliteRepository['accountStats']>[0])
    case 'getSessionMeta':
      return repo.getSessionMeta(String(args[0]), args[1] === true, args[2] === true)
    case 'getCheckpointReceipt':
      return repo.getCheckpointReceipt(String(args[0]), String(args[1]))
    case 'getSessionDiagnostics':
      return repo.getSessionDiagnostics(String(args[0]))
    case 'getSessionContents':
      return repo.getSessionContents(String(args[0]))
    case 'getSessionUsageContents':
      return repo.getSessionUsageContents(String(args[0]))
    case 'getSessionHistoryContents':
      return repo.getSessionHistoryContents(String(args[0]))
    case 'searchContents':
      return repo.searchContents(String(args[0]), Number(args[1]))
    case 'listAccountUsage':
      return repo.listAccountUsage(args[0] as Parameters<SqliteRepository['listAccountUsage']>[0])
    case 'listChanges':
      return repo.listChanges(args[0] as Parameters<SqliteRepository['listChanges']>[0])
    case 'objectState':
      return repo.objectState(String(args[0]))
    case 'settings.get':
      if (!settings) throw new Error('Session read worker has no settings repository')
      return settings.getSetting(String(args[0]))
    case 'machines.list':
      if (!machines) throw new Error('Session read worker has no machine repository')
      return machines.list()
    case 'pluginData.get':
      if (!pluginData) throw new Error('Session read worker has no plugin-data repository')
      return pluginData.get(String(args[0]), String(args[1]), args[2] as 'state' | 'overrides')
    case 'threads.list':
      if (!threads) throw new Error('Session read worker has no threads repository')
      return threads.listThreads()
    case 'threads.get':
      if (!threads) throw new Error('Session read worker has no threads repository')
      return threads.getThread(String(args[0]))
  }
}

function write(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`)
}

if (import.meta.main) {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  let chain = Promise.resolve()
  lines.on('line', (line) => {
    chain = chain
      .then(() => handle(JSON.parse(line) as WorkerInput))
      .catch((error) => {
        console.error(error instanceof Error ? error.message : String(error))
        process.exitCode = 1
      })
  })
  lines.on('close', () => {
    void chain.finally(() => db?.close())
  })
}
