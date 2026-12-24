import { app, ipcMain } from 'electron'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'fs'
import { mkdir, rename, writeFile } from 'fs/promises'
import { dirname, join } from 'path'
import { invalidateChatSession, isChatSessionRunning } from './chat'
import { createGroup, deleteGroup, emptyProjects, moveGroup, renameGroup } from './session-projects'
import { createSessionProjectsStore } from './session-projects-store.js'
import { PROJECTS_SYNC_KEY } from './session-projects-sync.js'
import { createCloudProjectsSync } from './cloud-projects-sync.js'
import {
  filterOwnedSubagentRecords,
  filterOwnedUsage,
  projectSubagentRecords,
  projectUsage
} from './stats-core'
import { extractSnippet, tokenizeSearchQuery } from '@packages/mica-web-shared/session-search.js'
import { isInterruptedSession } from './local-session'
import { isValidSessionId } from './session-delete'
import {
  SessionStore,
  isProcessAlive,
  readLocalTurnLease
} from '@packages/mica-session/sessionStore.js'
import { resolveMicaHome } from '@packages/mica-config/brand.js'
import { listSessionTurnLeases } from '@packages/mica-session/liveSessions.js'
import { createLocalStatsSource } from './stats-local.js'
import {
  listSessionAnnotations,
  replaceAnnotationOptions,
  setBuiltinTagsSyncScheduler,
  setSessionAnnotation
} from './session-annotations'
import { createCloudSessionTagsSync } from './cloud-session-tags-sync.js'
import { createSessionMover, parentSessionIdFromRows, readParentSessionId } from './session-move'
import { createSessionListVersions } from './session-list-versions.js'
import { rejectForeignSession } from './session-origin'
import { applyServerMachineRows, createMachineRegistry } from './machine-registry'
import { createSessionSourceProjection } from './session-source-projection.js'
import { getUiStateKey, patchUiState } from './ui-state.js'
import { cloudSessionClient, cloudSessionsEnabled, readCloudSnapshot } from './chat-session-read.js'
import { readCloudPages } from './cloud-session-client.js'

function getLocalStore() {
  return new SessionStore()
}
const localStats = createLocalStatsSource(getLocalStore)

function hasLiveTurnLease(id) {
  return isProcessAlive(readLocalTurnLease(id)?.pid)
}

let broadcastStats = () => {}
const machineRegistry = createMachineRegistry({ directory: resolveMicaHome })
let machineServerCache = null
let machineRefresh

async function resolvedMachineView() {
  const base = machineRegistry.view()
  if (!cloudSessionsEnabled()) return base
  if (machineServerCache && Date.now() - machineServerCache.at < 10_000)
    return applyServerMachineRows(base, machineServerCache.value)
  try {
    const value = await (machineRefresh ??= cloudSessionClient().machines().then((result) => {
      machineServerCache = { at: Date.now(), value: result }
      return result
    }).finally(() => { machineRefresh = undefined }))
    return applyServerMachineRows(base, value)
  } catch {
    return base
  }
}
const sessionSources = createSessionSourceProjection({
  readHues: () => getUiStateKey('sessionSourceHues'),
  saveHues: (sessionSourceHues) => patchUiState({ sessionSourceHues }),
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
  const binding = sessionSources.bind()
  return {
    ...binding,
    api: {
      ...binding.api,
      documents: projectStore.documents
    }
  }
}

/** 由 server 注入：索引在后台构建 / 有会话变化时通知页面重读（页面不需要轮询等它）。 */
export function setStatsBroadcaster(fn) {
  broadcastStats = typeof fn === 'function' ? fn : () => {}
}

/**
 * 侧栏列表需要立刻重读时用它。
 *
 * 「某个会话正在等你选」这类标记既不进统计索引、也不改用量，只有会话快照变了一次；
 * 光靠 10 秒轮询会让提醒最多晚十秒才亮。真正的重读仍走 `stats:list-sessions`，
 * 这里只是提前叫醒页面。
 */
export function notifySessionListChanged() {
  broadcastStats('stats:changed', { reason: 'sessions' })
}

let metaInterrupted = { rows: null, key: '', value: null }
const sessionListVersions = createSessionListVersions()
const cloudListVersions = createSessionListVersions()
let lastDirectoryRows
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

// 内置标签（待办 / 稍后 / 参考，或用户自建）跟项目分组一样是账号级的：云端模式下
// 整份放进 app_settings 的 `session-tags`，换台机器看到同一套标签。
const cloudSessionTagsRef = { current: null }
if (cloudSessionsEnabled()) {
  cloudSessionTagsRef.current = createCloudSessionTagsSync()
  cloudSessionTagsRef.current.start()
}
// 本地改完（右键打标 / 增删标签）攒一下再推上去；本机模式没有实例，这里是 no-op。
setBuiltinTagsSyncScheduler(() => cloudSessionTagsRef.current?.schedule())

const moveSession = createSessionMover({
  async readParent(sessionId) {
    if (!cloudSessionsEnabled()) {
      if (!isValidSessionId(sessionId)) throw new Error('Invalid session id')
      return getLocalStore().metadata(sessionId)?.parentSessionId ?? null
    }
    if (typeof sessionId !== 'string' || !sessionId.trim()) throw new Error('Invalid session id')
    // The sidebar list already carries every persisted session's parent; only
    // fall back to the service when the list has not seen this session yet.
    const cachedParent = parentSessionIdFromRows(cloudList.rows, sessionId)
    if (cachedParent !== undefined) return cachedParent
    try {
      const detail = await cloudSessionClient().detail(sessionId)
      return (detail.session ?? detail).parentSessionId ?? null
    } catch (error) {
      if (error?.status === 404) return null // Draft not yet persisted.
      throw error
    }
  },
  updateProjects: projectStore.update,
  setPin
})

/** 会话快照里的 subagent 固定父级：只有派生出来的子会话才有，侧栏拖拽不能改动它。 */
function fixedParentSessionId(sessionId) {
  if (!isValidSessionId(sessionId)) return null
  if (cloudSessionsEnabled()) return parentSessionIdFromRows(cloudList.rows, sessionId) ?? null
  return getLocalStore().metadata(sessionId)?.parentSessionId ?? null
}

/**
 * 这个会话是不是子代理派生的子会话：与渲染层 `isSubagentSession` 同一判定
 * （有固定父级、又不是用户 Fork 出来的），但只读元数据/云端列表行，不下整条快照。
 * 宿主侧在发完成通知时用它决定要不要亮未读——顺带一提，判定读不到（草稿未落盘）
 * 就按普通会话对待，不吞提醒。
 */
export function isSubagentSessionId(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId.trim()) return false
  if (cloudSessionsEnabled()) {
    const row = cloudList.rows.find((candidate) => candidate?.id === sessionId)
    return Boolean(row?.parentSessionId) && !row?.forkedFromSessionId
  }
  if (!isValidSessionId(sessionId)) return false
  const meta = getLocalStore().metadata(sessionId)
  return Boolean(meta?.parentSessionId) && !meta?.forkedFromSessionId
}

/**
 * 侧栏里的普通嵌套：写布局文档的 `nesting`（与分组/置顶/排序同一份），**不**改会话快照。
 *
 * subagent 派生的会话在快照里带固定的 `parentSessionId`，那是派发关系、不是用户拖出来的
 * 层级——这里拒绝改动它，避免把「普通嵌套」和「subagent」混成一件事。
 */
function setSessionParent({ sessionId, parentId = null, parentSessionId = parentId } = {}) {
  if (!isValidSessionId(sessionId)) throw new Error('Invalid session id')
  const next =
    parentSessionId == null
      ? null
      : typeof parentSessionId === 'string'
        ? parentSessionId.trim() || null
        : parentSessionId
  if (next !== null && !isValidSessionId(next)) throw new Error('Invalid parent session id')
  if (next === sessionId) throw new Error('Cannot nest a session into itself')
  if (fixedParentSessionId(sessionId)) throw new Error('派生会话的父会话固定不变')

  const nesting = projectStore.list().nesting || {}
  if (next) {
    // 成环检查：父级链既包含 subagent 的固定父级，也包含布局里的普通嵌套。
    const seen = new Set([sessionId])
    for (let id = next; id;) {
      if (seen.has(id)) throw new Error('Cannot nest a session into its own descendant')
      seen.add(id)
      id = fixedParentSessionId(id) ?? nesting[id] ?? null
    }
  }
  const projects = projectStore.setNest(sessionId, next)
  return { parentId: next, projects }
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
 * 其他机器创建的会话（`originMachineId` 指向另一台电脑）不能在本机会话动作里被改写或删除。
 * `stats:*` 里只有真正写会话快照的那几个要过这一关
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
  if (!store.delete(sessionId) && (store.statSignature(sessionId) || hasLiveTurnLease(sessionId)))
    throw busy()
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
 * 本地模式只在 `sinceMs` 范围内的会话上做——正文投影要读整份会话历史，
 * 把全部旧会话都读一遍既慢又白占内存，而用户找的多半是最近聊过的东西。范围、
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
    // `partial` = 1–2 个字符的短词搜索没扫完整个库（服务端预算封顶），对界面来说与
    // `truncated` 是同一件事：只覆盖了最近的一部分，要如实告诉用户。
    const { results, truncated, partial } = await cloudSessionClient().search(query, max)
    const hits = []
    for (const hit of results) {
      const snippet = extractSnippet(hit.snippet, tokens)
      if (snippet) hits.push({ id: hit.id, snippet, textTruncated: false })
    }
    return { results: hits, scanned: results.length, truncated: truncated || !!partial }
  }
  const candidates = localStats.list().filter((row) => !since || row.updatedAtMs >= since)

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
    const text = localStats.readText(row.id)
    if (!text) continue
    scanned += 1
    const snippet = extractSnippet(text.text, tokens)
    if (snippet) results.push({ id: row.id, snippet, textTruncated: !!text.truncated })
  }
  return { results, scanned, truncated }
}

async function cloudSessionRows(client = cloudSessionClient()) {
  const rows = await readCloudPages(client.list, 'sessions')
  if (lastDirectoryRows === rows) return cloudList.rows
  lastDirectoryRows = rows
  return [...new Map(rows.map((row) => [row.id, row])).values()].map((row) => {
    // 子代理派生出来的子会话（没有 forkedFromSessionId 的 parentSessionId 行）：
    // 它由模型派发、不是用户自己发起的，侧栏只保留「正在跑」和「报错了」两盏灯。
    const subagent = Boolean(row.parentSessionId) && !row.forkedFromSessionId
    return {
      id: row.id,
      title: row.title ?? null,
      cwd: row.cwd ?? null,
      ...(row.parentSessionId ? { parentSessionId: row.parentSessionId } : {}),
      ...(row.forkedFromSessionId ? { forkedFromSessionId: row.forkedFromSessionId } : {}),
      ...(row.originMachineId ? { originMachineId: row.originMachineId } : {}),
      ...(row.originMachineName ? { originMachineName: row.originMachineName } : {}),
      updatedAtMs: timestampMs(row.updatedAt),
      createdAtMs: timestampMs(row.createdAt),
      turnState: normalizedTurnState(row.turnState),
      model: row.model ?? null,
      // 服务端按「有人持着未过期的租约」给出的 running：这就是本地模式下
      // `scanMeta` 探到的那件事（另一条会话正在被某个进程写），侧栏据此点亮呼吸灯。
      // 子会话跑在派发它的宿主之外的独立进程里，桌面端从来收不到它的 turn 事件，
      // 缺了这一项侧栏就没有任何依据把它画成「正在跑」。
      ...(row.running === true ? { remoteRunning: true } : {}),
      // 服务端同一次活租约投影里给出的「这一轮在等用户选」：侧栏据此把那一行换成
      // 强调色圆点 / 「在等你选」，与本地模式 scanMeta 的 awaiting 同义。
      ...(row.running === true && row.awaiting === true ? { awaiting: true } : {}),
      // 子代理这一轮以报错收尾：和本地模式 `scanMeta` 的 interrupted 同一个含义——侧栏
      // 亮红点，点开会话确认后消失（dismissSessionInterruptions）。普通会话仍按原样：
      // 云端不给它们补 interrupted，错误只经桌面宿主那条通知亮到被读掉。
      ...(subagent && normalizedTurnState(row.turnState) === 'error' ? { interrupted: true } : {})
    }
  })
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
  // 「正在跑」是这一刻的探测结果，不是列表内容：写进磁盘缓存后，下次启动会先拿它画一屏，
  // 而那时这一轮早就结束了（离线时甚至永远等不到刷新来纠正）——缓存里只留列表字段。
  const cacheable = rows.map((row) => {
    if (!Object.hasOwn(row, 'remoteRunning') && !Object.hasOwn(row, 'awaiting')) return row
    const saved = { ...row }
    delete saved.remoteRunning
    // 「在等你选」同样只在那一轮跑着时成立；下次启动先拿缓存画一屏时不能带着旧提醒。
    delete saved.awaiting
    return saved
  })
  // 本进程的后续读取仍需看到活租约。只有跨启动的磁盘副本需要剔除它。
  sessionListCacheRows = rows
  sessionListCacheLoaded = true
  try {
    writeFileSync(sessionListCachePath(), JSON.stringify({ savedAt: Date.now(), rows: cacheable }))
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
      if (rows === cloudList.rows) return cloudList
      // 侧栏 etag 依赖引用相等：内容没变就复用同一份数组。
      const signature = JSON.stringify(rows)
      const changed = cloudList.signature !== signature
      if (changed) {
        const ids = new Set(rows.map((row) => row.id))
        for (const row of cloudList.rows) if (!ids.has(row.id)) invalidateChatSession(row.id)
        cloudList = { signature, rows }
        writeSessionListCache(rows)
        broadcastStats('stats:changed', { reason: 'built' })
      }
      return cloudList
    } finally {
      sessionListRefresh = null
    }
  })()
  return sessionListRefresh
}

/**
 * 运行中的会话是侧栏唯一需要高频刷新的部分。不要为一个租约状态每次都拉回几千条
 * 会话元数据；Session Service 的 running 投影只读 lease 索引，响应保持在几 KB 内。
 */
async function liveSessionIds() {
  if (!cloudSessionsEnabled()) {
    const sessionIds = listSessionTurnLeases()
      .filter((lease) => lease.alive && lease.turnState === 'running')
      .map((lease) => lease.sessionId)
    return { supported: true, sessionIds }
  }
  const result = await cloudSessionClient().running()
  return {
    supported: true,
    sessionIds: Array.isArray(result?.sessionIds) ? result.sessionIds : [],
    awaitingSessionIds: Array.isArray(result?.awaitingSessionIds)
      ? result.awaitingSessionIds
      : Array.isArray(result?.sessions)
        ? result.sessions.filter((session) => session?.awaiting === true).map((session) => session.id)
        : []
  }
}

const cloudStatsCachePath = () => join(app.getPath('userData'), 'cloud-stats-v2.json')
let cloudStatsCacheLoaded = false
let cloudStatsCache = null
const cloudStatsRefresh = new Map()

function statsRangeOptions(options = {}) {
  const day = (value) => {
    if (value === undefined || value === null || value === '') return undefined
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value))
      throw new Error('统计日期必须是 YYYY-MM-DD')
    return value
  }
  const from = day(options.from)
  const to = day(options.to)
  if (from && to && from > to) throw new Error('统计开始日期不能晚于结束日期')
  return { ...(from ? { from } : {}), ...(to ? { to } : {}) }
}

function statsRangeKey(options) {
  return `${options.from ?? ''}:${options.to ?? ''}`
}

function readCloudStatsCache() {
  if (cloudStatsCacheLoaded) return cloudStatsCache
  cloudStatsCacheLoaded = true
  try {
    const parsed = JSON.parse(readFileSync(cloudStatsCachePath(), 'utf8'))
    cloudStatsCache =
      parsed?.version === 2 &&
      parsed.ranges &&
      typeof parsed.ranges === 'object' &&
      !Array.isArray(parsed.ranges)
        ? parsed
        : { version: 2, ranges: {} }
  } catch {
    cloudStatsCache = { version: 2, ranges: {} }
  }
  return cloudStatsCache
}

function readCloudStatsRange(options) {
  const entry = readCloudStatsCache().ranges[statsRangeKey(options)]
  return entry && Array.isArray(entry.sessions) ? entry : null
}

async function writeCloudStatsRange(options, value) {
  const cache = readCloudStatsCache()
  cache.ranges[statsRangeKey(options)] = { ...value, cachedAt: Date.now() }
  const entries = Object.entries(cache.ranges).sort(
    ([, left], [, right]) => Number(right.cachedAt) - Number(left.cachedAt)
  )
  cache.ranges = Object.fromEntries(entries.slice(0, 16))
  const target = cloudStatsCachePath()
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`
  try {
    await mkdir(dirname(target), { recursive: true })
    await writeFile(temporary, JSON.stringify(cache), { mode: 0o600 })
    await rename(temporary, target)
  } catch {
    // A read-only cache directory must not prevent the live response from rendering.
  }
}

function refreshCloudStats(options = {}) {
  const range = statsRangeOptions(options)
  const key = statsRangeKey(range)
  const pending = cloudStatsRefresh.get(key)
  if (pending) return pending
  const request = cloudSessionClient()
    .stats(range)
    .then((value) => {
      if (!value || !Array.isArray(value.sessions)) throw new Error('云统计服务返回无效响应')
      const previous = readCloudStatsRange(range)
      const next = {
        sessions: value.sessions,
        activity: Array.isArray(value.activity) ? value.activity : [],
        scannedAt: Number(value.scannedAt) || Date.now()
      }
      if (
        !previous ||
        JSON.stringify(previous.sessions) !== JSON.stringify(next.sessions) ||
        JSON.stringify(previous.activity ?? []) !== JSON.stringify(next.activity)
      )
        broadcastStats('stats:changed', { reason: 'stats' })
      void writeCloudStatsRange(range, next)
      return next
    })
    .finally(() => {
      if (cloudStatsRefresh.get(key) === request) cloudStatsRefresh.delete(key)
    })
  cloudStatsRefresh.set(key, request)
  return request
}

export function registerStatsIpc() {
  ipcMain.handle('stats:search-sessions', (_event, payload = {}) => searchSessions(payload))
  ipcMain.handle('stats:read', async (_event, options = {}) => {
    if (cloudSessionsEnabled()) {
      const range = statsRangeOptions(options)
      // The service aggregates inside SQLite and returns compact session × day rows.
      // Pulling every raw usage receipt here used to require hundreds of sequential
      // HTTP pages and kept the settings/chat IPC path busy for minutes.
      const cached = readCloudStatsRange(range)
      if (cached) {
        void refreshCloudStats(range).catch(() => {})
        return {
          ...cached,
          progress: { building: false, done: cached.sessions.length, total: cached.sessions.length }
        }
      }
      const stats = await refreshCloudStats(range)
      const sessions = stats.sessions
      return {
        sessions,
        activity: stats.activity,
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
  ipcMain.handle('stats:session-detail', async (_event, { sessionId } = {}) => {
    const cloud = cloudSessionsEnabled()
    if (cloud) {
      const usage = await cloudSessionClient()
        .sessionUsage(sessionId)
        .catch(() => null)
      if (usage?.id === sessionId) {
        return {
          ...usage,
          usageHistory: Array.isArray(usage.usageHistory) ? usage.usageHistory : [],
          subagentUsageHistory: Array.isArray(usage.subagentUsageHistory)
            ? usage.subagentUsageHistory
            : []
        }
      }
    }
    const raw = cloud
      ? await readCloudSnapshot(sessionId)
      : isValidSessionId(sessionId)
        ? getLocalStore().load(sessionId)
        : null
    if (!raw) throw new Error('Session not found')
    const snap = raw.snapshot || {}
    const usageHistory = Array.isArray(snap.usageHistory) ? snap.usageHistory : []
    const subagentRecords = Array.isArray(snap.subagentUsageHistory)
      ? snap.subagentUsageHistory.filter((record) => record && typeof record === 'object')
      : []
    // 列表与详情必须共用同一个归属口径（见统计扫描器的归属表）：老 fork 文件里复制的
    // 用量记录归来源会话，详情不能把它们展示成自己的。
    const owned = cloud ? null : ((await localStats.usage()).owners.get(sessionId) ?? null)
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
      // 与列表同一个归属口径：fork 之前写入的会话快照里带着来源会话的用量副本，那些
      // 记录归来源会话，详情视图不能把它们展示成自己的（否则列表 0 请求、详情 106 条）。
      usageHistory: filterOwnedUsage(usageHistory, owned).map(projectUsage),
      lastUsage,
      subagentUsageHistory: projectSubagentRecords(
        filterOwnedSubagentRecords(subagentRecords, owned)
      )
    }
  })
  ipcMain.handle('stats:list-sessions', async (_event, options = {}) => {
    const view = resolvedMachineView()
    if (cloudSessionsEnabled()) {
      // 首屏用磁盘缓存立刻出图，云端刷新在后台跑完再通知页面重读：2500+ 会话时
      // 一次全量拉取要 2–5 秒，不该让用户对着空白侧栏等。
      const cached = readSessionListCache()
      if (cached) {
        if (!options.cachedOnly) void refreshCloudSessionList().catch(() => {})
        return cloudListVersions(sessionSources.project(cached, await view), options)
      }
      const [{ rows }, machineView] = await Promise.all([refreshCloudSessionList(), view])
      return cloudListVersions(sessionSources.project(rows, machineView), options)
    }
    const sessions = scanMeta()
    return sessionListVersions(sessionSources.project(sessions, await view), options)
  })
  ipcMain.handle('stats:running-sessions', async () => liveSessionIds())
  // 侧栏机器筛选与来源染色共用同一份账号机器清单；本机永远排第一。
  ipcMain.handle('stats:machines', () => resolvedMachineView())
  // 会话行上的插件标记（标签色点等）：宿主只提供通用读写面，具体有哪些、叫什么由插件决定。
  ipcMain.handle('stats:list-annotations', () => listSessionAnnotations())
  ipcMain.handle('stats:set-annotation', (_event, payload = {}) => setSessionAnnotation(payload))
  ipcMain.handle('stats:replace-annotations', (_event, payload = {}) => replaceAnnotationOptions(payload))
  ipcMain.handle('stats:session-title', async (_event, { sessionId } = {}) => {
    if (cloudSessionsEnabled()) return (await cloudSessionClient().meta(sessionId))?.title || null
    return isValidSessionId(sessionId) ? (getLocalStore().metadata(sessionId)?.title ?? null) : null
  })
  ipcMain.handle('stats:delete-session', async (_event, { sessionId } = {}) => {
    if (cloudSessionsEnabled()) {
      await cloudSessionClient().delete(sessionId)
      invalidateChatSession(sessionId)
      const { projects, sort } = projectStore.removeSession(sessionId)
      notifySessionListChanged()
      return { pins: setPin(sessionId, false), projects: projects ?? emptyProjects(), sort }
    }
    return deleteSession(sessionId)
  })
  ipcMain.handle('stats:sidebar-layout', () => ({
    pins: readPins(),
    projects: projectStore.list(),
    sort: projectStore.listSort()
  }))
  ipcMain.handle('stats:move-session', (_event, payload = {}) => moveSession(payload))
  // 侧栏普通嵌套（拖进 / 拖出另一个会话）：只写布局文档，返回整份布局让页面直接画出来。
  // 写入后的 changed 回调会通知页面并安排云端布局同步。
  ipcMain.handle('stats:set-session-parent', async (_event, payload = {}) => {
    const parentSessionId = readParentSessionId(payload)
    try {
      const result = setSessionParent({ ...payload, parentSessionId })
      return { ok: true, ...result }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
  ipcMain.handle('stats:set-sort', (_event, { section, ids } = {}) =>
    projectStore.setSort(section, ids)
  )
  ipcMain.handle('stats:create-project-group', (_event, { name, parentId } = {}) =>
    projectStore.update((projects) =>
      createGroup(projects, { id: randomUUID(), name, parentId, now: Date.now() })
    )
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
