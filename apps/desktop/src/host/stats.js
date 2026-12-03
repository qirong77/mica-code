import { app, ipcMain } from 'electron'
import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { isChatSessionRunning } from './chat'
import { createGroup, deleteGroup, emptyProjects, moveGroup, renameGroup } from './session-projects'
import { createSessionProjectsStore } from './session-projects-store.js'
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
import { createTurnLeaseProbe, createTurnLeaseRunner, isInterruptedSession } from './session-lease'
import { createStatsScanner } from './stats-scanner'
import { deleteSessionFiles, isValidSessionId } from './session-delete'
import { listSessionAnnotations, setSessionAnnotation } from './session-annotations'
import { createSessionMover } from './session-move'
import { createSessionParentWriter } from './session-parent'
import { HEAD_BYTES, readTopLevelString } from './session-file-head'
import { readSessionUsageJson } from './session-usage-reader'
import { logger } from './log'
import { createSessionListVersions } from './session-list-versions.js'
import { currentMachineId, rejectForeignSession } from './session-origin'
import { createMachineRegistry, MACHINES_SYNC_KEY } from './machine-registry'
import { createSessionSyncState } from './session-sync-state.js'
import { getUiStateKey, patchUiState } from './ui-state.js'
import { cloudSessionClient, cloudSessionsEnabled, readCloudSnapshot } from './chat-session-read.js'
import { readCloudPages } from './cloud-session-client.js'
import { MAIN_USAGE_SOURCE } from '@packages/mica-web-shared/usage-source.js'

/**
 * mica 的对话 session 快照统计：直接扫描 ~/.mica/sessions/*.json（真实 AI 会话），
 * 聚合出与 code-by-wire 对齐的快照结构（会话数 / turns / tokens / 模型 / 活跃记录 / 每日 / 日历）。
 * 扫描器按文件完整 stat 签名增量缓存，避免单个文件变化时重读 200+ 个大文件。
 */

/** 会话目录：MICA_HOME 环境变量可覆盖，默认 ~/.mica/sessions */
function sessionsDir() {
  const micaHome = process.env.MICA_HOME
  return micaHome ? join(micaHome, 'sessions') : join(app.getPath('home'), '.mica', 'sessions')
}

/**
 * 统计投影的磁盘索引：与 sessions 目录同级（不进 sessions，否则会被当成会话文件）。
 * 上千个会话文件合计几百 MB，整份解析要好几秒；索引把「每个文件解析成什么」按签名
 * 缓存下来，进程重启后只解析变过的那些。
 */
function statsIndexFile() {
  return join(dirname(sessionsDir()), 'desktop-stats-index.json')
}

/**
 * 无会话用量的账本：与 sessions 目录同级（不是会话文件）。`mica commit` 这类一次性
 * 插件命令没有会话可写，用量落在这一份里，统计页把它当成「没有会话的插件请求」并入总量。
 */
function usageLedgerFile() {
  return join(dirname(sessionsDir()), 'usage-ledger.jsonl')
}

let broadcastStats = () => {}
const machineRegistry = createMachineRegistry({ directory: () => dirname(sessionsDir()) })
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
    if (cloudSessionsEnabled()) return
    void statsScanner.refreshAfterChange()
      .catch(() => logger('stats').warn('sync-metadata-refresh-failed', { code: 'read_failed' }))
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

let lastBroadcastAt = 0
const BROADCAST_INTERVAL_MS = 500

const statsScanner = createStatsScanner({
  directory: sessionsDir,
  indexFile: statsIndexFile,
  ledgerFile: usageLedgerFile,
  onRefreshError() { logger('stats').warn('metadata-refresh-failed', { code: 'read_failed' }) },
  onProgress(progress) {
    // 首次构建（升级后的第一次打开）会持续几秒：按节流把已有结果推给页面，
    // 侧栏与统计页因此是「逐渐填充」而不是先空白再一次性出现。
    if (!progress.building) {
      lastBroadcastAt = 0
      // 没读到任何变化，或者只是索引在补齐（没人新建会话）时不必让页面重读整份列表：
      // 每重读一次就是一次全量序列化 + 一次侧栏 diff。新增会话、会话追加写入都必须推。
      const changed = progress.metaChanged === true || (progress.parsedFiles || 0) > 0 || (progress.added || 0) > 0
      if (changed) broadcastStats('stats:changed', { reason: 'built', added: progress.added || 0 })
      return
    }
    const now = Date.now()
    if (now - lastBroadcastAt < BROADCAST_INTERVAL_MS) return
    lastBroadcastAt = now
    broadcastStats('stats:changed', {
      reason: 'progress',
      done: progress.done,
      total: progress.total,
      // 索引还在补齐（重启后第一次打开）：侧栏此刻已经有上一次的结果，别跟着每一批重读。
      partial: true
    })
  }
})

const lockDir = () => join(sessionsDir(), '.turn-locks')

const hasLiveTurnLease = createTurnLeaseProbe({ lockDir })

/** 直接改盘时握着 turn lease：检查与写之间起的一轮不会把这次改动覆盖回去。 */
const withTurnLease = createTurnLeaseRunner({ lockDir })

let metaInterrupted = { rows: null, key: '', value: null }
const sessionListVersions = createSessionListVersions()
const cloudListVersions = createSessionListVersions()
let cloudList = { signature: '', rows: [] }

function sessionTitle(sessionId) {
  const file = sessionFile(sessionId)
  if (!file) return null
  try {
    const fd = openSync(file, 'r')
    try {
      const head = Buffer.alloc(HEAD_BYTES)
      const bytes = readSync(fd, head, 0, HEAD_BYTES, 0)
      return readTopLevelString(head.toString('utf8', 0, bytes), 'title')
    } finally {
      closeSync(fd)
    }
  } catch {
    return null
  }
}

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

const projectStore = createSessionProjectsStore({
  directory: () => app.getPath('userData'),
  changed: notifySidebarLayoutChanged
})

const moveSession = createSessionMover({
  sessionFile, readProjects: projectStore.list, updateProjects: projectStore.update, setPin
})

/**
 * 侧栏的父子关系：拖一个会话到另一个会话上就写这里。只改会话树的形状，
 * 与 Pinned / 分组归属互不影响（子会话的分区跟着父会话走）。
 */
const setSessionParent = createSessionParentWriter({ sessionsDir, hasLiveTurnLease, withTurnLease })

function sessionFile(sessionId) {
  if (typeof sessionId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(sessionId)) return null
  return join(sessionsDir(), `${sessionId}.json`)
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

/** turn lease 目录：正在跑的 turn 在这里留下持有者 pid（见 session-lease.js）。 */
function turnLocksDir() {
  return join(sessionsDir(), '.turn-locks')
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

/**
 * 删除一个会话：磁盘上的会话文件、它的 turn lease 锁，以及宿主的侧栏元数据（置顶 /
 * 项目归属 / 手动排序）。会话文件不存在也继续清理元数据，好让悬空条目收敛掉。
 *
 * 正在跑的 turn 一律拒绝：本进程的 Chat turn 由 `isChatSessionRunning` 拦，另一个终端里
 * 跑同一个会话的 TUI 由 turn lease 的持有者存活判定拦——这两种情况下删文件都会让那一轮
 * 的落盘把它重新写回来。
 */
function deleteSession(sessionId) {
  if (!isValidSessionId(sessionId)) throw new Error('Invalid session id')
  // 只读副本不能在本机删除：同步把「本机文件不见了」推成一条墓碑，原机器上那条会话
  // 也跟着消失。删的是别人的记录，得在它自己的机器上删。
  refuseForeignSession(sessionId)
  if (isChatSessionRunning(sessionId) || hasLiveTurnLease(sessionId))
    throw new Error('Cannot delete a session while its turn is running')
  const { projects, sort } = projectStore.removeSession(sessionId)
  deleteSessionFiles({ directory: sessionsDir(), lockDir: turnLocksDir(), sessionId })
  return {
    pins: setPin(sessionId, false),
    projects: projects ?? emptyProjects(),
    sort
  }
}

/**
 * 扫描全部 session 轻量元数据，按最近更新降序。`interrupted` / `remoteRunning` 标记
 * 按次探测（见 isInterruptedSession：turn lease 的存活判定不能进扫描器的文件签名缓存，
 * 持有者可能在文件没变的情况下消失），但结果不变时要把数组与行对象的引用原样交回去——
 * 侧栏用引用相等来判断是否需要重渲染，每次 refresh 都换新数组会让它白刷一遍。
 */
async function scanMeta(options) {
  const rows = await statsScanner.scanMeta(options)
  if (options?.cachedOnly && metaInterrupted.rows === rows) return metaInterrupted.value
  // `interrupted`（running 但没人持锁 = 崩溃残留）与 `remoteRunning`（有活租约 =
  // 某个进程正在写这个会话，可能是另一个窗口/另一个运行时实例）是同一次探测的两种
  // 结论，所以每个会话只读一次锁文件，两个标记也一起进缓存键。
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

/** 扫描全部 session 统计（已按会话去重、按本地日聚合）。 */
function scan() {
  return statsScanner.scanStats()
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
  const candidates = (cloud ? await cloudSessionRows() : await scanMeta()).filter((row) => !since || row.updatedAtMs >= since)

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
    const file = cloud ? null : sessionFile(row.id)
    if (!cloud && !file) continue
    const text = cloud ? parseSessionText(await readCloudSnapshot(row.id)) : await statsScanner.readText(file)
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
    updatedAtMs: timestampMs(row.updatedAt), createdAtMs: timestampMs(row.createdAt),
    turnState: normalizedTurnState(row.turnState), model: row.model ?? null
  }))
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

export function registerStatsIpc() {
  ipcMain.handle('stats:search-sessions', (_event, payload = {}) => searchSessions(payload))
  ipcMain.handle('stats:read', async () => {
    const cloud = cloudSessionsEnabled()
    return {
      sessions: cloud ? await cloudUsageRows() : await scan(),
      progress: cloud ? { building: false, done: 0, total: 0 } : { ...statsScanner.progress },
      scannedAt: Date.now()
    }
  })
  ipcMain.handle('stats:session-detail', async (_event, { sessionId } = {}) => {
    const cloud = cloudSessionsEnabled()
    const file = cloud ? null : sessionFile(sessionId)
    if (!cloud && (!file || !existsSync(file))) throw new Error('Session not found')
    const raw = cloud ? await readCloudSnapshot(sessionId) : await readSessionUsageJson(file)
    const snap = raw.snapshot || {}
    const usageHistory = Array.isArray(snap.usageHistory) ? snap.usageHistory : []
    const subagentRecords = Array.isArray(snap.subagentUsageHistory)
      ? snap.subagentUsageHistory.filter((record) => record && typeof record === 'object')
      : []
    // 列表与详情必须共用同一个归属口径（见统计扫描器的归属表）：老 fork 文件里复制的
    // 用量记录归来源会话，详情不能把它们展示成自己的。
    const owned = cloud ? null : await statsScanner.ownedIdentities(sessionId)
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
      const rows = await cloudSessionRows()
      // The sidebar etag helper uses reference equality; reuse only if rows are identical.
      const signature = JSON.stringify(rows)
      if (cloudList.signature !== signature) cloudList = { signature, rows }
      return cloudListVersions(cloudList.rows, options)
    }
    const sessions = await scanMeta({
      staleWhileRevalidate: options.refresh !== true,
      cachedOnly: options.cachedOnly === true && options.refresh !== true
    })
    return sessionListVersions(sessionSync.project(sessions, machineRegistry.view()), options)
  })
  // 会话行上的插件标记（标签色点等）：宿主只提供通用读写面，具体有哪些、叫什么由插件决定。
  ipcMain.handle('stats:list-annotations', () => listSessionAnnotations())
  ipcMain.handle('stats:set-annotation', (_event, payload = {}) => setSessionAnnotation(payload))
  ipcMain.handle('stats:session-title', async (_event, { sessionId } = {}) => {
    if (cloudSessionsEnabled()) return (await cloudSessionClient().detail(sessionId))?.title || null
    return sessionTitle(sessionId)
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
  // 会话树的父子关系（拖进 / 拖出另一个会话）：写盘后通知页面重读，索引按文件签名重扫。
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
      // 改层级会整份重写这条会话文件（`parentSessionId` 是文件里的字段），同步会把它推回
      // 原机器——只读副本不动。反过来把本机会话挂到副本下面只写本机这条，不用禁。
      refuseForeignSession(payload?.sessionId)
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
