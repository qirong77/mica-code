import { createPanelTiming } from './panel-timing'
import { clipboard, ipcMain } from 'electron'
import { prewarmFileMentions } from '@packages/mica-file-mentions/index.js'
import { registerChatHostIpc } from './chat-host-ipc.js'
import { resolveMicaHome } from '@packages/mica-config/index.js'
import { spawn } from 'child_process'
import { randomUUID } from 'crypto'
import { realpathSync } from 'fs'
import { isAbsolute, resolve } from 'path'
import { verifyCloudChatHost } from './chat-cloud-host.js'
import { resolveMicaExecutable } from './mica-cli'
import { logger } from './log'
import { filterCurrentThinking } from './chat-thinking'
import { historyPage } from './chat-history-page'
import { createCloudTurnReader, createExternalTurnReader } from './chat-follow.js'
import { readCloudLiveTurn } from '@packages/mica-session/cloudLiveTurn.js'
import {
  connectLocalHostControl,
  localHostControlPath
} from '@packages/mica-session/localHostControl.js'
import { MICA_METHODS } from '@packages/mica-runtime/codexProtocol.js'
import { isDirectory } from './cwd-utils'
import {
  appendBufferedEvent,
  buildAppServerArgs,
  buildTurnStartParams,
  CHAT_MCP_INIT_TIMEOUT_MS,
  codexNotificationToEvent,
  createChatEventPacer,
  tokensFromCodexUsage
} from './chat-events'
import { savePastedImage } from './chat-images'
import { stripControlSockets } from './control-env'
import { forkSessionSnapshot, forkSessionSnapshotAtMessage } from './chat-session-actions'
import {
  IDLE_MAX_KEEP,
  IDLE_REAP_MS,
  isHostActivityRequest,
  noteHostMessageActivity,
  resolveIdleReap
} from './chat-idle'
import {
  canReplayAfterTurn,
  createChatQueue,
  mergeQueuedItems,
  resolveBusyDispatch,
  resolveMaintenanceDispatch
} from './chat-queue'
import { resolveWarmAction } from './chat-warm'
import { resolveHostRole, shouldReplaceHostForRole } from './chat-host-role'
import {
  createHostSpawnSingleFlight,
  hostFailureBackoffMs,
  hostSpawnKey,
  residentHostLimit
} from './chat-host-lifecycle'
import { requestHostTask, settlePendingHostRequests } from './chat-host-requests'
import { createPanelReads, createPanelViewCache } from './chat-panel-cache'
import { resolvePanelRunId, resolveSessionMenuRunId } from './chat-panel-routing'
import { createCompletedRunCache } from './chat-replay-cache'
import { createSubagentDisplay } from './chat-subagent-display'
import { unwrapHostResult } from './chat-capabilities'
import { appendInputHistory, readInputHistory } from './input-history'
import { isValidSessionId } from './session-delete'
import { currentMachineId, rejectForeignSession } from './session-origin'
import {
  protocolForProviderId,
  readDefaultMeta,
  cloudSessionsEnabled,
  cloudSessionClient,
  createChatSessionRead,
  readMicaConfig,
  readSessionCwd
} from './chat-session-read'
export { sessionExists } from './chat-session-read'
import { listModels, listRoles, micaCliEnv } from './chat-commands'
import { isSubagentSessionId, notifySessionListChanged } from './stats'
import { browserOwnerEnv } from './browser-control'
import { terminalOwnerEnv } from './terminal-control'
import {
  DESKTOP_ORIGIN_ENV,
  writeSessionMcpConfig
} from './session-mcp-config'
import { buildPluginMcpServers } from './plugin-mcp-config.js'
import { localSessionStore, localSessionOwner, changeLocalSession } from './local-session.js'
import { applyBuiltinSessionTags } from './session-annotations.js'

/**
 * Mica chat service: one resident `mica app-server` process per chat node
 * streams NDJSON run-JSON events to the renderer across many turns, so
 * repeated messages skip process startup, session reload and MCP re-init, and
 * queued inputs get real after_iteration injection (Shift+Tab in the app).
 * The host owns the queue; chat:start forwards requests over its stdin and the
 * host acknowledges queue state via `queued`/`queue_state` events.
 *
 * A run is keyed by the chat node that spawned it. The workspace lives in the host
 * (see ui-state.js), so every page shows the *same* nodes and the same run: a second
 * tab/window is just another view of it, not a separate observer that has to be
 * attached by session. Every client shares one SSE broadcast.
 *
 * Session history is read through chat-session-read so the chat view can restore
 * past conversations in either storage mode. Turn lifecycle notifications reuse the local
 * notify server (same HTTP protocol the mica plugin uses), so sidebar dots and
 * unread badges work exactly like PTY-hosted mica sessions.
 */

const NOTIFY_TIMEOUT_MS = 1500
const ABORT_FORCE_KILL_MS = 5000
/** 停止时取回排队消息的等待上限：这是交互动作，不该为一条可能不存在的队列陪等。 */
const ABORT_RECALL_TIMEOUT_MS = 1500
/**
 * 关宿主的宽限：app-server 退出前要把会话租约交还（云端那是一次真实的 DELETE 请求）。
 * 以前 500ms 就 SIGKILL，收尾被截断，租约一直留到 TTL 过期（30s），期间下一次发送会被
 * 报成「该会话正在另一个窗口或终端运行」。宽限期后先 SIGTERM 走同一套收尾，再不退才 SIGKILL。
 */
const HOST_SHUTDOWN_GRACE_MS = 4000
const HOST_TERMINATE_SIGKILL_MS = 1500
const MAX_STDERR_CHARS = 32 * 1024
const MAX_QUEUED_RUNS = 50

function buildSpawnEnv(owner = null, { unattended = false } = {}) {
  // socket 只属于运行时自己：留着等于给 agent 一条绕过 Host/Origin 校验的旁路
  const reachable = stripControlSockets(micaCliEnv())
  return {
    ...reachable,
    MICA_CLI_PATH: process.env.MICA_CLI_PATH,
    // 这个进程是桌面端拉起来的 app-server：插件据此提供只有桌面宿主能兑现的能力
    // （运行条件探测、系统设置跳转）。CLI / TUI / exec 不会带这个标记。
    // 注意别用 MICA_DESKTOP_HOST：那是运行时的绑定地址，同名会让两边互相踩。
    MICA_PLUGIN_DESKTOP_HOST: '1',
    // 无人值守的一轮（定时任务）：仍然保留桌面能力，但不给 `ctx.ask`——
    // 没有页面能回答，问了只会把这一轮拖到超时。
    ...(unattended ? { MICA_PLUGIN_UNATTENDED: '1' } : {}),
    MICA_MCP_INIT_TIMEOUT_MS: String(CHAT_MCP_INIT_TIMEOUT_MS),
    // 受控浏览器按 owner 归属：agent 用它开出来的窗口会挂到对应会话的图标上。
    // 地址（MICA_BROWSER_URL）由运行时的环境继承，这里只补「这一轮是谁」。
    ...browserOwnerEnv(owner),
    // 终端控制同理：agent 开的终端挂到这一轮所属的会话上
    ...terminalOwnerEnv(owner)
  }
}

// nodeId -> resident chat host. The key is the chat node that spawned it and never
// changes. The run lives until its page is closed (chat:dispose), the idle reaper
// collects it (chat-idle.js), or the host exits.
const runs = new Map()
const residentRuns = new Set()
const hostSpawns = createHostSpawnSingleFlight()
const hostSpawnFailures = new Map()
let idleReaper = null
const IDLE_SWEEP_MS = 60 * 1000
const commitRuns = new Map() // commitId -> { child, buffer, stderr }
// Explicit after_turn inputs are queued here and replayed as turn/start once
// the current turn completes. Every busy Enter/Tab/Shift+Tab from the composer
// now carries after_iteration and is forwarded to the host as turn/steer
// instead (fastest path), so this local queue is no longer the default.
const queuedRuns = createChatQueue(MAX_QUEUED_RUNS)
const completedRuns = createCompletedRunCache() // nodeId -> recently finished replay state
const pluginRunWaiters = new Map()
const cloudMetaCache = new Map()
const CLOUD_META_CACHE_MS = 750
let notifyServer = null

function hostFailureKey(id, sessionId) {
  return sessionId || id
}

function pruneResidentRuns() {
  for (const run of residentRuns) {
    if (run.disposed || run.child?.exitCode !== null) residentRuns.delete(run)
  }
}

function hostFailureMessage(failure, now = Date.now()) {
  const seconds = Math.max(1, Math.ceil((failure.retryAt - now) / 1000))
  return `会话宿主连续启动失败，${seconds} 秒后自动重试。${failure.message ? ` ${failure.message}` : ''}`
}

function rememberHostFailure(key, error) {
  const previous = hostSpawnFailures.get(key)
  const attempts = (previous?.attempts || 0) + 1
  const delayMs = hostFailureBackoffMs(attempts)
  const failure = {
    attempts,
    delayMs,
    retryAt: Date.now() + delayMs,
    message: error instanceof Error ? error.message : String(error || '未知错误')
  }
  hostSpawnFailures.set(key, failure)
  logger('host').warn('host.spawn-backoff', {
    key,
    attempts,
    delayMs,
    error: failure.message
  })
}

function clearHostFailure(key) {
  hostSpawnFailures.delete(key)
}

/** 这个 run 属于哪个 session（还没绑定会话时是请求里带的那一个）。 */
function runSessionId(run) {
  return run?.sessionId || run?.requestedSessionId || null
}

/** 后台插件会话可带的内置标签：去空、去重；空列表等于不自动打标。 */
function sessionTagsOf(value) {
  return Array.isArray(value)
    ? [...new Set(value.map((tag) => String(tag ?? '').trim()).filter(Boolean))]
    : []
}

/**
 * 第一轮 `turn/started` 带上真实 sessionId 后给这条会话打上插件要求的标签。
 * 只做一次；写入失败记日志，不打断正在运行的一轮。
 */
function applyRunSessionTags(run, sessionId) {
  if (!sessionId || !run?.autoSessionTags?.length || run.autoSessionTagsApplied) return
  run.autoSessionTagsApplied = true
  try {
    const result = applyBuiltinSessionTags({ sessionId, tags: run.autoSessionTags })
    if (result?.ok === false) {
      logger('chat').warn('session-tags-apply-failed', {
        sessionId,
        error: result.error || '未知错误'
      })
    }
  } catch (error) {
    logger('chat').warn('session-tags-apply-failed', {
      sessionId,
      error: error instanceof Error ? error.message : String(error)
    })
  }
}

/**
 * 收尾通知要不要「不亮未读」：子代理是模型派出去的活，跑完不亮未读（与侧栏同一口径，
 * 见 session-state.js）——它的完成无人会去点开「看过」，只会给 dock 留一个找不到对象的
 * 未读计数。报错仍照常亮（红点那条判定排在子代理豁免之前），判定时读不到元数据也按
 * 普通会话来。
 */
function quietForSubagent(extra, sessionId) {
  if (!sessionId) return extra
  try {
    if (isSubagentSessionId(sessionId)) extra.silent = true
  } catch {
    // 元数据读不到不该影响这一轮的收尾
  }
  return extra
}

function settlePluginRun(id, run, payload) {
  if (!run?.pluginTurn) return
  const waiters = pluginRunWaiters.get(id)
  const waiter = waiters?.shift()
  if (!waiter) return
  if (!waiters.length) pluginRunWaiters.delete(id)
  waiter.resolve({
    ...payload,
    sessionId: runSessionId(run),
    status: payload.aborted
      ? 'aborted'
      : !payload.error && payload.exitCode === 0
        ? 'completed'
        : 'failed',
    ...(payload.error ? { message: payload.error } : {})
  })
}

function failPluginRuns(id, message) {
  const waiters = pluginRunWaiters.get(id)
  if (!waiters) return
  pluginRunWaiters.delete(id)
  for (const waiter of waiters) waiter.resolve({ status: 'failed', sessionId: null, message })
}

function rejectWrongChatSession(run, requested) {
  const bound = runSessionId(run)
  if (bound && requested && bound !== requested) {
    return { ok: false, error: '当前页签与请求的会话不匹配，请重新打开这条对话。' }
  }
  if (cloudMode()) return null
  return rejectForeignSession(requested || bound)
}

/**
 * 已经有页签在服务这条会话时返回它的 chat id：动作要落到同一个 host 上，否则同一个会话
 * 会有两个进程各自持有一份快照（页签那份才是用户正在看的）。进程没起来也没关系——
 * `ensureCapabilityRun` 会在同一个 id 上补起一个。
 */
function liveRunIdForSession(sessionId) {
  if (!sessionId) return ''
  for (const [id, run] of runs) {
    if (runSessionId(run) === sessionId) return id
  }
  return ''
}

/**
 * 正在服务这条会话的常驻 host（stdin 可写才算活）：改名、换目录必须交给它，直接改盘会被
 * 它下一次保存覆盖。与 `liveRunIdForSession` 的差别是它要求进程还活着。
 */
function liveRunForSession(sessionId) {
  if (!sessionId) return null
  for (const run of runs.values()) {
    if (run.sessionId !== sessionId && run.requestedSessionId !== sessionId) continue
    if (!run.child?.stdin?.writable) continue
    return run
  }
  return null
}

function queuedItems(id, run) {
  // 维护窗口（宿主占着会话做一段耗时工作，例如会话压缩）开着时，这条等的是窗口
  // 收尾而不是迭代边界；窗口关上之后（宿主报 active:false）就不再挂这个标记，
  // 排队行的时机芯片要跟着回落到正常文案，否则会一直说「等压缩结束」。
  const hold = run?.maintenance || null
  return queuedRuns.values(id).map((item, index) => {
    const waitingFor = hold && item.payload?.waitingFor === 'maintenance' ? 'maintenance' : ''
    const waitingLabel = hold?.label || item.payload?.waitingLabel || ''
    return {
      id: item.payload?.clientMessageId || `queued:${id}:${index}`,
      text: item.payload?.prompt || '',
      position: index + 1,
      queueMode: 'after_turn',
      // 队列项的创建时刻：渲染层恢复后队列项与历史行的 id 对不上时，只能用
      // 「最后一条用户消息是不是在它之后送出的」判断这条是否已经投递。
      ...(Number.isFinite(item.queuedAt) ? { queuedAt: item.queuedAt } : {}),
      ...(waitingFor ? { waitingFor } : {}),
      ...(waitingFor && waitingLabel ? { waitingLabel } : {})
    }
  })
}

// Merge the local after_turn queue with the host-side after_iteration queue.
// The single-slot rule means at most one of the two is ever non-empty.
function allQueuedItems(id, run) {
  return mergeQueuedItems(id, run?.hostPending, queuedItems(id, run))
}

/** Host 队列通知里的条目：保留这条第一次被看到的时间，重推不刷新。 */
function hostPendingItems(run, params, now = Date.now()) {
  const previous = new Map((run.hostPending || []).map((item) => [item?.id, item?.queuedAt]))
  const raw = Array.isArray(params.pending)
    ? params.pending
    : params.input
      ? [params.input]
      : []
  return raw.map((item) => {
    const queuedAt = previous.get(item?.id)
    return {
      ...item,
      queuedAt: Number.isFinite(queuedAt)
        ? queuedAt
        : Number.isFinite(item?.queuedAt)
          ? item.queuedAt
          : now
    }
  })
}

function rememberUiSteer(run, params) {
  const candidates = [
    params?.input,
    ...(Array.isArray(params?.pending) ? params.pending : [])
  ]
  const input = candidates.find((item) => item?.source === 'ui' && typeof item.id === 'string')
  if (input) run.steerMessageId = input.id
}

/**
 * 最近一次的任务快照（后台 shell 任务 / 运行中 subagent）。它们刻意不进事件缓冲
 * （频繁快照会把 text/step_finish 挤掉），但要随 `chat:is-running` 一起回给客户端：
 * 中途附着上来的第二个页签否则会漏掉这一轮里已经推过的那次快照，dock 一直空着。
 */
function runSnapshots(run) {
  return Object.values(run?.lastSnapshots || {})
}

function pushQueueState(id, run) {
  if (run?.sender && !run.sender.isDestroyed()) {
    const items = allQueuedItems(id, run)
    run.sender.send('chat:queue-state', {
      id,
      sessionId: runSessionId(run),
      queuedCount: items.length,
      queuedItems: items
    })
  }
}

const QUEUE_RECALL_FAILED = '该消息已开始发送或已不在队列中'

/**
 * Recall (撤回) a queued message — the CLI's shift + ←. Two slots can hold it:
 * the local after_turn queue (explicit requests only) and the host's
 * after_iteration slot. The host slot lives inside the app-server process, so
 * it can only be emptied through `mica/queue/recall`; both must be recallable,
 * otherwise a busy Enter/Tab would look permanent in the app while the CLI can
 * always take it back.
 */
async function recallQueuedRun(sender, id, clientMessageId) {
  const run = runs.get(id)
  if (run?.child) run.sender = sender
  const fail = (error) => {
    // Same merged view as `chat:queue-state`: a failed recall must report the
    // queue as it currently stands (and never drop the other slot's row).
    const items = allQueuedItems(id, run)
    return { ok: false, error, queuedCount: items.length, queuedItems: items }
  }
  if (!clientMessageId || typeof clientMessageId !== 'string') {
    return fail('排队消息 id 缺失')
  }
  const removed = queuedRuns.remove(
    id,
    (item) => item.sender === sender && item.payload?.clientMessageId === clientMessageId
  )
  let text = removed?.payload?.prompt || ''
  if (!removed) {
    const response = await hostTaskRequest(run, 'mica/queue/recall', { clientMessageId })
    if (!response?.ok) return fail(response?.error || QUEUE_RECALL_FAILED)
    const input = response.result?.input
    if (!input) return fail(response.result?.message || QUEUE_RECALL_FAILED)
    text = input.text || ''
  }
  const items = allQueuedItems(id, run)
  return {
    ok: true,
    id: clientMessageId,
    text,
    queuedCount: items.length,
    queuedItems: items
  }
}

export function setChatNotifyServer(server) {
  notifyServer = server
}

export function isChatSessionRunning(sessionId) {
  if (!sessionId) return false
  return [...runs.values()].some(
    (run) => run.running && (run.sessionId === sessionId || run.requestedSessionId === sessionId)
  )
}

/**
 * 另一个进程（第二个运行时实例，或终端里的 TUI / `mica exec`）是否正持有该 session 的
 * turn lease。桌面 host 自己从不取 lease——它的 turn 跑在 spawn 出去的 app-server 子进程里，
 * 由那个子进程持锁——所以本进程里跑着的会话由 `isChatSessionRunning` 拦，这里管的是别处。
 */
const hasLiveTurnLease = (id, exceptPid) => {
  const owner = localSessionOwner(id)
  return !!owner && owner.pid !== exceptPid
}

/**
 * 会话级的「正在别处运行」判定。工作区在运行时只有一份，所以本进程里同一个会话不会同时挂
 * 在两个节点上（`isChatSessionRunning` 只是防御性的一层）；真正会撞上的是另一个进程持着
 * turn lease。调用点只在本节点空闲、准备发起新 turn 时才问它，因此不与「本节点自己的 run」重叠。
 */
function sessionBusyElsewhere(sessionId) {
  if (!sessionId) return null
  if (isChatSessionRunning(sessionId)) return '该会话正在另一个窗口里运行，请等待完成后再发送'
  // CloudSessionStore owns the authoritative lease. Do not inspect the local
  // SQLite lease here: it is disabled in cloud mode and would either reject a
  // valid turn or give a false sense of exclusivity.
  if (cloudMode()) return null
  if (hasLiveTurnLease(sessionId)) return '该会话正在另一个窗口或终端运行，请等待完成后再发送'
  return null
}

const cloudMode = cloudSessionsEnabled
const readSessionById = createChatSessionRead()
export const invalidateChatSession = readSessionById.invalidate
/** 这条会话当时用的 provider：协议映射与 api_base 都从它来（找不到就是没有）。 */
function configuredProvider(providerId) {
  return readMicaConfig().providers.find((provider) => provider.id === providerId)
}

function forkSession(sessionId) {
  if (!isValidSessionId(sessionId)) throw new Error('Invalid session id')
  // 运行中照样可以 Fork：复制的是最近一次已落盘的检查点快照（独立会话、独立文件），
  // 运行中的轮次在另一个进程里继续写源会话，互不干扰。forkSessionSnapshot 会把
  // 运行态字段（activeTurn 等）从副本里摘掉，副本以 completed 状态起步。
  const source = localSessionStore().load(sessionId)
  if (!source) throw new Error('Session not found')
  if (source?.id !== sessionId) throw new Error('Invalid session')

  const id = randomUUID()
  const fork = forkSessionSnapshot(source, id)
  // fork 是本机新建的会话：源可能是外机会话，继承它的归属会让新会话在本机起不了轮。
  const machineId = currentMachineId()
  if (machineId) fork.originMachineId = machineId
  localSessionStore().save(fork)
  notifySessionListChanged()
  return { id: fork.id, title: fork.title, cwd: fork.cwd }
}

/** 从某一条助手消息节点分叉：只复制到该节点为止的历史，并挂成源会话的 fork 子会话。 */
function forkSessionAtMessage(sessionId, target) {
  if (!isValidSessionId(sessionId)) throw new Error('Invalid session id')
  // 同整份 Fork：运行中分叉到某个已完成消息是安全的——该节点在磁盘快照里已有
  // 定格的历史，正在跑的那一轮在源会话继续，不读副本也不写副本。
  const source = localSessionStore().load(sessionId)
  if (!source) throw new Error('Session not found')
  if (source?.id !== sessionId) throw new Error('Invalid session')

  const id = randomUUID()
  const fork = forkSessionSnapshotAtMessage(source, id, target)
  const machineId = currentMachineId()
  if (machineId) fork.originMachineId = machineId
  localSessionStore().save(fork)
  notifySessionListChanged()
  return {
    id: fork.id,
    title: fork.title,
    cwd: fork.cwd,
    parentSessionId: fork.parentSessionId,
    forkedFromSessionId: fork.forkedFromSessionId
  }
}

function postNotify(terminalId, type, extra = {}) {
  if (!notifyServer) return
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), NOTIFY_TIMEOUT_MS)
  void fetch(`${notifyServer.baseUrl}/v1/terminals/${encodeURIComponent(terminalId)}/events`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${notifyServer.token}`
    },
    body: JSON.stringify({ v: 1, type, terminalId, ts: Date.now(), ...extra }),
    signal: controller.signal
  })
    .catch(() => {
      // Fire-and-forget; chat keeps working even if the notify side is busy.
    })
    .finally(() => clearTimeout(timer))
}

/** 旧窗口的 commit 载荷没有会话字段：让它刷新，而不是猜它想提交哪条会话的仓库。 */
const COMMIT_STALE_CLIENT_HINT =
  '。这个窗口的提交入口拿不到会话归属，请刷新窗口或重新打开这条会话后再试。'

/**
 * commit 的目标校验：这一刀同时管三件事——收的是**本机这条会话**、页签与申报的会话是同一条、
 * 提交的目录就是这条会话的工作目录。任何一条不成立都不起进程。
 *
 * 载荷契约（新页面）：`id` 是页签 id，`sessionId` 字段**必须存在**，草稿传 `null`。
 * 旧窗口只有 `sessionId = 页签 id`、或者干脆没有这个字段——一律让它刷新：那条通路既核不出
 * 归属，也分不清草稿与外机会话，不能靠猜。
 *
 * 返回 `{ sessionId, expectedCwd }` 或 `{ error }`。`sessionId` 为空表示草稿（没有会话可核），
 * `expectedCwd` 是这条会话**已知**的工作目录（会话快照里的 cwd，其次活 run 的 cwd）。
 *
 * 导出是为了能在不起进程的前提下测这几条判定（`run` 用合成的宿主对象注入）。
 */
export function resolveCommitTarget(payload = {}, { run } = {}) {
  const nodeId = typeof payload.id === 'string' ? payload.id.trim() : ''
  if (!nodeId) return { error: `commit 请求缺少页签 id${COMMIT_STALE_CLIENT_HINT}` }
  if (!Object.prototype.hasOwnProperty.call(payload, 'sessionId')) {
    return { error: `commit 请求缺少会话字段${COMMIT_STALE_CLIENT_HINT}` }
  }
  const raw = payload.sessionId
  if (raw !== null && typeof raw !== 'string') {
    return { error: `commit 请求的会话 id 无效${COMMIT_STALE_CLIENT_HINT}` }
  }
  const claimed = raw ? raw.trim() : ''
  if (raw !== null && !isValidSessionId(claimed)) {
    return { error: `commit 请求的会话 id 无效${COMMIT_STALE_CLIENT_HINT}` }
  }

  const liveRun = run === undefined ? runs.get(nodeId) : run
  const live = runSessionId(liveRun) || ''
  // 页签里的宿主服务的是另一条会话（换了会话、或者页面记错了）：动作和归属都会落到错的
  // 那条上，宁可拒绝。两者都指向同一条时才算「对得上」。
  if (claimed && live && claimed !== live) {
    return {
      error:
        '这个页签的宿主正在服务另一条会话，不能按页面上申报的会话提交。' +
        '请刷新窗口或重新打开这条会话后再试。'
    }
  }
  const sessionId = claimed || live
  if (!sessionId) {
    return { sessionId: '', ...(liveRun?.cwd ? { expectedCwd: liveRun.cwd } : {}) }
  }
  const stored = Boolean(sessionId) && Boolean(localSessionStore().statSignature(sessionId))
  // 非空 sessionId 必须真有存档，或者正是活 run 服务的那条（刚绑定、还没落盘）。
  if (!stored && live !== sessionId) {
    return {
      error:
        '这条会话在本机找不到存档（可能刚被移走或还没保存），不能按它提交。' +
        '请刷新窗口或重新打开这条会话后再试。'
    }
  }
  const expectedCwd = (stored ? readSessionCwd(sessionId) : null) || liveRun?.cwd
  if (!expectedCwd) return { error: '无法确认会话的工作目录，请重新打开会话后再提交。' }
  return { sessionId, expectedCwd }
}

/** 两个路径是否指向同一个目录（符号链接与 `..` 都算同一处）。拿不到的返回 true。 */
function isSameDirectory(a, b) {
  if (!a || !b) return true
  const real = (value) => {
    try {
      return realpathSync(value)
    } catch {
      return resolve(value)
    }
  }
  return real(a) === real(b)
}

function validatedLocalCwd(value) {
  if (typeof value !== 'string' || !isAbsolute(value) || !isDirectory(value))
    throw new Error('请选择在当前 Desktop 主机上存在的绝对工作目录')
  return realpathSync(value)
}

async function cloudWorkspace(sessionId, requested, fallback) {
  if (!sessionId)
    return { cwd: validatedLocalCwd(requested || fallback || process.cwd()), role: 'default' }
  const session = await cloudSessionClient().meta(sessionId)
  if (session.id !== sessionId) throw new Error('云会话服务返回了不匹配的会话')
  const cwd = validatedLocalCwd(session.cwd)
  if (requested && !isSameDirectory(cwd, validatedLocalCwd(requested)))
    throw new Error('工作目录与云会话记录不符，请先通过切换目录更新会话')
  return {
    cwd,
    role: typeof session.role === 'string' && session.role.trim() ? session.role.trim() : 'default'
  }
}

const cloudWorkspaceReads = new Map()
function cloudWorkspaceFor(sessionId, requested, fallback) {
  const key = JSON.stringify([sessionId, requested || '', fallback || ''])
  let pending = cloudWorkspaceReads.get(key)
  if (!pending) {
    pending = cloudWorkspace(sessionId, requested, fallback).finally(() => {
      if (cloudWorkspaceReads.get(key) === pending) cloudWorkspaceReads.delete(key)
    })
    cloudWorkspaceReads.set(key, pending)
  }
  return pending
}

function withCloudWorkspace(id, payload, runAction) {
  if (!cloudMode()) return runAction(payload)
  return (async () => {
    const run = runs.get(id)
    try {
      const sessionId = payload.sessionId || runSessionId(run) || ''
      const mismatch = rejectWrongChatSession(run, sessionId)
      if (mismatch) return mismatch
      // A resident host already passed the cloud workspace check when it was
      // spawned and keeps the validated cwd/role for its lifetime. Re-reading
      // session meta for every panel view added ~500ms to an otherwise local
      // host round trip and caused duplicate network work across panels.
      if (sessionId && run?.child?.stdin?.writable && runSessionId(run) === sessionId) {
        if (
          payload.cwd &&
          run.cwd &&
          !isSameDirectory(validatedLocalCwd(payload.cwd), validatedLocalCwd(run.cwd))
        )
          throw new Error('工作目录与当前会话宿主不符，请先切换目录')
        return runAction({
          ...payload,
          sessionId,
          cwd: run.cwd,
          sessionRole: run.role
        })
      }
      const workspace = await cloudWorkspaceFor(sessionId, payload.cwd, run?.cwd)
      const current = runs.get(id)
      if (
        current &&
        (rejectWrongChatSession(current, sessionId) || (!sessionId && runSessionId(current)))
      )
        return { ok: false, error: '工作目录校验期间会话已切换，请重试' }
      return runAction({
        ...payload,
        sessionId,
        cwd: workspace.cwd,
        sessionRole: workspace.role
      })
    } catch (error) {
      return { ok: false, error: error.message }
    }
  })()
}

/**
 * 插件面板、预热和能力读取可以在用户发消息前先启动宿主。它们原来的载荷没有角色，
 * 会先按 default 起一个进程；紧接着发送带「项目开发」等角色的消息又被迫重启，
 * 所有还在等待握手的请求就一起变成「chat host 已关闭」。
 *
 * 同一会话的角色读取要合并，避免几个面板同时打开时各发一次 meta 请求。
 */
const storedHostRoleReads = new Map()
function storedSessionRole(sessionId) {
  let pending = storedHostRoleReads.get(sessionId)
  if (!pending) {
    pending = readSessionById(sessionId)
      .then((result) => result?.meta?.role)
      .catch(() => 'default')
      .finally(() => storedHostRoleReads.delete(sessionId))
    storedHostRoleReads.set(sessionId, pending)
  }
  return pending
}

async function startCommitRun(sender, commitId, payload) {
  const cwd = cloudMode()
    ? (() => {
        try {
          return validatedLocalCwd(payload.cwd)
        } catch {
          return ''
        }
      })()
    : typeof payload.cwd === 'string' && payload.cwd.trim()
      ? payload.cwd.trim()
      : ''
  if (!cwd) return { ok: false, error: '缺少工作目录' }
  if (commitRuns.has(commitId)) return { ok: false, error: 'commit 任务已存在' }
  let target
  if (cloudMode()) {
    const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : ''
    if (!sessionId) return { ok: false, error: '云会话 commit 需要会话 id' }
    try {
      const meta = await cloudSessionClient().meta(sessionId)
      target = { sessionId, expectedCwd: meta?.cwd }
      if (!target.expectedCwd)
        return { ok: false, error: '云会话没有可确认的工作目录，不能执行 commit' }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  } else target = resolveCommitTarget(payload)
  if (target.error) return { ok: false, error: target.error }
  // commit 只动**本机** `cwd` 那个仓库。会话由另一台电脑创建时，cwd 指的是那台电脑
  // 上的目录：在这里跑等于把本机同名路径的仓库当成那份工作提交并推送出去。
  const sessionId = target.sessionId || ''
  const foreign = cloudMode() ? null : rejectForeignSession(sessionId)
  if (foreign) return foreign
  // 菜单可能是几分钟前开的（页签在这期间换了会话、会话换了目录）：真正的 cwd 与请求的
  // 不一致时，提交的会是另一个仓库。两边都拿得到就要求是同一个真实目录。
  if (!isSameDirectory(target.expectedCwd, cwd)) {
    return {
      ok: false,
      error: `这次提交指向 ${cwd}，但这条会话的工作目录是 ${target.expectedCwd}。请刷新窗口或重新打开菜单后再试。`
    }
  }

  const mica = resolveMicaExecutable({ requireExplicit: cloudMode() })
  if (!mica) return { ok: false, error: '未找到 mica CLI，请先安装并确保 ~/.local/bin/mica 可用' }

  let child
  try {
    child = spawn(
      mica,
      // One-shot commit: the commit plugin collects the git changes, asks its
      // own configured model once for the message, then runs add/commit/push.
      // No multi-turn loop, no agent.
      ['commit', '--format', 'json', '--dir', cwd],
      {
        cwd,
        env: buildSpawnEnv(sessionId || null),
        stdio: ['ignore', 'pipe', 'pipe']
      }
    )
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }

  const run = { child, buffer: '', stderr: '' }
  commitRuns.set(commitId, run)
  const send = (channel, extra) => {
    if (!sender.isDestroyed()) sender.send(channel, { commitId, ...extra })
  }

  child.stderr.on('data', (chunk) => {
    run.stderr = `${run.stderr}${chunk.toString()}`.slice(-MAX_STDERR_CHARS)
  })

  child.stdout.on('data', (chunk) => {
    run.buffer += chunk.toString()
    run.buffer = run.buffer.slice(-MAX_STDERR_CHARS)
  })

  const finish = (exitCode, signal, error) => {
    if (!commitRuns.has(commitId)) return
    commitRuns.delete(commitId)
    const result = parseCommitResult(run.buffer)
    if (result?.ok) {
      const summary = [
        result.pushed
          ? `已提交并推送 \`${result.commitHash}\`  ${result.subject || ''}`
          : `已提交 \`${result.commitHash}\`，未找到远程分支  ${result.subject || ''}`
      ]
      if (result.commitMessage && result.commitMessage.split('\n').length > 1) {
        summary.push(result.commitMessage.split('\n').slice(1).join('\n').trim())
      }
      send('chat:commit-exit', {
        exitCode,
        signal,
        summary: summary.filter(Boolean).join('\n'),
        result
      })
      return
    }
    send('chat:commit-exit', {
      exitCode,
      signal,
      ...(error
        ? { error: String(error).slice(0, 1000) }
        : result?.error || (exitCode && run.stderr.trim())
          ? { error: String(result?.error || run.stderr.trim()).slice(0, 1000) }
          : exitCode
            ? { error: `commit 未成功完成（code ${exitCode}）` }
            : { error: 'commit 输出格式异常，请更新 mica CLI' })
    })
  }

  child.on('error', (error) =>
    finish(null, null, error instanceof Error ? error.message : String(error))
  )
  child.on('close', (exitCode, signal) => finish(exitCode, signal))
  return { ok: true }
}

function parseCommitResult(buffer) {
  const line = buffer
    .split('\n')
    .map((item) => item.trim())
    .filter(Boolean)
    .at(-1)
  if (!line) return null
  try {
    const parsed = JSON.parse(line)
    return parsed && typeof parsed === 'object' && 'ok' in parsed ? parsed : null
  } catch {
    return null
  }
}

async function startRun(sender, id, payload, restartCount = 0) {
  // 外机会话不能在这台电脑起一轮：本机没有那段历史的运行上下文。
  let existing = runs.get(id)
  const foreign = rejectWrongChatSession(existing, payload?.sessionId)
  if (foreign) return foreign
  const prompt = String(payload.prompt || '').trim()
  if (!prompt) return { ok: false, error: '消息内容为空' }

  if (!existing && payload.sessionId) {
    const liveId = liveRunIdForSession(payload.sessionId)
    if (liveId && liveId !== id) return startRun(sender, liveId, payload)
  }
  // 附着的外部宿主在轮次结束后 socket 会收起（连接随之关闭）；在它还没被回收的
  // 间隙里发送，不要往一条正在断开的连接上写——直接换回桌面自己的宿主。
  if (existing?.external && !existing.running) {
    disposeHost(id)
    existing = undefined
  }
  // 会话正跑在本机另一条进程里（subagent 的子宿主 / 终端里的 app-server）：先附着，
  // 接下来这一条发送就走普通 run 的排队 / steer / turn/start 路径。
  if (!existing && payload.sessionId) {
    const attached = await maybeAttachLocalHost(id, sender, payload.sessionId).catch(() => null)
    if (attached) existing = attached
  }

  if (existing?.child) {
    const requestedRole =
      typeof payload.role === 'string' && payload.role.trim() ? payload.role.trim() : 'default'
    // MCP 配置在宿主启动时生成。角色切换如果发生在空闲宿主上，先重启这一条宿主，
    // 让角色门控的插件 MCP 与新的 system prompt 保持一致；正在运行的 turn 仍按原有
    // 队列语义处理，界面本身也会阻止运行中切换角色。
    if (!existing.running && existing.role !== requestedRole) {
      disposeHost(id)
      return startRun(sender, id, payload)
    }
    // Resident host already running. Refresh the sender (a renderer reload
    // creates a new webContents whose listeners must receive streamed events)
    // and dispatch by bus state:
    //   idle                       -> turn/start (fresh turn)
    //   busy + queue input         -> turn/steer (after_iteration injection into
    //                                 the active turn; host-side single-slot
    //                                 queue; Enter/Tab/Shift+Tab all land here)
    //   busy + explicit after_turn -> queue locally; replayed as turn/start when
    //                                 the current turn completes
    if (sender) existing.sender = sender
    existing.lastActivityAt = Date.now()
    if (existing.cloudHandshake) {
      try {
        await existing.cloudHandshake
      } catch (error) {
        return { ok: false, error: error.message }
      }
      if (runs.get(id) !== existing) {
        if (restartCount < 1 && runs.get(id)?.child?.stdin?.writable)
          return startRun(sender, id, payload, restartCount + 1)
        return { ok: false, error: 'chat host 已关闭，请重试' }
      }
    }
    // 宿主正占着会话做一段耗时工作（例如会话压缩或模型摘要）：这段时间它读不到
    // stdin，发过去的 turn/start 只会干等。先本地排队——
    // 排队行可见、可撤回——窗口关闭（`mica/host/maintenance` active:false）时补发。
    const queuedBefore = allQueuedItems(id, existing)
    const maintenance = resolveMaintenanceDispatch({
      maintenance: existing.maintenance,
      queuedCount: queuedBefore.length
    })
    if (maintenance.action === 'reject') {
      return {
        ok: false,
        error: maintenance.message,
        queuedCount: queuedBefore.length,
        queuedItems: queuedBefore
      }
    }
    if (maintenance.action === 'enqueue') {
      const waitingLabel = existing.maintenance?.label || ''
      const enqueued = queuedRuns.enqueue(id, {
        sender,
        queuedAt: Date.now(),
        payload: {
          ...payload,
          prompt,
          waitingFor: 'maintenance',
          ...(waitingLabel ? { waitingLabel } : {})
        }
      })
      if (!enqueued.ok) {
        return {
          ok: false,
          error: '排队消息已达上限，请先发送或取消排队',
          queuedCount: 0,
          queuedItems: []
        }
      }
      pushQueueState(id, existing)
      return {
        ok: true,
        queued: true,
        position: enqueued.position,
        queuedItems: allQueuedItems(id, existing)
      }
    }
    if (existing.running) {
      // 单槽排队（对齐 CLI）：已有任意排队（本地 after_turn 或 host
      // after_iteration）时，Enter/Tab/Shift+Tab 都拒绝新的排队输入。
      // host 侧队列必须计入：否则第二次 Enter 会走到 turn/steer，被 host 以
      // 「已有一条排队消息」拒绝，变成一条与消息不对应的错误事件。
      const queuedItemsNow = allQueuedItems(id, existing)
      const queuedCount = queuedItemsNow.length
      const dispatch = resolveBusyDispatch({
        running: existing.running,
        queueMode: payload.queueMode,
        queuedCount
      })
      if (dispatch.action === 'reject') {
        return {
          ok: false,
          error: dispatch.message,
          queuedCount,
          queuedItems: queuedItemsNow
        }
      }
      if (dispatch.action === 'steer') {
        if (!sendSteer(existing, payload)) {
          disposeHost(id)
          return { ok: false, error: 'chat host 不可用，请重试' }
        }
        // steer 只是把输入写进 host 的 after_iteration 单槽，消息此刻还在排队、
        // 没被模型看到。必须如实回成 `queued`：否则渲染层按「已发送」处理乐观行
        // （解除 queued 标记、把 id 从排队 id 列表里删掉），撤回和 step_start
        // 的激活都失去依据，界面上就留下一条发不出去也撤不回的占位。
        // 真实通知（mica/queue/queued）到达后用同一个 id 覆盖，内容一致。
        if (payload.clientMessageId) {
          existing.hostPending = [
            {
              id: payload.clientMessageId,
              text: prompt,
              queueMode: 'after_iteration',
              queuedAt: Date.now()
            }
          ]
        }
        const queuedItemsNow = allQueuedItems(id, existing)
        pushQueueState(id, existing)
        return {
          ok: true,
          queued: true,
          queueMode: 'after_iteration',
          position: 1,
          queuedItems: queuedItemsNow
        }
      }
      const enqueued = queuedRuns.enqueue(id, {
        sender,
        queuedAt: Date.now(),
        payload: { ...payload, prompt }
      })
      if (!enqueued.ok) {
        return {
          ok: false,
          error: '排队消息已达上限，请先发送或取消排队',
          queuedCount,
          queuedItems: allQueuedItems(id, existing)
        }
      }
      pushQueueState(id, existing)
      return {
        ok: true,
        queued: true,
        position: enqueued.position,
        queuedItems: allQueuedItems(id, existing)
      }
    }
    const accepted = sendTurnStart(existing, payload)
    if (!accepted) {
      disposeHost(id)
      return { ok: false, error: 'chat host 不可用，请重试' }
    }
    return { ok: true }
  }

  // 本节点空闲，准备真的发起一个新 turn：先确认这个会话没有在别处跑。
  // 同一进程里另一个窗口跑着由 `isChatSessionRunning` 拦，别的进程（另一个运行时实例、
  // 终端里的 TUI/exec）由 app-server 子进程写的 turn lease 拦——两处都会同时写同一个
  // session 文件，必须先拒绝，而不是等子进程报错或把历史写坏。
  const unavailable = sessionBusyElsewhere(
    payload.sessionId || existing?.sessionId || existing?.requestedSessionId || ''
  )
  if (unavailable) return { ok: false, error: unavailable }

  const spawned = spawnChatHost(id, sender, payload)
  if (!spawned.ok) return spawned
  const run = runs.get(id)
  try {
    if (run.cloudHandshake) await run.cloudHandshake
  } catch (error) {
    return { ok: false, error: error.message }
  }
  if (runs.get(id) !== run) {
    if (restartCount < 1 && runs.get(id)?.child?.stdin?.writable)
      return startRun(sender, id, payload, restartCount + 1)
    return { ok: false, error: 'chat host 已关闭，请重试' }
  }
  // Optimistically mark the host busy so a rapid second message queues instead
  // of racing ahead of turn/started; the turn/completed event clears it.
  const accepted = sendTurnStart(run, payload)
  if (!accepted) {
    disposeHost(id)
    return { ok: false, error: 'chat host 启动后写入失败，请重试' }
  }
  return { ok: true }
}

function writeHostRequest(run, request) {
  if (!run?.child?.stdin?.writable) return false
  try {
    run.child.stdin.write(`${JSON.stringify(request)}\n`)
    return true // A false stream.write return is backpressure, not rejection.
  } catch {
    return false
  }
}

function sendCodexRequest(run, method, params, options = {}) {
  if (!run?.child?.stdin?.writable) return false
  run.requestSeq = (run.requestSeq || 0) + 1
  const id = run.requestSeq
  run.pendingRequests = run.pendingRequests || new Map()
  run.pendingRequests.set(id, { method, params, resolve: options.resolve })
  if (!writeHostRequest(run, { id, method, params })) {
    run.pendingRequests.delete(id)
    return false
  }
  if (isHostActivityRequest(method)) run.lastActivityAt = Date.now()
  return true
}

function sendTurnStart(run, payload) {
  // A resident host serves many turns, so the replay buffer and `prompt` must
  // describe the turn being started. The renderer trims persisted history at
  // this prompt boundary before replaying `run.events`; keeping a previous
  // turn's prompt (or its buffered events) makes it replay an answer the
  // persisted history already contains, which renders the same message twice.
  run.prompt = String(payload.prompt || '').trim()
  // 本轮的用户消息 id（渲染层乐观行的 id）：随 `chat:run-started` 回传，渲染层据此
  // 判断这一轮的用户气泡是否已经在列表里，而不是按文本猜（同一段文本可能连发两次）。
  run.clientMessageId = payload.clientMessageId || null
  run.pluginTurn = payload.pluginTurn === true
  run.events = []
  const params = buildTurnStartParams({
    threadId: run.sessionId || run.requestedSessionId || '',
    prompt: payload.prompt,
    cwd: payload.cwd,
    model: payload.model,
    variant: payload.variant,
    role: payload.role,
    clientMessageId: payload.clientMessageId
  })
  if (!sendCodexRequest(run, 'turn/start', params)) return false
  // A warm/reused host is busy as soon as the request is written, not only
  // after its ack. A panel lookup in that gap must not replace this host.
  run.running = true
  run.aborting = false
  run.exitSent = false
  return true
}

function sendSteer(run, payload) {
  const sent = sendCodexRequest(run, 'turn/steer', {
    threadId: run.sessionId || run.requestedSessionId || '',
    expectedTurnId: run.currentTurnId || '',
    input: [{ type: 'text', text: String(payload.prompt || '') }],
    // Mica extension: correlate queue events with the optimistic message id.
    clientMessageId: payload.clientMessageId || undefined
  })
  if (sent) run.steerMessageId = payload.clientMessageId || null
  return sent
}

function sendInterrupt(run) {
  return sendCodexRequest(run, 'turn/interrupt', {
    threadId: run.sessionId || run.requestedSessionId || '',
    turnId: run.currentTurnId || ''
  })
}

/** The host answers within one request round-trip; an edit that never comes back
 * (child died between write and reply) must not leave the editor spinning. */
const EDIT_MESSAGE_TIMEOUT_MS = 30_000

/**
 * Mica extension (`mica/turn/editMessage`): rewrite an already-sent user message
 * and run it again. The app-server truncates the session history at that message
 * (the Codex protocol can only append turns), saves it, and starts a fresh turn
 * with the edited text. Only allowed while the session is idle — the truncated
 * history and the new turn must not race an in-flight one.
 */
function editRunMessage(sender, id, payload = {}) {
  const prompt = String(payload.prompt || '').trim()
  const text = String(payload.text || '').trim()
  if (!prompt || !text) return Promise.resolve({ ok: false, error: '编辑内容为空' })

  const existingRun = runs.get(id)
  const foreign = rejectWrongChatSession(existingRun, payload.sessionId)
  if (foreign) return Promise.resolve(foreign)
  // 会话在别处跑着时不能编辑：截断历史会立刻落盘，而那一轮的持有者还在写同一个
  // session 文件。与 startRun 同一个判定，理由相同。
  const unavailable = sessionBusyElsewhere(
    payload.sessionId || existingRun?.sessionId || existingRun?.requestedSessionId || ''
  )
  if (unavailable) return Promise.resolve({ ok: false, error: unavailable })

  let run = existingRun
  if (run?.child) {
    run.sender = sender
    if (run.running) {
      return Promise.resolve({ ok: false, error: 'Mica 正在运行，空闲后才能重新发送' })
    }
    if (allQueuedItems(id, run).length > 0) {
      return Promise.resolve({ ok: false, error: '已有等待发送的消息，请先撤回后再编辑' })
    }
  } else {
    // Editing a history row in a session that has not been messaged in this
    // process yet: the resident host does not exist, so start it first (it
    // resumes the session from disk like chat:start does).
    const spawned = spawnChatHost(id, sender, payload)
    if (!spawned.ok) return Promise.resolve(spawned)
    run = runs.get(id)
  }

  const params = {
    threadId: run.sessionId || run.requestedSessionId || '',
    micaTextRollback: true,
    micaThinkingRollback: true
  }
  params.prompt = prompt
  params.text = text
  if (Number.isInteger(payload.occurrenceFromEnd) && payload.occurrenceFromEnd > 0) {
    params.occurrenceFromEnd = payload.occurrenceFromEnd
  }
  if (payload.model) params.model = payload.model
  if (payload.variant) params.effort = payload.variant
  // Same role extension as turn/start: editing a message re-runs a turn, so a
  // role picked in the composer must apply (and persist) here too.
  if (payload.role) params.role = payload.role
  // Like sendTurnStart: the replay buffer and `prompt` describe the turn being
  // started, otherwise a renderer reload trims the transcript at the previous
  // turn's boundary and replays the wrong run.
  run.prompt = text
  // 编辑重发就地替换了那一行（历史被截断后由 mica/sessionHistory/replaced 交回），
  // 没有新的乐观气泡，别把上一轮的用户消息 id 当成这一轮的。
  run.clientMessageId = null
  run.events = []

  return hostTaskRequest(run, 'mica/turn/editMessage', params, {
    timeoutMs: EDIT_MESSAGE_TIMEOUT_MS
  })
}

/** One request round-trip to the resident host. Unlike turn/start these are pure
 * queries/commands: a missing child (or a host that died between write and reply)
 * must resolve as a failure instead of leaving the caller spinning. */
const HOST_TASK_REQUEST_TIMEOUT_MS = 15_000
// A resident host may restore a large cloud session before it can answer
// `initialize`; the light desktop history endpoint does not make the provider
// context resume cheap. Give that cold path a separate, explicit budget.
const CLOUD_CHAT_HANDSHAKE_TIMEOUT_MS = 120_000
// 插件面板的动作可能要落盘、跑一次外部命令（导出聊天记录）再回视图，所以给它的往返
// 留更长一点的预算；超时只影响这一次点击，面板本身照旧可用。
const HOST_PANEL_REQUEST_TIMEOUT_MS = 60_000
// 会话右键里的插件动作可能是「压缩」中的摘要阶段：一次请求几秒到几十秒，插件自己的请求
// 超时是 120s，这里不能比它短——短了界面会先报「请求超时」，而压缩其实已经成功。
const HOST_SESSION_MENU_TIMEOUT_MS = 180_000
/**
 * 同一个面板视图在这么短时间内的重复请求合并成一次。
 *
 * 页面里有两个消费者（输入框上方那条状态行、打开着的抽屉），抽屉刷新是 4s，比这个窗口
 * 长，所以合并不会让视图变旧；它挡掉的是「同一秒里两个消费者各问一次」以及多开窗口时
 * 的重复排队——host 忙时一次请求要等几秒，重复请求会直接排到 60s 超时。
 */
const PANEL_VIEW_REUSE_MS = 3_000
const panelViewCache = createPanelViewCache({ reuseMs: PANEL_VIEW_REUSE_MS })

const panelTiming = createPanelTiming({
  log: (fields) => logger('chat').info('plugin-panel.view-slow', fields)
})
function hostTaskRequest(run, method, params, { timeoutMs = HOST_TASK_REQUEST_TIMEOUT_MS } = {}) {
  const dispatch = () => requestHostTask(run, method, params, { timeoutMs, send: sendCodexRequest })
  return run?.cloudHandshake
    ? run.cloudHandshake.then(dispatch, (error) => ({ ok: false, error: error.message }))
    : dispatch()
}

function spawnChatHost(id, sender, payload) {
  const mica = resolveMicaExecutable({ requireExplicit: cloudMode() })
  if (!mica) {
    return {
      ok: false,
      error: cloudMode()
        ? '云会话要求显式设置 MICA_CLI_PATH，并指向支持 Session Service 的新 mica CLI'
        : '未找到 mica CLI，请先安装并确保 ~/.local/bin/mica 可用'
    }
  }

  const sessionId =
    typeof payload.sessionId === 'string' && payload.sessionId.trim()
      ? payload.sessionId.trim()
      : ''
  // 为会话起 app-server 的唯一入口：上面几处已各守一道，这里兜底，漏一处也拦得住。
  const foreign = cloudMode() ? null : rejectForeignSession(sessionId)
  if (foreign) return { ok: false, error: foreign.error }
  const cwd = typeof payload.cwd === 'string' && payload.cwd.trim() ? payload.cwd.trim() : ''
  const model =
    typeof payload.model === 'string' && payload.model.trim() ? payload.model.trim() : ''
  const variant =
    typeof payload.variant === 'string' && payload.variant.trim() ? payload.variant.trim() : ''
  const role = typeof payload.role === 'string' && payload.role.trim() ? payload.role.trim() : ''
  // 派生关系（子会话）：侧栏据此把这条会话挂到父会话下面。
  const parentSessionId =
    typeof payload.parentSessionId === 'string' && payload.parentSessionId.trim()
      ? payload.parentSessionId.trim()
      : ''

  // 这个进程是谁：绑定会话后就是会话 id，草稿态用页签 id。
  const owner = sessionId || id
  // 独立插件 MCP 按会话生成接入配置；端口是运行时的状态，所以只能在这一刻生成
  // （`--mcp-config` 与用户配置合并）。所有者仍用来区分同机不同会话的文件。
  const mcpConfigPath = writeSessionMcpConfig({
    homeDir: resolveMicaHome(),
    owner,
    extraServers: buildPluginMcpServers({
      origin: process.env[DESKTOP_ORIGIN_ENV] || '',
      role
    }),
    separator: process.platform === 'win32' ? '\\' : '/'
  })

  const args = buildAppServerArgs({
    sessionId,
    parentSessionId,
    cwd,
    model,
    variant,
    role,
    maxTurns: payload.maxTurns,
    mcpConfigPath
  })

  pruneResidentRuns()
  const hostLimit = residentHostLimit()
  if (residentRuns.size >= hostLimit) {
    return {
      ok: false,
      error: `同时运行的会话宿主已达到上限（${hostLimit}）。请关闭不用的会话，或等待闲置宿主自动回收后重试。`
    }
  }

  const hostSpawnAt = performance.now()
  let child
  try {
    child = spawn(mica, args, {
      cwd: cwd || process.cwd(),
      // 还没绑定会话的草稿用页签 id 当 owner：agent 那一轮开出来的浏览器窗口照样
      // 能落到当前这个页签的图标上（node id 全程稳定）。
      env: buildSpawnEnv(owner, { unattended: payload.pluginTurn === true }),
      stdio: ['pipe', 'pipe', 'pipe']
    })
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }

  // `@` 补全要先有一份工作区文件列表，否则用户敲下第一个 `@` 就卡在一次完整
  // `git ls-files`（大仓库约 1.7s）上。与 CLI 的 file-mention 插件同一时机预热，
  // 失败静默忽略（候选仍会在真正输入时现扫）。没有 cwd 时不预热：那时的后备值是
  // 运行时自己的 cwd（Finder 启动通常是 `/`），扫它既慢又没有意义。
  if (cwd) prewarmFileMentions(cwd)

  const run = {
    child,
    hostSpawnAt,
    sender: null,
    buffer: '',
    stderr: '',
    // 这个宿主启动时的工作目录：会话动作（commit）据此核对请求的目录是不是同一个仓库。
    cwd: cwd || null,
    sessionId: null,
    requestedSessionId: sessionId || null,
    autoSessionTags: sessionTagsOf(payload.tags),
    autoSessionTagsApplied: false,
    role: role || 'default',
    events: [],
    prompt: '',
    startedAt: Date.now(),
    // 闲置回收的判据（chat-idle.js）：任何来自宿主的输出都算活动。
    lastActivityAt: Date.now(),
    running: false,
    // 宿主占着会话做耗时工作的窗口（例如会话压缩/摘要）：`{ reason, label }` 或 null。
    // 窗口打开期间的发送先本地排队，见 `mica/host/maintenance` 分支。
    maintenance: null,
    streamId: randomUUID(),
    aborting: false,
    exitSent: false,
    sequence: 0,
    currentTurnId: null,
    requestSeq: 0,
    pendingRequests: new Map(),
    toolOutputs: new Map(),
    lastTokenUsage: null,
    // Host-side after_iteration queue (single slot, mirror of the local one):
    // driven by `mica/queue/*` extension notifications from app-server.
    hostPending: [],
    steerMessageId: null,
    // 会话级附着（chat-viewers.js）：ownerId 默认是创建者，观察者关页签时可能转让；
    // viewers 是「按 session 找过来的另一个页面」的心跳表，用来决定能不能回收。
    ownerId: id,
    ownerTransferredAt: 0,
    viewers: new Map(),
    // 最近一次后台任务 / subagent 快照（随 is-running 回给中途附着的客户端）
    lastSnapshots: {},
    subagentDisplay: createSubagentDisplay()
  }
  run.sender = sender
  run.eventPacer = createChatEventPacer(({ sequence, event }) => {
    if (runs.get(id) === run && run.sender && !run.sender.isDestroyed()) {
      // sessionId 让「另一个页签打开同一会话」也能认领这一帧（它自己的 node id 不同）。
      run.sender.send('chat:event', { id, sessionId: runSessionId(run), streamId: run.streamId, sequence, event })
    }
  })
  residentRuns.add(run)
  runs.set(id, run)

  child.stderr.on('data', (chunk) => {
    run.stderr = `${run.stderr}${chunk.toString()}`.slice(-MAX_STDERR_CHARS)
  })

  child.stdout.on('data', (chunk) => handleHostOutput(id, run, chunk))
  child.stdin.on('error', () => {}) // close/error handlers settle pending requests
  if (cloudMode()) {
    const failureKey = hostFailureKey(id, sessionId)
    run.handshaking = true
    run.cloudHandshake = verifyCloudChatHost(
      (method, params) =>
        requestHostTask(run, method, params, {
          timeoutMs: CLOUD_CHAT_HANDSHAKE_TIMEOUT_MS,
          send: sendCodexRequest
        }),
      (message) => writeHostRequest(run, message)
    )
      .then(() => {
        run.hostReadyAt = performance.now()
        clearHostFailure(failureKey)
      })
      .catch((error) => {
        // 主动换宿主（例如角色切换）不是启动失败：不要记退避，否则下一次重试
        // 会被「会话宿主连续启动失败」挡在门外。
        if (!run.terminated) rememberHostFailure(failureKey, error)
        // Kill this exact process even if a later run has replaced its map entry.
        if (runs.get(id) === run) disposeHost(id)
        else terminateHostRun(run)
        throw error
      })
    void run.cloudHandshake.then(
      () => {
        run.handshaking = false
      },
      () => {
        run.handshaking = false
      }
    )
  }

  child.on('error', (error) => handleChatHostError(id, run, child, error))
  child.on('close', (exitCode, signal) => handleChatHostClose(id, run, child, exitCode, signal))

  return { ok: true }
}

/**
 * 常驻宿主进程（或附着的本机宿主连接）出错 / 退出时的收尾。
 *
 * 桌面自己 spawn 的子进程与「附着的」外部宿主（`run.external`）共用这一份：它们的
 * 退出表现对界面应该完全一样——这一轮没跑完就报错退出，跑完的正常结束。
 */
function handleChatHostError(id, run, child, error) {
  residentRuns.delete(run)
  const message = error instanceof Error ? error.message : String(error)
  if (run.external) {
    // 附着连接的读写错误不算宿主进程崩溃：随后的 close 收尾会按同一轮状态处理。
    run.stderr = `${run.stderr || ''}\n${message}`.slice(-MAX_STDERR_CHARS)
    return
  }
  logger('host').error('host.spawn-failed', {
    nodeId: id,
    sessionId: run.sessionId || run.requestedSessionId || undefined,
    error
  })
  if (!run.exitSent) {
    rejectUnansweredTurns(id, run, message)
    // 页签已关（dispose 过）的 run 不再往通知服务留状态：界面上已经没有对象能点开它，
    // 留下的只会是一个永远清不掉的 dock 未读数。
    if (!run.disposed) {
      postNotify(`${id}:mica`, 'turn.error', {
        ...(run.sessionId || run.requestedSessionId
          ? { sessionId: run.sessionId || run.requestedSessionId }
          : {}),
        summary: message.slice(0, 200)
      })
    }
    sendChatExit(id, run, { exitCode: null, signal: null, error: message })
  }
}

/**
 * 附着的控制通道关掉之后，这一轮是不是还在别处跑。
 *
 * 控制通道只在这一轮存在于（宿主 `onIdle` 时收起，指针文件随之删除），所以「连接关了」
 * 本身不能证明这一轮没跑完：轮次收尾那一刻，最后一帧 `turn/completed` 完全可能没赶上
 * 我们这条连接（宿主把应答压在轮次收尾之后写、或者通道先收起）。反过来，只要还有宿主
 * 发布着这条会话的控制通道、或者仍持有它的 turn lease，就说明那一轮确实还在跑——我们丢
 * 掉的只是观察通道。
 *
 * 判定不了（没有会话 id、id 不合法）时按「还在跑」处理：宁可多说一句「连接中断了」，
 * 也不要把真正没跑完的一轮说成正常结束。
 */
function attachedHostStillRunning(run) {
  const sessionId = runSessionId(run)
  if (!sessionId || !isValidSessionId(sessionId)) return true
  if (localHostControlPath(sessionId)) return true
  // 云端的租约由 Session Service 持有，本机看不到；控制通道是否还发布着就是唯一线索。
  if (cloudMode()) return false
  return hasLiveTurnLease(sessionId)
}

function handleChatHostClose(id, run, child, exitCode, signal) {
  residentRuns.delete(run)
  if (runs.get(id) !== run) {
    settlePendingHostRequests(run, 'chat host 已退出，请重试')
    return
  }
  panelViewCache.invalidateNode(id)
  runs.delete(id)
  queuedRuns.clear(id)
  // 主动中止（用户点停 / 回收进程）不是异常，日志与通知共用这一个口径。
  const aborted = run.aborting || run.disposed === true
  const active = Boolean(run.running || run.currentTurnId)
  // 附着宿主收起了控制通道，但这一轮其实已经收尾（没有进程还持着租约、也没有宿主再
  // 发布控制通道）：这不是中断，是我们错过了最后一帧 `turn/completed`。
  const settledAfterClose = Boolean(
    active && run.external && !aborted && !attachedHostStillRunning(run)
  )
  // 异常退出的现场只留在内存里的 run.stderr 上，进程一走（崩溃、被 OOM 杀、宿主
  // 自己 exit）就彻底没了。这里补一条落盘记录，事后能回答「它为什么死的」。
  //
  // 这条不能跟着下面的 `exitSent` 走：一轮跑完后 `exitSent` 就置 true 了，而宿主
  // 空闲时 RSS 正处在峰值，被 OOM 杀掉恰恰发生在这一段。
  if (!aborted && (active || signal || exitCode !== 0 || run.stderr.trim())) {
    // 附着通道在轮次结束收起、而这一轮确实已经收尾：这是正常收尾，不该记成 warn。
    const level = settledAfterClose ? 'info' : 'warn'
    logger('host')[level]('host.exit', {
      nodeId: id,
      pid: child.pid ?? undefined,
      external: run.external === true,
      turnId: run.currentTurnId || undefined,
      sessionId: run.sessionId || run.requestedSessionId || undefined,
      exitCode,
      signal,
      running: run.running === true,
      settled: settledAfterClose || undefined,
      stderr: run.stderr.trim().slice(-2000) || undefined
    })
  }
  if (!run.exitSent && (active || aborted)) {
    const extra =
      run.sessionId || run.requestedSessionId
        ? { sessionId: run.sessionId || run.requestedSessionId }
        : {}
    if (settledAfterClose) {
      // 这一轮已经跑完，只是宿主的控制通道先一步收起了：按正常结束收尾，页面随后从存档
      // 读到真实结果（完成、报错还是中止以会话记录为准），侧栏的运行灯也跟着落回。
      rejectUnansweredTurns(id, run, 'chat host 已退出，请重试', { silent: true })
      if (!run.disposed) {
        postNotify(
          `${id}:mica`,
          'turn.completed',
          quietForSubagent(extra, run.sessionId || run.requestedSessionId)
        )
      }
      sendChatExit(id, run, { exitCode, signal })
      settlePendingHostRequests(run, 'chat host 已退出，请重试')
      return
    }
    // stderr 常常在 close 之后才到，退而求其次用退出码，别让错误只剩一句「已退出」。
    const cause = signal || `code ${exitCode ?? 'unknown'}`
    const failure = run.external
      ? `本机会话宿主的连接中断了（${cause}）。这一轮可能仍在原进程里跑，稍后回到会话即可看到最新结果。${run.stderr.trim() ? `\n${run.stderr.trim().slice(-1000)}` : ''}`
      : `会话进程在本轮完成前退出（${cause}）。请检查已执行的操作，再决定是否重试。${run.stderr.trim() ? `\n${run.stderr.trim().slice(-1000)}` : ''}`
    // host 在应答 turn/start 之前就退出（启动参数被拒绝、进程崩了）：这一轮从未跑过，
    // 撤回乐观气泡，别让用户以为消息已发送、历史里却查不到。
    if (!aborted) {
      // Queue error restores the draft; the exit itself explains the failure.
      rejectUnansweredTurns(id, run, failure, { silent: true })
    }
    if (aborted) {
      postNotify(`${id}:mica`, 'turn.aborted', extra)
    } else {
      postNotify(`${id}:mica`, 'turn.error', { ...extra, summary: failure.slice(0, 200) })
    }
    sendChatExit(id, run, {
      exitCode,
      signal,
      ...(!aborted ? { error: failure } : {})
    })
  }
  settlePendingHostRequests(run, 'chat host 已退出，请重试')
}

// ---------------------------------------------------------------------------
// 本机会话宿主控制通道的附着（`mica/host/attach`）
//
// 另一条进程里的 `mica app-server`（subagent 的子会话、终端里起的 app-server）在跑一轮
// 时会在 `$MICA_HOME/live/hosts/` 下发布一条私有 Unix socket。桌面运行时连上去，把它
// 当作自己的一条 run 来对待——用的还是同一套 Codex v2 协议：桌面这边的 `turn/start`、
// `turn/steer`、`turn/interrupt`、`mica/ask/answer`、插件面板、会话菜单……全部照旧，
// 只是写入落在 socket 而不是子进程的 stdin。用户看到的界面、状态、可操作项与输入框
// 发起的会话一致。
// ---------------------------------------------------------------------------

const LOCAL_ATTACH_RETRY_MS = 800
const LOCAL_ATTACH_TIMEOUT_MS = 5000
const localAttachInFlight = new Map()
const localAttachAttemptAt = new Map()

/**
 * 给附着连接包一个「像子进程」的传输对象：run 的既有逻辑（写 stdin、监听 close、
 * 读 stderr、等待退出）不需要知道对面是一个 socket。
 */
function createAttachedChild(connection) {
  const listeners = new Map()
  let closed = false
  const emit = (event, ...args) => {
    for (const listener of [...(listeners.get(event) || [])]) {
      try {
        listener(...args)
      } catch (error) {
        logger('host').error('host.external-listener-failed', {
          event,
          error: error instanceof Error ? error.message : String(error)
        })
      }
    }
  }
  const stdin = {
    writable: true,
    write(data) {
      return connection.send(String(data))
    },
    on() {
      return stdin
    },
    once() {
      return stdin
    },
    removeListener() {
      return stdin
    }
  }
  const child = {
    pid: null,
    exitCode: null,
    external: true,
    stdin,
    stderr: { on() {} },
    on(event, listener) {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(listener)
      return child
    },
    once(event, listener) {
      if (!listeners.has(event)) listeners.set(event, new Set())
      const wrapper = (...args) => {
        listeners.get(event)?.delete(wrapper)
        listener(...args)
      }
      listeners.get(event).add(wrapper)
      return child
    },
    removeListener(event, listener) {
      listeners.get(event)?.delete(listener)
      return child
    },
    // 外部宿主的生命周期归它自己的主人（subagent 插件 / 那台终端）：桌面只断开自己
    // 这条连接，绝不替对方 kill 进程。
    kill() {},
    /** 桌面这一侧主动断开（关页签、换宿主）；不是外部宿主退出。 */
    close() {
      try {
        connection.close()
      } catch {
        /* already closed */
      }
      finish(0, null)
    },
    finish
  }
  function finish(exitCode, signal) {
    if (closed) return
    closed = true
    stdin.writable = false
    child.exitCode = exitCode
    emit('close', exitCode, signal)
  }
  child.finish = finish
  return child
}

function createAttachedRun(id, sender, sessionId, child) {
  const run = {
    child,
    external: true,
    streamId: randomUUID(),
    sender,
    buffer: '',
    stderr: '',
    cwd: null,
    sessionId,
    requestedSessionId: sessionId,
    role: 'default',
    events: [],
    prompt: '',
    clientMessageId: null,
    startedAt: Date.now(),
    lastActivityAt: Date.now(),
    running: false,
    maintenance: null,
    aborting: false,
    exitSent: false,
    /**
     * 本连接上已经收到过这一轮的 `turn/completed`：此后才到的 attach 快照与重放都更旧，
     * 不能再把这一轮标回运行中（见 seedAttachedRun）。
     */
    liveTurnSettled: false,
    sequence: 0,
    currentTurnId: null,
    requestSeq: 0,
    pendingRequests: new Map(),
    toolOutputs: new Map(),
    lastTokenUsage: null,
    hostPending: [],
    steerMessageId: null,
    ownerId: id,
    ownerTransferredAt: 0,
    viewers: new Map(),
    lastSnapshots: {},
    subagentDisplay: createSubagentDisplay()
  }
  run.eventPacer = createChatEventPacer(({ sequence, event }) => {
    if (runs.get(id) === run && run.sender && !run.sender.isDestroyed()) {
      run.sender.send('chat:event', { id, sessionId: runSessionId(run), streamId: run.streamId, sequence, event })
    }
  })
  child.on('error', (error) => handleChatHostError(id, run, child, error))
  child.on('close', (exitCode, signal) => handleChatHostClose(id, run, child, exitCode, signal))
  return run
}

/** 静默拆掉一次还没成形的附着（握手失败 / 宿主其实没在跑）：不发退出帧也不报错。 */
function detachAttachedRun(id, run) {
  if (runs.get(id) === run) runs.delete(id)
  run.terminated = true
  run.disposed = true
  try {
    run.child.finish?.(0, null)
  } catch {
    /* ignore */
  }
  settlePendingHostRequests(run, 'chat host 已关闭，请重试')
}

/** 用 `mica/host/attach` 的快照把 run 填成「从这一轮开始就在看」的样子。 */
function seedAttachedRun(id, run, snapshot) {
  if (typeof snapshot.sessionId === 'string' && snapshot.sessionId) run.sessionId = snapshot.sessionId
  run.requestedSessionId = run.requestedSessionId || run.sessionId
  run.role =
    typeof snapshot.role === 'string' && snapshot.role.trim() ? snapshot.role.trim() : 'default'
  if (typeof snapshot.cwd === 'string' && snapshot.cwd.trim()) run.cwd = snapshot.cwd.trim()
  run.prompt = typeof snapshot.prompt === 'string' ? snapshot.prompt : ''
  run.clientMessageId = null
  run.startedAt = Number.isFinite(snapshot.startedAt) ? snapshot.startedAt : Date.now()
  // 快照说的是「宿主处理 attach 那一刻」的状态，而应答要排队等宿主手上的活干完才写得出来
  // （轮次收尾的 checkpoint / 钩子都排在它前面）。这中间实时通知已经可能到了，包括这一轮
  // 的 `turn/completed`：一手信息比快照新，不能用快照把收尾了的一轮标回运行中——那样宿主
  // 随后收起控制通道时，界面会把它报成「连接中断」。
  if (!run.liveTurnSettled) {
    run.currentTurnId =
      typeof snapshot.turnId === 'string' && snapshot.turnId ? snapshot.turnId : null
    run.running = true
    run.exitSent = false
  }
  run.aborting = false
  run.lastActivityAt = Date.now()
  for (const entry of Array.isArray(snapshot.replay) ? snapshot.replay : []) {
    if (!entry || typeof entry.method !== 'string') continue
    handleHostNotification(
      id,
      run,
      {
        method: entry.method,
        params: entry.params && typeof entry.params === 'object' ? entry.params : {},
        emittedAtMs: Number.isFinite(entry.emittedAtMs) ? entry.emittedAtMs : Date.now()
      },
      { replay: true }
    )
  }
  // 没有 turn/started 的重放（极旧的宿主 / 测试替身）时，用快照兜底。
  if (run.running) {
    if (!run.prompt && typeof snapshot.prompt === 'string') run.prompt = snapshot.prompt
    if (Number.isFinite(snapshot.startedAt)) run.startedAt = snapshot.startedAt
    if (!run.currentTurnId && typeof snapshot.turnId === 'string' && snapshot.turnId) {
      run.currentTurnId = snapshot.turnId
    }
  }
}

/**
 * 试着附着到这条会话的本机控制通道。
 *
 * 没有通道（会话空闲、外部宿主不是 app-server、权限不对、超时）返回 null，调用方照原路
 * 走（自己起宿主 / 只读跟随）。附着成功时返回挂在 `id` 下的 run。
 */
async function attachLocalHostRun(id, sender, sessionId, { force = false } = {}) {
  const session = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (!session || !isValidSessionId(session)) return null
  const existing = runs.get(id)
  if (existing?.external) {
    if (existing.child?.stdin?.writable) return existing
    // 连接已断但还没被回收：让位给下面重新连一次。
    if (runs.get(id) === existing) runs.delete(id)
  } else if (existing?.running) {
    // 这个页签自己的宿主正在跑，不需要附着。
    return null
  }
  const key = `${id}\u0000${session}`
  const pending = localAttachInFlight.get(key)
  if (pending) return pending
  if (!force) {
    const attemptedAt = localAttachAttemptAt.get(key) || 0
    if (Date.now() - attemptedAt < LOCAL_ATTACH_RETRY_MS) return null
  }
  localAttachAttemptAt.set(key, Date.now())
  let task
  task = (async () => {
    let bufferedLines = []
    let run = null
    const connection = await connectLocalHostControl(session, {
      onLine: (line) => {
        if (run) handleHostOutput(id, run, `${line}\n`)
        else bufferedLines.push(line)
      },
      onClose: () => {
        if (run) run.child.finish(0, null)
      }
    })
    if (!connection) return null
    const current = runs.get(id)
    if (current) {
      if (current.external && current.child?.stdin?.writable) {
        connection.close()
        return current
      }
      if (current.running) {
        connection.close()
        return null
      }
      // 页签里那条空闲的桌面宿主：外部写者既然在跑，让它退位，换成附着连接。
      disposeHost(id)
    }
    const child = createAttachedChild(connection)
    run = createAttachedRun(id, sender, session, child)
    runs.set(id, run)
    for (const line of bufferedLines) handleHostOutput(id, run, `${line}\n`)
    bufferedLines = []
    const response = await hostTaskRequest(run, MICA_METHODS.attachHost, {}, {
      timeoutMs: LOCAL_ATTACH_TIMEOUT_MS
    })
    const snapshot = response?.ok && response.result && typeof response.result === 'object'
      ? response.result
      : null
    if (
      !snapshot ||
      snapshot.running !== true ||
      (typeof snapshot.sessionId === 'string' && snapshot.sessionId && snapshot.sessionId !== session)
    ) {
      detachAttachedRun(id, run)
      // 宿主在这中间已经结束（或回的会话对不上）：这一拍当作没有控制通道，原路走。
      return null
    }
    seedAttachedRun(id, run, snapshot)
    return run
  })().finally(() => {
    if (localAttachInFlight.get(key) === task) localAttachInFlight.delete(key)
  })
  localAttachInFlight.set(key, task)
  return task
}

/**
 * 打开 / 恢复一条会话时先看有没有可附着的本机宿主：有就接过来当成普通 run；
 * 没有就返回 null（照旧由桌面自己起宿主或只读跟随）。
 */
async function maybeAttachLocalHost(id, sender, sessionId, options = {}) {
  if (!id || !sessionId) return null
  const existing = runs.get(id)
  if (existing?.external) return existing.child?.stdin?.writable ? existing : null
  if (existing?.running) return null
  return attachLocalHostRun(id, sender, sessionId, options)
}

/**
 * host 走了但没应答的请求：带 resolve 的当场回失败，turn/start 转成 `chat:queue-error`
 * 让渲染层撤回乐观气泡并恢复草稿（与 Host 明确拒绝 turn/start 时同一条路径）。
 */
function rejectUnansweredTurns(id, run, message, { silent = false } = {}) {
  const { rejectedTurns } = settlePendingHostRequests(run, message)
  if (rejectedTurns.length === 0) return false
  run.running = false
  run.currentTurnId = null
  for (const rejected of rejectedTurns) {
    if (run.sender && !run.sender.isDestroyed()) {
      run.sender.send('chat:queue-error', {
        id,
        ...rejected,
        error: message,
        ...(silent ? { silent } : {})
      })
    }
  }
  return true
}

function handleHostOutput(id, run, chunk) {
  run.buffer += chunk.toString()
  let newline
  while ((newline = run.buffer.indexOf('\n')) >= 0) {
    const line = run.buffer.slice(0, newline).trim()
    run.buffer = run.buffer.slice(newline + 1)
    if (!line) continue
    let message
    try {
      message = JSON.parse(line)
    } catch {
      continue
    }
    if (run.firstHostOutputAt == null) run.firstHostOutputAt = performance.now()
    noteHostMessageActivity(run, message)
    if ('method' in message) {
      handleHostNotification(id, run, message)
      continue
    }
    if ('id' in message) {
      handleHostResponse(id, run, message)
      continue
    }
  }
}

function handleHostResponse(id, run, message) {
  const pending = run.pendingRequests?.get(message.id)
  run.pendingRequests?.delete(message.id)
  if (!pending) return
  if (!message.error) {
    // Request-level results the renderer awaits over IPC (chat:edit-message).
    // Turn/steer acks carry nothing the event stream does not already say.
    pending.resolve?.({ ok: true, result: message.result })
    return
  }
  // Request-level errors (busy turn/start, steer mismatch, ...). Surface as
  // an error event so the renderer sees why a message did not start.
  const errorMessage = message.error.message || 'chat host 请求失败'
  if (pending.resolve) {
    // A caller is awaiting this request over IPC (chat:edit-message). Hand it the
    // reason and stop here: pushing an `error` event for a turn that never
    // existed would make the renderer mark the run failed and show the message
    // twice.
    pending.resolve({ ok: false, error: errorMessage })
    return
  }
  if (pending.method === 'turn/start' || pending.method === 'turn/steer') {
    // The message never reached the host queue. Tell the renderer so it can
    // roll back the optimistic bubble instead of leaving it looking sent (and
    // queued) forever.
    if (run.sender && !run.sender.isDestroyed()) {
      run.sender.send('chat:queue-error', {
        id,
        method: pending.method,
        clientMessageId: pending.params?.clientMessageId || null,
        text: pending.params?.input?.[0]?.text || null,
        error: errorMessage
      })
    }
    run.hostPending = []
    if (pending.method === 'turn/start') {
      // No turn exists, so no turn/completed will arrive: clear the optimistic
      // running state (the host itself stays alive for the next message).
      // exitSent must be re-armed: it is only cleared by turn/started, so a
      // second failed start would otherwise leave the renderer stuck running.
      run.running = false
      run.currentTurnId = null
      run.exitSent = false
      sendChatExit(id, run, { exitCode: null, signal: null })
    }
    pushQueueState(id, run)
    return
  }
  const record = {
    sequence: ++run.sequence,
    event: {
      type: 'error',
      timestamp: Date.now(),
      sessionID: run.sessionId,
      error: { name: 'MicaRuntimeError', data: { message: errorMessage } }
    }
  }
  appendBufferedEvent(run.events, record)
  run.eventPacer.push(record)
}

function handleHostNotification(id, run, notification, options = {}) {
  const method = notification.method
  const params = notification.params || {}
  const event = codexNotificationToEvent(notification, run.steerMessageId)
  // 重放（`mica/host/attach` 附着时把当前这一轮从开始到现在的通知补进来）：
  // 只把状态与事件缓冲填成「如果桌面从一开始就在」的样子，不推实时帧、不通知侧栏、
  // 不发退出事件——随后的 `chat:restore` / `chat:is-running` 会把这份状态整块交给页面。
  const replay = options.replay === true

  if (method === 'turn/started') {
    // 这一轮已经在本连接上收过尾了（握手期间先到的 `turn/completed`）：重放的是更早的
    // 快照，不能再把它标回运行中。
    if (replay && run.liveTurnSettled) return
    // 常驻 host 跨 turn 复用同一 run，恢复会话也带 requestedSessionId：
    // 必须每轮都发 turn.started，notifyServer 据此点亮侧栏运行灯
    // （agentRunning=true）；节点绑定幂等，重复发送无害。
    const sessionID = params.threadId
    if (!replay && sessionID) postNotify(`${id}:mica`, 'turn.started', { sessionId: sessionID })
    if (sessionID) run.sessionId = sessionID
    if (!replay && sessionID) applyRunSessionTags(run, sessionID)
    run.currentTurnId = params.turn?.id || null
    run.lastTokenUsage = null
    run.running = true
    run.aborting = false
    run.startedAt = notification.emittedAtMs || Date.now()
    run.exitSent = false
    run.toolOutputs.clear()
    // 与 turn/started 同步发出：渲染层只有在这一轮不是自己发起的时候（插件提交、
    // after_turn 排队重放、另一个窗口发起的发送）才需要它，见 pushRunStarted。
    if (!replay) pushRunStarted(id, run)
  } else if (method === 'mica/turn/input') {
    // 插件提交的一轮（`ctx.runtime.submit`）：客户端没有为它插过乐观气泡，启动文本只在
    // 这条通知里。补进对话的用户行由渲染层的 appendRunStartedMessage 负责，它按
    // clientMessageId / 末尾同文本幂等，重复推送不会多出一行。
    const text = typeof params.text === 'string' ? params.text.trim() : ''
    if (text && !(replay && run.liveTurnSettled)) {
      // A plugin submission has no optimistic row. Reusing the previous turn's id
      // would update its timestamp instead of inserting this new command.
      run.clientMessageId = null
      run.prompt = text
      // This turn has no `turn/started` yet (it is emitted right after this
      // notification), so `run.startedAt` may still hold the previous drained
      // turn's time. Take the host's clock now: the renderer uses this value as
      // the user row's send time.
      run.startedAt = notification.emittedAtMs || Date.now()
      if (!replay) pushRunStarted(id, run)
    }
  } else if (method === 'turn/completed') {
    if (run.currentTurnId && params.turn?.id && run.currentTurnId !== params.turn.id) return
    const reason = event?.part?.reason || 'completed'
    const clearedTasks = run.subagentDisplay.finish(run.currentTurnId, params.turn?.id, reason)
    if (clearedTasks) {
      const snapshot = {
        type: 'subagent_tasks',
        timestamp: Date.now(),
        sessionID: runSessionId(run),
        tasks: clearedTasks
      }
      run.lastSnapshots = { ...run.lastSnapshots, subagent_tasks: snapshot }
      if (!replay && run.sender && !run.sender.isDestroyed()) {
        run.sender.send('chat:event', {
          id,
          sessionId: runSessionId(run),
          streamId: run.streamId,
          sequence: ++run.sequence,
          event: snapshot
        })
      }
    }
    run.running = false
    run.currentTurnId = null
    // hostPending 只由 host 的 mica/queue/* 通知改写。turn 结束时清掉它会让
    // 还在 executor 队列里的输入在界面上凭空消失（只剩一条发不出去的占位），
    // 而 executor 每轮收尾都会推一次 queue:changed，那里才是队列的真实状态。
    const currentSessionId = run.sessionId || run.requestedSessionId
    const extra = currentSessionId ? { sessionId: currentSessionId } : {}
    if (!replay) {
      // 这一轮已经收尾是**一手信息**：附着握手期间到达的实时通知不能被随后拿到的
      // `mica/host/attach` 快照盖回运行中（见 seedAttachedRun）。
      run.liveTurnSettled = true
      if (reason !== 'error') quietForSubagent(extra, currentSessionId)
      if (reason === 'completed') {
        postNotify(`${id}:mica`, 'turn.completed', extra)
      } else if (reason === 'aborted') {
        postNotify(`${id}:mica`, 'turn.aborted', extra)
      } else {
        postNotify(`${id}:mica`, 'turn.error', extra)
      }
    }
    if (event && run.lastTokenUsage) {
      event.part.tokens = tokensFromCodexUsage(run.lastTokenUsage)
    }
    // step_finish 必须在事件流里送达渲染层：reason/usage 驱动 turn log 收尾、
    // assistant 消息 usage 行与状态栏刷新。丢失会导致 phase 被 processExit 覆盖成 idle，
    // error/aborted 的日志被隐藏，并误报 "mica 进程已退出（code 1）"。
    if (event) pushChatEvent(run, event, replay)
    if (replay) return
    sendChatExit(id, run, { exitCode: reason === 'error' ? 1 : 0 })
    // 排队输入只在**真正完成**的一轮之后接着发；中止/失败时留在队列里等用户
    // 撤回或下一次完成（与 message-queue 插件的 turn:after 同一条规则）。
    if (canReplayAfterTurn(reason, run.maintenance, queuedRuns.values(id)[0]?.payload?.waitingFor))
      replayQueuedTurn(id, run)
    else pushQueueState(id, run)
    return
  } else if (method === 'item/commandExecution/outputDelta') {
    const itemId = params.itemId
    if (itemId) {
      const previous = run.toolOutputs.get(itemId) || ''
      run.toolOutputs.set(itemId, `${previous}${params.delta || ''}`)
    }
    return
  } else if (method === 'item/completed') {
    if (params.item?.type === 'commandExecution' && event) {
      const itemId = params.item.id
      const buffered = run.toolOutputs.get(itemId)
      if (buffered) {
        event.part.state.output = buffered
        run.toolOutputs.delete(itemId)
      }
    }
  } else if (method === 'thread/tokenUsage/updated') {
    if (params.tokenUsage) run.lastTokenUsage = params.tokenUsage
    // host 每个工具迭代（每次模型请求）都会推一次用量：立刻转发给渲染层，
    // 让输入框状态栏的 tokens/cached/ctx 在长 turn 期间持续刷新，而不是等
    // turn/completed 的 step_finish 才更新一次。频率是一次模型请求一条，
    // 远低于 text delta，走常规事件缓冲即可；恢复重放时最后一条 usage 也会
    // 正确覆盖旧值。tokens 复刻 step_finish 的形状，渲染层共用一套解析。
    if (event && params.tokenUsage) {
      event.tokens = tokensFromCodexUsage(params.tokenUsage)
      event.revision = run.contextRevision
      pushChatEvent(run, event, replay)
    }
    return
  } else if (method === 'mica/queue/queued') {
    // Host accepted an after_iteration steer input; show it as a waiting
    // queue row until the iteration boundary fires (mica/queue/dequeue).
    // An attach replay has no local sendSteer() call; recover only UI inputs so
    // plugin/system queue items do not become fake user transcript rows.
    rememberUiSteer(run, params)
    run.hostPending = hostPendingItems(run, params)
    if (!replay) pushQueueState(id, run)
    return
  } else if (method === 'mica/queue/dequeue') {
    run.steerMessageId = null
    if (event && run.currentTurnId) {
      // Flush preceding deltas and retain the exact input boundary for replay.
      pushChatEvent(run, event, replay)
    } else if (event) {
      // The executor finished before it could steer. It drains this input as
      // a new turn, with its own turn/started but no second turn/start request.
      run.prompt = event.text
      run.clientMessageId = event.clientMessageId
      run.events = []
    }
    run.hostPending = []
    if (!replay) pushQueueState(id, run)
    return
  } else if (method === 'mica/queue/changed') {
    rememberUiSteer(run, params)
    run.hostPending = hostPendingItems(run, params)
    if (!replay) pushQueueState(id, run)
    return
  } else if (method === 'mica/host/maintenance') {
    // 宿主占着会话做一段耗时工作（例如会话压缩/摘要）。
    // 这段时间它不读 stdin，发过去的 turn/start 只会干等，所以客户端把发送收进本地
    // 队列。窗口一开就刷一次排队行，让芯片从兜底文案换成宿主说的那句（「压缩
    // 结束后发送」）；收尾（active:false）再补发那条。
    run.maintenance =
      params.active === true
        ? {
            reason: typeof params.reason === 'string' ? params.reason : '',
            label: typeof params.label === 'string' ? params.label : ''
          }
        : null
    if (replay) return
    if (run.maintenance) {
      pushQueueState(id, run)
      return
    }
    replayMaintenanceQueue(id, run)
    return
  } else if (
    method === 'mica/backgroundTasks/updated' ||
    method === 'mica/subagentTasks/updated' ||
    method === 'mica/waitTasks/updated'
  ) {
    // Long-lived host state snapshots: background shell tasks / running
    // subagents / pending `wait_for` waits survive the parent turn and arrive on
    // their own cadence, so
    // they must NOT go through the turn event buffer (appendBufferedEvent would
    // let frequent snapshots evict text/step_finish events and replay stale
    // lists on restore). Deliver directly; the renderer replaces the whole
    // list each time, so the latest snapshot always wins.
    const snapshotEvent = codexNotificationToEvent(notification)
    if (method === 'mica/subagentTasks/updated' && snapshotEvent) {
      snapshotEvent.tasks = run.subagentDisplay.update(snapshotEvent.tasks)
    }
    // 任务状态也是闲置回收的依据：即使页面已关，仍须保护活着的后台任务。
    if (snapshotEvent) {
      run.lastSnapshots = { ...(run.lastSnapshots || {}), [snapshotEvent.type]: snapshotEvent }
    }
    if (!replay && snapshotEvent && run.sender && !run.sender.isDestroyed()) {
      run.sender.send('chat:event', {
        id,
        sessionId: runSessionId(run),
        streamId: run.streamId,
        sequence: ++run.sequence,
        event: snapshotEvent
      })
    }
    return
  } else if (method === 'mica/ask/updated') {
    // 插件（工具）抛出了一道选择题，或者这道题已经有答案（ask 变成 null）。和
    // 背景任务一样活得比一轮长、只在当下有意义，所以不进事件缓冲；但要在 run 上留一份，
    // 页面切走再切回来时能从运行态快照把卡片补回来。
    run.ask = normalizeAsk(params.ask)
    if (replay) return
    // 侧栏那一行的提醒也靠它立刻亮：等待期间会话快照头部带着 awaitingInput，但页面
    // 只按 10 秒轮询读列表，不叫醒它就会晚十秒才看见。
    notifySessionListChanged()
    if (run.sender && !run.sender.isDestroyed()) {
      run.sender.send('chat:ask', { id, sessionId: runSessionId(run), ask: run.ask })
    }
    return
  } else if (method === 'mica/sessionState/updated') {
    // 插件的会话级状态被改写（面板保存、插件自己写）：同一会话的其他窗口据此刷新。
    // 与能力开关同理，不占 turn。
    if (!replay && run.sender && !run.sender.isDestroyed()) {
      run.sender.send('chat:session-state-updated', {
        id,
        sessionId: runSessionId(run),
        pluginId: typeof params.pluginId === 'string' ? params.pluginId : '',
        value: params.value ?? null
      })
    }
    return
  } else if (method === 'mica/capabilities/updated') {
    // 会话级能力开关变了：同一会话的其他窗口/标签页用这条快照刷新面板。
    // 它与 turn 生命周期无关，不进事件缓冲，也不改 running / hostPending。
    if (!replay && run.sender && !run.sender.isDestroyed()) {
      run.sender.send('chat:capabilities-updated', {
        id,
        sessionId: runSessionId(run),
        selection: {
          version: 1,
          disabledSkills: Array.isArray(params.disabledSkills) ? params.disabledSkills : [],
          disabledTools: Array.isArray(params.disabledTools) ? params.disabledTools : [],
          disabledMcpServers: Array.isArray(params.disabledMcpServers)
            ? params.disabledMcpServers
            : []
        }
      })
    }
    return
  } else if (method === 'mica/notice/updated' || method === 'mica/sessionContext/updated') {
    if (method === 'mica/sessionContext/updated') {
      run.contextRevision = params.revision
      const sessionId = run.sessionId || params.threadId
      if (sessionId) cloudMetaCache.delete(sessionId)
    }
    if (replay) {
      if (event && method === 'mica/notice/updated') {
        appendBufferedEvent(run.events, { sequence: ++run.sequence, event })
      }
      return
    }
    // notice 已持久化；只推当前更新，不进 turn 重放，否则恢复时会与磁盘记录重复。
    // 也不能重载整份历史：后台结果可能在下一轮正文流式输出期间到达。
    run.eventPacer.flush()
    if (event && run.sender && !run.sender.isDestroyed()) {
      run.sender.send('chat:event', {
        id,
        sessionId: runSessionId(run),
        streamId: run.streamId,
        sequence: ++run.sequence,
        event
      })
    }
    return
  } else if (method === 'mica/sessionHistory/replaced') {
    // A session_* tool replaced the persisted history mid-host (emitted after
    // the host applied the change and persisted the session). Reload the
    // session rows so the renderer swaps its transcript immediately instead of
    // keeping the stale messages until the session is reopened. Delivered
    // directly like the task snapshots: it is a snapshot, not a turn delta.
    const sessionID = run.sessionId || params.threadId || null
    if (sessionID) cloudMetaCache.delete(sessionID)
    const replacedEvent = codexNotificationToEvent(notification)
    if (sessionID) readSessionById.invalidate(sessionID)
    // CloudSessionStore acknowledges checkpoints asynchronously. Never read a
    // local store here: the notification is emitted after the service
    // commit, and the service detail is the only authoritative replacement.
    if (replay) return
    void readSessionById(sessionID)
      .then((snapshot) => {
        const { history, meta } = snapshot
        const provider = configuredProvider(meta?.providerId)
        if (replacedEvent && run.sender && !run.sender.isDestroyed()) {
          run.sender.send('chat:event', {
            id,
            sessionId: runSessionId(run),
            streamId: run.streamId,
            sequence: ++run.sequence,
            event: {
              ...replacedEvent,
              historyPage: historyPage(filterCurrentThinking(history, provider)),
              ...(meta
                ? {
                    meta: {
                      ...meta,
                      protocol: provider?.protocol,
                      apiBase: provider?.api_base || ''
                    }
                  }
                : {})
            }
          })
        }
      })
      .catch((error) => {
        logger('chat').warn('history-replaced-read-failed', { sessionId: sessionID, error })
      })
    return
  } else if (method === 'error') {
    run.running = false
    run.hostPending = []
    const errorMessage = params.error?.message || 'chat host 出错'
    if (!replay) {
      postNotify(`${id}:mica`, 'turn.error', {
        ...(run.sessionId ? { sessionId: run.sessionId } : {}),
        ...(errorMessage ? { summary: errorMessage.slice(0, 200) } : {})
      })
    }
    if (event) pushChatEvent(run, event, replay)
    if (replay) return
    sendChatExit(id, run, { exitCode: 1, error: errorMessage })
    return
  }

  if (!event) return
  pushChatEvent(run, event, replay)
}

function pushChatEvent(run, event, replay = false) {
  const sequence = ++run.sequence
  const record = { sequence, event }
  appendBufferedEvent(run.events, record)
  if (!replay) run.eventPacer.push(record)
}

/**
 * 把本轮的起始信息（用户消息 + 起始时间）实时推给渲染层。
 *
 * 只有经过页面 `send()` 的一轮才有本地乐观气泡；host 主动发起的一轮（插件提交、
 * after_turn 排队重放、另一个窗口发起的发送、编辑重发）没有任何本地插入，渲染层只能
 * 从这里拿到用户消息——否则运行中只看到回答，用户气泡要等重新加载会话才出现。
 *
 * 直发而不进事件缓冲：它描述的是「这一轮」，恢复重放时由 `chat:is-running` 的
 * `prompt` 补上同一信息（见 `restore()`），塞进缓冲只会让重放顺序变复杂。
 */
function pushRunStarted(id, run) {
  panelViewCache.invalidateNode(id)
  const prompt = String(run?.prompt || '').trim()
  if (!prompt || !run?.sender || run.sender.isDestroyed()) return
  run.sender.send('chat:run-started', {
    id,
    sessionId: runSessionId(run),
    prompt: run.prompt,
    clientMessageId: run.clientMessageId || null,
    startedAt: run.startedAt || Date.now()
  })
}

function replayQueuedTurn(id, run) {
  const [next] = queuedRuns.values(id)
  if (next && sendTurnStart(run, next.payload)) {
    queuedRuns.remove(id, (item) => item === next)
    run.running = true
  }
  pushQueueState(id, run)
}

/**
 * 宿主报告维护窗口结束：只补发因为这段工作排队的那一条。
 *
 * 别的排队条目（显式 after_turn、中止后留给用户撤回的）各有自己的时机，不能顺手
 * 发出去——尤其中止后那条，用户可能正按着 Shift+←。
 *
 * 补发按宿主此刻的状态分流：轮内的压缩（模型摘要）期间这一轮并没有结束，所以走
 * turn/steer——与 `startRun` 的 steer 分支同一动作、同一份 hostPending 镜像——排队行
 * 原地从「等整理结束」变成「等迭代边界」，而不是闪一下消失再冒出来；轮次之间才是
 * 新的一轮。
 */
function replayMaintenanceQueue(id, run) {
  const [first] = queuedRuns.values(id)
  // 中止后的那条留给用户撤回，不替用户发出去（与「中止/失败把排队消息留在队列」同一规则）。
  if (first?.payload?.waitingFor !== 'maintenance' || run.aborting) {
    pushQueueState(id, run)
    return
  }
  if (!run.running) {
    replayQueuedTurn(id, run)
    return
  }
  if (!sendSteer(run, first.payload)) {
    // 发不出去就把条目留在队列里（用户还能撤回），而不是悄悄吞掉。
    pushQueueState(id, run)
    return
  }
  queuedRuns.remove(id, (item) => item === first)
  if (first.payload.clientMessageId) {
    run.hostPending = [
      {
        id: first.payload.clientMessageId,
        text: first.payload.prompt || '',
        queueMode: 'after_iteration',
        queuedAt: first.queuedAt || Date.now()
      }
    ]
  }
  pushQueueState(id, run)
}

function sendChatExit(id, run, payload) {
  if (run.exitSent) return
  panelViewCache.invalidateNode(id)
  run.eventPacer.flush()
  run.exitSent = true
  completedRuns.delete(id)
  completedRuns.set(id, {
    sessionId: run.sessionId || run.requestedSessionId || null,
    events: run.events.slice(),
    prompt: run.prompt,
    startedAt: run.startedAt,
    exit: { ...payload, aborted: run.aborting }
  })
  settlePluginRun(id, run, { ...payload, aborted: run.aborting })
  run.pluginTurn = false
  if (run.sender && !run.sender.isDestroyed()) {
    const items = allQueuedItems(id, run)
    run.sender.send('chat:exit', {
      id,
      sessionId: run.sessionId || run.requestedSessionId,
      ...payload,
      aborted: run.aborting,
      queuedCount: items.length,
      queuedItems: items
    })
  }
}

function terminateHostRun(run) {
  if (!run || run.terminated) return
  run.terminated = true
  run.disposed = true
  settlePendingHostRequests(run, 'chat host 已关闭，请重试')
  if (run.external) {
    // 附着的外部宿主：只断开桌面这条连接，不发送 shutdown，也不动对方的进程。
    try {
      run.child?.close?.()
    } catch {
      // ignore
    }
    return
  }
  try {
    writeHostRequest(run, { method: 'shutdown' })
  } catch {
    // ignore
  }
  const child = run.child
  if (!child) return
  let sigkillTimer
  const sigtermTimer = setTimeout(() => {
    try {
      child.kill('SIGTERM')
    } catch {
      // ignore
    }
    sigkillTimer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // ignore
      }
    }, HOST_TERMINATE_SIGKILL_MS)
    sigkillTimer.unref?.()
  }, HOST_SHUTDOWN_GRACE_MS)
  sigtermTimer.unref?.()
  child.once('close', () => {
    clearTimeout(sigtermTimer)
    clearTimeout(sigkillTimer)
  })
}

function disposeHost(id) {
  const run = runs.get(id)
  if (!run) return
  panelViewCache.invalidateNode(id)
  runs.delete(id)
  failPluginRuns(id, 'chat host 已关闭，请重试')
  queuedRuns.clear(id)
  terminateHostRun(run)
}

/**
 * 闲置宿主回收：每小时扫一次，把开着不用的页签的 app-server 收掉。
 *
 * 判定在 chat-idle.js（纯函数、有单测）：干活中的、还有排队输入的、以及最近活动的
 * 那个宿主都不动。收掉之后用户再发消息，startRun 会按需重新 spawn，只多一次冷启动。
 */
function startIdleReaper() {
  if (idleReaper) return
  idleReaper = setInterval(() => {
    const entries = []
    for (const [id, run] of runs.entries()) {
      entries.push({ id, run, queuedCount: allQueuedItems(id, run).length })
    }
    if (entries.length < 2) return
    const idleMs = idleReapMs()
    const reap = resolveIdleReap(entries, Date.now(), { idleMs, maxKeep: IDLE_MAX_KEEP })
    for (const id of reap) {
      const run = runs.get(id)
      logger('chat').info('chat.idle-reap', {
        id,
        sessionId: runSessionId(run),
        idleSeconds: Math.round((Date.now() - (run?.lastActivityAt || 0)) / 1000),
        hostCount: entries.length
      })
      disposeHost(id)
      completedRuns.delete(id)
    }
  }, IDLE_SWEEP_MS)
  idleReaper.unref?.()
}

function idleReapMs() {
  const raw = Number(process.env.MICA_CHAT_IDLE_REAP_MS)
  return Number.isFinite(raw) && raw > 0 ? raw : IDLE_REAP_MS
}

/**
 * 内存采样用的现场：现在挂着几个 app-server、几个在真正干活。
 *
 * 「runtime 自己」的 RSS 说明不了问题——占用大头在每个会话宿主的独立进程里，
 * 每个宿主自己会上报一条（`--session` 就是它的会话 id），这里补上父进程视角的分布。
 */
export function describeChatHosts() {
  // 与 `countBusyChatHosts` 同一口径：压缩 / 中止中的宿主也在占内存，只数 `running`
  // 会让采样里的 busy 偏低，而那样本恰恰最需要解释。
  return { hosts: runs.size, busy: countBusyChatHosts() }
}

/**
 * 有没有宿主正在干活（跑一轮 / 压缩 / 中止中）。
 */
export function countBusyChatHosts() {
  let busy = 0
  for (const [id, run] of runs) {
    // A cloud host that is still negotiating capabilities is also unsafe to
    // tear down during a storage-target restart: the client would otherwise
    // see the same opaque "chat host exited" error as a failed turn.
    // Queued input is included too; disposeAllChatRuns clears the in-memory
    // queue, so restarting while it exists would silently lose a user message.
    if (
      run.running ||
      run.maintenance ||
      run.aborting ||
      run.handshaking ||
      allQueuedItems(id, run).length > 0
    )
      busy += 1
  }
  return busy
}

/**
 * 点停止时把排队消息一起取回来。
 *
 * 「停下来」不等于「停下并把刚才排的那句话发出去」：用户按的是停止，排队消息应该回到
 * 输入框。两个槽都要取——本地 after_turn 队列，以及 host 的 after_iteration 单槽
 * （它活在 app-server 进程里，只能经 `mica/queue/recall` 取）。
 *
 * 取不到就留着（已经注入给模型，或 host 不响应）：中止之后它仍留在队列里，用户还能
 * 按 Shift+← 手动撤回，不会凭空消失。
 */
async function recallQueuedForAbort(id, run) {
  const recalled = []
  for (let item = queuedRuns.take(id); item; item = queuedRuns.take(id)) {
    recalled.push({ id: item.payload?.clientMessageId || '', text: item.payload?.prompt || '' })
  }
  if (!run?.child) return recalled
  // 单槽：最多一条。`run.hostPending` 只是 host 通知的镜像，可能落后（确认还在路上），
  // 所以先按已知 id 取；取不到再不带 id 取一次——宿主那边 `mica/queue/recall` 不带 id
  // 时取的就是槽里那一条，刚入队、确认还没到的消息因此也能取回。
  const pendingId = run.hostPending?.[0]?.id
  const candidates = pendingId ? [pendingId, undefined] : [undefined]
  for (const clientMessageId of candidates) {
    const response = await hostTaskRequest(
      run,
      'mica/queue/recall',
      clientMessageId ? { clientMessageId } : {},
      // 停止是交互动作，不能为了取队列陪 host 等满默认超时：取不到就当没排队。
      { timeoutMs: ABORT_RECALL_TIMEOUT_MS }
    )
    const input = response?.result?.input
    if (!response?.ok || !input) continue
    recalled.push({ id: input.id || clientMessageId || '', text: input.text || '' })
    break
  }
  return recalled
}

async function abortRun(id) {
  const run = runs.get(id)
  if (!run?.child) return { ok: false, recalled: [] }
  // 先撤回排队、再中断：撤回是唯一能保证「这段话没有被发出去」的顺序。
  const recalled = await recallQueuedForAbort(id, run)
  if (recalled.length) pushQueueState(id, run)
  // host 已经空闲、队列里却还留着一条（上一轮被中止、用户还没撤回）：停止同样把它
  // 退回输入框，界面不必再等一次点按。
  if (!run.running) return { ok: false, recalled }
  run.aborting = true
  // 强杀兜底只针对「点停止时正在跑的这一轮」：中止之后 host 可能立刻起了新的一轮
  // （排队重放、用户紧接着发的消息），那一轮是新的 turn/started（`aborting` 已被它
  // 清掉、turn id 也换了）。按旧的 5s 定时器不区分对象地杀进程，就会让新的一轮
  // 刚跑起来就被连人带 host 一起干掉——用户看到的就是「停止后它又跑了一下然后马上停」。
  const abortedTurnId = run.currentTurnId || null
  if (!sendInterrupt(run)) {
    try {
      run.child.kill('SIGTERM')
    } catch {
      // ignore
    }
    return { ok: true, recalled }
  }
  const timer = setTimeout(() => {
    if (runs.get(id) !== run) return
    if (!run.running || !run.aborting) return
    if (abortedTurnId && run.currentTurnId && run.currentTurnId !== abortedTurnId) return
    try {
      run.child.kill('SIGTERM')
    } catch {
      // ignore
    }
  }, ABORT_FORCE_KILL_MS)
  timer.unref?.()
  return { ok: true, recalled }
}

/**
 * Run one background-plugin prompt without attaching a renderer sender. It still
 * goes through the normal chat host, lease, model and session persistence path.
 */
export async function runPluginSession({ cwd, prompt, tags } = {}, { signal } = {}) {
  const text = typeof prompt === 'string' ? prompt.trim() : ''
  if (!text) return { status: 'failed', sessionId: null, message: '消息内容为空' }
  const nodeId = `plugin-run:${randomUUID()}`
  if (signal?.aborted) return { status: 'aborted', sessionId: null, message: '任务已停止' }
  const result = new Promise((resolve) => {
    const waiters = pluginRunWaiters.get(nodeId) || []
    waiters.push({ resolve })
    pluginRunWaiters.set(nodeId, waiters)
  })
  const abort = () => {
    void abortRun(nodeId)
  }
  signal?.addEventListener('abort', abort, { once: true })
  try {
    const accepted = await withCloudWorkspace(
      nodeId,
      { cwd, prompt: text, pluginTurn: true, tags },
      (checked) => startRun(null, nodeId, checked)
    )
    if (!accepted?.ok) {
      pluginRunWaiters.delete(nodeId)
      return {
        status: signal?.aborted ? 'aborted' : 'failed',
        sessionId: null,
        message: signal?.aborted ? '任务已停止' : accepted?.error || '定时任务启动失败'
      }
    }
    // 停止可能发生在 spawn 之前：那一次 abortRun 找不到 child，必须在这里补一次。
    if (signal?.aborted) void abortRun(nodeId)
    return await result
  } finally {
    signal?.removeEventListener('abort', abort)
    disposeHost(nodeId)
  }
}

export function registerChatIpc() {
  startIdleReaper()
  registerChatHostIpc(ipcMain, { runs, request: hostTaskRequest, ensureCapabilityRun })
  ipcMain.handle('chat:start', (event, payload = {}) => {
    const id = payload.id
    if (!id) throw new Error('chat id is required')
    return withCloudWorkspace(id, payload, (checked) => startRun(event.sender, id, checked))
  })

  ipcMain.handle('chat:commit', (event, payload = {}) => {
    const commitId = payload.commitId
    if (!commitId) throw new Error('commit id is required')
    return startCommitRun(event.sender, commitId, payload)
  })

  ipcMain.handle('chat:abort', async (_event, { id } = {}) => {
    if (!id) return { ok: false, recalled: [] }
    return abortRun(id)
  })

  ipcMain.handle('chat:recall-queued', async (event, { id, clientMessageId } = {}) => {
    if (!id) return { ok: false, error: 'chat id 缺失', queuedCount: 0, queuedItems: [] }
    return recallQueuedRun(event.sender, id, clientMessageId)
  })

  // Freeze a queued message for the recall round-trip: the renderer holds it
  // before pulling the text back into the composer, so an iteration boundary
  // cannot send the text the user is re-editing. `held: false` releases it.
  ipcMain.handle('chat:hold-queued', async (event, { id, clientMessageId, held } = {}) => {
    if (!id) return { ok: false, error: 'chat id 缺失' }
    const run = runs.get(id)
    if (run?.child) run.sender = event.sender
    const local = queuedRuns.values(id)
    if (local.some((item) => item.payload?.clientMessageId === clientMessageId)) return { ok: true }
    const response = await hostTaskRequest(run, 'mica/queue/hold', {
      clientMessageId,
      held: held !== false
    })
    return { ok: Boolean(response?.ok), ...(response?.error ? { error: response.error } : {}) }
  })

  ipcMain.handle('chat:edit-message', (event, payload = {}) => {
    const id = payload.id
    if (!id) return { ok: false, error: 'chat id 缺失' }
    return withCloudWorkspace(id, payload, (checked) => editRunMessage(event.sender, id, checked))
  })

  function startResidentHost(id, event, { sessionId, cwd, role }) {
    const target = typeof sessionId === 'string' ? sessionId.trim() : ''
    const spawnKey = hostSpawnKey(id, target)
    return hostSpawns.run(spawnKey, async () => {
      // A capability lookup may have started this session's host while another
      // page was still resolving its role. Re-check after every await above:
      // one session must have one resident host, even when pages use different
      // node ids.
      const live = liveRunForSession(target)
      const started = live
        ? { run: live }
        : startResidentHostUncoalesced(id, event, { sessionId: target, cwd, role })
      if (!started.run?.cloudHandshake) return started
      try {
        // Keep the spawn key in flight through initialization. Releasing it as
        // soon as child_process.spawn returns lets 4s panel polling create a
        // fresh host for every request while the first one is still restoring
        // a large cloud session.
        await started.run.cloudHandshake
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
      return started
    })
  }

  function startResidentHostUncoalesced(id, event, { sessionId, cwd, role }) {
    const target = typeof sessionId === 'string' ? sessionId.trim() : ''
    const failureKey = hostFailureKey(id, target)
    const failure = hostSpawnFailures.get(failureKey)
    if (failure && failure.retryAt > Date.now())
      return { error: hostFailureMessage(failure) }
    // 运行面板 / 插件会话菜单 / 预热：外机会话在本机没有可接管的宿主。
    const foreign = cloudMode() ? null : rejectForeignSession(target)
    if (foreign) return { error: foreign.error }
    const unavailable = sessionBusyElsewhere(target)
    if (unavailable) return { error: unavailable }
    const spawned = spawnChatHost(id, event.sender, { sessionId: target, cwd, role })
    if (!spawned.ok) {
      rememberHostFailure(failureKey, spawned.error)
      return { error: spawned.error }
    }
    const run = runs.get(id)
    if (!run) {
      rememberHostFailure(failureKey, 'chat host 启动失败')
      return { error: 'chat host 启动失败' }
    }
    if (!cloudMode()) clearHostFailure(failureKey)
    return { run }
  }

  /**
   * 能力面板用的 host：允许草稿会话（选择只存在内存里，首轮保存带上它），以及角色变了
   * 要换一个宿主（插件的角色门槛在启动时定）——但正在跑的那一轮不能被打断，等它结束再换。
   */
  function ensureCapabilityRun(id, event, payload = {}) {
    return withCloudWorkspace(id, payload, (checked) => ensureResidentRun(id, event, checked))
  }

  async function ensureResidentRun(id, event, { sessionId, cwd, role, sessionRole } = {}) {
    // 只有请求自己带的 role 才是显式意图；sessionRole 是工作区里读出来的
    // （草稿会话恒为占位 'default'，会话刚被改过角色时也还是旧值），
    // 不能拿来判断「活着的宿主角色不对，要拆掉重起」。
    const explicitRole = typeof role === 'string' && role.trim() ? role.trim() : ''
    const run = runs.get(id)
    // 会话正跑在本机另一条进程里：面板 / 能力 / 会话菜单 / 改名这些按需读取也通过
    // 附着走同一套协议，而不是被「该会话正在另一个终端运行」挡回去。
    if (sessionId && !run?.running && run?.external !== true) {
      const attached = await attachLocalHostRun(id, event.sender, sessionId, { force: true }).catch(
        () => null
      )
      if (attached) return { run: attached }
    }
    if (run?.child?.stdin?.writable) {
      const rejection = rejectWrongChatSession(run, sessionId)
      if (rejection) return { error: rejection.error }
      run.sender = event.sender
      // 没有显式角色时，活着的宿主就是当前事实，不要为了一次面板读取再查 meta、
      // 更不能因此重启一个已经握手或正在握手的宿主。
      if (
        !shouldReplaceHostForRole({
          explicitRole,
          hostRole: run.role,
          running: run.running,
          starting: run.handshaking
        })
      )
        return { run }
      disposeHost(id)
    }
    const requestedRole = resolveHostRole({
      explicitRole: role,
      sessionRole,
      storedRole:
        sessionId && !explicitRole && !sessionRole ? await storedSessionRole(sessionId) : undefined
    })
    return startResidentHost(id, event, { sessionId, cwd, role: requestedRole })
  }

  ipcMain.handle('chat:history', (_event, { sessionId } = {}) => {
    if (!sessionId) return []
    return readSessionById(sessionId).then((result) =>
      filterCurrentThinking(result.history, configuredProvider(result.meta?.providerId))
    )
  })

  async function readChatHistoryPage({ sessionId, id, ...options } = {}, snapshot) {
    if (!sessionId) return historyPage([])
    const result = await (snapshot ?? readSessionById(sessionId))
    const run =
      runs.get(id || liveRunIdForSession(sessionId)) || (id ? completedRuns.get(id) : null)
    if (result.error) {
      // A newly bound turn can be visible to another window before its first checkpoint is saved.
      const awaitingFirstSave =
        result.missing &&
        ((run?.running && runSessionId(run) === sessionId) ||
          (!cloudMode() && hasLiveTurnLease(sessionId)))
      if (!awaitingFirstSave) throw new Error(result.error)
    }
    const provider = configuredProvider(result.meta?.providerId)
    return historyPage(filterCurrentThinking(result.history, provider), {
      ...options,
      replayPrompt: runSessionId(run) === sessionId ? run.prompt : null
    })
  }

  ipcMain.handle('chat:history-page', (_event, payload) => {
    return readChatHistoryPage(payload)
  })

  /**
   * 对话右侧的插件面板：读视图 / 转发动作。
   *
   * 面板的处理器活在会话的常驻 host 里（插件就在那个进程里），所以这里与能力面板同一条
   * 起法：有常驻进程就用，没有就按需起一个——刚打开一条历史会话时点开面板是很典型的
   * 场景，要求先发一条消息才能点等于把最该成立的用法挡在门外。宿主不认识任何具体插件：
   * 它只转 `pluginId + action`，视图长什么样由插件决定。
   */
  const readPanel = createPanelReads(panelViewCache, ensureCapabilityRun)
  const pluginPanelRequest = (event, payload, method) => {
    const { id } = payload || {}
    const pluginId = typeof payload?.pluginId === 'string' ? payload.pluginId.trim() : ''
    if (!id) return { ok: false, error: 'chat id 缺失' }
    if (!pluginId) return { ok: false, error: '缺少插件 id' }
    // 读视图可以被合并：输入框上方那条状态行（30s）与打开着的抽屉（4s）问的是同一份
    // 视图，页面里也可能同时有快捷条与抽屉两个消费者。短时间内共用一次请求，宿主不用
    // 为「同一个问题」排几次队（host 忙时一次就要几秒）。动作会清掉它，不返回旧状态。
    const targetId = resolvePanelRunId(runs, id, payload.sessionId)
    const context = { sessionId: payload.sessionId, cwd: payload.cwd, role: payload.role }
    if (method === 'mica/pluginPanel/view') {
      // 同一活宿主的多个窗口按实际 owner 合并，轮次开始、结束和回收也按这个 id 失效。
      return readPanel(targetId, event, context, pluginId, (prepare, joined) => {
        const existing = !!runs.get(targetId)?.child?.stdin?.writable
        const timing = panelTiming.start({ pluginId, joined, existing })
        return requestPanelView(event, pluginId, prepare, timing)
      })
    }
    panelViewCache.clear()
    const prepare = () => ensureCapabilityRun(targetId, event, context)
    return requestPanelView(event, pluginId, prepare, null, {
      action: typeof payload?.action === 'string' ? payload.action : '',
      key: typeof payload?.key === 'string' ? payload.key : '',
      values: payload?.values && typeof payload.values === 'object' ? payload.values : {},
      // 就地编辑器提交的整篇正文：与 `values` 分开传，那边是「一行状态」。
      ...(typeof payload?.text === 'string' ? { text: payload.text } : {})
    })
  }

  const requestPanelView = async (event, pluginId, prepare, timing, actionFields = null) => {
    const ensured = await prepare()
    if (!ensured.run) {
      timing?.dispatched(null)(false)
      return { ok: false, error: ensured.error }
    }
    // The panel may have been opened from a different page than the one that
    // owns this session's host. Its replies must go to the page that requested
    // the current view/action, not the page that spawned the host.
    ensured.run.sender = event.sender
    const finishTiming = timing?.dispatched(ensured.run)
    const request = hostTaskRequest(
      ensured.run,
      actionFields ? 'mica/pluginPanel/action' : 'mica/pluginPanel/view',
      { pluginId, ...(actionFields || {}) },
      { timeoutMs: HOST_PANEL_REQUEST_TIMEOUT_MS }
      // 载荷在信封的 `result` 里；渲染层读的是 `{ ok, view }` / `{ ok, error }`。
    ).then(unwrapHostResult)
    if (!finishTiming) return request
    return request.then(
      (result) => {
        finishTiming?.(result?.ok)
        return result
      },
      (error) => {
        finishTiming?.(false)
        throw error
      }
    )
  }

  ipcMain.handle('chat:plugin-panel-view', (event, payload = {}) =>
    pluginPanelRequest(event, payload, 'mica/pluginPanel/view')
  )

  ipcMain.handle('chat:plugin-panel-action', (event, payload = {}) =>
    pluginPanelRequest(event, payload, 'mica/pluginPanel/action')
  )

  /**
   * 会话右键菜单的插件动作（清单 `desktop.sessionMenu`）。
   *
   * 与面板同一条起法：处理器活在会话的常驻 host 里（插件就在那个进程），没有常驻进程就
   * 按需起一个。结果里的 `copyText` 不在这里写剪贴板——页面拿到后自己写（运行时可能被
   * 局域网里另一台机器打开，那边写的是「用户眼前的剪贴板」）。
   */
  ipcMain.handle('chat:session-menu-run', async (event, payload = {}) => {
    const pluginId = typeof payload?.pluginId === 'string' ? payload.pluginId.trim() : ''
    const action = typeof payload?.action === 'string' ? payload.action.trim() : ''
    if (!pluginId || !action) return { ok: false, error: '缺少插件 id 或动作' }
    const requested = typeof payload?.id === 'string' ? payload.id.trim() : ''
    const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId.trim() : ''
    // 侧栏右键不带 chat id：这条会话可能开在某个页签里（用它已有的常驻 host，插件状态
    // 就是内存里那份），也可能根本没打开过（按需起一个，从会话快照 resume）。
    //
    // 但「开在页签里」不等于「那个页签的宿主服务的就是它」：同一个目录里可以同时开着两条
    // 真会话，页面传来的页签 id 属于另一条时借它的宿主压，压掉的是用户没点的那条。所以
    // 先找**服务这条会话**的活 run；页签那条对不上就不借，另起一个（`session-menu:<id>`）。
    const liveForSession = sessionId ? liveRunIdForSession(sessionId) : ''
    const requestedRun = requested ? runs.get(requested) : null
    const id =
      resolveSessionMenuRunId({
        requested,
        sessionId,
        liveForSession,
        hasRequestedRun: Boolean(requestedRun),
        requestedRunSession: requestedRun ? runSessionId(requestedRun) : null
      }) || `session-menu:${sessionId || randomUUID()}`
    const ensured = await ensureCapabilityRun(id, event, {
      sessionId: payload?.sessionId,
      cwd: payload?.cwd
    })
    if (!ensured.run) return { ok: false, error: ensured.error }
    const result = await hostTaskRequest(
      ensured.run,
      'mica/sessionMenu/run',
      {
        pluginId,
        action,
        // 带上这个进程该服务的那条会话：app-server 自己也会核一遍，压错一条不可逆。
        ...(sessionId ? { threadId: sessionId } : {})
      },
      { timeoutMs: HOST_SESSION_MENU_TIMEOUT_MS }
    ).then(unwrapHostResult)
    return result
  })

  // Mica extension (`mica/session/rename`): renaming has to go through whichever
  // process owns the persisted session. The resident host rewrites it from its
  // in-memory snapshot on every save, so a direct disk write from here is
  // silently reverted by that host's next turn — and is refused outright while
  // one runs. With no host around (idle session, or a host that was disposed)
  // nothing else writes the file and the direct path is exact.
  //
  // 还没有会话的草稿（新对话）带 `id` 而不是 `sessionId`：给它起名字等于「这条会话
  // 现在就要存在」，所以先按需起一个常驻 host，让它在改名时把空会话连同手动标题
  // 一起落盘，再把新的 sessionId 交回页面绑定。会话快照只能由宿主写，这条路径
  // 也不能在主机侧直接造。
  ipcMain.handle('chat:rename-session', async (event, { id, sessionId, cwd, title } = {}) => {
    const nextTitle = typeof title === 'string' ? title.trim() : ''
    const target = typeof sessionId === 'string' ? sessionId.trim() : ''
    if (!nextTitle) return { ok: false, error: '会话标题无效' }
    if (!target) {
      const nodeId = typeof id === 'string' ? id.trim() : ''
      if (!nodeId) return { ok: false, error: '会话标题无效' }
      const ensured = await ensureCapabilityRun(nodeId, event, { cwd })
      if (!ensured.run) return { ok: false, error: ensured.error }
      const created = unwrapHostResult(
        await hostTaskRequest(ensured.run, 'mica/session/rename', {
          title: nextTitle
        })
      )
      if (created?.ok === false) return { ok: false, error: created.error || '重命名失败' }
      const createdSessionId = typeof created?.sessionId === 'string' ? created.sessionId : ''
      if (!createdSessionId) return { ok: false, error: '重命名失败' }
      // 之后这条 run 就是这个会话的宿主：消息、改名、能力开关都要按会话 id 找得到它。
      ensured.run.requestedSessionId = createdSessionId
      return {
        ok: true,
        title: typeof created?.title === 'string' ? created.title : nextTitle,
        sessionId: createdSessionId
      }
    }
    if (!cloudMode() && !isValidSessionId(target)) return { ok: false, error: '会话标题无效' }
    // 重命名会改写会话快照；外机会话不能由这台电脑改名——要留一份自己的，用 Fork。
    const foreign = cloudMode() ? null : rejectForeignSession(target)
    if (foreign) return foreign
    const liveRun = liveRunForSession(target)
    if (liveRun) {
      liveRun.sender = event.sender
      const result = unwrapHostResult(
        await hostTaskRequest(liveRun, 'mica/session/rename', { title: nextTitle })
      )
      if (result?.ok === false) return { ok: false, error: result.error || '重命名失败' }
      return { ok: true, title: typeof result?.title === 'string' ? result.title : nextTitle }
    }
    if (cloudMode()) {
      try {
        // 手动改名要一起写上标题来源：插件自动改名靠 titleSource === 'manual' 判断
        // 「用户命名过，不许覆盖」，只改 title 会让云端元数据仍停在 derived / auto，
        // 下一轮自动起标题就把用户写下的名字盖掉。
        const result = await cloudSessionClient().update(target, {
          title: nextTitle,
          titleSource: 'manual'
        })
        notifySessionListChanged()
        return { ok: true, title: result?.title || nextTitle }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    }
    // 另一个进程（终端里的 TUI / 另一个运行时实例）持着 turn lease：它随后会用
    // 自己的快照落盘，标题必然被覆盖，所以如实拒绝而不是写一个马上消失的标题。
    if (hasLiveTurnLease(target)) {
      // 如果是本机 app-server 在跑，控制通道可以替我们把改名交给那个宿主（快照的写者）；
      // 连不上（TUI 等没有控制通道的宿主）才如实拒绝。
      const attachId = `rename:${target}`
      const attached = await attachLocalHostRun(attachId, event.sender, target, {
        force: true
      }).catch(() => null)
      if (attached) {
        try {
          const result = unwrapHostResult(
            await hostTaskRequest(attached, MICA_METHODS.renameSession, { title: nextTitle })
          )
          if (result?.ok === false) return { ok: false, error: result.error || '重命名失败' }
          notifySessionListChanged()
          return { ok: true, title: typeof result?.title === 'string' ? result.title : nextTitle }
        } finally {
          disposeHost(attachId)
          // 合成 id 没有对应的页签：附着期间若恰好收到一轮收尾通知，状态必须当场清掉，
          // 否则会给 dock 留一条永远找不到对象的未读。
          notifyServer?.clear(`${attachId}:mica`)
        }
      }
      return { ok: false, error: '该会话正在另一个终端或窗口里运行，请等待这一轮结束后再重命名' }
    }
    try {
      const updated = changeLocalSession(target, (session) => ({
        ...session,
        title: nextTitle,
        titleSource: 'manual',
        updatedAt: new Date().toISOString()
      }))
      notifySessionListChanged()
      return { ok: true, title: updated.title }
    } catch (error) {
      if (error?.code === 'TURN_LEASE_BUSY')
        return { ok: false, error: '该会话正在另一个终端或窗口里运行，请等待这一轮结束后再重命名' }
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })

  ipcMain.handle('chat:input-history:read', () => readInputHistory())

  ipcMain.handle('chat:input-history:append', (_event, { text } = {}) => appendInputHistory(text))

  async function readChatMeta({ sessionId } = {}, snapshot) {
    if (!sessionId) return readDefaultMeta()
    let meta
    if (snapshot) meta = (await snapshot).meta
    else if (cloudMode()) {
      const cached = cloudMetaCache.get(sessionId)
      if (cached && cached.expiresAt > Date.now()) meta = await cached.value
      else {
        const value = cloudSessionClient().meta(sessionId)
        cloudMetaCache.set(sessionId, { value, expiresAt: Date.now() + CLOUD_META_CACHE_MS })
        try {
          meta = await value
        } catch (error) {
          if (cloudMetaCache.get(sessionId)?.value === value) cloudMetaCache.delete(sessionId)
          throw error
        }
      }
    } else meta = (await readSessionById(sessionId)).meta
    if (!meta) return null
    return {
      ...meta,
      updatedAt:
        typeof meta.updatedAt === 'number'
          ? new Date(meta.updatedAt).toISOString()
          : meta.updatedAt,
      // A tool batch can write the plan and be interrupted before the call
      // reaches the conversation; the plugin's checkpoint is then the only
      // place the plan still exists.
      todoInput: meta.todoInput || null,
      protocol: protocolForProviderId(meta.providerId),
      apiBase: configuredProvider(meta.providerId)?.api_base || ''
    }
  }

  ipcMain.handle('chat:meta', (_event, payload) => {
    return readChatMeta(payload)
  })

  /**
   * 常驻宿主预热：App 起来后问一次「现在有没有宿主」，一个都没有才起当前节点。
   *
   * 插件只活在会话宿主里，而宿主是按需 spawn 的：
   * 重启桌面端后只要没人发消息就没有宿主，桥随之停摆，手机端看到的是「暂时不可用」。
   * 这里只保证「App 开着就至少有一个宿主」——切页签不会各自养一个进程，内存不随页签数
   * 增长；关掉最后一个页签后新起的草稿会再补一个。
   */
  ipcMain.handle('chat:warm', async (event, { id, sessionId, cwd } = {}) => {
    const nodeId = typeof id === 'string' ? id.trim() : ''
    if (!nodeId) return { ok: false, error: '缺少节点 id' }
    const action = resolveWarmAction(runs, nodeId)
    if (action === 'reused') {
      const current = runs.get(nodeId)
      try {
        await current.cloudHandshake
      } catch (error) {
        return { ok: false, error: error.message }
      }
      current.sender = event.sender
      return { ok: true, reused: true }
    }
    if (action === 'skipped') return { ok: true, skipped: true }
    const ensured = await ensureCapabilityRun(nodeId, event, {
      sessionId: typeof sessionId === 'string' ? sessionId : '',
      cwd: typeof cwd === 'string' ? cwd : ''
    })
    if (!ensured.run) return { ok: false, error: ensured.error || '宿主未启动' }
    try {
      await ensured.run.cloudHandshake
    } catch (error) {
      return { ok: false, error: error.message }
    }
    return { ok: true, spawned: true }
  })

  ipcMain.handle('chat:dispose', (_event, { id } = {}) => {
    if (!id) return false
    const hadRun = runs.has(id)
    if (hadRun) {
      disposeHost(id)
      completedRuns.delete(id)
    }
    // 页签没了，清掉它那条 notify 状态：后台完成攒下的未读若留着，dock 徽标会一直挂着，
    // 而侧栏上已经没有任何一行能点开它「看过」。run 已经不在了（闲置回收/宿主先退出）
    // 也一样要清——那正是孤儿未读最容易留下的情形。闲置回收走的不是这个入口，
    // 开着的页签的未读提醒不受影响。
    notifyServer?.clear(`${id}:mica`)
    return hadRun
  })

  function readChatState(event, { id, sessionId } = {}) {
    const run = runs.get(id)
    if (run?.child) run.sender = event.sender
    const leaseSessionId = (typeof sessionId === 'string' && sessionId) || runSessionId(run) || ''
    // Restoring a chat node must see the same queue as a live `chat:queue-state`
    // push: the host-side after_iteration slot (`run.hostPending`) lives outside
    // the local after_turn queue, and returning only `queuedItems(id)` here
    // would drop the waiting row (and the optimistic message's queued marker)
    // as soon as the user switches away and back.
    const items = run ? allQueuedItems(id, run) : queuedItems(id)
    const queuedState = { queuedCount: items.length, queuedItems: items }
    // 「在别处运行」只认 turn lease（另一个进程：终端里的 TUI / mica exec / 另一个运行时
    // 实例）。**不能**把本进程里另一个节点正在跑同一会话也算进来——那是工作区里同一条会话
    // 挂了两个页签（`dedupeSessionNodes` 正在收敛的瞬态），报「另一个进程」会让用户对着一个
    // 马上就消失的死页签，以为是别处占了。另一个窗口里的发送走同一个 node，天然是协同的。
    const remoteRunning =
      !cloudMode() &&
      !run?.running &&
      isValidSessionId(leaseSessionId) &&
      !isChatSessionRunning(leaseSessionId) &&
      hasLiveTurnLease(leaseSessionId, liveRunForSession(leaseSessionId)?.child?.pid)
    if (remoteRunning) {
      // A newer writer supersedes this node's last turn. Replaying its old prompt/events
      // on this or the final restore could trim the other process's reply out of history.
      if (completedRuns.get(id)?.sessionId === leaseSessionId) completedRuns.delete(id)
      if (run?.exitSent && run.events.length && runSessionId(run) === leaseSessionId) {
        run.events = []
      }
      return {
        running: false,
        remoteRunning: true,
        sessionId: leaseSessionId,
        events: [],
        snapshots: [],
        ask: null,
        queuedCount: 0,
        queuedItems: []
      }
    }
    if (!run) {
      const completed = completedRuns.get(id)
      return completed
        ? {
            running: false,
            finished: true,
            remoteRunning,
            queuedCount: 0,
            queuedItems: [],
            ...completed
          }
        : {
            running: false,
            remoteRunning,
            sessionId: cloudMode() ? leaseSessionId || null : null,
            events: [],
            snapshots: [],
            ask: null,
            ...queuedState
          }
    }
    if (!run.running) {
      return {
        running: false,
        finished: !run.exitSent,
        remoteRunning,
        ...queuedState,
        sessionId: run.sessionId,
        events: run.events.slice(),
        snapshots: runSnapshots(run),
        // 中途附着上来的页签也要看到那道还没答的选择题（与 snapshots 同理）。
        ask: run.ask ?? null,
        prompt: run.prompt,
        startedAt: run.startedAt
      }
    }
    return {
      running: true,
      remoteRunning: false,
      ...queuedState,
      sessionId: run.sessionId,
      events: run.events.slice(),
      snapshots: runSnapshots(run),
      ask: run.ask ?? null,
      prompt: run.prompt,
      startedAt: run.startedAt
    }
  }

  ipcMain.handle('chat:is-running', readChatState)

  // 跟随别的写入者时读到的那一份存档：本地 SQLite 与云端走同一个数据协议。
  const readFollowArchive = async (sessionId, from, revision) => {
    const result = await readSessionById(sessionId, revision)
    if (result.error || !result.meta) throw new Error(result.error || '暂时无法读取会话记录')
    const meta = await readChatMeta({ sessionId }, Promise.resolve(result))
    const rows = filterCurrentThinking(result.history, configuredProvider(meta.providerId))
    return { page: historyPage(rows, { from }), meta }
  }
  const readExternalTurn = createExternalTurnReader({
    isLocalRunning: (sessionId, pid) =>
      isChatSessionRunning(sessionId) || liveRunForSession(sessionId)?.child?.pid === pid,
    readArchive: readFollowArchive
  })
  const readCloudExternalTurn = createCloudTurnReader({
    readLive: readCloudLiveTurn,
    invalidate: readSessionById.invalidate,
    readMeta: (sessionId) => cloudSessionClient().meta(sessionId),
    readArchive: readFollowArchive
  })
  ipcMain.handle('chat:follow', (_event, payload) =>
    cloudMode() ? readCloudExternalTurn(payload) : readExternalTurn(payload)
  )

  // Uses the same HTTP invoke access policy as the other readers.
  ipcMain.handle('chat:restore', async (event, { id, sessionId, from, preview, following, limit, cachedOnly } = {}) => {
    if (preview === true) {
      // No cursor hashing, configuration reads, lease checks, or live replay on this path.
      return { preview: await readSessionById.preview(sessionId, { cachedOnly }) }
    }
    const errors = {}
    const read = async (field, load) => {
      try {
        return await load()
      } catch (error) {
        errors[field] = error instanceof Error ? error.message : String(error)
        return null
      }
    }

    // Both projections use one version of the cached session read. A failed
    // projection must not hide the other fields (initial restore is best effort).
    // 身份从观察者切回空闲时，最后一帧可能比三秒缓存里的那份多了一段回复。
    if (following && sessionId && cloudMode()) readSessionById.invalidate(sessionId)
    const snapshot = sessionId ? Promise.resolve().then(() => readSessionById(sessionId)) : null
    const [page, meta] = await Promise.all([
      sessionId ? read('page', () => readChatHistoryPage({ id, sessionId, from, limit }, snapshot)) : null,
      read('meta', () => readChatMeta({ sessionId }, snapshot))
    ])
    // 这条会话正被本机另一条进程（subagent 的子宿主 / 终端的 app-server）跑着时，
    // 先把它接过来：状态与事件都按一条普通 run 返回，页面拿到的就是与输入框发起的
    // 会话同一套运行态，而不是只读跟随。
    if (id && sessionId && !following) {
      await read('attach', () => maybeAttachLocalHost(id, event.sender, sessionId)).catch(() => null)
    }
    // Sample after both reads: a run can start or finish while history is loading.
    const state = await read('state', () => readChatState(event, { id, sessionId }))
    return { page, meta, state, ...(Object.keys(errors).length ? { errors } : {}) }
  })

  // 用户点了插件抛出的选择题：转成 `mica/ask/answer` 交给 host 里的 broker，
  // 由它 resolve 掉那个还在 await 的工具。答题本身不是一轮对话的开始，也不排队。
  ipcMain.handle(
    'chat:answer-ask',
    async (_event, { id, askId, optionIds, custom, cancelled } = {}) => {
      const run = runs.get(id)
      if (!run) return { ok: false, error: '这条会话没有在等回答' }
      // 关掉卡片（没选任何东西）走单独的标记：宿主据此告诉工具「用户取消了」，
      // 而不是当成「选了空」被拒。
      if (cancelled === true) {
        return unwrapHostResult(
          await hostTaskRequest(run, 'mica/ask/answer', {
            askId: typeof askId === 'string' ? askId : '',
            cancelled: true
          })
        )
      }
      return unwrapHostResult(
        await hostTaskRequest(run, 'mica/ask/answer', {
          askId: typeof askId === 'string' ? askId : '',
          optionIds: Array.isArray(optionIds)
            ? optionIds.filter((value) => typeof value === 'string')
            : [],
          ...(typeof custom === 'string' && custom.trim() ? { custom: custom.trim() } : {})
        })
      )
    }
  )

  // 用户正在提问卡片的自由输入框里编辑：只暂停 / 恢复这道题的超时，不开始新一轮。
  ipcMain.handle('chat:ask-activity', async (_event, { id, askId, active } = {}) => {
    const run = runs.get(id)
    if (!run) return { ok: false, error: '这条会话没有在等回答' }
    return unwrapHostResult(
      await hostTaskRequest(run, 'mica/ask/activity', {
        askId: typeof askId === 'string' ? askId : '',
        active: active === true
      })
    )
  })

  ipcMain.handle('chat:models', () => listModels())

  ipcMain.handle('chat:roles', () => listRoles())

  ipcMain.handle('chat:check-cwd', (_event, { cwd } = {}) => {
    return { ok: true, exists: isDirectory(cwd) }
  })

  // Mica extension: 换工作目录。和改名同一个道理——会话快照由它的所有者（常驻宿主、
  // 终端里的 TUI）按内存快照回写，而快照里的 cwd 是 `process.cwd()`：从这里直接改盘，
  // 下一轮保存会原样覆盖它，而且那一轮本身还在旧目录里跑。所以有宿主的走
  // `mica/session/cwd`（宿主自己 chdir + 落盘，下一轮立刻生效），只有没人写这个文件时
  // 才直接写盘。
  ipcMain.handle('chat:set-cwd', async (event, { id, sessionId, cwd } = {}) => {
    const dir = typeof cwd === 'string' ? cwd.trim() : ''
    if (!dir) return { ok: false, error: '请选择要切换的项目目录' }
    if (!isDirectory(dir)) return { ok: false, error: '目录不存在，请选择有效目录' }
    const target = typeof sessionId === 'string' ? sessionId.trim() : ''
    const nodeId = typeof id === 'string' ? id.trim() : ''
    if (cloudMode() && nodeId && rejectWrongChatSession(runs.get(nodeId), target))
      return { ok: false, error: '当前页签与请求的会话不匹配' }
    if (!target && !nodeId) return { ok: false, error: '会话缺失，无法切换目录' }
    if (cloudMode() && target) {
      try {
        const live = liveRunForSession(target)
        if (live) {
          live.sender = event.sender
          const previousCwd = live.cwd || dir
          // cwd 是会话元数据，不是正文。运行中的宿主只需要 chdir；云端用一次
          // PATCH 改 cwd，不能为了一个字段把整段对话重新下载、再整份传回去——
          // 长会话（几万 token）那一次搬运就是切换项目时最明显的卡顿来源。
          const moved = unwrapHostResult(
            await hostTaskRequest(live, 'mica/session/cwd', { cwd: dir, chdirOnly: true })
          )
          if (!moved?.ok) return moved
          try {
            const updated = await cloudSessionClient().update(target, { cwd: dir })
            live.cwd = updated.cwd || dir
            return { ok: true, cwd: live.cwd, persisted: true }
          } catch (error) {
            // 云端没写成：把宿主进程退回旧目录，页面按失败处理，别留下「进程在
            // 新目录、会话还记着旧目录」的分叉。
            await hostTaskRequest(live, 'mica/session/cwd', {
              cwd: previousCwd,
              chdirOnly: true
            }).catch(() => {})
            return { ok: false, error: error.message || '已有对话的执行目录不可修改；请新建会话' }
          }
        }
        const result = await cloudSessionClient().update(target, { cwd: dir })
        notifySessionListChanged()
        return { ok: true, cwd: result.cwd, persisted: true }
      } catch (error) {
        return { ok: false, error: error.message }
      }
    }
    if (target && !isValidSessionId(target)) return { ok: false, error: '会话 id 无效' }
    // 换目录会改写这份文件并把新 cwd 推回原机器，是最直接的「接管」。
    const foreign = cloudMode() ? null : rejectForeignSession(target)
    if (foreign) return foreign

    // 这条会话开在某个页签里：它的宿主同时持有快照与进程 cwd，交给它去做。
    const run = (nodeId && runs.get(nodeId)) || liveRunForSession(target)
    if (run?.child?.stdin?.writable) {
      const rejection = rejectWrongChatSession(run, target)
      if (rejection) return rejection
      run.sender = event.sender
      const result = unwrapHostResult(await hostTaskRequest(run, 'mica/session/cwd', { cwd: dir }))
      if (result?.ok) run.cwd = result.cwd || dir
      return result
    }

    // 还没落盘的草稿（新对话、没发过消息）：没有会话快照可改，下一轮 spawn 会按页面
    // 传来的 cwd 起进程。这里如实回报「不用落盘」，不是失败。
    if (!target) return { ok: true, cwd: dir, persisted: false }
    // 直接改盘时持有 turn lease，避免检查后、写入前另一进程开始新一轮。
    try {
      const result = changeLocalSession(target, (session) =>
        session.cwd === dir ? null : { ...session, cwd: dir }
      )
      if (result) notifySessionListChanged()
      return { ok: true, cwd: dir, persisted: !!result }
    } catch (error) {
      if (error?.code === 'TURN_LEASE_BUSY')
        return { ok: false, error: '该会话正在另一个终端或窗口里运行，请等这一轮结束后再切换目录' }
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })

  ipcMain.handle('chat:fork', async (_event, { sessionId, fromMessage } = {}) => {
    if (!sessionId || typeof sessionId !== 'string') throw new Error('session id is required')
    if (cloudMode()) {
      if (fromMessage !== undefined) {
        const messageId = typeof fromMessage?.messageId === 'string' ? fromMessage.messageId.trim() : ''
        const fromSeq = Number.isSafeInteger(fromMessage?.historySeq) && fromMessage.historySeq > 0
          ? fromMessage.historySeq
          : undefined
        if (!messageId && fromSeq === undefined) throw new Error('这条消息还没有同步到会话服务，请稍后再试')
        // id 与序号都带上：服务端先按 id 定位，对不上的历史行（如从本地镜像复原的行）
        // 再按序号兜底，两边都落空才如实报「找不到要分叉的这条消息」。
        const result = await cloudSessionClient().fork(sessionId, {
          ...(messageId ? { fromMessageId: messageId } : {}),
          ...(fromSeq !== undefined ? { fromSeq } : {})
        })
        notifySessionListChanged()
        if (!result?.id) throw new Error('云会话服务未返回分叉会话 ID')
        return {
          id: result.id,
          title: result.title,
          cwd: result.cwd,
          parentSessionId: result.parentSessionId ?? sessionId,
          forkedFromSessionId: result.forkedFromSessionId ?? sessionId
        }
      }
      const result = await cloudSessionClient().fork(sessionId)
      notifySessionListChanged()
      if (!result?.id) throw new Error('云会话服务未返回分叉会话 ID')
      return { id: result.id, title: result.title, cwd: result.cwd }
    }
    if (fromMessage !== undefined) return forkSessionAtMessage(sessionId, fromMessage)
    return forkSession(sessionId)
  })

  ipcMain.handle('chat:save-pasted-image', () => savePastedImage(clipboard))
}

/**
 * `mica/ask/updated` 的快照整形。选项最终会变成页面上的按钮，所以不信任宿主传来的
 * 形状：没有 id / title / 选项的当作「没有这道题」，让卡片直接消失而不是渲染半张。
 */
function normalizeAsk(raw) {
  if (!raw || typeof raw !== 'object') return null
  const id = typeof raw.id === 'string' ? raw.id : ''
  const title = typeof raw.title === 'string' ? raw.title : ''
  const options = Array.isArray(raw.options)
    ? raw.options
        .filter(
          (option) => option && typeof option.id === 'string' && typeof option.label === 'string'
        )
        .map((option) => ({
          id: option.id,
          label: option.label,
          ...(typeof option.description === 'string' ? { description: option.description } : {})
        }))
    : []
  if (!id || !title || !options.length) return null
  // 倒计时那四个字段由 broker 维护（自由输入框里打字时暂停、停手后继续），这里只做形状兜底：
  // 数字不合法就整组不带，卡片宁可不画倒计时，也不要画一个假的。
  const remaining = Number(raw.timeoutRemainingMs ?? raw.timeoutMs)
  const asked = Number(raw.timeoutMs)
  const timeout =
    Number.isFinite(remaining) && remaining > 0
      ? {
          timeoutMs: Number.isFinite(asked) && asked > 0 ? asked : remaining,
          timeoutRemainingMs: remaining,
          timeoutPaused: raw.timeoutPaused === true,
          ...(typeof raw.timeoutUpdatedAt === 'string' ? { timeoutUpdatedAt: raw.timeoutUpdatedAt } : {}),
          ...(typeof raw.askedAt === 'string' ? { askedAt: raw.askedAt } : {})
        }
      : {}
  // 该画哪几个元素由宿主侧推导好，这里只做形状兜底：缺字段时按「该显示」处理，
  // 免得旧宿主/新页面组合下整张卡片变空白。
  const rawDisplay = raw.display && typeof raw.display === 'object' ? raw.display : {}
  const display = {
    icon: rawDisplay.icon !== false,
    meta: rawDisplay.meta !== false,
    detail: rawDisplay.detail !== false,
    options: rawDisplay.options !== false,
    // 自由输入框恒开：选项是模型想出来的，它想不全的时候用户必须有地方说自己的答案。
    input: true,
    confirm: rawDisplay.confirm === true,
    hint: rawDisplay.hint !== false,
    dismiss: rawDisplay.dismiss !== false
  }
  return {
    id,
    pluginId: typeof raw.pluginId === 'string' ? raw.pluginId : '',
    title,
    ...(typeof raw.detail === 'string' ? { detail: raw.detail } : {}),
    options,
    multiple: raw.multiple === true,
    presentation: 'dock',
    display,
    passive: raw.passive === true,
    ...timeout
  }
}

export function disposeAllChatRuns() {
  for (const run of residentRuns) terminateHostRun(run)
  residentRuns.clear()
  for (const run of runs.values()) {
    if (run.external) {
      try {
        run.child?.close?.()
      } catch {
        // ignore
      }
    }
  }
  runs.clear()
  for (const [commitId, run] of [...commitRuns.entries()]) {
    try {
      run.child.kill('SIGTERM')
    } catch {
      // ignore
    }
    commitRuns.delete(commitId)
  }
  queuedRuns.clearAll()
  completedRuns.clear()
  panelViewCache.clear()
  hostSpawnFailures.clear()
}
