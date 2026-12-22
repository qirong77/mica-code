import type { SessionRepository, SessionListQuery } from './ports.js'
import {
  projectHistoryMetadata,
  projectDirectorySession,
  projectSessionDetail,
  projectSessionSummary,
  projectSessionUsage,
  syncSessionList,
} from './storage-adapter.js'
import type { SessionReadRepository } from './read-repository.js'
import type { SessionWriteWorker } from '../storage/write-worker-pool.js'

type HistoryValue = Awaited<ReturnType<NonNullable<SessionRepository['sessionHistory']>>>
type SyncListValue = Awaited<ReturnType<typeof syncSessionList>>
type SessionDetailValue = ReturnType<typeof projectSessionDetail>
const HISTORY_CACHE_ENTRIES = 4
const HISTORY_CACHE_BYTES = 64 * 1024 * 1024
/**
 * 全量 sync 列表（没有 since）在两次写入之间是同一份快照：多个客户端同时启动时，
 * 后到的直接复用前一个的结果，不必让第二个读 worker 再扫一遍 3000 行 / 1.2MB。
 * 只缓存 1s：`runningIds` 来自按当前时刻过滤的租约，过期变化不能滞后太久。
 */
const SYNC_FULL_CACHE_TTL_MS = 1_000
/** stats 新鲜期：此前 10s 内同 range 直接复用。 */
const STATS_FRESH_MS = 10_000
/**
 * stats 的 stale-while-revalidate 上限：写入会让 stats 立刻变「旧」，但它是 5MB 的
 * 大投影、一次要占住读 worker 0.7–1.2s。旧值在 5 分钟内先回给调用方，后台再刷新。
 */
const STATS_STALE_MS = 5 * 60_000

function estimatedBytes(value: unknown, limit = HISTORY_CACHE_BYTES): number {
  let total = 0
  const pending: unknown[] = [value]
  while (pending.length > 0) {
    const current = pending.pop()
    if (typeof current === 'string') total += current.length * 2
    else if (Array.isArray(current)) pending.push(...current)
    else if (current && typeof current === 'object')
      pending.push(...Object.values(current as Record<string, unknown>))
    if (total > limit) return total
  }
  return total
}

/**
 * Main-process repository facade. Reads use the read-worker pool; every write
 * goes to the single writer process, so the HTTP event loop never opens a
 * writable SQLite connection.
 */
export class SessionRepositoryRouter implements SessionRepository {
  private readonly statsCache = new Map<string, { at: number; generation: number; value: unknown }>()
  private readonly statsInflight = new Map<string, Promise<unknown>>()
  private readonly listInflight = new Map<
    string,
    Promise<Awaited<ReturnType<SessionRepository['listSessions']>>>
  >()
  private readonly syncInflight = new Map<string, Promise<SyncListValue>>()
  private syncFullCache:
    | { generation: number; at: number; value: SyncListValue }
    | undefined
  private readonly detailInflight = new Map<string, { generation: number; promise: Promise<SessionDetailValue> }>()
  private readonly searchInflight = new Map<string, Promise<unknown>>()
  private readonly historyCache = new Map<
    string,
    { revision: number; bytes: number; value: HistoryValue }
  >()
  private readonly historyInflight = new Map<
    string,
    Promise<HistoryValue>
  >()
  private readGeneration = 0
  private historyCacheBytes = 0

  constructor(
    private readonly reads: SessionReadRepository,
    private readonly writer: SessionWriteWorker,
  ) {}

  private changed(): void {
    this.readGeneration++
    // stats 不清缓存：下一次读取先拿到旧值再后台刷新（见 statsOverview）。在飞的
    // stats 请求也不取消 —— 它带着发起时的 generation 落库，下一次读取会看到它已过期。
    this.listInflight.clear()
    this.syncInflight.clear()
    this.syncFullCache = undefined
    this.detailInflight.clear()
    this.searchInflight.clear()
    this.reads.invalidateReadCaches?.()
  }

  private async mutate<T>(method: string, ...args: unknown[]): Promise<T> {
    const value = await this.writer.request(method, ...args)
    this.changed()
    return value as T
  }

  async createSession(input: Record<string, unknown>) {
    return this.mutate<Awaited<ReturnType<SessionRepository['createSession']>>>('createSession', input)
  }

  async listSessions({ cursor, limit = 100, sync, since }: SessionListQuery) {
    if (sync && !cursor && limit === 5000) return this.syncList(since)
    const offset = Number(cursor ?? 0)
    const key = `${offset}:${limit}`
    const existing = this.listInflight.get(key)
    if (existing) return existing
    const request = this.listSessionsUncached(offset, limit).finally(() => {
      if (this.listInflight.get(key) === request) this.listInflight.delete(key)
    })
    if (this.listInflight.size >= 8) {
      const oldest = this.listInflight.keys().next()
      if (!oldest.done) this.listInflight.delete(oldest.value)
    }
    this.listInflight.set(key, request)
    return request
  }

  /**
   * 全量/增量列表同步。全量快照很贵（读完全部会话、1.2MB 响应），同一个没有写入的
   * 世代里重复请求直接复用；并发到达的同键请求（多个客户端一起启动）只发一次读。
   */
  private syncList(since?: string): Promise<SyncListValue> {
    const full = since === undefined || since === ''
    if (full && this.syncFullCache && this.syncFullCache.generation === this.readGeneration) {
      const age = Date.now() - this.syncFullCache.at
      if (age < SYNC_FULL_CACHE_TTL_MS) return Promise.resolve(this.syncFullCache.value)
    }
    const key = full ? '\u0000full' : since!
    const existing = this.syncInflight.get(key)
    if (existing) return existing
    const generation = this.readGeneration
    const request = syncSessionList(this.reads, since)
      .then((value) => {
        if (full && generation === this.readGeneration) {
          this.syncFullCache = { generation, at: Date.now(), value }
        }
        return value
      })
      .finally(() => {
        if (this.syncInflight.get(key) === request) this.syncInflight.delete(key)
      })
    this.syncInflight.set(key, request)
    return request
  }

  private async listSessionsUncached(offset: number, limit: number) {
    const [liveSessions, listed] = await Promise.all([
      this.reads.liveLeaseSessions(),
      this.reads.listSessions({ offset, limit }),
    ])
    const live = new Set(liveSessions.map((session) => session.id))
    const awaiting = new Set(liveSessions.filter((session) => session.awaiting === true).map((session) => session.id))
    const sessions = listed.map((session) => projectDirectorySession(session, live, awaiting))
    return { sessions, nextCursor: sessions.length === limit ? String(offset + limit) : null }
  }

  async statsOverview(range?: { from?: string; to?: string }) {
    const key = JSON.stringify([range?.from ?? '', range?.to ?? ''])
    const cached = this.statsCache.get(key)
    const now = Date.now()
    if (cached) {
      if (cached.generation === this.readGeneration && now - cached.at < STATS_FRESH_MS) return cached.value
      if (now - cached.at < STATS_STALE_MS) {
        // 过期（或写入之后变旧）的 stats：旧值先回给调用方，后台刷新一份新的。
        // 读 worker 只在真的需要新值时被打扰一次，不会被每次轮询占住。
        void this.fetchStats(key, range).catch(() => undefined)
        return cached.value
      }
    }
    return this.fetchStats(key, range)
  }

  private fetchStats(key: string, range?: { from?: string; to?: string }): Promise<unknown> {
    const existing = this.statsInflight.get(key)
    if (existing) return existing
    const generation = this.readGeneration
    const request = this.reads.accountStats(range).then((value) => {
      // 无论请求期间有没有新写入都存下来：generation 对不上时它只是「旧值」，下一次
      // 读取会立刻拿到它并在后台补一份新的，而不是让调用方干等。
      this.statsCache.delete(key)
      this.statsCache.set(key, { at: Date.now(), generation, value })
      while (this.statsCache.size > 12) this.statsCache.delete(this.statsCache.keys().next().value!)
      return value
    }).finally(() => {
      if (this.statsInflight.get(key) === request) this.statsInflight.delete(key)
    })
    this.statsInflight.set(key, request)
    return request
  }

  async sessionMeta(id: string, includeTurnTimings = false, includeSystemPrompt = false) {
    return this.reads.getSessionMeta(id, includeTurnTimings, includeSystemPrompt)
  }
  async getCheckpointReceipt(id: string, idempotencyKey: string) {
    if (!this.reads.getCheckpointReceipt) throw new Error('Checkpoint receipts are unavailable')
    return this.reads.getCheckpointReceipt(id, idempotencyKey)
  }
  async getSessionDiagnostics(id: string) {
    if (!this.reads.getSessionDiagnostics) throw new Error('Session diagnostics are unavailable')
    return this.reads.getSessionDiagnostics(id)
  }

  async sessionHistory(id: string, revisionHint?: number) {
    const revision = Number.isSafeInteger(revisionHint) && revisionHint! >= 0
      ? revisionHint!
      : Number((await this.reads.getSessionMeta(id)).revision)
    const cached = this.historyCache.get(id)
    if (cached?.revision === revision) {
      this.historyCache.delete(id)
      this.historyCache.set(id, cached)
      return cached.value
    }
    const key = `${id}:${revision}`
    const existing = this.historyInflight.get(key)
    if (existing) return existing
    const request = this.reads.getSessionHistoryContents(id).then((contents) => {
      const record = projectSessionSummary(contents.session)
      const value = {
        ...record,
        session: record,
        metadata: projectHistoryMetadata(contents.session.metadata),
        messages: contents.messages,
        plugins: contents.plugins,
      }
      const bytes = Math.max(1, estimatedBytes(value))
      if (bytes <= HISTORY_CACHE_BYTES) {
        const previous = this.historyCache.get(id)
        if (previous) this.historyCacheBytes -= previous.bytes
        this.historyCache.delete(id)
        this.historyCache.set(id, { revision: record.revision, bytes, value })
        this.historyCacheBytes += bytes
        while (
          this.historyCache.size > HISTORY_CACHE_ENTRIES ||
          this.historyCacheBytes > HISTORY_CACHE_BYTES
        ) {
          const oldest = this.historyCache.keys().next().value
          if (oldest === undefined) break
          const removed = this.historyCache.get(oldest)
          this.historyCache.delete(oldest)
          if (removed) this.historyCacheBytes -= removed.bytes
        }
      }
      return value
    }).finally(() => {
      if (this.historyInflight.get(key) === request) this.historyInflight.delete(key)
    })
    this.historyInflight.set(key, request)
    return request
  }

  async getSession(id: string) {
    const existing = this.detailInflight.get(id)
    if (existing && existing.generation === this.readGeneration) return existing.promise
    const generation = this.readGeneration
    const promise = this.reads.getSessionContents(id).then(projectSessionDetail).finally(() => {
      if (this.detailInflight.get(id)?.promise === promise) this.detailInflight.delete(id)
    })
    this.detailInflight.set(id, { generation, promise })
    return promise
  }
  async sessionUsage(id: string) {
    return projectSessionUsage(await this.reads.getSessionUsageContents(id))
  }

  async searchSessions({ q, limit }: { q?: string; limit?: number }) {
    const query = typeof q === 'string' ? q.trim() : ''
    if (!query) return { results: [], truncated: false, partial: false }
    const max = Math.max(1, Math.min(200, Math.floor(limit ?? 50)))
    const key = `${max}\u0000${query}`
    const existing = this.searchInflight.get(key)
    if (existing) return existing
    const request = this.searchSessionsUncached(query, max).finally(() => {
      if (this.searchInflight.get(key) === request) this.searchInflight.delete(key)
    })
    if (this.searchInflight.size >= 8) {
      const oldest = this.searchInflight.keys().next()
      if (!oldest.done) this.searchInflight.delete(oldest.value)
    }
    this.searchInflight.set(key, request)
    return request
  }

  /** Read only the live lease index; the sidebar uses this while a turn is active. */
  async liveSessions() {
    const sessions = await this.reads.liveLeaseSessions()
    return { sessionIds: sessions.map((session) => session.id), sessions }
  }

  private async searchSessionsUncached(query: string, max: number) {
    const { hits, truncated, partial } = await this.reads.searchContents(query, max * 5 + 1)
    const seen = new Set<string>()
    const results: { id: string; title: string | null; updatedAt: number; snippet: string }[] = []
    for (const hit of hits) {
      if (seen.has(hit.sessionId)) continue
      seen.add(hit.sessionId)
      const at = hit.text.toLowerCase().indexOf(query.toLowerCase())
      const from = Math.max(0, at - 600)
      results.push({
        id: hit.sessionId,
        title: hit.title,
        updatedAt: hit.updatedAt,
        snippet: hit.text.slice(from, Math.min(hit.text.length, (at < 0 ? 0 : at) + 600)),
      })
      if (results.length >= max) break
    }
    return { results, truncated: truncated || hits.length > results.length, partial }
  }

  async acquireLease(input: Record<string, unknown>) {
    return this.mutate('acquireLease', input)
  }

  async appendTurn(input: Record<string, unknown>) {
    return this.mutate('appendTurn', input)
  }

  async append(input: Record<string, unknown>) {
    return this.mutate('append', input)
  }

  async recordUsage(input: Record<string, unknown>) {
    return this.mutate('recordUsage', input)
  }

  async compact(input: Record<string, unknown>) {
    return this.mutate('compact', input)
  }

  async checkpoint(input: Record<string, unknown>, ack?: 'revision') {
    return this.mutate('checkpoint', input, ack ?? null)
  }

  async forkSession(id: string, body: Record<string, unknown>) {
    return this.mutate('forkSession', id, body)
  }

  async patchSession(id: string, body: Record<string, unknown>) {
    return this.mutate('patchSession', id, body)
  }

  async deleteSession(id: string, body: Record<string, unknown>) {
    return this.mutate('deleteSession', id, body)
  }

  async recordAccountUsage(body: Record<string, unknown>) {
    return this.mutate('recordAccountUsage', body)
  }

  async listAccountUsage({
    cursor,
    ...input
  }: {
    cursor?: string
    limit?: number
    sessionId?: string | null
    source?: 'session' | 'plugin' | 'helper' | 'delegation'
  }) {
    return this.reads.listAccountUsage({ ...input, after: Number(cursor ?? 0) })
  }

  async listChanges(input: { cursor?: string; limit?: number } = {}) {
    const { cursor, limit = 100 } = input
    const changes = await this.reads.listChanges({ after: Number(cursor ?? 0), limit })
    return { changes, nextCursor: String(changes.at(-1)?.cursor ?? cursor ?? 0) }
  }
}
