/**
 * 页面的 `window.mica` 实现：调用走 `POST /api/invoke`，推送走 `GET /api/events` 的
 * SSE。运行时可被浏览器直接访问（局域网 http 部署），Electron 容器装载的也是同一个
 * 地址，因此两种运行方式共用这一条通道，业务组件不需要感知运行环境。
 *
 * 少数调用按「页面所在的机器 ≠ 运行时所在的机器」降级：
 * - 剪贴板 / 打开外链由浏览器自己做（运行时拿不到用户的剪贴板，也打不开用户的浏览器）
 * - 窗口聚焦/可见状态由 `document.visibilityState` + focus/blur 推导
 * - 系统文件夹选择器只有运行时能开：纯浏览器宿主会回 error，由 CwdPicker 在面板里提示
 */

import { SESSION_CONTEXT_UPDATED_EVENT } from '@packages/mica-config-ui/web/contextView.js'
import { isSharePath } from '@packages/mica-web-shared'
import { uploadAttachment } from './attachment-upload'
import { readWithDeadline } from './read-deadline.js'
import { remoteMachineId, runtimeUrl } from './runtime-url.js'
import { createUiStateUpload } from './ui-state-upload.js'
import { resolveWorkspaceSnapshot, restoreSessionIndex } from './workspace-cache.js'

const EVENT_CHANNELS = [
  'terminal:data',
  'terminal:exit',
  'chat:event',
  'chat:exit',
  'chat:queue-state',
  'chat:queue-error',
  'chat:ask',
  'chat:run-started',
  'chat:commit-exit',
  'notify:changed',
  'ui-state:changed',
  'stats:changed',
  'session-projects:changed',
  'git:changed',
  'git:pins-changed',
  'browser:changed',
  'terminal:changed',
  'browser:activity',
  'terminal:activity',
  'annotations:changed',
  'app:window-state'
]

/** 请求被服务端拒掉（Host/Origin 校验不过）。main.jsx 据此渲染可读的提示页。 */
export class AccessDeniedError extends Error {
  constructor(message, { status = 0 } = {}) {
    super(message)
    this.name = 'AccessDeniedError'
    this.status = status
  }
}

const listeners = new Map()

function subscribe(channel, callback) {
  if (typeof callback !== 'function') return () => {}
  let set = listeners.get(channel)
  if (!set) {
    set = new Set()
    listeners.set(channel, set)
  }
  set.add(callback)
  return () => set.delete(callback)
}

function notifyContextUpdated(sessionId) {
  if (sessionId)
    window.dispatchEvent(new CustomEvent(SESSION_CONTEXT_UPDATED_EVENT, { detail: { sessionId } }))
}

function emit(channel, payload) {
  if (channel === 'chat:event' && payload?.event?.type === 'session_context_updated') {
    notifyContextUpdated(payload.event.sessionID)
  }
  const set = listeners.get(channel)
  if (!set) return
  for (const callback of [...set]) {
    try {
      callback(payload)
    } catch (error) {
      console.error(`[mica] ${channel} listener failed`, error)
    }
  }
}

async function invoke(channel, payload, signal, priority) {
  return sendInvoke(channel, JSON.stringify({ channel, payload }), { signal, priority })
}

async function sendInvoke(channel, body, { signal, priority, gzip } = {}) {
  const response = await fetch(runtimeUrl('/api/invoke'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(gzip ? { 'content-encoding': 'gzip' } : {}) },
    body,
    ...(signal ? { signal } : {}),
    ...(priority ? { priority } : {})
  })
  return readInvokeResponse(response, channel)
}

function invokeRead(channel, payload, { signal, priority } = {}) {
  return readWithDeadline((requestSignal) => invoke(channel, payload, requestSignal, priority), {
    signal
  })
}

/** Independent of /api/env so the first chat can start reading during boot. */
export function readSessionPreview(sessionId, signal, cachedOnly = false) {
  return readWithDeadline(
    (requestSignal) =>
      invoke('chat:restore', { sessionId, preview: true, cachedOnly }, requestSignal, 'high'),
    { signal, timeoutMs: 4_000 }
  ).then(
    (result) => (Array.isArray(result?.preview) ? result.preview : null),
    () => null
  )
}

function checkLoginRedirect(response) {
  if (response.redirected && response.headers?.get('content-type')?.includes('text/html')) {
    throw new AccessDeniedError('请重新打开当前页面并登录', { status: 401 })
  }
}

async function readInvokeResponse(response, channel) {
  checkLoginRedirect(response)
  if (response.status === 401) throw new AccessDeniedError('服务端拒绝了这次请求', { status: 401 })
  if (response.status === 403)
    throw new AccessDeniedError('跨源请求被拒绝（请用运行时打印的地址打开页面）', { status: 403 })
  if (!response.ok)
    throw Object.assign(new Error(`请求失败 (HTTP ${response.status})`), {
      status: response.status
    })
  const body = await response.json()
  if (!body || body.ok !== true) {
    const message = body?.error || `调用 ${channel} 失败`
    throw new Error(message)
  }
  return body.result
}

function takeEarlyRequest(key) {
  const boot = (window.__micaRuntimeBootV5 ??= {})
  const pending = boot[key]
  delete boot[key]
  return pending
}

async function readBootRequest(key, load, decode) {
  const early = takeEarlyRequest(key)
  const fresh = (signal) => load(signal).then(decode)
  const first = async (signal) => {
    if (!early) return fresh(signal)
    const abort = () => early.abort(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    try {
      const result = await early.pending
      if (result.failed) throw result.error
      return await decode(result.response)
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }
  try {
    return await readWithDeadline(first)
  } catch (error) {
    // Both bootstrap reads are idempotent. A new connection can recover a stalled tunnel read.
    if (
      error?.name !== 'TimeoutError' &&
      !(error instanceof TypeError) &&
      ![502, 503, 504].includes(error?.status)
    )
      throw error
    return readWithDeadline(fresh)
  }
}

const webUiState = {
  get: () => invokeRead('ui-state:get'),
  patch: (patch) => invoke('ui-state:patch', patch),
  onChanged: (callback) => subscribe('ui-state:changed', callback)
}

/** 首次复用启动请求，后续从同一运行时校验最后完整应用的版本。 */
export function startupUiStateApi() {
  if (window.mica) return window.mica.uiState
  // 中继窗口的页面与运行时分属两台机器，跨机器调用保持普通键值表契约。
  const versioned = !remoteMachineId(window.location.search)
  let workspaceCache
  const getSnapshot = async (since) => {
    const result = await readBootRequest(
      'uiState',
      (signal) =>
        fetch(runtimeUrl('/api/invoke'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            channel: 'ui-state:get',
            payload: versioned ? { versioned, since, workspaceCache } : undefined
          }),
          signal
        }),
      (response) => readInvokeResponse(response, 'ui-state:get')
    )
    if (!versioned) return { keys: result }
    if (typeof result?.version !== 'string' || !result.version) throw new Error('界面状态缺少版本')
    return resolveWorkspaceSnapshot(
      window,
      result,
      () => {
        workspaceCache = undefined
        return invokeRead('ui-state:get', { versioned: true }, { priority: 'high' })
      },
      (id) => {
        workspaceCache = id
      }
    )
  }
  return { ...webUiState, getSnapshot, get: async () => (await getSnapshot()).keys }
}

/** `navigator.clipboard` 只在 https / localhost 下可用，局域网 http 访问时回退到 execCommand */
export async function copyText(text) {
  const value = String(text ?? '')
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value)
      return true
    }
  } catch {
    // 落到 execCommand 兜底
  }
  try {
    const area = document.createElement('textarea')
    area.value = value
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(area)
    return ok
  } catch {
    return false
  }
}

// EventSource 的三个状态值：规范固定，这里不用 `EventSource.OPEN` 之类的静态成员，
// 好让纯判断函数在没有浏览器的测试环境里也能直接调用。
const SOURCE_CONNECTING = 0
const SOURCE_OPEN = 1
const SOURCE_CLOSED = 2
/** 可见页面上多久检查一次连接是否已经不可能自己恢复。 */
const CONNECTION_WATCHDOG_MS = 10_000
/** 停在 CONNECTING 超过这么久就当它已经死了（服务端心跳 15 秒一帧）。 */
const CONNECTION_STALL_MS = 30_000

/**
 * 页面可见时，这条 SSE 连接是不是已经不可能自己恢复。
 *
 * 只认两件事：浏览器明确放弃了（`CLOSED`），或者长期停在 `CONNECTING`。
 * 后者是手机上的常态：页面在后台被掐断连接后，浏览器既不把状态推进到
 * `CLOSED`（自有重连因此永不触发），也不会再 `open`，只靠 `onopen` / 可见性
 * 事件都救不回来，必须由调用方主动重建。
 */
export function needsReconnect({
  readyState,
  connectingSince = 0,
  now = Date.now(),
  stallMs = CONNECTION_STALL_MS,
  hidden = false
} = {}) {
  if (hidden) return false
  if (readyState === SOURCE_CLOSED) return true
  if (readyState !== SOURCE_CONNECTING) return false
  return Number.isFinite(connectingSince) && connectingSince > 0 && now - connectingSince >= stallMs
}

function connectEvents() {
  let source = null
  let reconnectTimer = null
  let connectingSince = 0
  let watchdogTimer = null
  let wasHidden = document.hidden
  let resyncDeferred = false

  const resync = () => {
    if (document.hidden) {
      resyncDeferred = true
      return
    }
    resyncDeferred = false
    window.dispatchEvent(new CustomEvent('mica:transport-resync'))
  }

  function open() {
    reconnectTimer = null
    connectingSince = Date.now()
    const current = new EventSource(runtimeUrl('/api/events'))
    source = current
    current.onopen = () => {
      if (source !== current) return
      connectingSince = 0
      // 初次建立连接也可能晚于页面快照，必须补齐订阅前的变化。
      resync()
    }
    current.onmessage = (event) => {
      if (source !== current) return
      try {
        const frame = JSON.parse(event.data)
        if (frame?.channel === 'transport:resync') resync()
        else if (frame?.channel) emit(frame.channel, frame.payload)
      } catch {
        // 心跳等非 JSON 帧忽略
      }
    }
    current.onerror = () => {
      // EventSource 自带重连，但连接彻底关闭（服务端重启）时需要重建
      if (source === current && current.readyState === SOURCE_CLOSED) scheduleReconnect(1500)
    }
  }

  /** 丢掉这条连接再建一条。重复调用只会多一次握手，不会留下两条并存的订阅。 */
  function rebuild() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    const previous = source
    source = null
    try {
      previous?.close()
    } catch {
      // 已经断开
    }
    open()
  }

  function scheduleReconnect(delay) {
    if (reconnectTimer) return
    reconnectTimer = setTimeout(rebuild, delay)
  }

  /**
   * 回到前台的统一入口：先补一次同步，再确认连接还活着。
   * 只补同步不够——连接可能停在 `CONNECTING` 半死状态，那时补同步能追上内容，
   * 之后的推送却再也不会到达。
   */
  function resume() {
    resync()
    if (source && source.readyState !== SOURCE_OPEN) rebuild()
  }

  document.addEventListener('visibilitychange', () => {
    const hidden = document.hidden
    if (!hidden && (wasHidden || resyncDeferred)) resume()
    wasHidden = hidden
  })

  // bfcache 恢复只保证 `pageshow(persisted)`，不保证重新发一次 visibilitychange。
  window.addEventListener('pageshow', (event) => {
    if (event?.persisted) resume()
  })
  window.addEventListener('online', () => resume())

  open()

  // 页面一直可见、连接却已经断在中间时（隧道中途断流、服务端进程换了），
  // 上面三个事件都不会再来，只有看门狗能发现。
  watchdogTimer = setInterval(() => {
    if (!source) return
    const stalled = needsReconnect({
      readyState: source.readyState,
      connectingSince,
      hidden: document.hidden
    })
    if (!stalled) return
    rebuild()
  }, CONNECTION_WATCHDOG_MS)
  watchdogTimer.unref?.()
}

function createWebApi(env) {
  const listSessions = (options) => invokeRead('stats:list-sessions', options, { priority: 'low' })
  const appState = { focused: typeof document === 'undefined' || !document.hidden, visible: true }

  const publishWindowState = () => {
    appState.visible = typeof document === 'undefined' || !document.hidden
    emit('app:window-state', { focused: appState.focused, visible: appState.visible })
  }

  if (typeof window !== 'undefined') {
    document.addEventListener('visibilitychange', publishWindowState)
    window.addEventListener('focus', () => {
      appState.focused = true
      publishWindowState()
    })
    window.addEventListener('blur', () => {
      appState.focused = false
      publishWindowState()
    })
  }

  connectEvents()

  return {
    isWeb: true,
    // 页面是在 `/share` 下打开的：不画左侧会话列表，根路径是分享链接列表（见 main.jsx
    // 与 App.jsx 的 shareView 分支）。这只是呈现，不是权限。判断只有一份——路径约定在
    // @packages/mica-web-shared 的 app-paths 里，与运行时路由同源。
    shareView: isSharePath(window.location.pathname),
    sharePath: env.sharePath,
    shareEnabled: env.shareEnabled !== false,
    cloudSessions: env.cloudSessions === true,
    platform: env.platform,
    homeDir: env.homeDir,
    windowsBuildNumber: env.windowsBuildNumber,

    terminal: {
      create: (payload) => invoke('terminal:create', payload),
      snapshot: (id) => invoke('terminal:snapshot', { id }),
      write: (id, data) => invoke('terminal:write', { id, data }),
      resize: (id, cols, rows) => invoke('terminal:resize', { id, cols, rows }),
      clear: (id) => invoke('terminal:clear', { id }),
      getCwd: (id) => invoke('terminal:get-cwd', { id }),
      // 前台正在跑什么：关窗前确认「还有程序在跑」用它，返回 { id, running, command }
      foreground: (id) => invoke('terminal:foreground', { id }),
      resolveFileLinks: (id, paths) => invoke('terminal:resolve-file-links', { id, paths }),
      // 浏览器自己打开链接；服务端只负责把文件交给它所在机器上的 VS Code
      openExternal: async (url) => {
        // 与面板动作、表格 `link` 的白名单一致：`mailto:` 也要能交给系统（邮件客户端）。
        if (typeof url !== 'string' || !/^(https?:|mailto:)/i.test(url))
          throw new Error('Invalid URL')
        window.open(url, '_blank', 'noopener,noreferrer')
        return true
      },
      openFile: async (id, path, line, column) => {
        // 终端里的文件链接在网页端直接开在右侧编辑器里（Electron 走本机 VS Code）
        window.dispatchEvent(
          new CustomEvent('mica:open-file', { detail: { path, line, column, terminalId: id } })
        )
        return true
      },
      dispose: (id) => invoke('terminal:dispose', { id }),
      disposeAll: () => invoke('terminal:dispose-all'),
      onData: (callback) => subscribe('terminal:data', callback),
      onExit: (callback) => subscribe('terminal:exit', callback)
    },

    chat: {
      start: (payload) => invoke('chat:start', payload),
      // 预热常驻宿主：插件只活在会话宿主里，而宿主是按需 spawn 的。
      // App 启动后调一次，宿主侧保证「至少有一个」，已有就跳过，不会每页签养一个进程。
      warm: (payload) => invoke('chat:warm', payload),
      abort: (id) => invoke('chat:abort', { id }),
      recallQueued: (id, clientMessageId) => invoke('chat:recall-queued', { id, clientMessageId }),
      // 冻结排队消息（撤回往返窗口内不让迭代边界注入），`held: false` 释放
      holdQueued: (id, clientMessageId, held = true) =>
        invoke('chat:hold-queued', { id, clientMessageId, held }),
      // 改写一条已发送的用户消息并重跑（Codex 协议扩展 mica/turn/editMessage）
      editMessage: (payload) => invoke('chat:edit-message', payload),
      // 用户正在输入框里敲字（扩展 mica/input/activity）：让插件知道「这个人回来了」，
      // 会话空闲够久时它可以先把历史压小。渲染层已节流，收不到回包也不影响界面。
      inputActivity: (id) => invoke('chat:input-activity', { id }),
      // 焦点回到输入框（扩展 mica/input/focus）：比「敲了第一个字」早一步，插件可以在
      // 用户还没开始打字时先把历史压小。只在没在跑的时候发。
      inputFocus: (id) => invoke('chat:input-focus', { id }),
      // 终止一个后台 shell 任务 / 读取它的输出（Codex 协议扩展 mica/backgroundTasks/*）
      killBackgroundTask: (id, taskId, forceAfterMs) =>
        invoke('chat:kill-background-task', { id, taskId, forceAfterMs }),
      backgroundTaskOutput: (id, taskId, tailBytes) =>
        invoke('chat:background-task-output', { id, taskId, tailBytes }),
      // 读取 / 停止一个 subagent 任务（Codex 协议扩展 mica/subagentTasks/*）
      subagentDetail: (id, taskId) => invoke('chat:subagent-detail', { id, taskId }),
      killSubagent: (id, taskId) => invoke('chat:kill-subagent', { id, taskId }),
      restartSubagent: (id, taskId) => invoke('chat:restart-subagent', { id, taskId }),
      history: (sessionId) => invokeRead('chat:history', { sessionId }),
      historyPage: (sessionId, options = {}, request) =>
        invokeRead('chat:history-page', { sessionId, ...options }, request),
      restore: ({ id, sessionId, from, following, limit }, request) =>
        invokeRead('chat:restore', { id, sessionId, from, following, limit }, {
          ...request,
          priority: 'high'
        }),
      preview: readSessionPreview,
      cachedPreview: env.cloudSessions && !remoteMachineId(window.location.search)
        ? (sessionId, signal) => readSessionPreview(sessionId, signal, true)
        : undefined,
      inputHistory: {
        read: () => invokeRead('chat:input-history:read'),
        append: (text) => invoke('chat:input-history:append', { text })
      },
      meta: (sessionId, cwd, request) => invokeRead('chat:meta', { sessionId, cwd }, request),
      models: () => invokeRead('chat:models'),
      roles: () => invokeRead('chat:roles'),
      // 工具行 emoji：跑 agent 的宿主把注册表投影成 `$MICA_HOME/tool-icons.json`，
      // 页面按名字查（插件工具也在里面）。页面里没有第二张静态表。
      toolIcons: () => invokeRead('chat:tool-icons'),
      // 会话级能力（skills / tools / MCP servers）：读取目录与开关、提交选择。
      // 选择落在会话快照里，同一会话的其他窗口通过 onCapabilitiesUpdated 同步。
      capabilities: (id, { sessionId, cwd, role } = {}) =>
        invoke('chat:capabilities', {
          id,
          sessionId: sessionId || null,
          cwd: cwd || null,
          role: role || null
        }),
      pluginSettings: (id, { sessionId, cwd } = {}) =>
        invoke('chat:plugin-settings', { id, sessionId: sessionId || null, cwd: cwd || null }),
      // 对话右侧的插件面板（清单 `desktop.panel`）：视图与动作都由插件给，宿主只转发。
      // 走 chat 是因为插件活在会话的常驻 host 里——面板要有状态，就得在同一个进程。
      pluginPanels: {
        // `hidden` 只是给日志用的（调用方按自己那块 ChatView 是否可见传）：它让 Performance
        // 页能看出「这条会话是隐藏的却还在轮询」，可见性门控有没有生效靠这一条验证。
        view: (id, { pluginId, sessionId, cwd, role, hidden } = {}) =>
          invoke('chat:plugin-panel-view', {
            id,
            pluginId,
            sessionId: sessionId || null,
            cwd: cwd || null,
            role: role || null,
            ...(hidden ? { hidden: true } : {})
          }),
        action: (id, { pluginId, action, key, values, text, sessionId, cwd, role } = {}) =>
          invoke('chat:plugin-panel-action', {
            id,
            pluginId,
            action,
            ...(key ? { key } : {}),
            ...(values ? { values } : {}),
            // 就地编辑器提交的整篇正文：单独一个字段，不混进 `values`（那是「一行状态」）。
            ...(typeof text === 'string' ? { text } : {}),
            sessionId: sessionId || null,
            cwd: cwd || null,
            role: role || null
          })
      },
      // 会话右键菜单里的插件动作（清单 `desktop.sessionMenu`）：结果里的 `copyText`
      // 由页面写进剪贴板，插件进程不碰剪贴板。
      // `id` 是这条会话已经打开的页签（有就复用它的常驻 host）；不传时由运行时自己找
      // 一条在服务这个会话的 host，找不到再按需起一个。
      sessionMenuRun: ({ id, pluginId, action, sessionId, cwd } = {}) =>
        invoke('chat:session-menu-run', {
          id: id || null,
          pluginId,
          action,
          sessionId: sessionId || null,
          cwd: cwd || null
        }),
      setPluginSettings: (id, { sessionId, cwd, pluginId, values } = {}) =>
        invoke('chat:set-plugin-settings', {
          id,
          sessionId: sessionId || null,
          cwd: cwd || null,
          pluginId,
          values
        }),
      setCapabilities: (id, selection, { sessionId, cwd, role } = {}) =>
        invoke('chat:set-capabilities', {
          id,
          selection,
          sessionId: sessionId || null,
          cwd: cwd || null,
          role: role || null
        }),
      onCapabilitiesUpdated: (callback) => subscribe('chat:capabilities-updated', callback),
      // 插件的会话级状态（存在会话快照里，压缩不动它）。内核不解析值，插件自己定义形状。
      sessionState: (id, pluginId, { sessionId, cwd } = {}) =>
        invoke('chat:session-state', {
          id,
          pluginId,
          sessionId: sessionId || null,
          cwd: cwd || null
        }),
      setSessionState: (id, pluginId, value, { sessionId, cwd } = {}) =>
        invoke('chat:set-session-state', {
          id,
          pluginId,
          value,
          sessionId: sessionId || null,
          cwd: cwd || null
        }),
      onSessionStateUpdated: (callback) => subscribe('chat:session-state-updated', callback),
      // 插件（工具）抛出的选择题：`{ id, sessionId, ask }`，ask 为 null 表示这道题已经结束。
      // 答案不会开启新的一轮——它只是 resolve 掉工具那边还在等的那个 promise。
      onAsk: (callback) => subscribe('chat:ask', callback),
      answerAsk: (id, { askId, optionIds, custom, cancelled } = {}) =>
        invoke('chat:answer-ask', {
          id,
          askId,
          optionIds: Array.isArray(optionIds) ? optionIds : [],
          ...(custom ? { custom } : {}),
          ...(cancelled === true ? { cancelled: true } : {})
        }),
      askActivity: (id, { askId, active } = {}) =>
        invoke('chat:ask-activity', {
          id,
          askId,
          active: active === true
        }),
      checkCwd: (cwd) => invoke('chat:check-cwd', { cwd }),
      // 换工作目录：有宿主的会话由宿主 chdir + 落盘（下一轮就生效），没宿主的
      // 直接改会话快照。结果必须看——失败时界面不能先装作切过去了。
      setCwd: (payload) => invoke('chat:set-cwd', payload),
      fork: (sessionId, options = {}) =>
        invoke('chat:fork', { sessionId, ...(options?.fromMessage ? { fromMessage: options.fromMessage } : {}) }),
      // 浏览器里图片来自粘贴事件（服务端读不到用户的剪贴板），bytes 由页面自己读
      savePastedImage: async ({ file, onProgress, signal } = {}) => {
        if (!file) return { ok: false, error: '缺少图片数据' }
        return uploadAttachment(file, { kind: 'image', onProgress, signal })
      },
      // 附件与图片走两条路：图片要落成 `[Image](...)` 引用，其它文件插的是路径。
      saveAttachment: ({ file, onProgress, signal } = {}) =>
        uploadAttachment(file, { onProgress, signal }),
      dispose: (id) => invoke('chat:dispose', { id }),
      isRunning: (id, sessionId, request) =>
        invokeRead('chat:is-running', { id, sessionId }, request),
      follow: (payload, request) => invokeRead('chat:follow', payload, request),
      onEvent: (callback) => subscribe('chat:event', callback),
      onExit: (callback) => subscribe('chat:exit', callback),
      onQueueState: (callback) => subscribe('chat:queue-state', callback),
      onQueueError: (callback) => subscribe('chat:queue-error', callback),
      // host 主动发起的一轮（插件提交、排队重放等）的起始信息：渲染层据此补上用户气泡
      onRunStarted: (callback) => subscribe('chat:run-started', callback),
      commit: (payload) => invoke('chat:commit', payload),
      onCommitExit: (callback) => subscribe('chat:commit-exit', callback),
      // Rename goes through the chat host so a running turn's own save keeps the
      // title (it persists the host's in-memory title, not the file we read).
      renameSession: (sessionId, title) => invoke('chat:rename-session', { sessionId, title }),
      // 还没有会话的草稿（新对话）改名：宿主会把这条会话连同名字立刻建出来，返回
      // sessionId 让页面绑定。见 host/chat.js 的 chat:rename-session。
      renameDraft: (id, cwd, title) => invoke('chat:rename-session', { id, cwd, title })
    },

    // 界面状态的唯一事实来源在运行时（草稿 / 面板布局），页面返回的就是
    // 所有窗口共享的那一份；`ui-state:changed` 会把变更推给每一个已连接页面。
    uiState: env.uiPatchGzip && !remoteMachineId(window.location.search)
      ? {
          ...webUiState,
          patch: createUiStateUpload((body, gzip) => sendInvoke('ui-state:patch', body, { gzip }))
        }
      : webUiState,

    notify: {
      list: () => invokeRead('notify:list'),
      markRead: (id) => invoke('notify:mark-read', { id }),
      onChanged: (callback) => subscribe('notify:changed', callback)
    },

    app: {
      getWindowState: async () => ({ ...appState }),
      onWindowState: (callback) => subscribe('app:window-state', callback)
    },

    // 插件的前端模块（`plugins/<id>/desktop.jsx`）能用到的宿主能力，见 renderer 的
    // plugin-host.js。宿主不认识任何具体插件：探活一个地址（页面跨源 fetch 读不到结果）、
    // 读写插件自己的数据文件（页面没有文件系统）、执行一个清单里声明过的动作（页面跑不了
    // 插件自己的代码）。
    pluginHost: {
      experience: (pluginId, event, fields) =>
        invoke('plugin-host:experience', { pluginId, event, fields }),
      launcherRequest: (pluginId, action, input) =>
        invoke('plugin-host:launcher-request', { pluginId, action, input }),
      launcherControl: (pluginId, action, path, url) =>
        invoke('plugin-host:launcher-control', { pluginId, action, path, url }),
      probe: (address) => invoke('plugin-host:probe', { address }),
      readData: (pluginId, options) => invoke('plugin-host:read-data', { pluginId, ...options }),
      dataVersion: (pluginId, options) =>
        invoke('plugin-host:data-version', { pluginId, ...options }),
      writeData: (pluginId, value, options) =>
        invoke('plugin-host:write-data', { pluginId, value, ...options }),
      runAction: (pluginId, action) => invoke('plugin-host:run-action', { pluginId, action }),
      // 插件给自己在会话行上画的标记（`session-annotations.json` 的 options）：标签的颜色
      // 与名字由用户在页面里定义，页面没有文件系统，所以整份读写都交给运行时。
      readAnnotations: (pluginId) => invoke('plugin-host:read-annotations', { pluginId }),
      writeAnnotations: (pluginId, options) =>
        invoke('plugin-host:write-annotations', { pluginId, options }),
      // 运行时的远程访问策略（要不要口令、口令是什么、别人从哪个地址进来）
      access: () => invoke('plugin-host:access-get'),
      setAccess: (patch) => invoke('plugin-host:access-set', patch ?? {})
    },

    // 粘贴文件时把系统剪贴板里的路径交回页面：页面只有文件名（Chromium 不暴露路径），
    // 路径由运行时读同一台机器的剪贴板（见 host/clipboard-files.js）
    clipboard: {
      filePaths: (names) => invoke('clipboard:file-paths', { names })
    },

    files: {
      list: (path) => invoke('files:list', { path }),
      read: (path) => invoke('files:read', { path }),
      // 路径点击要先知道目标是文件还是目录（页面侧没有文件系统）
      stat: (path) => invoke('files:stat', { path }),
      // 系统原生的目录面板（macOS 的 sheet 由主进程开）。纯浏览器里没有，
      // 回 `{ canceled: true, error }`，CwdPicker 在面板里提示不可用。
      pickDirectory: (options = {}) => invoke('files:pick-directory', options),
      write: (path, content, expectedVersion) =>
        invoke('files:write', { path, content, expectedVersion }),
      // `@` 补全候选：与 CLI 的 file-mention 插件共用 mica-file-mentions
      mention: (root, query) => invoke('files:mention', { root, query }),
      // 「快速打开」（Ctrl+P）：同一份扫描，按名称找工作区文件
      find: (root, query) => invoke('files:find', { root, query }),
      // options：{ matchCase, wholeWord, regex, include, exclude }，对应搜索面板上的开关
      search: (root, query, options = {}) => invoke('files:search', { root, query, ...options }),
      // 面板关掉 / 查询清空时让 host 停掉那次全量扫描：结果已经没人要了
      cancelSearch: (root, requestId) => invoke('files:search-cancel', { root, requestId }),
      create: (directory, name, type) => invoke('files:create', { directory, name, type }),
      rename: (path, name) => invoke('files:rename', { path, name }),
      move: (path, directory) => invoke('files:move', { path, directory }),
      duplicate: (path) => invoke('files:duplicate', { path }),
      delete: (path) => invoke('files:delete', { path }),
      // 复制到剪贴板必须发生在用户机器上，服务端只能返回目标文本
      copyPath: async (path) => {
        await copyText(path)
        return true
      },
      copyRelativePath: async (root, path) => {
        const relative = await invoke('files:copy-relative-path', { root, path })
        await copyText(relative)
        return relative
      },
      reveal: (path) => invoke('files:reveal', { path }),
      // 聊天里点路径的默认动作：目录用 Finder 打开，文件在文件管理器里定位
      openPath: (path) => invoke('files:open-path', { path }),
      orderGet: () => invoke('files:order-get'),
      orderSet: (directory, names) => invoke('files:order-set', { directory, names })
    },

    // 侧栏 Recent 里的文本文件：磁盘上是 `$MICA_HOME/documents/<名字>.md` 的真实文件，
    // 读写走上面的 `files.*`，这里只负责列表、新建、改名、删除与排序。
    documents: {
      list: () => invoke('documents:list'),
      create: (name) => invoke('documents:create', { name }),
      rename: (id, name) => invoke('documents:rename', { id, name }),
      delete: (id) => invoke('documents:delete', { id }),
      order: (ids) => invoke('documents:order', { ids })
    },

    skills: {
      // 输入框 `/` 的 skill 候选：按会话所在目录现扫（项目级 + 用户级）
      list: (cwd, role) => invoke('skills:list', { cwd, role })
    },

    completions: {
      // 同一个 `/` 浮层里插件清单声明的条目：只读清单，不启动插件进程
      list: (role) => invoke('completions:list', { role })
    },

    mcp: {
      // 同一个 `/` 浮层里的 MCP server 候选（只读配置文档，不发起连接）
      listCandidates: () => invoke('mcp:candidates')
    },

    git: {
      // 仓库变更订阅：页面挂载后声明关注，宿主对 `.git` 起 fs.watch，提交 / 切分支 /
      // 暂存一发生就推 `git:changed`（见 host/git-watch.js）。页面隐藏或离开时 unwatch。
      watch: (cwd) => invoke('git:watch', { cwd }),
      unwatch: (cwd) => invoke('git:unwatch', { cwd }),
      onChanged: (callback) => subscribe('git:changed', callback),
      status: (cwd) => invoke('git:status', { cwd }),
      // `refresh` 是用户主动刷新：跳过运行时那 5s 的工作区缓存，立刻重算。
      // `invalidate` 是变化推送：同样跳过旧缓存，但允许不同窗口共用在途扫描。
      summary: (cwd, options = null) =>
        invoke('git:summary', {
          cwd,
          refresh: options?.refresh === true,
          invalidate: options?.invalidate === true
        }),
      // 顶栏徽标用的变更量（文件数 + 加/删行）：与 summary 同口径但只回数字，
      // 会话视图轮询它而不必带回每个文件的明细。
      changeCounts: (cwd, options = null) =>
        invoke('git:change-counts', {
          cwd,
          refresh: options?.refresh === true,
          invalidate: options?.invalidate === true
        }),
      // 当前工作区相对比较基线的变更：GIT TREE 面板用它。不传 base 时自动挑基线
      // （origin/HEAD → master/main），`direct` 表示与基线直接比（默认取 merge-base）。
      branchSummary: (cwd, options = null) =>
        invoke('git:branch-summary', { cwd, ...(options || {}) }),
      // 分支对分支（PR 视图）：head 相对主分支的分叉点改了什么。不读工作区，也不改目录，
      // 所以评审别人的分支不会把评审人自己的未提交改动混进来。
      refSummary: (cwd, options = null) => invoke('git:ref-summary', { cwd, ...(options || {}) }),
      // snapshot + summary.compareRef pins the original commit; staged is HEAD → index,
      // worktree is index → disk. head/branch/ref modes are also supported.
      file: (cwd, filePath, base = null) => invoke('git:file', { cwd, filePath, base }),
      // 行悬停的 blame：`{ ref, index, line }` 决定读哪一份内容（提交 / 索引 / 工作区）。
      blame: (cwd, filePath, options = null) =>
        invoke('git:blame', { cwd, filePath, ...(options || {}) }),
      // 图谱页面：提交历史与单条提交的详情（含该提交改了哪些文件）。
      log: (cwd, options = null) => invoke('git:log', { cwd, ...(options || {}) }),
      commit: (cwd, hash) => invoke('git:commit', { cwd, hash }),
      refs: (cwd) => invoke('git:refs', { cwd }),
      resolveRef: (cwd, ref) => invoke('git:resolve-ref', { cwd, ref }),
      checkout: (cwd, ref) => invoke('git:checkout', { cwd, ref }),
      createBranch: (cwd, name) => invoke('git:create-branch', { cwd, name }),
      // 源代码管理面板行内悬浮出来的三个操作；discard 不可逆，调用方要先确认。
      stage: (cwd, filePath) => invoke('git:stage', { cwd, filePath }),
      unstage: (cwd, filePath) => invoke('git:unstage', { cwd, filePath }),
      discard: (cwd, filePath) => invoke('git:discard', { cwd, filePath }),
      // 文件夹级回退：目录下所有已跟踪文件回到索引里那份，未跟踪文件删掉。
      discardDir: (cwd, dirPath) => invoke('git:discard-dir', { cwd, dirPath }),
      // 收藏的 Git 比较：一份是「仓库 + 要比的一侧 + 目标分支」。它不在界面状态里，而是一份
      // 人人可读写的清单（`$MICA_HOME/git-compare-pins.json`），所以第三方脚本能直接写文件，
      // 也能调这三个动作——运行时负责校验、原子写，并把变化推给所有窗口。
      pins: () => invoke('git:compare-pins', { action: 'list' }),
      putPin: (pin) => invoke('git:compare-pins', { action: 'put', pin }),
      removePin: (pin) => invoke('git:compare-pins', { action: 'remove', pin }),
      onPinsChanged: (callback) => subscribe('git:pins-changed', callback)
    },

    stats: {
      read: () => invoke('stats:read'),
      sessionDetail: (sessionId) => invoke('stats:session-detail', { sessionId }),
      // 带上 `since` 时宿主会在列表没变的情况下只回一个标记（见 host/stats.js）：
      // 页面每 10 秒轮一次，不必每次把上千条会话重新序列化一遍。
      listSessions: (options) => {
        if (!options?.cacheIndex) return listSessions(options)
        const query = { ...options }
        delete query.cacheIndex
        if (query.since || remoteMachineId(window.location.search) || isSharePath(window.location.pathname))
          return listSessions(query)
        return restoreSessionIndex(window, query, listSessions)
      },
      runningSessions: () => invokeRead('stats:running-sessions'),
      machines: () => invokeRead('stats:machines'),
      // 会话行上的插件标记（标签色点等）：宿主不认识具体插件，只转交这份通用结构。
      listAnnotations: () => invokeRead('stats:list-annotations'),
      setAnnotation: ({ pluginId, sessionId, optionId, on }) =>
        invoke('stats:set-annotation', { pluginId, sessionId, optionId, on }),
      // 侧栏标签子菜单里新增 / 删除标签：整份替换该插件的色板（options），删掉的项宿主
      // 同时从会话归属里摘掉；写成功后广播 annotations:changed，所有窗口的侧栏跟着重画。
      replaceAnnotationOptions: ({ pluginId, options }) =>
        invoke('stats:replace-annotations', { pluginId, options }),
      // 插件在自己的页面里改了色板（新增 / 改名 / 换色 / 删标签）：只重读标记，不必
      // 跟着把整份会话列表也重序列化一遍。
      onAnnotationsChanged: (callback) => subscribe('annotations:changed', callback),
      // 会话内容搜索：只在渲染层已经拿到的元数据之外的部分（对话正文）走这一趟，
      // 时间范围把要读的会话限制在最近若干天（见 host/stats.js 的 searchSessions）。
      searchSessions: (query, sinceMs = 0) => invoke('stats:search-sessions', { query, sinceMs }),
      sessionTitle: (sessionId) => invoke('stats:session-title', { sessionId }),
      deleteSession: (sessionId) => invoke('stats:delete-session', { sessionId }),
      sidebarLayout: () => invokeRead('stats:sidebar-layout'),
      onSidebarLayoutChanged: (callback) => subscribe('session-projects:changed', callback),
      setSort: (section, ids) => invoke('stats:set-sort', { section, ids }),
      createProjectGroup: (name, parentId = null) =>
        invoke('stats:create-project-group', { name, parentId }),
      renameProjectGroup: (groupId, name) =>
        invoke('stats:rename-project-group', { groupId, name }),
      moveProjectGroup: (groupId, parentId = null, placement = null) =>
        invoke('stats:move-project-group', { groupId, parentId, placement }),
      deleteProjectGroup: (groupId) => invoke('stats:delete-project-group', { groupId }),
      // 侧栏唯一的「换位置」入口：本机置顶/取消置顶，或修改共享归属
      moveSession: (sessionId, section, groupId = null) =>
        invoke('stats:move-session', { sessionId, section, groupId }),
      // 会话树的父子关系：拖进另一个会话 = 传它的 id，拖出来 = null
      setSessionParent: (sessionId, parentId = null) =>
        invoke('stats:set-session-parent', { sessionId, parentId }),
      // 会话统计索引在后台构建（以及会话快照有变化）时通知页面重读：首次扫描要遍历
      // 全部会话快照，页面不靠轮询等它跑完。
      onChanged: (callback) => subscribe('stats:changed', callback)
    },

    configWeb: {
      // 配置页的数据面：动作名 + 参数交给运行时（见 src/host/configWeb.js），
      // 页面组件在 SettingsView 里直接渲染，不经 iframe
      invoke: (action, input, { signal } = {}) =>
        invoke('config-web:invoke', { action, input }, signal)
    },

    browserControl: {
      // 受控浏览器（Electron 主进程里的窗口）在页面上的把手：够图标渲染与开关窗口用，
      // 真正的操作面是给 agent 用的 HTTP 接口，见 src/main/browser/browser-docs.js
      list: () => invokeRead('browser-control:list'),
      create: (input = {}) => invoke('browser-control:create', input),
      show: (id, focus = true) => invoke('browser-control:show', { id, focus }),
      hide: (id) => invoke('browser-control:hide', { id }),
      close: (id) => invoke('browser-control:close', { id }),
      onChanged: (callback) => subscribe('browser:changed', callback),
      // 「这个会话刚调用了浏览器接口」：只用来让顶栏那一枚图标闪一下
      onActivity: (callback) => subscribe('browser:activity', callback)
    },

    terminalControl: {
      // 终端控制同理：主进程里是真的 PTY + 后台窗口，页面只负责开关窗口。
      // agent 的操作面是运行时上的 /remote/terminal，见 src/main/terminal/terminal-docs.js
      list: () => invokeRead('terminal-control:list'),
      show: (id, focus = true) => invoke('terminal-control:show', { id, focus }),
      hide: (id) => invoke('terminal-control:hide', { id }),
      close: (id) => invoke('terminal-control:close', { id }),
      create: (input = {}) => invoke('terminal-control:create', input),
      onChanged: (callback) => subscribe('terminal:changed', callback),
      onActivity: (callback) => subscribe('terminal:activity', callback)
    },

    access: {
      // 本机可达地址（分享链接就落在同一个 origin 的 /share 下），用来拼分享链接
      info: () => invoke('access:info')
    },

    share: {
      // 分享链接列表：运行时记着「哪些会话被分享过」，/share 那个页面展示它
      list: () => invoke('share:list'),
      add: (sessionId) => invoke('share:add', { sessionId }),
      remove: (sessionId) => invoke('share:remove', { sessionId })
    }
  }
}

/**
 * 确保 `window.mica` 可用：取回运行时环境信息（platform / homeDir）后安装。
 * 取不到（运行时没起来）时抛出，由 main.jsx 渲染可读的失败提示。
 */
export async function ensureMicaApi() {
  if (typeof window === 'undefined') return null
  if (window.mica) return window.mica

  const env = await readBootRequest(
    'env',
    (signal) => fetch(runtimeUrl('/api/env'), { cache: 'no-store', signal }),
    (response) => {
      checkLoginRedirect(response)
      if (response.status === 401)
        throw new AccessDeniedError('请重新打开当前页面并登录', { status: 401 })
      if (response.status === 403)
        throw new AccessDeniedError('跨源请求被拒绝（请用运行时打印的地址打开页面）', {
          status: 403
        })
      if (!response.ok)
        throw Object.assign(new Error(`无法连接 Mica Code 服务端 (HTTP ${response.status})`), {
          status: response.status
        })
      return response.json()
    }
  )

  window.mica = createWebApi(env)
  return window.mica
}

export { EVENT_CHANNELS }
