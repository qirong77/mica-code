import { app, ipcMain } from 'electron'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { isChatSessionRunning } from './chat'
import { createGroup, deleteGroup, emptyProjects, moveGroup, renameGroup } from './session-projects'
import { createSessionProjectsStore } from './session-projects-store.js'
import { PROJECTS_SYNC_KEY } from './session-projects-sync.js'
import { createCloudProjectsSync } from './cloud-projects-sync.js'
import {
  filterOwnedSubagentRecords,
  filterOwnedUsage,
  projectSubagentRecords,
  projectUsage,
  normalizeUsageEvent,
  parseSessionText,
  summarizeStatsSession
} from './stats-core'
import { extractSnippet, tokenizeSearchQuery } from '@packages/mica-web-shared/session-search.js'
import { isInterruptedSession } from './session-lease'
import { isValidSessionId } from './session-delete'
import { SessionStore, acquireSessionTurnLease, isProcessAlive, readLocalTurnLease } from '@packages/mica-session/sessionStore.js'
import { resolveMicaHome } from '@packages/mica-config/brand.js'
import { createLocalStatsSource } from './stats-local.js'
import { listSessionAnnotations, setSessionAnnotation } from './session-annotations'
import { createSessionMover } from './session-move'
import { createSessionListVersions } from './session-list-versions.js'
import { rejectForeignSession } from './session-origin'
import { createMachineRegistry, MACHINES_SYNC_KEY } from './machine-registry'
import { createSessionSyncState } from './session-sync-state.js'
import { getUiStateKey, patchUiState } from './ui-state.js'
import { cloudSessionClient, cloudSessionsEnabled, readCloudSnapshot } from './chat-session-read.js'
import { readCloudPages } from './cloud-session-client.js'
import { MAIN_USAGE_SOURCE } from '@packages/mica-web-shared/usage-source.js'

function getLocalStore() { return new SessionStore() }
const localStats = createLocalStatsSource(getLocalStore)

function hasLiveTurnLease(id) {
  return isProcessAlive(readLocalTurnLease(id)?.pid)
}

let broadcastStats = () => {}
const machineRegistry = createMachineRegistry({ directory: resolveMicaHome })
const sessionSync = createSessionSyncState({
  readHues: () => getUiStateKey('sessionSourceHues'),
  saveHues: (sessionSourceHues) => patchUiState({ sessionSourceHues }),
  onProgress: (progress) => broadcastStats('stats:changed', { reason: 'session-sync', progress }),
  onMetadataChanged: () => {
    // 机器清单也走这条：别的电脑改了名字或多出旧身份时，侧栏的提示要跟着换。
    broadcastStats('session-projects:changed', {})
    broadcastStats('stats:changed', { reason: 'metadata' })
  },
  onChanged() {
    if (!cloudSessionsEnabled()) notifySessionListChanged()
  }
})

export function bindSessionList() {
  const binding = sessionSync.bind()
  return {
    ...binding,
    api: { ...binding.api, documents: new Map([...projectStore.documents, [MACHINES_SYNC_KEY, machineRegistry.document]]) }
  }
}

/** 由 server 注入：索引在后台构建 / 有会话变化时通知页面重读（页面不需要轮询等它）。 */
export function setStatsBroadcaster(fn) {
  broadcastStats = typeof fn === 'function' ? fn : () => {}
}

/**
 * 侧栏列表需要立刻重读时用它。
 *
 * 「某个会话正在等你选」这类标记既不进统计索引、也不改用量，只有会话文件变了一次；
 * 光靠 10 秒轮询会让提醒最多晚十秒才亮。真正的重读仍走 `stats:list-sessions`，
 * 这里只是提前叫醒页面。
 */
export function notifySessionListChanged() {
  broadcastStats('stats:changed', { reason: 'sessions' })
}

let metaInterrupted = { rows: null, key: '', value: null }
const sessionListVersions = createSessionListVersions()
const cloudListVersions = createSessionListVersions()
let cloudList = { signature: '', rows: [] }

/** 置顶会话存储：userData/session-pins.json，{ [sessionId]: pinnedAtMs } */
function pinsFile() {
  return join(app.getPath('userData'), 'session-pins.json')
}

function readPins() {
  try {
    const raw = JSON.parse(readFileSync(pinsFile(), 'utf8'))
    const pins = {}
    for (const [key, value] of Object.entries(raw || {}))
      if (typeof value === 'number' && Number.isFinite(value)) pins[key] = value
    return pins
  } catch {
    return {}
  }
}

function setPin(sessionId, pinned) {
  if (typeof sessionId !== 'string' || !sessionId) return readPins()
  const next = readPins()
  if (!!next[sessionId] === pinned) return next
  if (pinned) next[sessionId] = Date.now()
  else delete next[sessionId]
  writeJson(pinsFile(), next)
  notifySidebarLayoutChanged()
  return next
}

function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

function notifySidebarLayoutChanged() {
  broadcastStats('session-projects:changed', {})
}

// 项目分组改完之后：先通知页面，再把整份文档推给会话服务（云端模式下才有实例）。
const cloudProjectsRef = { current: null }
const projectStore = createSessionProjectsStore({
  directory: () => app.getPath('userData'),
  changed: () => {
    notifySidebarLayoutChanged()
    cloudProjectsRef.current?.schedule()
  }
})
if (cloudSessionsEnabled()) {
  cloudProjectsRef.current = createCloudProjectsSync({
    document: projectStore.documents.get(PROJECTS_SYNC_KEY),
    notify: notifySidebarLayoutChanged
  })
  cloudProjectsRef.current.start()
}

const moveSession = createSessionMover({
  async readParent(sessionId) {
    if (!cloudSessionsEnabled()) {
      if (!isValidSessionId(sessionId)) throw new Error('Invalid session id')
      return getLocalStore().metadata(sessionId)?.parentSessionId ?? null
    }
    if (typeof sessionId !== 'string' || !sessionId.trim()) throw new Error('Invalid session id')
    try {
      const detail = await cloudSessionClient().detail(sessionId)
      return (detail.session ?? detail).parentSessionId ?? null
    } catch (error) {
      if (error?.status === 404) return null // Draft not yet persisted.
      throw error
    }
  },
  readProjects: projectStore.list, updateProjects: projectStore.update, setPin
})

function setSessionParent({ sessionId, parentId = null, parentSessionId = parentId } = {}) {
  if (!isValidSessionId(sessionId)) throw new Error('Invalid session id')
  const next = parentSessionId == null ? null : typeof parentSessionId === 'string' ? parentSessionId.trim() || null : parentSessionId
  if (next !== null && !isValidSessionId(next)) throw new Error('Invalid parent session id')
  if (next === sessionId) throw new Error('Cannot nest a session into itself')

  const lease = acquireSessionTurnLease(sessionId)
  if (!lease) throw new Error('会话正在运行，请在本轮结束后调整会话层级')
  try {
    const store = getLocalStore()
    const seen = new Set([sessionId])
    for (let id = next; id; ) {
      if (seen.has(id)) throw new Error('Cannot nest a session into its own descendant')
      seen.add(id)
      const parent = store.metadata(id)
      if (!parent && id === next) throw new Error('Parent session not found')
      id = parent?.parentSessionId
    }
    refuseForeignSession(sessionId)
    const session = store.load(sessionId)
    if (!session) throw new Error('Session not found')
    if ((session.parentSessionId ?? null) !== next) {
      store.save({ ...session, parentSessionId: next ?? undefined, revision: (session.revision ?? 0) + 1 })
    }
    return { parentSessionId: next }
  } finally { lease.release() }
}

/**
 * 快照里的 displayUsage（compact 之后写入的「展示用上下文占用」）。
 * 与 packages/mica-session 的 normalizeDisplayUsage 同口径：缺 totalTokens 或
 * compactedAt 时当作没有，避免用半个记录去判定 lastUsage 是否已作废。
 */
function normalizeDisplayUsage(value) {
  if (!value || typeof value !== 'object') return null
  const totalTokens = Number(value.totalTokens)
  if (!Number.isFinite(totalTokens) || totalTokens <= 0) return null
  if (typeof value.compactedAt !== 'string' || !value.compactedAt.trim()) return null
  return { totalTokens, compactedAt: value.compactedAt }
}

/**
 * 同步来的只读副本（`originMachineId` 指向另一台电脑）不能在本机会话动作里被改写或删除：
 * 同步会把本机这次改动原样推回原机器。`stats:*` 里只有真正写会话文件的那几个要过这一关
 * ——pin / 标签 / 分组 / 排序不改会话正文，不禁。
 *
 * 抛错而不是回 `{ok:false}`：删除这条通路把「有返回」当成功（页面据此关页签、刷新列表），
 * 拒绝必须是异常，页面才会把原因提示出来。
 */
function refuseForeignSession(sessionId) {
  const foreign = rejectForeignSession(sessionId)
  if (!foreign) return
  const error = new Error(foreign.error)
  error.code = foreign.code
  throw error
}

/** Delete the persisted session before touching device-local sidebar layout. */
function deleteSession(sessionId) {
  if (!isValidSessionId(sessionId)) throw new Error('Invalid session id')
  refuseForeignSession(sessionId)
  const busy = () => new Error('Cannot delete a session while its turn is running')
  if (isChatSessionRunning(sessionId) || hasLiveTurnLease(sessionId)) throw busy()
  const store = getLocalStore()
  // delete() takes the same lease as CLI writers. A false result means either
  // absent or busy; never clear sidebar metadata while the session still exists.
  if (!store.delete(sessionId) && (store.statSignature(sessionId) || hasLiveTurnLease(sessionId))) throw busy()
  const { projects, sort } = projectStore.removeSession(sessionId)
  notifySessionListChanged()
  return { pins: setPin(sessionId, false), projects: projects ?? emptyProjects(), sort }
}

/**
 * 扫描全部 session 轻量元数据，按最近更新降序。`interrupted` / `remoteRunning` 标记
 * 按次探测（持有者可能在会话修订没变的情况下消失），但结果不变时保留原引用——
 * 侧栏用引用相等来判断是否需要重渲染，每次 refresh 都换新数组会让它白刷一遍。
 */
function scanMeta() {
  const rows = localStats.list()
  // `interrupted`（running 但没人持锁 = 崩溃残留）与 `remoteRunning`（有活租约 =
  // 某个进程正在写这个会话，可能是另一个窗口/另一个运行时实例）是同一次探测的两种
  // 结论，所以每个会话只查询一次租约，两个标记也一起进缓存键。
  const probes = new Map()
  const probe = (id) => {
    if (!probes.has(id)) probes.set(id, hasLiveTurnLease(id))
    return probes.get(id)
  }
  const ids = []
  const runningIds = []
  const awaitingIds = []
  for (const row of rows) {
    if (isInterruptedSession(row, probe)) ids.push(row.id)
    else if (row.turnState === 'running') runningIds.push(row.id)
    // 「正在等你做一个选择」三个条件缺一不可：文件里有标记、这一轮还在跑、而且真有进程
    // 持有租约。少了最后一条，宿主崩掉后残留的标记会一直亮着提醒用户去回答一个已经
    // 没有人等的问题。
    if (row.awaitingInput && row.turnState === 'running' && probe(row.id)) awaitingIds.push(row.id)
  }
  const key = `${ids.join(',')}|${runningIds.join(',')}|${awaitingIds.join(',')}`
  if (metaInterrupted.key === key && metaInterrupted.rows === rows) return metaInterrupted.value
  const interrupted = new Set(ids)
  const running = new Set(runningIds)
  const awaiting = new Set(awaitingIds)
  const value =
    ids.length || runningIds.length || awaitingIds.length
      ? rows.map((row) => {
          if (interrupted.has(row.id)) return { ...row, interrupted: true }
          const next = running.has(row.id) ? { ...row, remoteRunning: true } : row
          return awaiting.has(row.id) ? { ...next, awaiting: true } : next
        })
      : rows
  metaInterrupted = { rows, key, value }
  return value
}

/** 内容搜索一次最多读取的会话数（按最近更新排），以及最多返回的命中数。 */
const SEARCH_MAX_CANDIDATES = 600
const SEARCH_MAX_RESULTS = 100

function normalizedTurnState(value) {
  return value === 'running' || value === 'completed' || value === 'aborted' || value === 'error'
    ? value
    : 'completed'
}

function timestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  const parsed = Date.parse(String(value || ''))
  return Number.isFinite(parsed) ? parsed : 0
}

/**
 * 会话内容搜索：在 title/cwd 之外的对话正文里找词（见 stats-core 的 parseSessionText）。
 *
 * 只在 `sinceMs` 范围内的会话上做——这是这个功能能成立的前提：正文投影要解析整个会话
 * 文件，把全部历史会话都读一遍既慢又白占内存，而用户找的多半是最近聊过的东西。范围、
 * 匹配、片段切片全部与渲染层共用 `@packages/mica-web-shared/session-search`，两侧不会
 * 出现「同一句话一边命中一边不命中」。
 *
 * 返回的 `truncated` 表示候选被上限截断（说明只搜了最近的一部分），界面据此告知用户。
 */
async function searchSessions({ query, sinceMs, limit } = {}) {
  const tokens = tokenizeSearchQuery(query)
  if (!tokens.length) return { results: [], scanned: 0, truncated: false }
  const since = Number(sinceMs) > 0 ? Number(sinceMs) : 0
  const max =
    Number.isFinite(limit) && limit > 0 ? Math.min(limit, SEARCH_MAX_RESULTS) : SEARCH_MAX_RESULTS
  const cloud = cloudSessionsEnabled()
  if (cloud) {
    // 云端模式下搜索必须下沉到服务端：以前是逐条拉快照再筛，2500+ 会话时等于不可用。
    const { results, truncated } = await cloudSessionClient().search(query, max)
    const hits = []
    for (const hit of results) {
      const snippet = extractSnippet(hit.snippet, tokens)
      if (snippet) hits.push({ id: hit.id, snippet, textTruncated: false })
    }
    return { results: hits, scanned: results.length, truncated }
  }
  const candidates = (cloud ? await cloudSessionRows() : localStats.list()).filter((row) => !since || row.updatedAtMs >= since)

  const results = []
  let scanned = 0
  let truncated = false
  for (const row of candidates) {
    if (results.length >= max) {
      truncated = true
      break
    }
    if (scanned >= SEARCH_MAX_CANDIDATES) {
      truncated = true
      break
    }
    const text = cloud ? parseSessionText(await readCloudSnapshot(row.id)) : localStats.readText(row.id)
    if (!text) continue
    scanned += 1
    const snippet = extractSnippet(text.text, tokens)
    if (snippet) results.push({ id: row.id, snippet, textTruncated: !!text.truncated })
  }
  return { results, scanned, truncated }
}

async function cloudSessionRows(client = cloudSessionClient()) {
  const rows = await readCloudPages(client.list, 'sessions')
  return [...new Map(rows.map((row) => [row.id, row])).values()].map((row) => ({
    id: row.id, title: row.title ?? null, cwd: row.cwd ?? null,
    ...(row.parentSessionId ? { parentSessionId: row.parentSessionId } : {}),
    ...(row.originMachineId ? { originMachineId: row.originMachineId } : {}),
    updatedAtMs: timestampMs(row.updatedAt), createdAtMs: timestampMs(row.createdAt),
    turnState: normalizedTurnState(row.turnState), model: row.model ?? null
  }))
}

/**
 * 会话列表的磁盘缓存（userData/session-list-cache.json）。
 *
 * 云端列表一次几秒，首屏不该等它：先拿上次的行画出来，后台刷新完再通知重读。
 * 缓存只当「上次看到的列表」，不参与任何写路径；解析失败就当没有。
 */
let sessionListCacheLoaded = false
let sessionListCacheRows = null
let sessionListRefresh = null

function sessionListCachePath() {
  return join(app.getPath('userData'), 'session-list-cache.json')
}

function readSessionListCache() {
  if (sessionListCacheLoaded) return sessionListCacheRows
  sessionListCacheLoaded = true
  try {
    const parsed = JSON.parse(readFileSync(sessionListCachePath(), 'utf8'))
    sessionListCacheRows = Array.isArray(parsed?.rows) ? parsed.rows : null
  } catch {
    sessionListCacheRows = null
  }
  return sessionListCacheRows
}

function writeSessionListCache(rows) {
  sessionListCacheRows = rows
  sessionListCacheLoaded = true
  try {
    writeFileSync(sessionListCachePath(), JSON.stringify({ savedAt: Date.now(), rows }))
  } catch {
    // 缓存写不进去不影响正确性。
  }
}

/** 拉云端列表：并发调用合并成一次，结果同时更新内存、磁盘缓存，并在变化时通知页面。 */
function refreshCloudSessionList() {
  if (sessionListRefresh) return sessionListRefresh
  sessionListRefresh = (async () => {
    try {
      const rows = await cloudSessionRows()
      // 侧栏 etag 依赖引用相等：内容没变就复用同一份数组。
      const signature = JSON.stringify(rows)
      const changed = cloudList.signature !== signature
      if (changed) cloudList = { signature, rows }
      writeSessionListCache(rows)
      if (changed && cloudList.signature) notifySessionListChanged()
      return cloudList
    } finally {
      sessionListRefresh = null
    }
  })()
  return sessionListRefresh
}

async function cloudUsageRows(client = cloudSessionClient()) {
  const [sessions, ledger] = await Promise.all([
    cloudSessionRows(client), readCloudPages(client.usage, 'usageEvents')
  ])
  const groups = new Map(sessions.map((row) => [row.id, { row, events: [] }]))
  const detached = new Map()
  for (const entry of ledger) {
    const occurredAt = entry.metadata?.occurredAt ?? entry.createdAt
    const at = timestampMs(occurredAt)
    if (at <= 0) continue
    const model = entry.model ?? entry.metadata?.model
    const event = normalizeUsageEvent({ ...entry, usageId: entry.id, occurredAt: new Date(at).toISOString() }, at, model)
    const kind = entry.source === 'session' || !entry.source ? 'main' : entry.source
    const pluginId = entry.pluginId || null
    event.source = kind === 'main' ? MAIN_USAGE_SOURCE : {
      kind, id: entry.helperId || pluginId || kind, pluginId
    }
    event.taskId = entry.taskId
    event.purpose = entry.purpose
    let group = groups.get(entry.sessionId)
    if (!group) {
      // Receipts outlive deletion; keep them in totals without creating a phantom session.
      const cwd = entry.cwd ?? null
      group = detached.get(cwd)
      if (!group) {
        group = { row: { id: null, ledger: true, title: '账本用量', cwd,
          createdAtMs: at, updatedAtMs: at, turnState: 'completed' }, events: [] }
        detached.set(cwd, group)
      }
      group.row.createdAtMs = Math.min(group.row.createdAtMs, at)
      group.row.updatedAtMs = Math.max(group.row.updatedAtMs, at)
    }
    group.events.push(event)
  }
  return [...groups.values(), ...detached.values()].map(({ row, events }) => summarizeStatsSession(row, events))
}

const cloudStatsCachePath = () => join(app.getPath('userData'), 'cloud-stats-cache.json')
let cloudStatsCacheLoaded = false
let cloudStatsCache = null
let cloudStatsRefresh = null

function readCloudStatsCache() {
  if (cloudStatsCacheLoaded) return cloudStatsCache
  cloudStatsCacheLoaded = true
  try {
    const parsed = JSON.parse(readFileSync(cloudStatsCachePath(), 'utf8'))
    cloudStatsCache = parsed && Array.isArray(parsed.sessions) ? parsed : null
  } catch {
    cloudStatsCache = null
  }
  return cloudStatsCache
}

function writeCloudStatsCache(value) {
  cloudStatsCache = value
  cloudStatsCacheLoaded = true
  try {
    mkdirSync(dirname(cloudStatsCachePath()), { recursive: true })
    writeFileSync(cloudStatsCachePath(), JSON.stringify(value))
  } catch {
    // A read-only cache directory must not prevent the live response from rendering.
  }
}

function refreshCloudStats() {
  if (cloudStatsRefresh) return cloudStatsRefresh
  cloudStatsRefresh = cloudSessionClient().stats()
    .then((value) => {
      if (!value || !Array.isArray(value.sessions)) throw new Error('云统计服务返回无效响应')
      const previous = cloudStatsCache
      const next = { sessions: value.sessions, scannedAt: Number(value.scannedAt) || Date.now() }
      writeCloudStatsCache(next)
      if (!previous || JSON.stringify(previous.sessions) !== JSON.stringify(next.sessions))
        broadcastStats('stats:changed', { reason: 'stats' })
      return next
    })
    .finally(() => {
      cloudStatsRefresh = null
    })
  return cloudStatsRefresh
}

export function registerStatsIpc() {
  ipcMain.handle('stats:search-sessions', (_event, payload = {}) => searchSessions(payload))
  ipcMain.handle('stats:read', async () => {
    if (cloudSessionsEnabled()) {
      // The service aggregates inside SQLite and returns compact session × day rows.
      // Pulling every raw usage receipt here used to require hundreds of sequential
      // HTTP pages and kept the settings/chat IPC path busy for minutes.
      const cached = readCloudStatsCache()
      if (cached) {
        void refreshCloudStats().catch(() => {})
        return {
          ...cached,
          progress: { building: false, done: cached.sessions.length, total: cached.sessions.length }
        }
      }
      const stats = await refreshCloudStats()
      const sessions = stats.sessions
      return {
        sessions,
        progress: { building: false, done: sessions.length, total: sessions.length },
        scannedAt: Number(stats?.scannedAt) || Date.now()
      }
    }
    const sessions = (await localStats.usage()).rows
    return {
      sessions,
      progress: { building: false, done: sessions.length, total: sessions.length },
      scannedAt: Date.now()
    }
  })
  if (cloudSessionsEnabled()) {
    const timer = setTimeout(() => {
      void refreshCloudStats().catch(() => {})
    }, 5_000)
    timer.unref?.()
  }
  ipcMain.handle('stats:session-detail', async (_event, { sessionId } = {}) => {
    const cloud = cloudSessionsEnabled()
    const raw = cloud ? await readCloudSnapshot(sessionId) :
      isValidSessionId(sessionId) ? getLocalStore().load(sessionId) : null
    if (!raw) throw new Error('Session not found')
    const snap = raw.snapshot || {}
    const usageHistory = Array.isArray(snap.usageHistory) ? snap.usageHistory : []
    const subagentRecords = Array.isArray(snap.subagentUsageHistory)
      ? snap.subagentUsageHistory.filter((record) => record && typeof record === 'object')
      : []
    // 列表与详情必须共用同一个归属口径（见统计扫描器的归属表）：老 fork 文件里复制的
    // 用量记录归来源会话，详情不能把它们展示成自己的。
    const owned = cloud ? null : (await localStats.usage()).owners.get(sessionId) ?? null
    const lastUsage = snap.lastUsage ? projectUsage(snap.lastUsage) : null
    const displayUsage = normalizeDisplayUsage(snap.displayUsage)
    return {
      id: raw.id || null,
      title: raw.title || null,
      cwd: raw.cwd || null,
      createdAt: raw.createdAt || null,
      updatedAt: raw.updatedAt || null,
      turnState: normalizedTurnState(raw.turnState),
      providerId: snap.providerId || null,
      model: snap.model || null,
      effort: snap.effort || null,
      role: snap.role || null,
      contextWindowSize: snap.contextWindowSize || null,
      displayUsage,
      // 与列表同一个归属口径：fork 之前写入的会话文件里带着来源会话的用量副本，那些
      // 记录归来源会话，详情视图不能把它们展示成自己的（否则列表 0 请求、详情 106 条）。
      usageHistory: filterOwnedUsage(usageHistory, owned).map(projectUsage),
      lastUsage,
      subagentUsageHistory: projectSubagentRecords(
        filterOwnedSubagentRecords(subagentRecords, owned)
      )
    }
  })
  ipcMain.handle('stats:session-sync-progress', () => sessionSync.progress())
  ipcMain.handle('stats:list-sessions', async (_event, options = {}) => {
    if (cloudSessionsEnabled()) {
      // 首屏用磁盘缓存立刻出图，云端刷新在后台跑完再通知页面重读：2500+ 会话时
      // 一次全量拉取要 2–5 秒，不该让用户对着空白侧栏等。
      const cached = readSessionListCache()
      if (cached) {
        void refreshCloudSessionList().catch(() => {})
        return cloudListVersions(sessionSync.project(cached, machineRegistry.view()), options)
      }
      const rows = (await refreshCloudSessionList()).rows
      return cloudListVersions(sessionSync.project(rows, machineRegistry.view()), options)
    }
    const sessions = scanMeta()
    return sessionListVersions(sessionSync.project(sessions, machineRegistry.view()), options)
  })
  // 会话行上的插件标记（标签色点等）：宿主只提供通用读写面，具体有哪些、叫什么由插件决定。
  ipcMain.handle('stats:list-annotations', () => listSessionAnnotations())
  ipcMain.handle('stats:set-annotation', (_event, payload = {}) => setSessionAnnotation(payload))
  ipcMain.handle('stats:session-title', async (_event, { sessionId } = {}) => {
    if (cloudSessionsEnabled()) return (await cloudSessionClient().detail(sessionId))?.title || null
    return isValidSessionId(sessionId) ? getLocalStore().metadata(sessionId)?.title ?? null : null
  })
  ipcMain.handle('stats:delete-session', async (_event, { sessionId } = {}) => {
    if (cloudSessionsEnabled()) {
      await cloudSessionClient().delete(sessionId)
      const { projects, sort } = projectStore.removeSession(sessionId)
      notifySessionListChanged()
      return { pins: setPin(sessionId, false), projects: projects ?? emptyProjects(), sort }
    }
    return deleteSession(sessionId)
  })
  ipcMain.handle('stats:sidebar-layout', () => ({
    pins: readPins(), projects: projectStore.list(), sort: projectStore.listSort()
  }))
  ipcMain.handle('stats:move-session', (_event, payload = {}) => moveSession(payload))
  // 会话树的父子关系（拖进 / 拖出另一个会话）：写入后通知页面重读。
  ipcMain.handle('stats:set-session-parent', async (_event, payload = {}) => {
    if (cloudSessionsEnabled()) {
      try {
        const result = await cloudSessionClient().update(payload.sessionId, { parentSessionId: payload.parentSessionId ?? null })
        notifySessionListChanged()
        return { ok: true, parentSessionId: result.parentSessionId ?? null }
      } catch (error) { return { ok: false, error: error.message } }
    }
    // 校验失败（会成环、目标不存在、文件被反复改写）要如实回给页面提示，不能静默什么都不发生。
    try {
      const result = setSessionParent(payload)
      broadcastStats('stats:changed', { reason: 'parent' })
      return { ok: true, ...result }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle('stats:set-sort', (_event, { section, ids } = {}) => projectStore.setSort(section, ids))
  ipcMain.handle('stats:create-project-group', (_event, { name, parentId } = {}) =>
    projectStore.update((projects) => createGroup(projects, { id: randomUUID(), name, parentId, now: Date.now() }))
  )
  ipcMain.handle('stats:rename-project-group', (_event, { groupId, name } = {}) =>
    projectStore.update((projects) => renameGroup(projects, groupId, name))
  )
  ipcMain.handle('stats:move-project-group', (_event, { groupId, parentId, placement } = {}) =>
    projectStore.update((projects) => moveGroup(projects, groupId, parentId, placement))
  )
  ipcMain.handle('stats:delete-project-group', (_event, { groupId } = {}) =>
    projectStore.update((projects) => deleteGroup(projects, groupId))
  )
}
