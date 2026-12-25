import { ArcoAction } from '@mica-config-ui/web'
import { confirmAction, alertAction } from './desktop-dialog'
import { lazyView } from './lazy-view'
import { startTransition, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  IconBlocks,
  IconBrandVscode,
  IconChevronDown,
  IconChevronLeft,
  IconFolder,
  IconGitBranch,
  IconLayoutSidebarLeftCollapse,
  IconMenu2,
  IconMessage,
  IconPlus,
  IconRocket,
  IconSettings,
  IconTerminal,
  IconTerminal2,
  IconX
} from '@tabler/icons-react'
import { BranchPicker } from './BranchPicker'
import { ChatView } from './ChatView'
import { droppedFilePaths } from './composer-drop'
import { CwdPicker as CwdModal } from './CwdPicker'
import { useHoverOpen } from './hover-open'
import {
  cachedChatNodes,
  nextChatCache,
  pruneChatCache,
  pruneCachedTranscripts,
  sessionDirection
} from './chat-cache'
import { createReadQueue } from './read-queue'
import { applySessionListUpdate, withSessionLeases } from './session-list-update'
import { setConfigWebFileOpener } from './config-web'
import { PluginEntries, PluginHeaderEntries } from './PluginEntries'
import { loadPluginPageEntry } from './plugin-entries'
import { createPageAddressPinner } from './plugin-page-address'
import { PluginPage } from './PluginPage'
import { usePluginAttention } from './plugin-attention'
import { invalidatePluginsDetails } from './plugins-details'
import { isElectronShell } from './shell-env'
import { queuePluginLaunch } from './plugin-launch'
import { notify } from './notify'
import { playNotification, unlockAudio } from './notification-sound'
import { SessionTree } from './SessionTree'
import { configTargetForSession } from './config-target'
import { SessionQuickOpen } from './SessionQuickOpen'
import { runSessionMenuPluginAction, useSessionMenuPlugins } from './session-menu-plugins'
import TerminalKeyBar from './TerminalKeyBar'
import { readAppUrl, sessionShareUrl, urlWithState } from './app-url'
import { remoteWindowInfo } from './runtime-url'
import { TextPrompt } from './text-prompt'
import { copyText } from './transport'
import { StatusBarAction } from './StatusBarAction'

// 启动必需的三块留在入口：侧栏（会话列表）、对话视图、分支选择。
// 其余视图各自带着自己的重依赖（FilesView→monaco、TerminalHost→xterm），
// 按需加载才能让首屏不必先解析它们。
const { FilesView, QuickSearch, SettingsView, TerminalHost } = {
  FilesView: lazyView(() => import('./EditorWorkspace'), 'EditorWorkspace'),
  QuickSearch: lazyView(() => import('./QuickSearch'), 'QuickSearch'),
  SettingsView: lazyView(() => import('./SettingsView'), 'SettingsView', { overlay: true }),
  TerminalHost: lazyView(() => import('./TerminalHost'), 'TerminalHost')
}
// 侧栏文本文件的编辑器：和 FilesView 一样按需加载（它要 monaco），但只占对话区那一块。
const DocumentPane = lazyView(() => import('./DocumentPane'), 'DocumentPane')
// 对话里点文件链接的预览弹窗：文本走只读 Monaco、SVG / 图片直接渲染，按需加载。
const FilePreviewModal = lazyView(() => import('./FilePreviewModal'), 'FilePreviewModal', {
  overlay: true
})
import {
  CHAT_MOBILE_QUERY,
  longPressHandlers,
  useIsMobile,
  useLatest,
  useVisualViewportHeight
} from './hooks'
import { normalizeCwd, recentCwdEntries, splitCwd, withRecentCwd } from './cwd-recents'
import { gitChangeBadge } from './git-badge'
import {
  collapseTerminalStates,
  normalizeTerminalState,
  terminalNodeId,
  unreadTerminalIds
} from './notify-state'
import {
  clearSessionNest,
  moveGroupLocally,
  renameGroupLocally,
  resolveGroupCwd,
  setAssignment,
  setPin,
  setSessionNest
} from './session-projects'
import {
  TERMINAL_PANEL_SWEEP_MS,
  activeRightTermId,
  reclaimableRightTermIds,
  resolveStoredRightTerms,
  staleRightTermIds,
  terminalCwdSwitch
} from './right-terms'
import {
  createColdStartTerminal,
  dedupeSessionNodes,
  normalizeNodes,
  openInitialSession,
  pickReusableDraft,
  removeNode,
  resolveDefaultCwd,
  uid
} from './workspace'
import {
  dismissSessionInterruptions,
  draftMarkers,
  draftTitles,
  runningTerminalSessions,
  sameSessionSnapshot
} from './session-state'
import { withStableSessionOrder } from './session-order-stability'
import { isOwnedByNode, nodeBrowsers } from './browser-control'
import { BrowserWindowsButton } from './BrowserWindowsButton'
import {
  isTerminalOwnedByNode,
  nodeTerminals,
  terminalIconBadge,
  terminalIconTitle
} from './terminal-control'
import {
  setUiState,
  setUiStateEntries,
  subscribeUiState,
  uiStateKeys,
  useUiStateValue
} from './ui-state'
import {
  EDITOR_TERMINAL_KEY,
  chatTerminalVisible,
  isTerminalToggleShortcut,
  toggleEditorTerminalOpen
} from './editor-terminal'

/**
 * 会话列表的兜底轮询间隔。一次返回的全部会话（上千条）要序列化过来，所以只在可见且
 * 聚焦时轮询；内容没变时 `applySessions` 会直接跳过，不会引起重渲染。运行态另走轻量
 * lease 索引，见 `stats:running-sessions`，不把几千条元数据当心跳包反复搬运。
 */
const SESSION_POLL_MS = 15_000
const RUNNING_SESSION_POLL_MS = 2_000
const RUNNING_SESSION_LIST_REFRESH_MS = 10_000
/** 没有会话在跑时，正在跑索引没有可显示的变化，把 2s 的轮询放慢到 8s。 */
const RUNNING_SESSION_IDLE_POLL_MS = 8_000

/**
 * 顶栏 Git 徽标的取数节奏（只有非文件视图会走到这条路上）。
 *
 * 它要跑一遍全树 `status -z` + `diff --numstat`，比 `git:status` 的一次 `rev-parse`
 * 贵一个数量级，所以不跟 Git 轮询同频：20 秒一次够用，一轮跑完的瞬间还会强制刷一次
 * （见下面的 turn 结束 effect）。文件视图里由 `git:summary` 顺带算好，不额外取。
 */
const GIT_COUNTS_TTL_MS = 20000

/**
 * 「刚刚才读过这个目录」的窗口：这段时间内同一个目录再来一次刷新就是白跑。
 *
 * 最常撞上的就是切会话——同一仓库下的几条会话来回切，目录根本没变，分支和徽标都不该
 * 变（也不该先清空再长回来）。比轮询间隔（10s）短：轮询该跑的时候不能被它吞掉。
 */
const GIT_REUSE_MS = 5000

/** 顶栏浏览器/终端图标闪一下的时长：与 assets/app.css 的 `control-icon-flash` 动画一致 */
const CONTROL_FLASH_MS = 720

function recentChatCwd() {
  const value = uiStateKeys().chatDefaultCwd
  return typeof value === 'string' ? value : ''
}

/**
 * 终端里跑的 mica 一轮结束时，运行时会按 PTY 记一条未读：terminalId 是
 * `<终端条目 id>:<pane>`。未读属于**那一条 PTY**，条目 id 只用来把状态挂到界面上
 * （终端标签、侧栏行）；归并与「该清哪些 PTY」的规则在 notify-state.js。
 *
 * @param onScreenTargets 屏幕上正开着的终端（终端面板里当前那个标签）：焦点回到窗口时
 *   连同它一起标记已读——未读只在终端里产生，看得见就不该继续挂着。
 */
function useNotifications(activeId, onSessionId, canBindSessionId, onScreenTargets = []) {
  // PTY id → 状态，这是事实来源：标记已读必须用回这个 id。
  const [terminalStates, setTerminalStates] = useState({})
  const terminalStatesRef = useRef(terminalStates)
  // 界面读的是按终端条目归并的那一份（多个 pane 取并集）。
  const states = useMemo(() => collapseTerminalStates(terminalStates), [terminalStates])
  const activeRef = useLatest(activeId)
  const sessionRef = useLatest(onSessionId)
  const canBindRef = useLatest(canBindSessionId)
  const onScreenRef = useLatest(onScreenTargets)
  const windowState = useRef({ focused: true, visible: true })
  const readTimer = useRef(null)

  const commitTerminalStates = useCallback((next) => {
    terminalStatesRef.current = next
    setTerminalStates(next)
  }, [])

  const applyTerminalState = useCallback(
    (terminalId, state) => {
      if (!terminalId) return
      const next = { ...terminalStatesRef.current }
      if (!state || (!state.unread && !state.running)) {
        if (!(terminalId in next)) return
        delete next[terminalId]
      } else next[terminalId] = normalizeTerminalState(state)
      commitTerminalStates(next)
    },
    [commitTerminalStates]
  )

  const sync = useCallback(
    (list) => {
      const next = {}
      for (const item of list || []) {
        const terminalId = typeof item?.terminalId === 'string' ? item.terminalId : ''
        if (terminalId && (item.unread || item.running))
          next[terminalId] = normalizeTerminalState(item)
      }
      commitTerminalStates(next)
    },
    [commitTerminalStates]
  )

  const readable = () =>
    windowState.current.visible &&
    windowState.current.focused &&
    document.visibilityState === 'visible'

  /**
   * 「这些终端看过了」：把目标条目名下所有还没读过的 PTY 一起标记已读。
   *
   * 目标可以是 PTY id，也可以是终端条目 id——终端里手跑的 mica 结束一轮时只知道自己那条
   * PTY，按条目拼一个 `<条目 id>:mica` 会打到不存在的终端上，未读永远是未读（dock 徽标
   * 挂着不放）。前台可见才清：后台窗口不该替用户把提醒撤掉。
   */
  const readTargets = useCallback(
    (targets, reason = 'view') => {
      if (!readable()) return
      const unreadIds = () => {
        const ids = []
        for (const target of targets || []) {
          for (const terminalId of unreadTerminalIds(terminalStatesRef.current, target)) {
            if (!ids.includes(terminalId)) ids.push(terminalId)
          }
        }
        return ids
      }
      if (unreadIds().length === 0) return
      clearTimeout(readTimer.current)
      readTimer.current = window.setTimeout(() => {
        if (!readable()) return
        const pending = unreadIds().map((terminalId) => ({
          terminalId,
          eventAt: terminalStatesRef.current[terminalId]?.lastEventAt ?? null
        }))
        if (pending.length === 0) return
        Promise.all(
          pending.map((entry) =>
            window.mica.notify.markRead(entry.terminalId).then((state) => ({
              eventAt: entry.eventAt,
              state
            }))
          )
        )
          .then((results) => {
            const next = { ...terminalStatesRef.current }
            for (const { eventAt, state } of results) {
              const terminalId = state?.terminalId
              if (!terminalId) continue
              // 这期间同一条 PTY 又来了新事件：别把新状态盖成旧的
              if ((next[terminalId]?.lastEventAt ?? null) !== eventAt) continue
              if (!state.unread && !state.running) delete next[terminalId]
              else next[terminalId] = normalizeTerminalState(state)
            }
            commitTerminalStates(next)
          })
          .catch((error) => console.error('mark read failed', reason, error))
      }, 120)
    },
    [commitTerminalStates]
  )

  /** 单个目标（终端面板的标签、编辑器终端传自己的条目或 PTY id） */
  const markRead = useCallback(
    (target = activeRef.current, reason = 'view') => {
      if (target) readTargets([target], reason)
    },
    [activeRef, readTargets]
  )

  /** 窗口重新聚焦 / 通知列表回灌：当前节点，加上屏幕上开着的那个终端 */
  const markActiveRead = useCallback(
    (reason = 'view') => readTargets([activeRef.current, ...(onScreenRef.current || [])], reason),
    [activeRef, onScreenRef, readTargets]
  )

  useEffect(() => {
    const offNotify = window.mica.notify.onChanged((payload) => {
      if (payload?.type === 'cleared' && payload.terminalId) {
        applyTerminalState(payload.terminalId, null)
      } else if (payload?.state?.terminalId) {
        const state = payload.state
        applyTerminalState(state.terminalId, state)
        if (state.sessionId) {
          // session.active 是 mica 启动时自动恢复会话，不主动给未关联的节点绑定，
          // 避免没点过的会话也显示为已打开；turn.* 事件代表用户真实对话，正常跟随。
          const nodeId = terminalNodeId(state.terminalId)
          if (state.lastType !== 'session.active' || canBindRef.current?.(nodeId))
            sessionRef.current(nodeId, state.sessionId)
        }
        if (payload.type === 'event' && state.lastType === 'turn.completed') {
          playNotification('completed').catch((error) =>
            console.warn('play notification sound failed', error)
          )
        }
        // 这条 PTY 就在屏幕上（面板开着、就是当前标签）、窗口在前台：看得见的结果不再挂未读
        if (
          payload.type === 'event' &&
          state.unread &&
          (onScreenRef.current || []).includes(terminalNodeId(state.terminalId))
        )
          markRead(terminalNodeId(state.terminalId), 'on-screen')
      } else if (Array.isArray(payload?.states)) {
        sync(payload.states)
        markActiveRead('notify-sync')
      }
    })
    const offWindow = window.mica.app.onWindowState((state) => {
      windowState.current = { focused: !!state?.focused, visible: !!state?.visible }
      markActiveRead('window-state')
    })
    window.mica.notify
      .list()
      .then(sync)
      .catch((error) => console.error('load notify states failed', error))
    window.mica.app
      .getWindowState()
      .then((state) => {
        if (state) windowState.current = state
      })
      .catch(() => {})

    const visibility = () => markActiveRead('visibility')
    const focus = () => {
      windowState.current = { ...windowState.current, focused: true }
      markActiveRead('window-focus')
    }
    const unlock = () => {
      unlockAudio()
    }
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('focus', focus)
    window.addEventListener('pointerdown', unlock, { once: true, capture: true })
    window.addEventListener('keydown', unlock, { once: true, capture: true })
    return () => {
      offNotify?.()
      offWindow?.()
      clearTimeout(readTimer.current)
      document.removeEventListener('visibilitychange', visibility)
      window.removeEventListener('focus', focus)
      window.removeEventListener('pointerdown', unlock, true)
      window.removeEventListener('keydown', unlock, true)
    }
  }, [applyTerminalState, canBindRef, markActiveRead, markRead, onScreenRef, sessionRef, sync])

  const activeState = states[activeId]
  useEffect(() => {
    if (activeState?.unread) markRead(activeId, 'activate')
  }, [activeId, activeState?.lastEventAt, activeState?.unread, markRead])
  return { states, markRead }
}

/**
 * 有道题在等用户选的时候响一声。
 *
 * 卡片只画在持有这条 run 的会话页里，而用户可能正待在别的会话、或整个窗口已经在后台：
 * 没有声音就只能靠侧栏那枚圆点，一坐半小时没人答很常见。按 `ask.id` 去重——宿主重推
 * 同一道题（换页签、重新附着）不该再响一次。
 */
function useAskChime() {
  const lastId = useRef('')
  useEffect(() => {
    return window.mica.chat?.onAsk?.((payload) => {
      const ask = payload?.ask
      if (!ask?.id) {
        lastId.current = ''
        return
      }
      if (ask.id === lastId.current) return
      lastId.current = ask.id
      playNotification('ask').catch((error) => console.warn('play ask sound failed', error))
    })
  }, [])
}

const DEFAULT_SIDEBAR_WIDTH = 260
const MIN_SIDEBAR_WIDTH = 180
const MAX_SIDEBAR_WIDTH = 640

/** useUiStateValue 的 fallback 必须是稳定的引用，避免无意义的订阅更新。 */
const EMPTY_TERMINAL_OPEN = {}
/** 最近路径为空时的稳定空表（同上）。 */
const EMPTY_RECENT_CWDS = []
// 底部终端面板（VSCode 风格）：高度可拖，默认给对话留出大半屏，最高不超过视高的 3/4。
const DEFAULT_TERMINAL_HEIGHT = 320
const MIN_TERMINAL_HEIGHT = 120
const MAX_TERMINAL_HEIGHT_RATIO = 0.75
// 侧栏切换按钮：展开时贴侧栏右端（折叠线旁），收起的侧栏宽度为 0，按钮回到左上角固定位
// —— 86px 是 macOS 上让开交通灯后的位置。
const SIDEBAR_TOGGLE_COLLAPSED_LEFT = 86
const SIDEBAR_TOGGLE_GUTTER = 30
// 侧栏宽度写在根节点的 CSS 变量上：网格列宽、侧栏自身宽度与侧栏切换按钮的定位都引用它，
// 于是拖动分隔条时只要改写变量就够了，不必让 React 重渲染整个 App（见下面的拖拽处理）。
const SIDEBAR_WIDTH_VAR = '--mica-sidebar-width'

function setLayoutVar(name, value) {
  document.documentElement.style.setProperty(name, value)
}

/**
 * 界面状态（面板布局、上次的工作目录）只有一份，放在运行时里：第二个窗口读到的是同一份，
 * 重启后也还在。这些读函数只在首次渲染取一次初值，之后的同步见下面的 layout 镜像 effect。
 */
function storedLayout() {
  const value = uiStateKeys().layout
  return value && typeof value === 'object' ? value : {}
}

function savedSidebarWidth() {
  const value = Number(storedLayout().sidebarWidth)
  return Number.isFinite(value) && value >= MIN_SIDEBAR_WIDTH && value <= MAX_SIDEBAR_WIDTH
    ? value
    : DEFAULT_SIDEBAR_WIDTH
}

function savedTerminalHeight() {
  const value = Number(storedLayout().terminalHeight)
  return Number.isFinite(value) && value >= MIN_TERMINAL_HEIGHT ? value : DEFAULT_TERMINAL_HEIGHT
}

/**
 * 从取回的工作区里解析出界面要用的三个值。存下来的 activeId/selectedId 可能已经不在
 * nodes 里（另一个窗口关掉了那个页签），这两个位置全部回落到第一个页签。
 * 没有页签时返回 null，由调用方决定「开一个干净草稿」还是「什么都不做」。
 */
function resolveWorkspace(stored) {
  const raw = stored ? normalizeNodes(stored.nodes) : []
  if (raw.length === 0) return null
  // 同一条会话只留一个页签（判定与理由见 workspace.js 的 dedupeSessionNodes）：`prefer`
  // 迟到一步也没关系，页面会再按 notify 里的运行态收敛一次（见下面的工作区同步 effect）。
  const { nodes, remap } = dedupeSessionNodes(raw)
  const move = (id) => (typeof id === 'string' ? remap.get(id) || id : id)
  const wantedActive = move(stored.activeId)
  const activeId = nodes.some((node) => node.id === wantedActive) ? wantedActive : nodes[0].id
  const wantedSelected = move(stored.selectedId)
  const selectedId = nodes.some((node) => node.id === wantedSelected) ? wantedSelected : activeId
  return { nodes, activeId, selectedId }
}

/** 首次运行（或工作区被清空）：开一个干净的草稿页签，沿用上次的工作目录。 */
function coldStartWorkspace(stored) {
  const target = createColdStartTerminal([], stored?.activeId)
  return { nodes: [target], activeId: target.id, selectedId: target.id }
}

/** 工作区写回运行时时的投影：只留界面需要的字段（PTY 进程本身不落盘）。 */
function workspaceSnapshot(nodes, activeId, selectedId) {
  return {
    version: 2,
    activeId: activeId || null,
    selectedId: selectedId || null,
    nodes: (nodes || []).map((node) => ({
      id: node.id,
      parent: node.parent,
      text: node.text,
      type: node.type,
      ...(node.cwd ? { cwd: node.cwd } : {}),
      ...(node.type === 'terminal' && node.sessionId ? { sessionId: node.sessionId } : {}),
      ...(node.type === 'terminal' && node.command ? { command: node.command } : {}),
      ...(node.type === 'terminal' && node.lastActiveAt ? { lastActiveAt: node.lastActiveAt } : {}),
      state: {
        opened: node.type === 'folder' && !!node.state.opened,
        selected: node.id === selectedId
      }
    }))
  }
}

// 终端面板最多占视高的 3/4：拖到哪算哪，但要给上面的对话留一截。
function terminalHeightLimit(viewport) {
  if (!Number.isFinite(viewport) || viewport <= 0) return Infinity
  return Math.max(MIN_TERMINAL_HEIGHT, Math.round(viewport * MAX_TERMINAL_HEIGHT_RATIO))
}

export default function App({ takeInitialPreview } = {}) {
  // 页面在 `/share` 下打开（分享视图）：只展示被分享的那条会话，**不画左侧会话列表**
  // （列与「开/收侧栏」的开关一起消失），根路径那页由 main.jsx 渲染成分享链接列表。
  // 这是呈现层的裁剪，不是权限——运行时无账号体系，别把它当访问控制。
  const shareView = window.mica?.shareView === true
  const terminalRef = useRef(null)
  const filesRef = useRef(null)
  // FilesView 是按需挂载的：回调 ref 记下它有没有真的挂到页面上，好把「chunk 还没到位
  // 就点了文件」的那一次打开补上（见下面的 pendingFileOpenRef）。
  const [filesReady, setFilesReady] = useState(false)
  const pendingFileOpenRef = useRef(null)
  const attachFilesRef = useCallback((node) => {
    filesRef.current = node
    setFilesReady((prev) => (node ? true : prev))
  }, [])
  const branchButtonRef = useRef(null)
  const cwdButtonRef = useRef(null)
  const termCwdButtonRef = useRef(null)
  const contentRef = useRef(null)
  // 地址栏里的页面级状态只在首次渲染读一次：`sessionId` 是启动时要落到的会话。
  // 之后是单向同步（App → 地址栏）。
  const [urlState] = useState(() => readAppUrl(window.location.search))
  // 界面状态在渲染前已经从运行时取回（main.jsx 的 ensureUiState），所以第一帧就是上一次
  // 退出时的样子：直接用取回的工作区播种，不再有「先画空界面再加载」的过程。
  const appliedWorkspace = useRef(uiStateKeys().workspace ?? null)
  const appliedLayout = useRef(uiStateKeys().layout ?? null)
  const [bootstrap] = useState(
    () =>
      openInitialSession(resolveWorkspace(appliedWorkspace.current), urlState.sessionId) ||
      coldStartWorkspace(appliedWorkspace.current)
  )
  const [nodes, setNodes] = useState(bootstrap.nodes)
  const nodesRef = useLatest(nodes)
  // 底部终端面板里的 shell 终端按会话（左侧对话节点 id）分组归属：切换会话时整组
  // 跟着切走，PTY 的 cwd 也跟随所属会话的路径。
  // 和工作区一样从取回的界面状态播种，不能从空表开始等远端推：面板展开着的时候，
  // 「首帧看起来这个会话没有终端」会让补建终端的 effect 立刻加一个，于是每开一个
  // 窗口、每刷新一次页面就多一个「终端 N」。
  const [bootstrapRightTerms] = useState(() => resolveStoredRightTerms(uiStateKeys().rightTerms))
  const [rightTermsByChat, setRightTermsByChat] = useState(bootstrapRightTerms.byChat)
  const rightTermsByChatRef = useLatest(rightTermsByChat)
  // 受控浏览器（AI 打开的网页窗口）活在 Electron 主进程里，运行时经 HTTP 把它们抄成
  // 一份列表推过来（`browser:changed`）。纯浏览器宿主没有这套服务，列表恒为空。
  const [browsers, setBrowsers] = useState([])
  // 终端控制：主进程里的真实 PTY + 后台窗口，列表同样由运行时抄送（`terminal:changed`）。
  const [terminals, setTerminals] = useState([])
  // 顶栏图标的闪烁计数：`browser:<id>` / `terminal:<id>` → 次数。会话调用对应接口时
  // 主进程推一条 activity，这里 +1，图标按这个号重挂一次触发一次 CSS 动画。
  const [controlFlashes, setControlFlashes] = useState({})
  const controlFlashTimers = useRef(new Map())
  const [rightActiveTermByChat, setRightActiveTermByChat] = useState(bootstrapRightTerms.active)
  const rightActiveTermByChatRef = useLatest(rightActiveTermByChat)
  // 终端的最近活动时间只喂给定时回收，不参与渲染：每次敲键都 setState 会
  // 白白重渲染整个面板，所以放 ref 里。
  const rightTermActivityRef = useRef(new Map())
  const [activeId, setActiveId] = useState(bootstrap.activeId)
  const activeRef = useLatest(activeId)
  // 右侧主区挂着哪几个会话（最近用过的几个）：切走的只隐藏、不卸载，见 chat-cache.js
  const [chatCache, setChatCache] = useState(() => (bootstrap.activeId ? [bootstrap.activeId] : []))
  // 面板里可见的是活跃会话那一组；TerminalHost 拿到的是全量列表，别的会话的
  // PTY 只是被隐藏，切回来时不会重开 shell。
  const rightTerms = useMemo(() => rightTermsByChat[activeId] || [], [activeId, rightTermsByChat])
  const allRightTerms = useMemo(() => Object.values(rightTermsByChat).flat(), [rightTermsByChat])
  const allRightTermsRef = useLatest(allRightTerms)
  const rightActiveTerm = activeRightTermId(rightTerms, rightActiveTermByChat[activeId])
  const rightActiveTermCwd = rightTerms.find((term) => term.id === rightActiveTerm)?.cwd || null
  const [selectedId, setSelectedId] = useState(bootstrap.selectedId)
  const selectedIdRef = useLatest(selectedId)
  // 侧栏搜索点开结果时要带过去的查找请求：{ nodeId, tokens, nonce }。它按 nodeId 存在这一层，
  // 由对应的 ChatView 可见且历史到位后自己消费——新会话的实例下一拍才进 cachedChats，
  // 做成一次性回调会在挂载前就丢掉。
  const [findRequest, setFindRequest] = useState(null)
  // 请求消费掉就把 state 清回 null，所以 nonce 不能按上一次的值递增（那会从 1 重新开始，
  // 和已经消费过的号撞上，查找条再也不开）。这里用一条只增不减的序号。
  const findRequestSeqRef = useRef(0)
  const handleFindRequestHandled = useCallback(() => setFindRequest(null), [])
  // 配置页的插件详情里点「打开面板」：面板活在对话里，所以这里先关掉整页设置，再把
  // 请求交给当前会话的 ChatView 去开——与上面的查找请求同一条一次性通道。
  // 主区视图：chat | files。对话里的路径链接、顶栏的编辑器按钮与插件评审都落到这一层
  // （编辑器就是这一层的 files 视图，不再另开窗口）；终端是主区底部可收起的下拉面板。
  // 设置、插件与统计不在这套视图里：它们是盖住整个窗口的一层（见下面的 configPage）。
  const [view, setView] = useState(() => {
    // 分享页只从对话开始（布局是跨页面共享的，别把分享者那边的视图带过来）
    if (shareView || urlState.sessionId) return 'chat'
    return storedLayout().view === 'files' ? 'files' : 'chat'
  })
  // Give the foreground conversation the first use of the connection. Never
  // hold the sidebar hostage if a conversation or the tunnel is already slow.
  const [foregroundReady, setForegroundReady] = useState(
    () =>
      shareView ||
      view !== 'chat' ||
      !bootstrap.nodes.some((node) => node.id === bootstrap.activeId && node.sessionId)
  )
  const allowBackgroundReads = useCallback(() => setForegroundReady(true), [])
  useEffect(() => {
    if (foregroundReady) return undefined
    const timer = setTimeout(allowBackgroundReads, 2500)
    return () => clearTimeout(timer)
  }, [foregroundReady, allowBackgroundReads])
  /**
   * 整页打开的配置页：`{ section, pluginId }`，`null` 表示不在这一层。
   *
   * 设置与插件都落在这里：配置页自带一列导航，塞进对话区右侧只会把内容挤窄，而且没法
   * 与「我在对话里」这件事分开——盖住整个窗口配一个「返回对话」，它才是一层页面。
   */
  const [configPage, setConfigPage] = useState(null)
  // ⌘P 快速打开会话（见 SessionQuickOpen）。不写进 layout：它只是一层临时浮层，
  // 下次启动没有「上次开着」这回事。
  const [sessionQuickOpen, setSessionQuickOpen] = useState(false)
  /**
   * 发给侧栏的一次意图（`{ kind: 'search' | 'reveal', sessionId?, nonce }`）：
   * - `search`：⌘K，把焦点放进侧栏搜索框（侧栏收着时先展开）；
   * - `reveal`：从侧栏之外打开一条会话（⌘P、插件页 / `api.sessions.open`、分叉等）后，
   *   把它在树里展开、滚进视野并闪一下。
   * 用「一次请求 + nonce」而不是布尔值：同一个目标可以反复触发，侧栏才能每次都响应。
   */
  const [sidebarIntent, setSidebarIntent] = useState(null)
  const sidebarIntentSeqRef = useRef(0)
  const sendSidebarIntent = useCallback((intent) => {
    sidebarIntentSeqRef.current += 1
    setSidebarIntent({ ...intent, nonce: sidebarIntentSeqRef.current })
  }, [])
  const openConfigPage = useCallback((section = 'config', pluginId = null) => {
    setConfigPage({ section, pluginId })
  }, [])
  // 关掉时一并清掉地址栏的 `section` / `plugin`：配置页会把当前页写进查询串（浏览器宿主
  // 靠它深链），留着的话「返回对话」后刷新又会掉回设置页。
  const closeConfigPage = useCallback(() => {
    setConfigPage(null)
    const url = new URL(window.location.href)
    if (url.searchParams.has('section') || url.searchParams.has('plugin')) {
      url.searchParams.delete('section')
      url.searchParams.delete('plugin')
      window.history.replaceState(null, '', url)
    }
  }, [])
  // 插件的整页视图（清单 `desktop.page`）：和配置页一样盖住整个窗口。存的是入口本身
  // （含已加载的模块），所以页面里不再重读插件列表。
  const [pluginPage, setPluginPage] = useState(null)
  /**
   * 插件页可以把窗口地址「钉」在自己身上（`api.page.pin()`）。
   *
   * 应用里点开插件页时窗口地址还是 `/`，一刷新就掉回本地对话——对一条远程会话来说
   * 等于人还在别的机器上干活、窗口自己走开了。钉住之后当前窗口地址换成那个页面的
   * 真地址（`replaceState`，不重载），刷新由运行时按路径挂独立页；关掉页面（「回到
   * 本机」）时地址还原成 `/`，下次刷新回到对话。只有插件自己要求时才这么做，其它
   * 插件页的地址仍只在顶栏显示。
   */
  const pageAddressRef = useRef(null)
  if (!pageAddressRef.current) pageAddressRef.current = createPageAddressPinner()
  const pinPluginPage = useCallback((url) => pageAddressRef.current.pin(url), [])
  const releasePluginPageAddress = useCallback(() => pageAddressRef.current.release(), [])
  const openPluginPage = useCallback(
    (entry) => {
      releasePluginPageAddress()
      setPluginPage(entry)
    },
    [releasePluginPageAddress]
  )
  const closePluginPage = useCallback(() => {
    setPluginPage(null)
    releasePluginPageAddress()
  }, [releasePluginPageAddress])
  // 不管是谁收起这一层（返回按钮、打开文件、进插件设置、Esc），窗口地址都跟着还原：
  // 留着插件页的地址，下一次刷新就会把已经把页面关掉的人又送回去。
  useEffect(() => {
    if (!pluginPage) releasePluginPageAddress()
  }, [pluginPage, releasePluginPageAddress])
  /**
   * 插件详情里的「打开整页」：那个插件可能没有侧栏入口（清单只写了 `desktop.page`），
   * 所以按 id 现取一次入口。整页盖在配置页之上，关掉它就回到那张插件卡片。
   *
   * `search` 是给页面的初始查询参数：输入框旁边的插件控件要「直达那一块」时，靠它把
   * 页面开在远程工作区这类子视图上，而不是先落到默认页再让用户点一次。
   * `pageOnly` 跳过「有启动器就开浮窗」那条退路——插件自己说了要整页（例如要占满主区
   * 的对话视图），浮窗装不下。
   */
  const openPluginPageById = useCallback(
    async (pluginId, options = {}) => {
      const entry = await loadPluginPageEntry(pluginId)
      if (!entry) return false
      if (!options.pageOnly && entry.launcher && isElectronShell(navigator.userAgent)) {
        await window.mica.pluginHost.launcherControl(pluginId, 'show')
        return true
      }
      releasePluginPageAddress()
      setPluginPage(options.search ? { ...entry, search: options.search } : entry)
      return true
    },
    [releasePluginPageAddress]
  )
  /**
   * 面板里的按钮可以直接要求「打开我这个插件的整页」（动作回包 `openPage`）。
   *
   * 插件说的是「我的页面」，不是某个地址：宿主按 id 现取入口，开的还是同一份页面、
   * 同一份数据。没有整页（插件没声明、或这一版产物里没有它的模块）时如实说一句——
   * 点完毫无反应的按钮比一句「打不开」更难查。
   */
  const openPluginPageForPlugin = useCallback(
    (pluginId, search) => {
      if (typeof pluginId !== 'string' || !pluginId) return
      void openPluginPageById(pluginId, { search, pageOnly: true }).then((opened) => {
        if (opened) return
        notify({ key: 'plugin-page-missing', text: '这个插件没有可打开的页面', level: 'warn' })
      })
    },
    [openPluginPageById]
  )
  // 文件视图按需挂载：打开过一次后保持挂载（切回对话再切回来不丢已打开/未保存的文件），
  // 但没被打开过时它的 chunk（文件树、图标清单）不进启动路径。
  const [filesMounted, setFilesMounted] = useState(view === 'files')
  // 插件点开的一条 PR：主区整块切到编辑器并停在这份 `base...head` 对比上。
  const [reviewTarget, setReviewTarget] = useState(null)
  const [desktopFileOpen, setDesktopFileOpen] = useState(null)
  // 换会话就把评审放下：编辑器回到新会话自己的目录，别让上一条 PR 的仓库留在页面上。
  useEffect(() => {
    setReviewTarget(null)
  }, [activeId])
  useEffect(() => {
    if (view === 'files') setFilesMounted(true)
  }, [view])
  // FilesView 第一次挂上来（filesReady 变真）时补开刚才排队的那次「打开文件」。
  useEffect(() => {
    if (!filesReady || view !== 'files') return
    const pending = pendingFileOpenRef.current
    if (!pending) return
    pendingFileOpenRef.current = null
    if (pending.document) void filesRef.current?.openDocument(pending.document)
    else if (pending.paths) void filesRef.current?.openPaths(pending.paths)
    else filesRef.current?.openPath(pending.path, pending.position, pending.options)
  }, [filesReady, view])
  // 底部终端面板：展开状态跟着会话走——按对话节点 id 记在界面状态里（默认收起），切到
  // 另一个会话时看到的是那个会话自己的样子，而不是上一个会话展开着的那一屏；高度是全局的
  // 一个值（跨窗口/重启保持）。
  const terminalOpenByChat = useUiStateValue('terminalOpenByChat', EMPTY_TERMINAL_OPEN)
  const terminalOpen = terminalOpenByChat[activeId] === true
  const setTerminalOpen = useCallback(
    (open) => {
      const chatId = activeRef.current
      if (!chatId) return
      setUiStateEntries('terminalOpenByChat', { [chatId]: open ? true : null })
    },
    [activeRef]
  )
  const [terminalHeight, setTerminalHeight] = useState(savedTerminalHeight)
  const [resizingTerminal, setResizingTerminal] = useState(false)
  const terminalHeightRef = useRef(terminalHeight)
  // 拖动面板顶边时直接改这个节点的 style.height（不走 React 状态，见 startTerminalResize）。
  const terminalPanelRef = useRef(null)
  // 终端面板同样按需挂载：第一次打开才把 xterm 那一块拉进来，之后保持挂载（收起不重开 shell）。
  const [terminalMounted, setTerminalMounted] = useState(terminalOpen)
  useEffect(() => {
    if (terminalOpen) setTerminalMounted(true)
  }, [terminalOpen])
  // 常驻宿主预热：插件只活在会话宿主里，而宿主是按需
  // spawn 的——重启桌面端后只要没人发消息就没有宿主，桥随之停摆，手机端看到「暂时不可用」。
  // 每次换到新节点都要一次；宿主侧只保证「至少有一个」，已有宿主时直接跳过，所以切页签
  // 不会各自养一个进程。失败静默：预热不该在界面上留下任何痕迹。
  useEffect(() => {
    if (!activeId || !foregroundReady) return
    const node = nodesRef.current.find((item) => item.id === activeId)
    window.mica?.chat
      ?.warm?.({
        id: activeId,
        sessionId: typeof node?.sessionId === 'string' ? node.sessionId : '',
        cwd: typeof node?.cwd === 'string' ? node.cwd : ''
      })
      .catch(() => {})
  }, [activeId, foregroundReady, nodesRef])
  // 移动端：三栏（这里是两栏）退化为单栏，侧栏改为覆盖式抽屉
  const isMobile = useIsMobile(view === 'chat' ? CHAT_MOBILE_QUERY : undefined)
  // 软键盘弹起时让根容器跟着可见区缩，否则底部输入条/终端键栏会被键盘盖住
  useVisualViewportHeight()
  const [sessionsOpen, setSessionsOpen] = useState(false)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(
    () => storedLayout().sidebarCollapsed === true
  )
  const [sidebarWidth, setSidebarWidth] = useState(savedSidebarWidth)
  const [resizingSidebar, setResizingSidebar] = useState(false)
  const sidebarWidthRef = useRef(sidebarWidth)
  useEffect(() => {
    if (sessionsOpen || view !== 'chat') allowBackgroundReads()
  }, [allowBackgroundReads, sessionsOpen, view])
  // 两个视图各有一套底部终端：对话的是会话终端，编辑器的是编辑器终端。同一格里只显示
  // 当前视图那一个——在编辑器里按下 Ctrl+` 却弹出会话的终端，用户分不清自己在操作谁。
  // 编辑器那套见 EditorTerminal（开关与它在同一份界面状态里）。
  const editorTerminal = useUiStateValue(EDITOR_TERMINAL_KEY, null)
  const editorTerminalOpen = editorTerminal?.open === true
  // 会话终端只在对话里出现：编辑器把侧栏都让出去了，却把底部终端带过去的话——那一格是
  // 「按会话记住的展开状态」，只要在对话里开过终端，每次打开编辑器都会默认压着一屏。
  // 判定见 `chatTerminalVisible`。
  const terminalVisible = chatTerminalVisible(view, terminalOpen)
  /** 顶栏终端图标与 Ctrl+` 此刻管的是哪一个：编辑器视图里是编辑器终端。 */
  const activeTerminalOpen =
    view === 'files' ? editorTerminalOpen : view === 'chat' ? terminalVisible : false
  // 保存的是展开宽度。折叠只收起网格轨道，侧栏内容始终按原宽度排版。
  useLayoutEffect(() => {
    setLayoutVar(SIDEBAR_WIDTH_VAR, `${sidebarWidth}px`)
  }, [sidebarWidth])
  const [prompt, setPrompt] = useState(null)
  const [branchPickerOpen, setBranchPickerOpen] = useState(false)
  const [cwdModalOpen, setCwdModalOpen] = useState(false)
  const [cwdValid, setCwdValid] = useState(true)
  // 切目录的失败状态供选择框再次打开时查看；乐观切换失败时同时走全局通知。
  const [cwdSwitchError, setCwdSwitchError] = useState('')
  // 终端面板自己的目录选择器：换的是某条终端的 shell 目录，不是会话目录。
  const [termCwdOpen, setTermCwdOpen] = useState(false)
  const [termCwdError, setTermCwdError] = useState('')
  // 目录切换先更新当前页签，再让宿主校验并落盘。按 nodeId 记录请求是为了处理用户
  // 连续点选多个目录时的乱序回包：旧请求失败不能把更新的选择回滚掉。
  const cwdMutationRef = useRef(new Map())
  useEffect(() => {
    if (!isMobile) setSessionsOpen(false)
  }, [isMobile])
  const closeMobileDrawer = useCallback(() => setSessionsOpen(false), [])

  /**
   * 侧栏 / 对话菜单这类没有对话流的地方（分享链接已在剪贴板、复制失败…）的轻提示：
   * 和插件、重载提示共用窗口顶部那条通知队列（见 `notify.js`），同一个 key 原地替换，
   * 不在窗口底部另写一条浮层。
   */
  const showToast = useCallback((text, error = false) => {
    if (!text) return
    notify({
      key: 'app-toast',
      text,
      level: error ? 'error' : 'info',
      timeout: error ? 4000 : 1800
    })
  }, [])

  const promptResolver = useRef(null)
  const [git, setGit] = useState({
    terminalId: null,
    cwd: null,
    repository: null,
    // 当前分支相对基线分支的变更（GIT TREE 面板用），与 repository（工作区）分开。
    branch: null,
    status: null,
    // 顶栏徽标的变更量 `{ root, files, additions, deletions }`；null = 还没取到或
    // 不是仓库。与 repository 的区别是它不带文件明细，别的视图也肯付这份钱。
    counts: null,
    loading: false
  })
  const gitRef = useLatest(git)
  const gitRequest = useRef(0)
  const gitPollBusy = useRef(false)
  // 上一次真的读到这个目录的时刻：切会话时靠它判断「手上的这份是不是还能用」。
  const gitAt = useRef({ cwd: null, at: 0 })
  // 上一次拿到 counts 的目录与时刻：非文件视图按 TTL 决定这一轮要不要再取。
  const gitCountsAt = useRef({ cwd: null, at: 0 })
  const [sessions, setSessions] = useState([])
  const [machineView, setMachineView] = useState({ id: null, machines: [] })
  const leasedSessionIds = useMemo(
    () => new Set(sessions.filter((s) => s.remoteRunning).map((s) => s.id)),
    [sessions]
  )
  // 每个对话节点按 sessionId 找它的会话行（归属、父会话、跨进程运行状态）。
  const sessionRowsById = useMemo(() => new Map(sessions.map((row) => [row.id, row])), [sessions])
  // 正被派发进程跑着的派生会话（子代理）。它们的轮次事件永远到不了这个运行时，
  // 列表里这份 `running` 就是界面能拿到的唯一运行事实（与侧栏呼吸灯同源）。
  const derivedRunningSessionIds = useMemo(
    () =>
      new Set(
        sessions
          .filter((row) => row.parentSessionId && !row.forkedFromSessionId && row.remoteRunning)
          .map((row) => row.id)
      ),
    [sessions]
  )
  const [acknowledgedInterruptions, setAcknowledgedInterruptions] = useState({})
  const [projects, setProjects] = useState({
    version: 1,
    groups: [],
    assignments: {},
    nesting: {}
  })
  const displayedSessions = useMemo(
    () =>
      // 普通嵌套来自侧栏布局（`projects.nesting`）：合成到行上，树的计算统一读
      // `nestedParentSessionId`；subagent 的固定 `parentSessionId` 保持原样不覆盖。
      dismissSessionInterruptions(sessions, acknowledgedInterruptions).map((session) => {
        const nestedParentSessionId = session.parentSessionId
          ? null
          : (projects.nesting?.[session.id] ?? null)
        return nestedParentSessionId
          ? { ...session, nestedParentSessionId }
          : session
      }),
    [sessions, acknowledgedInterruptions, projects.nesting]
  )
  const [pins, setPins] = useState({})
  const [sortOrder, setSortOrder] = useState({ pinned: [], sessions: [], recent: [] })
  // 会话行标记（侧栏徽标 + 右键菜单项）：内置标签是第一个来源，插件也能挂自己的。
  // 页面只认「选项 = id + 名字 + 颜色」，见 renderer/src/session-annotations.js。
  const [annotations, setAnnotations] = useState([])
  // 轮询每 10s 重发一份同样内容的对象数组；不比较就 setState，整棵会话树跟着重渲染。
  const applyAnnotations = useCallback((providers) => {
    const next = Array.isArray(providers) ? providers : []
    setAnnotations((previous) =>
      previous.length === next.length && JSON.stringify(previous) === JSON.stringify(next)
        ? previous
        : next
    )
  }, [])
  // 只重读标记：插件在自己的页面里改了色板（新增 / 改名 / 换色 / 删标签）走这里，
  // 不必跟着把整份会话列表重新序列化一遍。
  const refreshAnnotations = useCallback(() => {
    return window.mica.stats
      .listAnnotations()
      .then((result) => applyAnnotations(result?.providers))
      .catch((error) => console.error('load session annotations failed', error))
  }, [applyAnnotations])
  const projectsRef = useLatest(projects)
  // 侧栏 Recent 顶部的文本文件（`$MICA_HOME/documents/` 里的真实文件，见 host/documents.js）。
  // 页面只拿列表，内容交给编辑器那条现成的读写链路。
  const [documents, setDocuments] = useState([])
  const documentsRef = useLatest(documents)
  // 正在主区打开的文本文件（Recent 里点开的那一份）。null = 主区显示对话。
  const [openDocument, setOpenDocument] = useState(null)
  // 对话里点文件链接打开的预览弹窗：`{ path, line, column }`，null = 没开。
  const [filePreview, setFilePreview] = useState(null)
  const sessionsRef = useLatest(sessions)
  // 新建但还没绑定真实会话的草稿归属：草稿是界面状态里的临时节点，归属等它拿到
  // sessionId 才落盘（见 moveSession），在那之前只记在渲染层。
  const [draftGroups, setDraftGroups] = useState({})
  const draftGroupsRef = useLatest(draftGroups)
  // 输入框里有未发送文本的 chat 节点。草稿本身在运行时的界面状态里（第二个窗口能看见
  // 同一份），这里只是从草稿表推出来的侧栏标记：切走之后输入框就看不见了，侧栏这一行
  // 必须替它显示「还有话没发」，否则用户完全感知不到自己留了半句话。
  const [draftNodes, setDraftNodes] = useState(() => new Set())
  const draftNodesRef = useRef(draftNodes)
  useEffect(() => {
    const sync = () => {
      const next = draftMarkers(uiStateKeys().drafts, draftNodesRef.current)
      if (next === draftNodesRef.current) return
      draftNodesRef.current = next
      setDraftNodes(next)
    }
    sync()
    return subscribeUiState(sync)
  }, [])

  // 运行中的会话每个检查点都会推进 updatedAtMs；侧栏排序用的时刻在这里冻结一次
  // （规则见 session-order-stability.js），并发运行时行不会互相踩着往上跳。
  const sessionOrderTimes = useRef(new Map())
  const applySessions = useCallback((list) => {
    // 轮询拿到的数组永远是新引用，内容却基本不变。先和上一份逐项比，一致就
    // 整个跳过 —— 否则上千行的侧栏每 10 秒白重渲染一次。
    if (sameSessionSnapshot(sessionsRef.current, list)) return
    const metadata = new Map()
    for (const row of list || []) if (row?.id) metadata.set(row.id, row)
    const stable = withStableSessionOrder(list, sessionOrderTimes.current)
    // Session indexing is background work. Let pointer/typing/menus commit first;
    // the next paint can absorb a large list refresh without stealing a frame.
    startTransition(() => {
      setSessions((prev) => (prev === stable ? prev : stable || []))
      setNodes((items) => {
        let changed = false
        const next = items.map((node) => {
          if (node.type !== 'terminal' || !node.sessionId) return node
          const row = metadata.get(node.sessionId)
          const title = (typeof row?.title === 'string' && row.title.trim()) || node.text
          if (title !== node.text) {
            changed = true
            return { ...node, text: title }
          }
          return node
        })
        return changed ? next : items
      })
    })
  }, [])

  const refreshMachines = useCallback(() => {
    return window.mica.stats
      .machines()
      .then((view) => {
        const machines = Array.isArray(view?.machines) ? view.machines : []
        setMachineView((previous) =>
          JSON.stringify(previous) === JSON.stringify({ id: view?.id ?? null, machines })
            ? previous
            : { id: view?.id ?? null, machines }
        )
      })
      .catch((error) => console.error('load machines failed', error))
  }, [])

  const sessionReads = useRef(null)
  const cacheMobileIndex = useRef(isMobile && !shareView)
  const needsSessionScan = useRef(false)
  // 上一次拿到的会话列表版本号：轮询时带上它，宿主在列表没变时只回一个标记，
  // 省掉「1273 条 × 每 10 秒 × 每个窗口」的序列化与 IPC。
  const sessionsEtag = useRef('')
  const sessionIndexRef = useRef([])
  const liveSessionIdsRef = useRef(null)
  // 云端活租约索引给出的「正在等你选」（本地模式没有这一路，保持 null）。
  const liveAwaitingIdsRef = useRef(null)
  useEffect(() => {
    const reads = createReadQueue(async (isCurrent) => {
      const cachedOnly = !needsSessionScan.current
      needsSessionScan.current = false
      await Promise.all([
        window.mica.stats
          .listSessions({
            since: sessionsEtag.current,
            delta: true,
            compactOrder: true,
            cacheIndex: cacheMobileIndex.current && !sessionsEtag.current,
            cachedOnly
          })
          .then(async (result) => {
            if (!isCurrent()) return
            if (result?.unchanged) return
            let next = applySessionListUpdate(sessionIndexRef.current, result, sessionsEtag.current)
            if (!next) {
              result = await window.mica.stats.listSessions({ cachedOnly: true })
              if (!isCurrent()) return
              next = applySessionListUpdate(sessionIndexRef.current, result, '')
            }
            if (!next) throw new Error('会话索引响应无效')
            sessionIndexRef.current = next
            applySessions(
              withSessionLeases(next, liveSessionIdsRef.current, liveAwaitingIdsRef.current)
            )
            if (typeof result?.etag === 'string') sessionsEtag.current = result.etag
          })
          .catch((error) => console.error('load sessions failed', error)),
        // CLI 也能改插件标记，普通轮询顺带读回；展示来源和索引通知只消费已有索引。
        cachedOnly ? undefined : refreshAnnotations()
      ])
    })
    sessionReads.current = reads
    return () => {
      reads.dispose()
      sessionReads.current = null
    }
  }, [applySessions, refreshAnnotations])
  const refreshSessions = useCallback((options) => {
    if (!options?.cachedOnly) needsSessionScan.current = true
    void sessionReads.current?.refresh({ trailing: options?.trailing !== false })
  }, [])
  // 桌面侧栏首屏可见，先读缓存。手机上让对话优先，打开抽屉、对话就绪或
  // 到达上面的等待上限时，正常的索引读取就会启动。
  useEffect(() => {
    if (foregroundReady || isMobile) return
    refreshSessions({ cachedOnly: true, trailing: false })
    refreshMachines()
  }, [foregroundReady, isMobile, refreshMachines, refreshSessions])

  // 点菜单里的标记项：写盘由 host 代做（内置标签写 $MICA_HOME/session-tags.json，插件写
  // 自己的 plugin-data），返回的整份标记表直接替换本地状态，省一次重读。
  const toggleAnnotation = useCallback(
    (sessionId, { pluginId, optionId, on }) => {
      window.mica.stats
        .setAnnotation({ pluginId, sessionId, optionId, on })
        .then((result) => {
          if (Array.isArray(result?.providers)) applyAnnotations(result.providers)
          else if (result?.error) console.error('set session annotation rejected', result.error)
        })
        .catch((error) => console.error('set session annotation failed', error))
    },
    [applyAnnotations]
  )

  // 侧栏标记二级菜单里新增 / 删除选项：整份写回该来源的色板（options），宿主会把删掉
  // 的项从会话归属里一起摘掉，并把最新的整份标记表带回来，省一次重读。
  const replaceAnnotationOptions = useCallback(
    async (pluginId, options) => {
      try {
        const result = await window.mica.stats.replaceAnnotationOptions({ pluginId, options })
        if (!result?.ok) {
          const error = result?.error || '没有保存成功'
          showToast(error, true)
          return { ok: false, error }
        }
        if (Array.isArray(result.providers)) applyAnnotations(result.providers)
        return { ok: true, options: result.options }
      } catch (error) {
        console.error('replace session annotation options failed', error)
        showToast('没有保存成功', true)
        return { ok: false, error: '没有保存成功' }
      }
    },
    [applyAnnotations, showToast]
  )

  // 会话右键里的插件项来自清单（页面同步就能画出来），点了才去这条会话的常驻 host
  // 转发一次动作。结果里的 `copyText` 在这里写剪贴板——写的是「用户眼前这台机器」的
  // 剪贴板，运行时可能跑在另一台机器上。
  // 侧栏会话行这一处只拿「两处都出」的项：清单写了 `surface: "chat"` 的（会话压缩）
  // 只在主会话区出现。
  const sessionMenuPlugins = useSessionMenuPlugins('sidebar')
  // 插件上报的「有件事等人点一下」：只影响侧栏 Plugins 入口上那枚点，点进去就是那个插件。
  const { attention: pluginAttention, dismiss: dismissPluginAttention } = usePluginAttention()
  const runSessionMenuAction = useCallback(
    async (target, item) => {
      showToast('正在准备…')
      const { ok, message } = await runSessionMenuPluginAction({ item, target })
      showToast(message, !ok)
    },
    [showToast]
  )

  const applyBrowsers = useCallback((list) => {
    setBrowsers(Array.isArray(list) ? list : [])
  }, [])

  const refreshBrowsers = useCallback(() => {
    window.mica.browserControl
      .list()
      .then((result) => applyBrowsers(result?.browsers))
      .catch((error) => console.error('load browsers failed', error))
  }, [applyBrowsers])

  useEffect(() => {
    refreshBrowsers()
    // 窗口的开关/新建/关闭都由主进程侧发起，页面只跟着这份广播走（第二个窗口也一样）
    const off = window.mica.browserControl.onChanged((payload) => applyBrowsers(payload?.browsers))
    return () => off?.()
  }, [applyBrowsers, refreshBrowsers])

  /**
   * 点图标＝显示/隐藏那个窗口：**关闭语义是隐藏**（窗口本身不销毁，AI 那边的会话还在，
   * 再点一下就回来）。真正的销毁走右键（二次确认），因为这个窗口里可能是 AI 刚登录好的
   * 站点，误关要重来一遍。
   */
  const toggleBrowser = useCallback(
    (browser) => {
      const call = browser.visible
        ? window.mica.browserControl.hide(browser.id)
        : window.mica.browserControl.show(browser.id, true)
      call
        .then((result) => applyBrowsers(result?.browsers))
        .catch((error) => console.error('toggle browser failed', error))
    },
    [applyBrowsers]
  )

  const closeBrowser = useCallback(
    async (browser) => {
      const label = browser.label || '受控浏览器'
      if (
        !(await confirmAction(
          `关闭「${label}」？窗口里的登录状态页会一起关掉，AI 需要时会重新打开。`
        ))
      )
        return
      window.mica.browserControl
        .close(browser.id)
        .then((result) => applyBrowsers(result?.browsers))
        .catch((error) => console.error('close browser failed', error))
    },
    [applyBrowsers]
  )

  const applyTerminals = useCallback((list) => {
    setTerminals(Array.isArray(list) ? list : [])
  }, [])

  const refreshTerminals = useCallback(() => {
    window.mica.terminalControl
      .list()
      .then((result) => applyTerminals(result?.sessions))
      .catch((error) => console.error('load terminals failed', error))
  }, [applyTerminals])

  useEffect(() => {
    refreshTerminals()
    const off = window.mica.terminalControl.onChanged((payload) =>
      applyTerminals(payload?.sessions)
    )
    return () => off?.()
  }, [applyTerminals, refreshTerminals])

  const sidebarRead = useRef(0)
  const sidebarReads = useRef(null)
  // Every sidebar write that can change the layout increments this; an older
  // response/rollback must not paint over a newer optimistic operation.
  const sidebarMutationSeq = useRef(0)
  const sortMutationSeq = useRef(0)
  const sidebarPending = useRef(0)
  const [sidebarBusy, setSidebarBusy] = useState(false)
  const refreshSidebar = useCallback(() => {
    sidebarReads.current ??= createReadQueue(
      async (isCurrent) => {
        const read = ++sidebarRead.current
        const result = await window.mica.stats.sidebarLayout()
        if (!isCurrent() || read !== sidebarRead.current) return
        setPins(result.pins)
        setProjects(result.projects)
        setSortOrder(result.sort)
      },
      { onError: (error) => console.error('load sidebar layout failed', error) }
    )
    return sidebarReads.current.refresh({ trailing: true })
  }, [])

  const invalidateSidebarReads = useCallback(() => {
    sidebarRead.current += 1
    sidebarReads.current?.invalidate()
  }, [])

  const beginSidebarMutation = useCallback(() => {
    invalidateSidebarReads()
    sidebarMutationSeq.current += 1
    return sidebarMutationSeq.current
  }, [invalidateSidebarReads])

  /** Sidebar mutations paint optimistically; this drives the tree-wide busy veil. */
  const trackSidebarTask = useCallback((task, { quiet = false } = {}) => {
    const promise = Promise.resolve(task)
    // Optimistic mutations already painted their result; a tree-wide veil for
    // the background round-trip only makes them feel slower than they are.
    if (quiet) return promise
    sidebarPending.current += 1
    if (sidebarPending.current === 1) setSidebarBusy(true)
    const settle = () => {
      sidebarPending.current = Math.max(0, sidebarPending.current - 1)
      if (sidebarPending.current === 0) setSidebarBusy(false)
    }
    promise.then(settle, settle)
    return promise
  }, [])

  // Mutations return the authoritative layout. Apply it directly instead of
  // waiting for a second sidebar read; this keeps repeated drag/create/rename
  // operations responsive and avoids an older in-flight read painting back.
  const applySidebarLayout = useCallback(
    (result) => {
      if (!result || typeof result !== 'object') return false
      // Any older sidebar read that is already in flight must lose to this
      // mutation response. Otherwise the successful operation can flash into
      // view and then be replaced by the pre-mutation snapshot.
      invalidateSidebarReads()
      let applied = false
      if (result.projects && typeof result.projects === 'object') {
        setProjects(result.projects)
        applied = true
      }
      if (result.pins && typeof result.pins === 'object') {
        setPins(result.pins)
        applied = true
      }
      if (result.sort && typeof result.sort === 'object') {
        setSortOrder(result.sort)
        applied = true
      }
      return applied
    },
    [invalidateSidebarReads]
  )

  /**
   * 侧栏文本文件（Recent 顶部的笔记类文件）。
   *
   * 宿主的每个写操作（新建 / 改名 / 删除 / 排序）都返回整份列表：文件少、顺序又要
   * 保持一致，页面不必自己猜新顺序，直接整份替换。
   */
  const applyDocuments = useCallback((list) => {
    setDocuments(Array.isArray(list) ? list : [])
  }, [])
  const refreshDocuments = useCallback(
    () =>
      window.mica.documents
        .list()
        .then(applyDocuments)
        .catch((error) => console.error('load documents failed', error)),
    [applyDocuments]
  )
  useEffect(() => {
    void refreshDocuments()
  }, [refreshDocuments])
  const documentAction = useCallback(
    (run, message) =>
      trackSidebarTask(Promise.resolve().then(run))
        .then(applyDocuments)
        .catch((error) => {
          console.error(message, error)
          showToast(error?.message || message, true)
          void refreshDocuments()
        }),
    [applyDocuments, refreshDocuments, showToast, trackSidebarTask]
  )

  /**
   * 置顶只在本机覆盖显示；移动到分组或 Recent 才修改共享归属。
   */
  const moveSession = useCallback(
    (sessionId, target = {}) => {
      const section = target.section || 'recent'
      const groupId = section === 'project' ? target.groupId || null : null
      if (section === 'project' && !groupId) return Promise.resolve()
      const seq = beginSidebarMutation()
      // Paint the drop immediately. Waiting for the host write + broadcast made
      // dropping into a group feel noticeably slower than nesting into a session.
      if (section === 'pinned') setPins((current) => setPin(current, sessionId, true))
      else setPins((current) => setPin(current, sessionId, false))
      if (section === 'project')
        setProjects((current) =>
          clearSessionNest(setAssignment(current, sessionId, groupId), sessionId)
        )
      else if (section === 'recent')
        setProjects((current) =>
          clearSessionNest(setAssignment(current, sessionId, null), sessionId)
        )
      else setProjects((current) => clearSessionNest(current, sessionId))
      // subagent 派生子会话不参与拖动（位置由父会话决定）：宿主对快照里
      // `parentSessionId` 非空的会话会拒绝移动。
      return trackSidebarTask(window.mica.stats.moveSession(sessionId, section, groupId), {
        quiet: true
      })
        .then((result) => {
          if (seq !== sidebarMutationSeq.current) return
          if (!applySidebarLayout(result)) return refreshSidebar()
        })
        .catch((error) => {
          console.error('move session failed', error)
          showToast(error?.message || '移动会话失败', true)
          if (seq === sidebarMutationSeq.current) refreshSidebar()
        })
    },
    [applySidebarLayout, beginSidebarMutation, refreshSidebar, showToast, trackSidebarTask]
  )

  const sessionParentSeq = useRef(0)

  /**
   * 侧栏普通嵌套：拖一条会话到另一条会话上，只写布局文档的 `nesting`（跟分组/置顶/排序
   * 同一份，会随侧栏布局同步）。会话快照里的 `parentSessionId` 是 subagent 派生的固定
   * 父子关系，这里不碰，宿主也不允许改。
   */
  const setSessionParent = useCallback(
    (sessionId, parentId = null) => {
      const previous = projectsRef.current?.nesting?.[sessionId] ?? null
      const seq = ++sessionParentSeq.current
      const applyNest = (value) =>
        setProjects((current) => setSessionNest(current, sessionId, value))
      // Nesting is a property of the row itself: paint it before the host round-trip.
      invalidateSidebarReads()
      applyNest(parentId)
      return trackSidebarTask(window.mica.stats.setSessionParent(sessionId, parentId), {
        quiet: true
      })
        .then((result) => {
          if (result?.ok === false) throw new Error(result.error || '调整会话层级失败')
          if (seq !== sessionParentSeq.current) return
          if (result?.projects) applySidebarLayout({ projects: result.projects })
          else refreshSidebar()
        })
        .catch((error) => {
          console.error('set session parent failed', error)
          showToast(error?.message || '调整会话层级失败', true)
          if (seq === sessionParentSeq.current) applyNest(previous)
          refreshSidebar()
        })
    },
    [
      applySidebarLayout,
      invalidateSidebarReads,
      projectsRef,
      refreshSidebar,
      showToast,
      trackSidebarTask
    ]
  )

  const togglePin = useCallback(
    (sessionId) => {
      moveSession(sessionId, { section: pins[sessionId] ? 'unpin' : 'pinned' })
    },
    [moveSession, pins]
  )

  const reorderSessions = useCallback(
    (section, ids) => {
      // Paint the requested order immediately. The persisted layout is a small
      // local document; waiting for an IPC round-trip and then reading the
      // whole sidebar again made a successful drop feel like it did nothing.
      // Discard any sidebar read that started before this drop, so its older
      // ordering cannot paint back over the optimistic update.
      invalidateSidebarReads()
      const seq = ++sortMutationSeq.current
      setSortOrder((current) => ({ ...current, [section]: ids }))
      return trackSidebarTask(window.mica.stats.setSort(section, ids), { quiet: true })
        .then((result) => {
          if (seq !== sortMutationSeq.current) return
          if (result && typeof result === 'object' && !Array.isArray(result)) setSortOrder(result)
        })
        .catch((error) => {
          if (seq === sortMutationSeq.current) refreshSidebar()
          showToast(error?.message || '调整会话顺序失败', true)
        })
    },
    [invalidateSidebarReads, refreshSidebar, showToast, trackSidebarTask]
  )

  // 工作区（左侧页签与文件夹树）和面板布局都是运行时的界面状态：本地照旧直接改，
  // 下面把它写回运行时（攒一下再发由 ui-state 负责）并广播给其它窗口；别的窗口改了同一份
  // 时再应用回来。
  const remoteWorkspace = useUiStateValue('workspace', null)
  const remoteLayout = useUiStateValue('layout', null)

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setUiState(
        'workspace',
        workspaceSnapshot(nodesRef.current, activeRef.current, selectedIdRef.current)
      )
    }, 200)
    return () => clearTimeout(timer)
  }, [activeId, activeRef, nodes, nodesRef, selectedId, selectedIdRef])

  useEffect(() => {
    // 自己写出去的回声（可能已经落后于本页最新操作）由 ui-state 的广播入口统一丢掉，
    // 走到这里的一定是别处的改动。
    if (appliedWorkspace.current === remoteWorkspace) return
    appliedWorkspace.current = remoteWorkspace
    const next = resolveWorkspace(remoteWorkspace)
    // 工作区被清空（没有任何页签）时保持现状：另一个窗口开了新页签马上会再推一次。
    if (!next) return
    setNodes(next.nodes)
    setActiveId(next.activeId)
    setSelectedId(next.selectedId)
  }, [remoteWorkspace])

  // 终端面板（哪个会话开了哪些终端、当前选中哪个）同样是运行时的界面状态：PTY 本身就活在
  // 运行时里、输出经 SSE 广播给所有客户端，把这份清单也共享出去，第二个窗口打开时才会
  // 看到同一批终端并接着敲——PTY id 由页签 id 推导（见 TerminalHost.ptyIdFor），两边一致。
  const remoteRightTerms = useUiStateValue('rightTerms', null)

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setUiState('rightTerms', {
        byChat: rightTermsByChatRef.current,
        active: rightActiveTermByChatRef.current
      })
    }, 200)
    return () => window.clearTimeout(timer)
  }, [rightTermsByChat, rightActiveTermByChat, rightTermsByChatRef, rightActiveTermByChatRef])

  useEffect(() => {
    if (!remoteRightTerms) return
    if (remoteRightTerms.byChat) setRightTermsByChat(remoteRightTerms.byChat)
    if (remoteRightTerms.active) setRightActiveTermByChat(remoteRightTerms.active)
  }, [remoteRightTerms])

  useEffect(() => {
    setUiState('layout', {
      sidebarWidth,
      sidebarCollapsed,
      terminalHeight,
      view
    })
  }, [sidebarCollapsed, sidebarWidth, terminalHeight, view])

  useEffect(() => {
    if (appliedLayout.current === remoteLayout) return
    appliedLayout.current = remoteLayout
    if (!remoteLayout) return
    if (Number.isFinite(remoteLayout.sidebarWidth)) setSidebarWidth(remoteLayout.sidebarWidth)
    if (typeof remoteLayout.sidebarCollapsed === 'boolean')
      setSidebarCollapsed(remoteLayout.sidebarCollapsed)
    if (Number.isFinite(remoteLayout.terminalHeight)) setTerminalHeight(remoteLayout.terminalHeight)
    if (remoteLayout.view === 'chat' || remoteLayout.view === 'files') setView(remoteLayout.view)
  }, [remoteLayout])

  const terminalCwd = useCallback(
    (id) => {
      const node = nodesRef.current.find((item) => item.id === id)
      if (!node) return null
      if (node.type === 'terminal' && node.cwd) return node.cwd
      return resolveDefaultCwd(nodesRef.current, node.parent)
    },
    [nodesRef]
  )
  /**
   * 「最近路径」：用户自己切过的目录，最近用的在前，最多 10 条。
   *
   * 事实在运行时共享的界面状态里（`recentCwds`），谁切谁记一条——不按会话统计：同一目录
   * 开过多少条会话与「我最近在哪里干活」是两件事。
   */
  const storedRecentCwds = useUiStateValue('recentCwds', EMPTY_RECENT_CWDS)
  const recentCwds = useMemo(() => recentCwdEntries(storedRecentCwds), [storedRecentCwds])

  const restoreLinkedDirectory = useCallback(
    (id, sessionId, cwd) => {
      if (id !== bootstrap.activeId || sessionId !== urlState.sessionId || !cwd) return
      setNodes((items) => {
        const target = items.find((node) => node.id === id && node.sessionId === sessionId)
        if (!target || target.cwd || resolveDefaultCwd(items, target.parent)) return items
        return items.map((node) => (node === target ? { ...node, cwd } : node))
      })
    },
    [bootstrap.activeId, urlState.sessionId]
  )

  const setSessionId = useCallback(
    (id, sessionId) => {
      const value = typeof sessionId === 'string' ? sessionId.trim() : ''
      if (!value) return
      setNodes((items) =>
        items.map((node) =>
          node.id === id && node.type === 'terminal' && node.sessionId !== value
            ? { ...node, sessionId: value }
            : node
        )
      )
      // 在某个项目分组里新建的会话，拿到 sessionId 的这一刻才真正归属该分组
      const groupId = draftGroupsRef.current?.[id]
      if (groupId) {
        setDraftGroups((prev) => {
          if (!prev[id]) return prev
          const next = { ...prev }
          delete next[id]
          return next
        })
        void moveSession(value, { section: 'project', groupId }).catch((error) =>
          console.error('assign session to project failed', error)
        )
      }
      refreshSessions()
    },
    [draftGroupsRef, moveSession, refreshSessions]
  )
  const canBindSessionId = useCallback(
    (nodeId) => {
      const node = nodesRef.current.find((item) => item.id === nodeId)
      return !!node?.sessionId
    },
    [nodesRef]
  )
  // 终端面板开着、这个标签又是当前标签时，它就在屏幕上：焦点回到窗口就该算看过
  const notifications = useNotifications(
    activeId,
    setSessionId,
    canBindSessionId,
    terminalVisible && rightActiveTerm ? [rightActiveTerm] : []
  )
  useAskChime()
  // 终端是否空闲只用于「重开之前先看一眼」，走 ref 读取：进 deps 会让前台进程一
  // 结束就立刻重开终端，把用户刚跑完的那条命令的输出吞掉。
  const notificationStatesRef = useLatest(notifications.states)

  // 运行态（notify）通常比工作区晚到，所以「同一条会话挂了两个页签」要在拿到运行态之后
  // 再收敛一次：留下正在跑的那个（turn 的事件按 node id 分发，只有它收得到），把另一个
  // 页签并过去，而不是让用户对着一个「会话正在别处运行」的死页签。
  useEffect(() => {
    const { nodes: next, remap } = dedupeSessionNodes(nodesRef.current, {
      prefer: (nodeId) => !!notificationStatesRef.current?.[nodeId]?.running
    })
    if (remap.size === 0) return
    setNodes(next)
    if (remap.has(activeRef.current)) setActiveId(remap.get(activeRef.current))
    if (remap.has(selectedIdRef.current)) setSelectedId(remap.get(selectedIdRef.current))
  }, [notifications.states, nodesRef, activeRef, selectedIdRef])

  // 只有真的停在文件视图里时才算「当前分支相对基线分支」的变更（见 refreshGit）。
  const viewRef = useLatest(view)

  useEffect(() => {
    // 当前对话也依赖索引中的父子关系、来源和租约。抽屉关闭后仍需接收变化。
    if (!foregroundReady) return undefined
    refreshSessions()
    refreshMachines()
    refreshSidebar()
    let lastFullSessionRefresh = Date.now()
    const foreground = () => document.visibilityState === 'visible' && document.hasFocus()
    // 第一条子会话也可能是唯一的写者，不能先等目录里有绿点才开始查租约。
    const leases = createReadQueue(
      async (isCurrent) => {
        const result = await window.mica.stats.runningSessions()
        if (!isCurrent() || !result?.supported || !Array.isArray(result.sessionIds)) return
        const live = new Set(result.sessionIds.filter((id) => typeof id === 'string' && id))
        const awaiting = Array.isArray(result.awaitingSessionIds)
          ? new Set(result.awaitingSessionIds.filter((id) => typeof id === 'string' && id))
          : null
        const previous = liveSessionIdsRef.current
        liveSessionIdsRef.current = live
        liveAwaitingIdsRef.current = awaiting
        if (!live.size && previous?.size === 0) return
        const next = withSessionLeases(sessionIndexRef.current, live, awaiting)
        applySessions(next)
        // 派出的会话还没出现在目录里，立即补齐标题和父子关系。
        if (live.size && next.filter((row) => row.remoteRunning).length < live.size) {
          lastFullSessionRefresh = Date.now()
          refreshSessions({ trailing: false })
        }
      },
      {
        canRead: foreground,
        onError(error) {
          liveSessionIdsRef.current = null
          liveAwaitingIdsRef.current = null
          console.error('load running sessions failed', error)
        }
      }
    )
    let lastLeaseRefresh = 0
    const refreshLeases = () => {
      lastLeaseRefresh = Date.now()
      void leases.refresh()
    }
    const tick = () => {
      if (!foreground()) return
      const now = Date.now()
      // `stats:running-sessions` 是侧栏最贵的后台请求（每次都要过一次云端）。
      // 没有会话在跑时它几乎总返回空集，放慢轮询；有会话在跑时保持 2 秒。
      const leaseInterval = liveSessionIdsRef.current?.size
        ? RUNNING_SESSION_POLL_MS
        : RUNNING_SESSION_IDLE_POLL_MS
      if (now - lastLeaseRefresh >= leaseInterval) refreshLeases()
      const interval = liveSessionIdsRef.current?.size
        ? RUNNING_SESSION_LIST_REFRESH_MS
        : SESSION_POLL_MS
      if (now - lastFullSessionRefresh < interval) return
      lastFullSessionRefresh = now
      refreshSessions({ trailing: false })
    }
    tick()
    const runningTimer = window.setInterval(tick, RUNNING_SESSION_POLL_MS)
    // 定时器在后台页签会被节流，回到前台可能要等到下一个周期；重新可见时立刻补一次，
    // 这样间隔放宽之后也不会有「回来先看到旧状态」的观感损失。
    const onVisibility = () => {
      if (foreground()) {
        refreshLeases()
        lastFullSessionRefresh = Date.now()
        refreshSessions()
        refreshSidebar()
      }
    }
    window.addEventListener('focus', onVisibility)
    document.addEventListener('visibilitychange', onVisibility)
    const onResync = () => {
      refreshLeases()
      refreshSessions({ cachedOnly: true })
      refreshMachines()
      refreshSidebar()
    }
    window.addEventListener('mica:transport-resync', onResync)
    // 会话索引在运行时就绪（首次构建完成、别的进程写了新会话）时主动推一次，侧栏不必
    // 等到下一个 10s 轮询才出现内容。
    // 索引补齐进度（`partial`，重启后第一次打开会持续几秒）不跟：这时候侧栏显示的
    // 是上一轮的完整结果，跟着每一批重读只是反复序列化千人列表。真正有会话变化
    // （`built`）仍然立刻刷新。
    const offStats = window.mica.stats.onChanged?.((payload) => {
      if (payload?.partial) return
      if (document.visibilityState !== 'visible' || !document.hasFocus()) return
      refreshSessions({ cachedOnly: payload?.reason === 'built' })
      refreshMachines()
    })
    const offAnnotations = window.mica.stats.onAnnotationsChanged?.(() => refreshAnnotations())
    const offSidebar = window.mica.stats.onSidebarLayoutChanged?.(refreshSidebar)
    return () => {
      leases.dispose()
      clearInterval(runningTimer)
      window.removeEventListener('focus', onVisibility)
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('mica:transport-resync', onResync)
      offStats?.()
      offAnnotations?.()
      offSidebar?.()
      sidebarRead.current++
      sidebarReads.current?.dispose()
      sidebarReads.current = null
    }
  }, [foregroundReady, refreshSidebar, refreshAnnotations, refreshMachines, applySessions, refreshSessions])

  const refreshGit = useCallback(
    async ({
      quiet = false,
      cwd: requestedCwd = null,
      forceCounts = false,
      invalidateCounts = forceCounts
    } = {}) => {
      const id = activeRef.current
      if (!id) {
        setGit({
          terminalId: null,
          cwd: null,
          repository: null,
          branch: null,
          status: null,
          counts: null,
          loading: false
        })
        return
      }
      let cwd = requestedCwd || terminalCwd(id) || (await terminalRef.current?.getCwd(id))
      if (id !== activeRef.current) return
      if (!cwd) {
        setGit({
          terminalId: null,
          cwd: null,
          repository: null,
          branch: null,
          status: null,
          counts: null,
          loading: false
        })
        return
      }
      // 换会话但目录没变（同一仓库下几条会话来回切）：分支与徽标都是**目录**的属性，
      // 刚才读过就直接沿用，只把归属换到新会话上。这里既省掉两次 IPC，也避免把徽标
      // 清空再等它长回来——那是「右上角数字半天不出来」最常被看到的一刻。
      const snapshot = gitRef.current
      const read = gitAt.current
      if (
        !forceCounts &&
        snapshot.cwd === cwd &&
        read.cwd === cwd &&
        Date.now() - read.at < GIT_REUSE_MS
      ) {
        // 这次不做读取，但要让还在飞的那次（上一个会话的目录）作废：否则它一会儿
        // 回来时「会话 id 仍是当前这个」，会把界面的路径与分支写成上一个目录的。
        gitRequest.current += 1
        if (snapshot.terminalId !== id) {
          setGit((state) => (state.cwd === cwd ? { ...state, terminalId: id } : state))
        }
        return
      }
      const request = ++gitRequest.current
      if (!quiet) setGit((state) => ({ ...state, loading: true }))
      setGit((current) =>
        current.terminalId === id && current.cwd === cwd
          ? current
          : {
              terminalId: id,
              cwd,
              repository: null,
              branch: null,
              status: null,
              counts: null,
              loading: true
            }
      )
      try {
        // 编辑器的 Git 数据由 EditorWorkspace 自己的 useGitWorkspace 维护；会话底栏
        // 只需要分支/仓库根，所以这里不再跑 summary 与分支对比（省一次全树扫描）。
        let status = await window.mica.git.status(cwd)
        if (request === gitRequest.current && id === activeRef.current && status?.status) {
          setGit((current) =>
            current.terminalId === id && current.cwd === cwd
              ? { ...current, status: status.status }
              : current
          )
        }
        const fallbackRoot = gitRef.current.status?.root
        const cwdMissing = /\bENOENT\b|no such file or directory|cannot chdir/i.test(
          status?.error || ''
        )
        if (
          !requestedCwd &&
          !status?.status &&
          fallbackRoot &&
          cwd !== fallbackRoot &&
          cwdMissing
        ) {
          cwd = fallbackRoot
          status = await window.mica.git.status(cwd)
        }
        // 顶栏徽标的变更量：全树 numstat，只有过了 TTL（或被明确要求）才取一次。
        const countsStale =
          gitCountsAt.current.cwd !== cwd ||
          Date.now() - gitCountsAt.current.at >= GIT_COUNTS_TTL_MS
        const counts =
          status?.status && (forceCounts || countsStale)
            ? await window.mica.git
                // watcher 已推进 epoch，可复用编辑器同代扫描；轮次结束仍强制发现遗漏变化。
                .changeCounts(cwd, { invalidate: invalidateCounts })
                .then((result) => (result?.counts ? { cwd, counts: result.counts } : null))
                // 徽标是锦上添花：取不到（非仓库、目录被删）就不画，别打断整次刷新。
                .catch(() => null)
            : null
        if (counts) gitCountsAt.current = { cwd: counts.cwd, at: Date.now() }
        if (request === gitRequest.current && id === activeRef.current) {
          const previous = gitRef.current
          // 「同一目录」只看路径：换了会话但还在同一个仓库时，徽标上的数字仍然成立，
          // 不能因为 terminalId 变了就清空（那样每次切会话都要空一阵）。
          const sameDirectory = previous.cwd === cwd
          gitAt.current = { cwd, at: Date.now() }
          setGit({
            terminalId: id,
            cwd,
            repository: null,
            branch: null,
            compareError: null,
            status: status?.status || null,
            // 同一目录沿用上一次的数字（TTL 没到就没取），别让徽标每次都闪空。
            counts: counts?.counts || (sameDirectory ? previous.counts : null),
            loading: false
          })
        }
      } catch (gitError) {
        if (request === gitRequest.current) {
          console.error('refresh git failed', gitError)
          setGit({
            terminalId: id,
            cwd,
            repository: null,
            branch: null,
            status: null,
            counts: null,
            loading: false
          })
        }
      }
    },
    [activeRef, gitRef, terminalCwd]
  )

  useEffect(() => {
    setBranchPickerOpen(false)
    setCwdModalOpen(false)
  }, [activeId, view])
  useEffect(() => {
    refreshGit({ cwd: terminalCwd(activeId) })
  }, [activeId, refreshGit, terminalCwd])
  useEffect(() => {
    const timer = window.setInterval(
      async () => {
        if (document.visibilityState === 'visible' && document.hasFocus() && !gitPollBusy.current) {
          // 用节点自身的 cwd 刷新，而不是 PTY 里 shell 的 cwd：底部路径与分支
          // 必须始终描述同一个目录，否则 shell cd 之后两边会各说各话。
          gitPollBusy.current = true
          try {
            await refreshGit({ quiet: true, cwd: terminalCwd(activeRef.current) })
          } finally {
            gitPollBusy.current = false
          }
        }
      },
      // 编辑器的 Git 面板有自己的 3s 轮询；这里只服务会话底栏与顶栏徽标，10s 足够。
      10000
    )
    // 定时器在后台页签会被浏览器节流，回到前台可能要等很久才轮到下一次；
    // 窗口重新可见/获得焦点时立刻补一次，否则 Files 里的 Git 区域一进来是旧的。
    const refreshNow = () => refreshGit({ quiet: true, cwd: terminalCwd(activeRef.current) })
    const onVisibility = () => {
      if (document.visibilityState === 'visible') refreshNow()
    }
    window.addEventListener('focus', refreshNow)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', refreshNow)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [activeRef, refreshGit, terminalCwd, view])
  // 切到文件视图时也立刻刷一次：Git 区域是进来就要看的，不能等下一次轮询。
  useEffect(() => {
    if (view !== 'files') return
    refreshGit({ quiet: true, cwd: terminalCwd(activeRef.current) })
  }, [view, activeRef, refreshGit, terminalCwd])
  // 一轮跑完，agent 刚改过的文件要立刻反映到顶栏徽标上：等下一个 20s 的 TTL
  // 太迟钝，而这时候用户正盯着图标看「它到底改了多少」。
  const activeRunning = !!notifications.states?.[activeId]?.running
  const wasRunningRef = useRef(false)
  useEffect(() => {
    if (wasRunningRef.current && !activeRunning) {
      refreshGit({ quiet: true, cwd: terminalCwd(activeRef.current), forceCounts: true })
    }
    wasRunningRef.current = activeRunning
  }, [activeRunning, activeRef, refreshGit, terminalCwd])
  // 仓库的变化由宿主推过来（见 host/git-watch.js）：`.git` 那一路管提交 / 切分支 / 暂存，
  // 工作区那一路管「有文件被改了」（agent、终端、别的编辑器）。两者都是 `git:changed`，
  // 底栏分支与顶栏徽标立刻跟上，不用等上面那一轮 10s。
  useEffect(() => {
    const off = window.mica.git?.onChanged?.((payload) => {
      const root = payload?.root
      const known = gitRef.current.status?.root
      if (!root || (known && root !== known)) return
      // 徽标那 20s TTL 是给轮询用的：仓库真变了就该重算，别拿旧数字顶。
      gitCountsAt.current = { cwd: null, at: 0 }
      // forceCounts 同时绕过「刚读过就不重复读」那条捷径：推送说明确实变了。
      void refreshGit({
        quiet: true,
        cwd: terminalCwd(activeRef.current),
        forceCounts: true,
        invalidateCounts: false
      })
    })
    return () => off?.()
  }, [activeRef, refreshGit, terminalCwd])
  // 主窗口自己订阅当前会话的仓库。`git:watch` 以前只有编辑器页在订阅，聊天视图下没人
  // 打开编辑器时，`.git` 变了不会有任何推送，提交 / 暂存只能等轮询。宿主按仓库引用计数，
  // 和编辑器页看同一个仓库时共用同一份 watcher（不会多开一条）。
  const gitWatchRoot =
    git.terminalId && git.terminalId === activeId ? git.status?.root || null : null
  useEffect(() => {
    if (!gitWatchRoot) return undefined
    void window.mica.git?.watch?.(gitWatchRoot)?.catch?.(() => {})
    return () => {
      void window.mica.git?.unwatch?.(gitWatchRoot)?.catch?.(() => {})
    }
  }, [gitWatchRoot])

  const askText = useCallback(
    (title, initial = '', hint = '') =>
      new Promise((resolve) => {
        promptResolver.current = resolve
        setPrompt({ title, initial, hint })
      }),
    []
  )
  const closePrompt = (value) => {
    setPrompt(null)
    promptResolver.current?.(value)
    promptResolver.current = null
  }
  const branchChanged = useCallback(
    async (status) => {
      setGit((current) => ({
        ...current,
        status: status || current.status,
        repository: null,
        branch: null,
        loading: true
      }))
      await filesRef.current?.reloadAfterGitChange(status?.root || gitRef.current.status?.root)
    },
    [gitRef]
  )

  const createTerminal = useCallback(
    (options = {}) => {
      const current = nodesRef.current
      const target = '#'
      const id = uid('term')
      const resumeSessionId =
        typeof options.resumeSessionId === 'string' ? options.resumeSessionId.trim() : ''
      const cwd = typeof options.cwd === 'string' && options.cwd.trim() ? options.cwd.trim() : null
      const groupId =
        typeof options.groupId === 'string' && options.groupId ? options.groupId : null
      // 复用已经存在的空草稿：连点 New Session 会攒出一摞没输入过任何内容的空会话
      // （判定见 pickReusableDraft），已经有一个空的就切过去，不再造第二个。
      if (!resumeSessionId && !options.forceNew) {
        const reusable = pickReusableDraft(current, {
          drafts: uiStateKeys().drafts,
          cwd,
          groupId,
          draftGroups: draftGroupsRef.current,
          isRunning: (nodeId) => !!notificationStatesRef.current?.[nodeId]?.running
        })
        if (reusable) {
          setSelectedId(reusable.id)
          setActiveId(reusable.id)
          setNodes((items) =>
            items.map((item) =>
              item.id === reusable.id ? { ...item, lastActiveAt: Date.now() } : item
            )
          )
          return reusable.id
        }
      }
      const count = current.filter((node) => node.type === 'terminal').length + 1
      const text =
        typeof options.text === 'string' && options.text.trim()
          ? options.text.trim()
          : `新对话 ${count}`
      setNodes((items) => {
        return [
          ...items,
          {
            id,
            parent: target,
            text,
            type: 'terminal',
            sessionId: resumeSessionId || null,
            command: null,
            cwd,
            lastActiveAt: Date.now(),
            state: { opened: false, selected: false }
          }
        ]
      })
      if (groupId) {
        // 恢复已有会话时归属可以立刻落盘；新草稿要等它拿到 sessionId 再绑定
        if (resumeSessionId)
          window.mica.stats
            .moveSession(resumeSessionId, 'project', groupId)
            .then(refreshSidebar)
            .catch((error) => console.error('assign session to project failed', error))
        else setDraftGroups((prev) => ({ ...prev, [id]: groupId }))
      }
      setSelectedId(id)
      setActiveId(id)
      return id
    },
    [refreshSidebar, draftGroupsRef, nodesRef, notificationStatesRef]
  )

  const createRightTerm = useCallback(
    (target = {}) => {
      const chatId = target.chatId || activeRef.current
      if (!chatId) return
      const id = uid('rt')
      rightTermActivityRef.current.set(id, Date.now())
      const cwd = target.cwd || terminalCwd(chatId) || recentChatCwd() || null
      // 用户自己在目录选择器里指定的路径不再跟着会话 cwd 走（见 staleRightTermIds）。
      const pinned = target.pinned === true
      // 终端是在当前会话的上下文里开的，记下归属会话，左侧会话树才能标出
      // 「这个会话有终端在跑」（右侧终端本身不在 nodes 里，只能靠这份映射关联）。
      const sessionId =
        target.sessionId || nodesRef.current.find((node) => node.id === chatId)?.sessionId || null
      setRightTermsByChat((prev) => {
        const list = prev[chatId] || []
        return {
          ...prev,
          [chatId]: [
            ...list,
            {
              id,
              text: `终端 ${list.length + 1}`,
              cwd,
              type: 'terminal',
              sessionId,
              command: null,
              ...(pinned ? { pinned: true } : {})
            }
          ]
        }
      })
      setRightActiveTermByChat((prev) => ({ ...prev, [chatId]: id }))
      setTerminalOpen(true)
    },
    [activeRef, nodesRef, setTerminalOpen, terminalCwd]
  )

  // 面板顶栏的「+」：在当前标签的目录里再开一个。当前标签是用户手动指定过目录的，
  // 新标签也留在那个目录（不然它会被会话 cwd 的跟随逻辑立刻拉回去）。
  const createRightTermHere = useCallback(() => {
    const chatId = activeRef.current
    if (!chatId) return
    const list = rightTermsByChatRef.current[chatId] || []
    const termId = activeRightTermId(list, rightActiveTermByChatRef.current[chatId])
    const term = list.find((item) => item.id === termId)
    createRightTerm({ cwd: term?.cwd || null, pinned: term?.pinned === true })
  }, [activeRef, createRightTerm, rightActiveTermByChatRef, rightTermsByChatRef])

  const closeRightTerm = useCallback(
    (id) => {
      const current = rightTermsByChatRef.current
      const owner = Object.keys(current).find((chatId) =>
        current[chatId].some((term) => term.id === id)
      )
      if (!owner) return
      const remaining = current[owner].filter((term) => term.id !== id)
      rightTermActivityRef.current.delete(id)
      setRightTermsByChat((prev) => ({ ...prev, [owner]: remaining }))
      setRightActiveTermByChat((prev) =>
        prev[owner] === id ? { ...prev, [owner]: remaining[0]?.id ?? null } : prev
      )
      terminalRef.current
        ?.dispose(id)
        .catch((error) => console.error('dispose right term failed', error))
    },
    [rightTermsByChatRef]
  )
  const rightTermCwd = useCallback(
    (id) => allRightTermsRef.current.find((item) => item.id === id)?.cwd || null,
    [allRightTermsRef]
  )
  // 会话路径变化后把该会话下「空闲」的终端重新加载到新目录：dispose 掉旧 PTY
  // 再按新 cwd 重开，TerminalHost 的 activate 会读更新后的 resolveCwd。
  const respawnRightTerm = useCallback(async (chatId, termId, cwd, { pinned = false } = {}) => {
    setRightTermsByChat((prev) => {
      const list = prev[chatId]
      if (!list) return prev
      let changed = false
      const next = list.map((term) => {
        if (term.id !== termId) return term
        const nextPinned = pinned || term.pinned === true
        if (term.cwd === cwd && nextPinned === (term.pinned === true)) return term
        changed = true
        return { ...term, cwd, ...(nextPinned ? { pinned: true } : {}) }
      })
      return changed ? { ...prev, [chatId]: next } : prev
    })
    await terminalRef.current?.dispose(termId)
    // 目录直接交给这一次 create：不要赌 setState 已经在 IPC 回来前提交，
    // 否则新 shell 可能还是从旧目录起来。
    await terminalRef.current?.activate(termId, { cwd })
  }, [])

  /**
   * 终端面板左上角的目录按钮：换的是这条终端自己的目录，不碰会话 cwd。
   *
   * 空闲就地把 shell 换到新目录（标签不动），有前台进程时另开一个标签——
   * 换个目录不该把用户正在跑的进程杀掉。
   */
  const applyRightTermCwd = useCallback(
    async (dir) => {
      const chatId = activeRef.current
      if (!chatId) return false
      const list = rightTermsByChatRef.current[chatId] || []
      const termId = activeRightTermId(list, rightActiveTermByChatRef.current[chatId])
      const term = list.find((item) => item.id === termId)
      const nextCwd = normalizeCwd(dir)
      if (!term || !nextCwd) return false
      setTermCwdError('')
      try {
        const check = await window.mica.chat.checkCwd(nextCwd)
        if (check?.exists === false) {
          setTermCwdError('这个目录不存在或已被移动，请重新选择。')
          return false
        }
      } catch {
        // 浏览器宿主没有目录校验：交给 PTY 自己回退到可用目录。
      }
      // 实时查一次前台进程；查不到就沿用通知状态里那份稍慢的标记。
      let running = !!notificationStatesRef.current?.[termId]?.processRunning
      try {
        const foreground = await window.mica.terminal.foreground(termId)
        // 宿主没有这条能力（Web 运行时）时会回 undefined：这时保留通知状态里的
        // 判断，别把「已知在跑」覆盖成 false。
        if (typeof foreground?.running === 'boolean') running = foreground.running
      } catch {
        // 保持上面的判断
      }
      const action = terminalCwdSwitch(term, nextCwd, running)
      if (action === 'none') return true
      if (action === 'new-tab') {
        createRightTerm({ chatId, cwd: nextCwd, pinned: true })
        setUiState('recentCwds', withRecentCwd(uiStateKeys().recentCwds, nextCwd))
        showToast('这个终端里还有程序在跑，已在新终端中打开')
        return true
      }
      try {
        await respawnRightTerm(chatId, termId, nextCwd, { pinned: true })
        setUiState('recentCwds', withRecentCwd(uiStateKeys().recentCwds, nextCwd))
      } catch (error) {
        setTermCwdError(error instanceof Error ? error.message : '切换终端目录失败')
        return false
      }
      return true
    },
    [
      activeRef,
      createRightTerm,
      notificationStatesRef,
      respawnRightTerm,
      rightActiveTermByChatRef,
      rightTermsByChatRef,
      showToast
    ]
  )

  // 移动端键栏：走 xterm 自己的输入通道（term.input → onData），与键盘敲出来的
  // 字符同一条路，不要绕过去直写 PTY。
  const sendTerminalKey = useCallback((data) => {
    terminalRef.current?.input(data)
  }, [])
  // 面板终端的活动时间（敲键、翻页、点选）只喂给定时回收，不进 state。
  const touchRightTerm = useCallback((id) => {
    rightTermActivityRef.current.set(id, Date.now())
  }, [])
  // 打开终端面板时至少要有一个终端，否则用户还得先手动新建第一个。
  const openTerminalPanel = useCallback(() => {
    if (rightTerms.length === 0) createRightTerm()
    else setTerminalOpen(true)
  }, [createRightTerm, rightTerms.length, setTerminalOpen])
  // 顶栏终端图标 / Ctrl+`：来回切换面板的显示与隐藏。
  const toggleTerminalPanel = useCallback(() => {
    if (terminalOpen) setTerminalOpen(false)
    else openTerminalPanel()
  }, [openTerminalPanel, setTerminalOpen, terminalOpen])
  // 编辑器视图里这一组（顶栏图标、Ctrl+`）管的是编辑器终端，见 EditorTerminal。
  const toggleActiveTerminal = useCallback(() => {
    if (view === 'files') toggleEditorTerminalOpen()
    else toggleTerminalPanel()
  }, [toggleTerminalPanel, view])

  // 终端面板是会话的附属视图：切到还没有终端的会话时补一个，路径即该会话的 cwd，
  // 否则切过去只能看到一片空白。只在面板真正可见时才补，免得用户点过的每个
  // 会话都被拉起一个 PTY。
  useEffect(() => {
    if (!activeId || !terminalVisible) return
    if ((rightTermsByChatRef.current[activeId] || []).length > 0) return
    createRightTerm()
  }, [activeId, createRightTerm, rightTermsByChatRef, terminalVisible])

  // 会话路径（底部状态栏切换 cwd、恢复会话）变化后，该会话下空闲的终端重新加载
  // 到新目录；有前台进程在跑的保持不动。
  const activeChatCwd = terminalCwd(activeId)
  useEffect(() => {
    if (!activeId || !activeChatCwd) return
    const terms = rightTermsByChatRef.current[activeId] || []
    const stale = staleRightTermIds(terms, activeChatCwd, notificationStatesRef.current)
    for (const id of stale) respawnRightTerm(activeId, id, activeChatCwd)
  }, [activeChatCwd, activeId, notificationStatesRef, respawnRightTerm, rightTermsByChatRef])

  // 会话关闭后它名下的终端一起回收：右侧终端不在工作区 nodes 里，只能按归属会话
  // 判断，否则那些 PTY 会一直挂到进程退出。
  useEffect(() => {
    const alive = new Set(nodes.map((node) => node.id))
    const orphaned = Object.keys(rightTermsByChatRef.current).filter((chatId) => !alive.has(chatId))
    if (orphaned.length === 0) return
    const termIds = orphaned.flatMap((chatId) =>
      rightTermsByChatRef.current[chatId].map((term) => term.id)
    )
    setRightTermsByChat((prev) => {
      const next = { ...prev }
      for (const chatId of orphaned) delete next[chatId]
      return next
    })
    for (const id of termIds) {
      terminalRef.current
        ?.dispose(id)
        .catch((error) => console.error('dispose right term failed', error))
    }
  }, [nodes, rightTermsByChatRef])

  // 会话关掉后它那条「终端面板是否展开」也要删掉：键是对话节点 id，不清理的话这张表
  // 会随用随攒。只清「这一页见过、现在没了」的 id——另一个窗口刚建出来的页签还要靠它
  // 记住状态，按当前 nodes 全量比对会把那边刚写的条目误删。
  const liveNodeIdsRef = useRef(new Set())
  useEffect(() => {
    const alive = new Set(nodes.map((node) => node.id))
    const gone = [...liveNodeIdsRef.current].filter((id) => !alive.has(id))
    liveNodeIdsRef.current = alive
    if (gone.length === 0) return
    setUiStateEntries('terminalOpenByChat', Object.fromEntries(gone.map((id) => [id, null])))
  }, [nodes])

  // 右侧终端是每个会话一组真 PTY，应用开着不放会越积越多，所以定时回收：8h 没被
  // 碰过的会话、以及 8h 没有任何活动的终端都释放，下次切过去再按需重开。当前正在
  // 看的会话整组跳过——回收要悄悄做，不能当面把用户看着的终端关掉。
  useEffect(() => {
    const timer = window.setInterval(() => {
      const now = Date.now()
      const states = notificationStatesRef.current
      const activityAt = Object.fromEntries(rightTermActivityRef.current)
      const reclaim = []
      for (const [chatId, terms] of Object.entries(rightTermsByChatRef.current)) {
        if (chatId === activeRef.current) continue
        const node = nodesRef.current.find((item) => item.id === chatId)
        const session = node?.sessionId
          ? sessionsRef.current.find((row) => row.id === node.sessionId)
          : null
        const ids = reclaimableRightTermIds({
          terms,
          lastUsedAt: Math.max(Number(node?.lastActiveAt) || 0, Number(session?.updatedAtMs) || 0),
          activityAt,
          states,
          now
        })
        if (ids.length > 0) reclaim.push([chatId, new Set(ids)])
      }
      if (reclaim.length === 0) return
      for (const [, ids] of reclaim) {
        for (const id of ids) {
          rightTermActivityRef.current.delete(id)
          terminalRef.current
            ?.dispose(id)
            .catch((error) => console.error('reclaim right term failed', error))
        }
      }
      setRightTermsByChat((prev) => {
        const next = { ...prev }
        for (const [chatId, ids] of reclaim) {
          const remaining = (prev[chatId] || []).filter((term) => !ids.has(term.id))
          if (remaining.length > 0) next[chatId] = remaining
          else delete next[chatId]
        }
        return next
      })
    }, TERMINAL_PANEL_SWEEP_MS)
    return () => window.clearInterval(timer)
  }, [activeRef, nodesRef, notificationStatesRef, rightTermsByChatRef, sessionsRef])

  const createSession = useCallback(
    (cwd = null) => {
      setView('chat')
      createTerminal({ cwd: cwd || terminalCwd(activeRef.current) || recentChatCwd() || null })
    },
    [activeRef, createTerminal, terminalCwd]
  )

  // 分组里新建会话：只用本机使用过且仍然存在的目录；共享分组不是目录映射。
  const createSessionInGroup = useCallback(
    async (groupId) => {
      if (!groupId) return
      const node = nodesRef.current.find((item) => item.id === activeRef.current)
      const activeSession =
        node?.sessionId && sessionsRef.current.find((item) => item.id === node.sessionId)
      const candidates = [
        resolveGroupCwd(projectsRef.current, sessionsRef.current, groupId),
        !node?.sessionId || (activeSession && !activeSession.remoteSource)
          ? terminalCwd(node?.id)
          : null,
        recentChatCwd()
      ]
      let cwd = null
      for (const candidate of new Set(candidates.filter(Boolean))) {
        try {
          if ((await window.mica.chat.checkCwd(candidate))?.exists === true) {
            cwd = candidate
            break
          }
        } catch {
          /* A missing or unavailable directory isn't a local default. */
        }
      }
      if (!projectsRef.current.groups.some((group) => group.id === groupId)) return
      setView('chat')
      createTerminal({ cwd, groupId })
    },
    [activeRef, createTerminal, nodesRef, projectsRef, sessionsRef, terminalCwd]
  )

  const moveDraft = useCallback((nodeId, target = {}) => {
    const groupId = target.section === 'project' ? target.groupId || null : null
    setDraftGroups((prev) => {
      const next = { ...prev }
      if (groupId) next[nodeId] = groupId
      else delete next[nodeId]
      return next
    })
  }, [])

  const createGroup = useCallback(
    async (parentId) => {
      const name = await askText(parentId ? '新建子分组' : '新建分组', '')
      if (!name || !name.trim()) return
      const seq = beginSidebarMutation()
      return trackSidebarTask(window.mica.stats.createProjectGroup(name.trim(), parentId || null))
        .then((result) => {
          if (seq !== sidebarMutationSeq.current) return
          if (!applySidebarLayout({ projects: result })) return refreshSidebar()
        })
        .catch((error) => {
          showToast(error?.message || '创建分组失败', true)
          if (seq === sidebarMutationSeq.current) refreshSidebar()
        })
    },
    [applySidebarLayout, askText, beginSidebarMutation, refreshSidebar, showToast, trackSidebarTask]
  )

  const renameGroup = useCallback(
    (groupId, name) => {
      const seq = beginSidebarMutation()
      setProjects((current) => renameGroupLocally(current, groupId, name))
      return trackSidebarTask(window.mica.stats.renameProjectGroup(groupId, name))
        .then((result) => {
          if (seq !== sidebarMutationSeq.current) return
          if (!applySidebarLayout({ projects: result })) return refreshSidebar()
        })
        .catch((error) => {
          showToast(error?.message || '重命名分组失败', true)
          if (seq === sidebarMutationSeq.current) refreshSidebar()
        })
    },
    [applySidebarLayout, beginSidebarMutation, refreshSidebar, showToast, trackSidebarTask]
  )

  /** 拖拽嵌套：分组换父级，parentId 为 null 即移回根。 */
  const moveGroup = useCallback(
    (groupId, parentId = null, placement = null) => {
      const seq = beginSidebarMutation()
      setProjects((current) => moveGroupLocally(current, groupId, parentId, placement))
      return trackSidebarTask(window.mica.stats.moveProjectGroup(groupId, parentId, placement))
        .then((result) => {
          if (seq !== sidebarMutationSeq.current) return
          if (!applySidebarLayout({ projects: result })) return refreshSidebar()
        })
        .catch((error) => {
          showToast(error?.message || '移动分组失败', true)
          if (seq === sidebarMutationSeq.current) refreshSidebar()
        })
    },
    [applySidebarLayout, beginSidebarMutation, refreshSidebar, showToast, trackSidebarTask]
  )

  const deleteGroup = useCallback(
    async (groupId) => {
      const group = projectsRef.current?.groups?.find((item) => item.id === groupId)
      if (
        !(await confirmAction(
          `确定删除分组「${group?.name || ''}」及其子分组吗？组内会话会回到 Recent。`
        ))
      )
        return
      const seq = beginSidebarMutation()
      return trackSidebarTask(window.mica.stats.deleteProjectGroup(groupId))
        .then((result) => {
          if (seq !== sidebarMutationSeq.current) return
          if (!applySidebarLayout({ projects: result })) return refreshSidebar()
        })
        .catch((error) => {
          showToast(error?.message || '删除分组失败', true)
          if (seq === sidebarMutationSeq.current) refreshSidebar()
        })
    },
    [
      applySidebarLayout,
      beginSidebarMutation,
      projectsRef,
      refreshSidebar,
      showToast,
      trackSidebarTask
    ]
  )

  const createDocument = useCallback(async () => {
    try {
      const list = await trackSidebarTask(window.mica.documents.create())
      applyDocuments(list)
      // 新建的那份排在顺序表头部（见 host/documents.js），交给侧栏直接进重命名
      return Array.isArray(list) ? (list[0] ?? null) : null
    } catch (error) {
      console.error('create document failed', error)
      showToast(error?.message || '新建文本文件失败', true)
      return null
    }
  }, [applyDocuments, showToast, trackSidebarTask])

  /**
   * 侧栏 Recent 里的文本文件：点开就占住主区（对话右边那块），左侧列表照旧在那儿。
   * 走的是 `view === 'files'` 那条编辑器视图会更省事，但那一层铺满整窗、把侧栏也盖住，
   * 打开一份笔记就找不到刚点的那一行了。
   */
  const openDocumentFile = useCallback(
    (doc) => {
      if (!doc?.path) return
      closeMobileDrawer()
      setOpenDocument(doc)
    },
    [closeMobileDrawer]
  )

  const renameDocument = useCallback(
    (id, name) =>
      documentAction(async () => {
        const list = await window.mica.documents.rename(id, name)
        // 打开中的那份要跟着换路径：文件名就是 id，不换的话编辑器还在往旧文件名里保存
        const next = Array.isArray(list)
          ? list.find((doc) => doc.name === String(name ?? '').trim())
          : null
        if (next) setOpenDocument((current) => (current?.id === id ? next : current))
        return list
      }, '重命名文件失败'),
    [documentAction]
  )

  const deleteDocument = useCallback(
    async (id) => {
      const doc = documentsRef.current.find((item) => item.id === id)
      if (!(await confirmAction(`确定删除「${doc?.name || id}」吗？文件会进废纸篓。`))) return
      setOpenDocument((current) => (current?.id === id ? null : current))
      await documentAction(() => window.mica.documents.delete(id), '删除文件失败')
    },
    [documentAction, documentsRef]
  )

  const reorderDocuments = useCallback(
    (ids) => {
      // 先按拖出来的顺序画，再让宿主落盘：拖动的手感不能等一次 IPC 往返
      setDocuments((current) => {
        const byId = new Map(current.map((doc) => [doc.id, doc]))
        const ordered = ids.map((id) => byId.get(id)).filter(Boolean)
        const seen = new Set(ordered.map((doc) => doc.id))
        return [...ordered, ...current.filter((doc) => !seen.has(doc.id))]
      })
      void documentAction(() => window.mica.documents.order(ids), '调整文件顺序失败')
    },
    [documentAction]
  )

  const selectNode = useCallback(
    (node, activate = true) => {
      // 主区可能正停在一份文本文件上：选中任意一条会话/草稿都算回到对话
      setOpenDocument(null)
      setSelectedId(node.id)
      // 选中终端节点时始终激活右侧 Panel 的终端，确保 PTY 会话跟随
      if (activate && node.type === 'terminal') {
        terminalRef.current
          ?.activate(node.id)
          .catch((activateError) => console.error('activate terminal failed', activateError))
      }
      if (activate && node.type === 'terminal') {
        if (view !== 'chat') setView('chat')
        setActiveId(node.id)
        setNodes((items) =>
          items.map((item) => (item.id === node.id ? { ...item, lastActiveAt: Date.now() } : item))
        )
      }
    },
    [view]
  )

  /**
   * 把一条刚打开的会话在左侧树里露出来：侧栏收着就先展开，再给 SessionTree 发一次
   * `reveal` 意图（展开挡住它的分区 / 分组 / 父会话 / Recent 分页，滚进视野并闪一下）。
   * 手机上的侧栏是覆盖式抽屉，自动弹开会盖住对话，所以不在这里展开。
   */
  const revealSessionInSidebar = useCallback(
    (sessionId) => {
      if (!sessionId || isMobile) return
      if (sidebarCollapsed) setSidebarCollapsed(false)
      sendSidebarIntent({ kind: 'reveal', sessionId })
    },
    [isMobile, sendSidebarIntent, sidebarCollapsed]
  )

  const openSession = useCallback(
    (session, options) => {
      if (!session?.id) return null
      if (session.interrupted) {
        setAcknowledgedInterruptions((previous) => ({
          ...previous,
          [session.id]: session.updatedAtMs
        }))
      }
      setView('chat')
      // 主区可能正停在一份文本文件上：点会话就是回对话
      setOpenDocument(null)
      const existing = nodesRef.current.find(
        (node) => node.type === 'terminal' && node.sessionId === session.id
      )
      if (existing) selectNode(existing)
      const nodeId =
        existing?.id ||
        createTerminal({
          resumeSessionId: session.id,
          text: session.title || session.id,
          cwd: session.cwd || null
        })
      // 从侧栏之外打开的会话（插件页的「查看会话」、⌘P、分叉、嵌入式对话……）都走
      // 这里：统一把它在左侧展开并滚进视野，不能只在某一个入口里补。
      if (options?.reveal !== false) revealSessionInSidebar(session.id)
      const tokens = Array.isArray(options?.find) ? options.find.filter(Boolean) : []
      if (nodeId && tokens.length) {
        findRequestSeqRef.current += 1
        setFindRequest({ nodeId, tokens, nonce: findRequestSeqRef.current })
      }
      return nodeId || null
    },
    [createTerminal, nodesRef, revealSessionInSidebar, selectNode]
  )

  const forkSession = useCallback(
    async (sessionId) => {
      if (!sessionId) return
      try {
        const forked = await window.mica.chat.fork(sessionId)
        refreshSessions()
        openSession(forked)
      } catch (error) {
        showToast(`分叉会话失败：${error?.message || String(error)}`, true)
      }
    },
    [openSession, refreshSessions, showToast]
  )

  /**
   * 「分享链接」：拼一条指向这个会话的地址（会话 id 本身就是凭据）**直接复制到剪贴板**，
   * 只用底部一行提示告诉用户结果——不再弹窗（弹窗里还得再点一次「复制」，多一步）。
   *
   * 地址由运行时给（网卡上的局域网地址 + 运行时端口 + /share，或配置的公网地址），
   * **不能用 `window.location.origin`**：本机窗口的 origin 是回环地址（端口还是当前那台
   * 运行时的），发给别人
   * 等于让他连自己的机器。打开的人落在 /share 上，看到的是这条会话（不画左侧会话列表）。
   *
   * 顺手把这条会话登记进「分享链接列表」（/share 那页），否则别人打开分享页面
   * 只会看到一张空列表。登记失败不影响链接本身（它已经能打开了），只记一条日志。
   *
   * 复制失败要如实说（局域网 http 下剪贴板 API 可能不存在），不要假报成功——用户以为
   * 复制了、发出去的却是上一次的内容。
   */
  const shareSession = useCallback(
    async (sessionId) => {
      if (!sessionId) return
      showToast('正在生成分享链接…')
      try {
        const info = await window.mica.access.info()
        const url = sessionShareUrl(info?.shareBaseUrl, sessionId)
        if (!url) {
          showToast(
            '没有可用的分享地址：请确认运行时已开启分享（--no-share 会关掉它），或设置 MICA_DESKTOP_PUBLIC_URL',
            true
          )
          return
        }
        await window.mica.share.add(sessionId).catch((error) => {
          console.error('登记分享链接失败', error)
        })
        const ok = await copyText(url)
        if (ok === false) showToast(`复制失败，请手动复制：${url}`, true)
        else showToast('分享链接已复制到剪贴板')
      } catch (error) {
        showToast(`生成分享链接失败：${error?.message || error}`, true)
      }
    },
    [showToast]
  )

  const closeTab = useCallback(
    (node) => {
      const current = nodesRef.current
      const next = removeNode(current, node.id)
      setNodes((items) => removeNode(items, node.id))
      setDraftGroups((prev) => {
        if (!prev[node.id]) return prev
        const updated = { ...prev }
        delete updated[node.id]
        return updated
      })
      // 页签没了，它那份没发出去的草稿也一起丢掉（否则会一直挂在界面状态里）。
      setUiStateEntries('drafts', { [node.id]: null })
      if (node.id === activeRef.current) {
        const terminal = next.find((item) => item.type === 'terminal')
        setActiveId(terminal?.id || null)
        setSelectedId(terminal?.id || null)
      }
      terminalRef.current
        ?.dispose(node.id)
        .catch((error) => console.error('dispose terminal failed', error))
      window.mica.chat
        .dispose(node.id)
        .catch((error) => console.error('dispose chat failed', error))
      setView('chat')
    },
    [activeRef, nodesRef]
  )

  const closeTerminal = useCallback(
    (nodeId) => {
      const node = nodesRef.current.find((item) => item.id === nodeId && item.type === 'terminal')
      if (node) closeTab(node)
    },
    [closeTab, nodesRef]
  )

  /**
   * 删除一个会话：二次确认后连同磁盘上的会话记录一起删掉（置顶 / 项目归属 / 手动排序
   * 由 host 在同一次调用里清理），再把它的标签页关掉。会话正在跑时 host 会拒绝。
   */
  const deleteSession = useCallback(
    async (sessionId) => {
      const title = sessionsRef.current.find((item) => item.id === sessionId)?.title
      if (
        !(await confirmAction(
          `确定删除对话「${title || sessionId}」？该会话在所有可用位置都会被移除，且无法恢复。`
        ))
      )
        return
      const seq = beginSidebarMutation()
      let deleted
      try {
        deleted = await trackSidebarTask(window.mica.stats.deleteSession(sessionId))
      } catch (error) {
        await alertAction(`删除对话失败：${error?.message || error}`)
        if (seq === sidebarMutationSeq.current) refreshSidebar()
        return
      }
      if (seq === sidebarMutationSeq.current) {
        if (!applySidebarLayout(deleted)) refreshSidebar()
      }
      const node = nodesRef.current.find(
        (item) => item.type === 'terminal' && item.sessionId === sessionId
      )
      if (node) closeTab(node)
      refreshSessions()
    },
    [
      applySidebarLayout,
      beginSidebarMutation,
      closeTab,
      nodesRef,
      refreshSessions,
      refreshSidebar,
      sessionsRef,
      trackSidebarTask
    ]
  )

  /** 草稿（还没绑定真实会话）只活在进程内，删除就是丢掉这个标签页。 */
  const deleteDraft = useCallback(
    async (nodeId) => {
      if (!(await confirmAction('确定删除这个新对话？'))) return
      closeTerminal(nodeId)
    },
    [closeTerminal]
  )

  const terminalNodes = useMemo(() => nodes.filter((node) => node.type === 'terminal'), [nodes])
  // 侧栏切会话时把目标记成「最近用过」，同时把已关掉的页签剔掉（缓存顺序只用于淘汰，
  // 渲染顺序另取工作区节点顺序，见 chat-cache.js 的 cachedChatNodes）。
  // 两件事必须在**同一次更新**里做：分成两个 effect 时，「剔掉已关节点」那一步可能拿着
  // 上一轮的节点列表跑，把刚切过去的 activeId 一起剔掉，于是缓存里只剩一个会话、
  // 切走再切回又变成卸载重建（状态照样丢）。
  useEffect(() => {
    pruneCachedTranscripts(terminalNodes.map((node) => node.id))
    setChatCache((previous) =>
      nextChatCache(
        pruneChatCache(
          previous,
          terminalNodes.map((node) => node.id)
        ),
        activeId
      )
    )
  }, [activeId, terminalNodes])

  const cachedChats = useMemo(() => {
    // The cache state is updated in an effect after activeId changes. Include
    // the new active node in this render too, so switching sessions never
    // paints an empty main area for one frame before the cached instance is
    // mounted.
    const visibleCache =
      activeId && !chatCache.includes(activeId) ? [...chatCache, activeId] : chatCache
    return cachedChatNodes(visibleCache, terminalNodes)
  }, [activeId, chatCache, terminalNodes])
  const activeNode = useMemo(
    () => terminalNodes.find((node) => node.id === activeId) || null,
    [terminalNodes, activeId]
  )
  const activeSessionRow = useMemo(
    () =>
      activeNode?.sessionId
        ? sessions.find((session) => session.id === activeNode.sessionId) || null
        : null,
    [activeNode?.sessionId, sessions]
  )
  // 「运行电脑」打开的是同一个 origin 上的新窗口，窗口自己的地址带着 `remoteMachine`。
  // 这里只负责窗口标题：页面内的身份提示在输入框上方的「运行电脑」按钮上。
  // 机器名优先用会话归属里的那份（改名后仍准确），其次才是打开窗口时带上的显示名。
  const [remoteWindowId] = useState(() => remoteWindowInfo(window.location.search)?.id || '')
  const remoteWindow = useMemo(() => {
    if (!remoteWindowId) return null
    const info = remoteWindowInfo(window.location.search)
    if (!info) return null
    const sessionName =
      activeSessionRow?.remoteSource?.machineId === info.id
        ? activeSessionRow.remoteSource.machineName
        : ''
    return {
      ...info,
      name: sessionName || info.name || `${info.id.slice(0, 8)}…`
    }
  }, [activeSessionRow, remoteWindowId])
  // 分享链接打开的是某个具体会话：浏览器标签标题跟着会话名走，而不是固定的站点名。
  const shareSessionTitle = shareView
    ? String(activeSessionRow?.title || activeNode?.text || '').trim()
    : ''
  useEffect(() => {
    if (!shareView || !shareSessionTitle) return
    document.title = shareSessionTitle
  }, [shareView, shareSessionTitle])
  // 窗口标题是 macOS 标题栏里唯一能写的字：把机器名放进去，多开几台电脑时一眼分得出。
  useEffect(() => {
    if (!remoteWindow || shareView) return
    document.title = `${remoteWindow.name} — Mica Code`
  }, [remoteWindow, shareView])
  // 顶栏图标按「当前这条会话」归属：只显示这条会话自己开的窗口，切走就一起消失。
  // 没有归属的窗口不在这里出现——主进程会直接把它们销毁（归属是图标的唯一依据）。
  const activeBrowsers = useMemo(() => nodeBrowsers(browsers, activeNode), [browsers, activeNode])
  // 顶栏那一枚浏览器按钮下拉里的「新建浏览器窗口」就是这里：给当前会话新建一扇并直接显示
  // （人点了就是要看）。归属写会话 id，与 agent 建窗口时同一套——不这样写，新建的窗口就不会
  // 归到这条会话下，顶栏按钮里也看不到它。
  const createBrowser = useCallback(() => {
    const owner = String(activeNode?.sessionId || activeNode?.id || '')
    if (!owner) return
    window.mica.browserControl
      .create({ owner })
      .then((result) => {
        applyBrowsers(result?.browsers)
        // 没有浏览器宿主（纯 web 运行时）时接口不会报错，只回 available: false
        if (result?.available === false) showToast('当前环境没有受控浏览器，新建不了窗口', true)
      })
      .catch((error) => {
        console.error('create browser failed', error)
        showToast(`新建浏览器窗口失败：${error?.message || error}`, true)
      })
  }, [activeNode, applyBrowsers, showToast])
  const activeTerminals = useMemo(
    () => nodeTerminals(terminals, activeNode),
    [terminals, activeNode]
  )
  // 会话调用浏览器/终端接口时对应那枚图标闪一下（`browser:activity` / `terminal:activity`）：
  // 事件带 owner，只有本会话自己的图标会亮。计数而不是布尔：连着两次调用要各闪一次，
  // 图标按这个号重挂，动画才会从头再播。
  const flashControl = useCallback((kind, id) => {
    const key = `${kind}:${id}`
    clearTimeout(controlFlashTimers.current.get(key))
    setControlFlashes((prev) => ({ ...prev, [key]: (prev[key] || 0) + 1 }))
    const timer = setTimeout(() => {
      controlFlashTimers.current.delete(key)
      setControlFlashes((prev) => {
        if (!prev[key]) return prev
        const next = { ...prev }
        delete next[key]
        return next
      })
    }, CONTROL_FLASH_MS)
    controlFlashTimers.current.set(key, timer)
  }, [])

  useEffect(() => {
    const offBrowser = window.mica.browserControl.onActivity?.((activity) => {
      if (isOwnedByNode(activity, activeNode)) flashControl('browser', activity.id)
    })
    const offTerminal = window.mica.terminalControl.onActivity?.((activity) => {
      if (isTerminalOwnedByNode(activity, activeNode)) flashControl('terminal', activity.id)
    })
    return () => {
      offBrowser?.()
      offTerminal?.()
    }
  }, [activeNode, flashControl])

  useEffect(
    () => () => {
      for (const timer of controlFlashTimers.current.values()) clearTimeout(timer)
      controlFlashTimers.current.clear()
    },
    []
  )

  /**
   * 顶栏图标只对应已经在跑的终端（和受控浏览器一样，没有会话就不出现）：
   * 点击显示/隐藏它的窗口，关闭语义是隐藏，真正的销毁走右键确认。
   */
  const toggleTerminalControl = useCallback(
    (terminal) => {
      if (!terminal) return
      const call = terminal.windowVisible
        ? window.mica.terminalControl.hide(terminal.id)
        : window.mica.terminalControl.show(terminal.id, true)
      call
        .then((result) => applyTerminals(result?.sessions))
        .catch((error) => showToast(error?.message || '切换终端窗口失败', true))
    },
    [applyTerminals, showToast]
  )

  const closeTerminalControl = useCallback(
    async (terminal) => {
      if (!terminal) return
      const label = terminal.label || '终端控制'
      if (!(await confirmAction(`关闭「${label}」？终端里正在运行的命令会被结束，无法恢复。`)))
        return
      window.mica.terminalControl
        .close(terminal.id)
        .then((result) => applyTerminals(result?.sessions))
        .catch((error) => console.error('close terminal failed', error))
    },
    [applyTerminals]
  )

  const openBySession = useMemo(() => {
    const map = {}
    for (const node of terminalNodes) if (node.sessionId) map[node.sessionId] = node.id
    return map
  }, [terminalNodes])
  const [draftTitleMap, setDraftTitleMap] = useState({})
  useEffect(() => {
    const sync = () =>
      setDraftTitleMap((previous) => draftTitles(terminalNodes, uiStateKeys().drafts, previous))
    sync()
    return subscribeUiState(sync)
  }, [terminalNodes])
  const draftTabs = useMemo(
    () =>
      terminalNodes
        .filter((node) => !node.sessionId)
        .map((node) => (draftTitleMap[node.id] ? { ...node, text: draftTitleMap[node.id] } : node)),
    [terminalNodes, draftTitleMap]
  )
  // 右侧终端不在 nodes 里，靠它们创建时记下的归属会话，把「这个终端有前台进程在跑」
  // 映射回左侧会话行（notify 状态按 PTY id 保存，折成终端节点 id 后即可对齐）。
  const sessionsWithRunningTerminal = useMemo(
    () => runningTerminalSessions(allRightTerms, notifications.states),
    [allRightTerms, notifications.states]
  )
  const activeSessionId = useMemo(() => {
    const node = nodes.find((item) => item.id === activeId)
    return node?.sessionId || null
  }, [activeId, nodes])
  const parentId = activeSessionRow?.parentSessionId || projects.nesting?.[activeSessionId]
  const parentSession = sessionRowsById.get(parentId)
  const previousChat = useRef(null)
  useLayoutEffect(() => {
    const host = contentRef.current
    const current = view === 'chat' && !pluginPage && !shareView && activeSessionId
      ? { id: activeSessionId, parent: parentId } : null
    const direction = sessionDirection(previousChat.current, current)
    previousChat.current = current
    if (!host) return
    if (direction) host.dataset.sessionStep = direction
    else delete host.dataset.sessionStep
  }, [activeSessionId, parentId, view, pluginPage, shareView])
  // 插件卡片看到的「当前会话」：身份 + 是不是在跑。内核不知道插件拿它做什么——
  // 只交出会话级的事实（这一轮什么时候跑完，决定了模型刚写下的状态何时重读）。
  const pluginSession = useMemo(
    () =>
      activeNode
        ? {
            id: activeNode.id,
            sessionId: activeNode.sessionId || activeSessionId || null,
            cwd: activeNode.cwd || null,
            running: Boolean(notifications.states?.[activeNode.id]?.running)
          }
        : null,
    [activeNode, activeSessionId, notifications.states]
  )
  // 打开的会话写进地址栏：刷新、复制地址、换台设备打开都会回到同一个会话，分享链接
  // （`?session=<id>`）也靠它把别人送到同一个会话。只 replaceState（不留历史），其余
  // 参数（`?layout=` 之类）原样保留。
  useEffect(() => {
    const next = urlWithState(window.location.href, { sessionId: activeSessionId })
    if (next && next !== window.location.href)
      window.history.replaceState(window.history.state, '', next)
  }, [activeSessionId])
  const commandFor = useCallback(
    (id) => nodesRef.current.find((node) => node.id === id)?.command || 'mica',
    [nodesRef]
  )
  const gitIsCurrent = git.terminalId === activeId
  const activeCwd = terminalCwd(activeId) || (gitIsCurrent ? git.cwd : null)
  const gitBadge = gitIsCurrent ? gitChangeBadge(git.counts) : null
  useEffect(() => {
    let cancelled = false
    if (!activeCwd) {
      setCwdValid(true)
      return
    }
    window.mica.chat
      .checkCwd(activeCwd)
      .then((result) => {
        if (!cancelled) setCwdValid(result?.exists !== false)
      })
      .catch(() => {
        if (!cancelled) setCwdValid(true)
      })
    return () => {
      cancelled = true
    }
  }, [activeCwd])
  // Cmd/Ctrl+P 的搜索根：优先用终端 shell 的实时目录；终端面板没开过（terminalRef 还是空）
  // 或该会话还没有终端时退回会话自己的 cwd —— 不能因为面板没打开就让文件搜索失灵。
  const getSearchRoot = useCallback(async () => {
    // 停在编辑器视图时，搜索当前页自己的目录（用户可以在底栏换到别的项目，
    // 那只影响这一页，不该把会话的 cwd 也带过去）。
    const editorRoot = viewRef.current === 'files' ? filesRef.current?.getRoot?.() : null
    if (editorRoot) return editorRoot
    const id = activeRef.current
    const fromTerminal = id ? await terminalRef.current?.getCwd(id) : null
    return fromTerminal || (id ? terminalCwd(id) : null) || gitRef.current?.cwd || null
  }, [activeRef, gitRef, terminalCwd, viewRef])
  // 终端文件链接、Cmd/Ctrl+P、插件与预览弹窗的「在编辑器中打开」都落到这里：切到主区
  // 文件视图并打开那个目标——文件开编辑器页签，目录把文件树切过去（判断在 FilesView 里，
  // 它才知道文件系统）。FilesView 能立刻打开就直接开（它隐藏时也能接收），只有按需
  // 挂载的 chunk 还没到位时才把这次请求记下来，等 FilesView 挂上来再补开。对话里的
  // 文件链接默认走 `openChatFilePreview` 的预览弹窗，不经过这里。
  const openFileInView = useCallback((path, position, options) => {
    setFilePreview(null)
    setFilesMounted(true)
    setView('files')
    const files = filesRef.current
    if (files) {
      files.openPath(path, position, options)
      return
    }
    pendingFileOpenRef.current = { path, position, options }
  }, [])
  const openSearchFile = openFileInView
  const openChatFile = openFileInView
  // 对话里的文件链接（路径 / markdown 文件链接）：先判目标是文件还是目录；目录仍按
  // 原来的落点切到编辑器的文件树，文件打开预览弹窗，不再整块让出对话区。
  const openChatFilePreview = useCallback(
    async (path, position) => {
      if (!path) return
      let info = null
      try {
        info = await window.mica.files.stat(path)
      } catch {
        info = null
      }
      if (info?.ok && info.kind === 'directory') {
        openFileInView(info.path, position)
        return
      }
      setFilePreview({
        path: info?.ok ? info.path : path,
        line: position?.line ?? null,
        column: position?.column ?? null
      })
    },
    [openFileInView]
  )
  // Wait for the new non-review root and the current imperative handle to commit first.
  useEffect(() => {
    if (!desktopFileOpen || reviewTarget || !filesReady || view !== 'files') return
    filesRef.current?.openPath(desktopFileOpen.path)
    setDesktopFileOpen(null)
  }, [desktopFileOpen, reviewTarget, filesReady, view])
  useEffect(() => {
    const handle = (intent) => {
      if (intent?.type === 'closePluginPage') {
        closePluginPage()
        return true
      }
      // 插件自己（输入框控件、卡片、启动器）请求打开它的整页：宿主按 id 现取入口，
      // 页面内部用 `api.page.search()` 读回这里带的查询参数。
      if (intent?.type === 'openPluginPage' && typeof intent.pluginId === 'string') {
        setPluginPage(null)
        void openPluginPageById(intent.pluginId, { search: intent.search, pageOnly: true })
        return true
      }
      // 插件页里的「查看会话」：关掉整页，回到主窗口打开那条普通对话——openSession
      // 会统一把它在左侧树里展开、滚进视野并高亮。
      if (intent?.type === 'openSession' && typeof intent.sessionId === 'string') {
        closeConfigPage()
        setPluginPage(null)
        openSession({ id: intent.sessionId })
        return true
      }
      if (intent?.type === 'openPath' && typeof intent.path === 'string') {
        closeConfigPage()
        setPluginPage(null)
        setReviewTarget(null)
        setFilesMounted(true)
        setView('files')
        setDesktopFileOpen({ path: intent.path })
        return true
      }
      if (intent?.type === 'configurePlugin' && typeof intent.pluginId === 'string') {
        setPluginPage(null)
        openConfigPage('plugins', intent.pluginId)
        return true
      }
      return false
    }
    window.__micaDesktopAction = handle
    return () => {
      if (window.__micaDesktopAction === handle) delete window.__micaDesktopAction
    }
  }, [
    closeConfigPage,
    closePluginPage,
    openConfigPage,
    openFileInView,
    openPluginPageById,
    openSession
  ])
  // 配置页里的路径（插件日志等）点「在 Mica 中打开」时落到这里：先收起设置那一层，
  // 再把文件交给主区编辑器——不收起的话文件在设置背后被打开，看着像没反应。
  useEffect(() => {
    setConfigWebFileOpener((path) => {
      closeConfigPage()
      openFileInView(path)
    })
    return () => setConfigWebFileOpener(null)
  }, [closeConfigPage, openFileInView])
  // 插件的「评审」入口：把主区整块让给编辑器，直接停在 base...head 的对比上。
  // 自己不画 diff：文件树 + GIT 面板 + monaco 差异都在编辑器里，这里只是把对比交给它。
  // 和顶栏的编辑器按钮落到同一个视图：点一条 PR 就该像打开一个弹窗那样立刻看见。
  const openReviewInView = useCallback((review) => {
    if (!review?.cwd) return
    setReviewTarget({ cwd: review.cwd, base: review.base || null, head: review.head || null })
    setFilesMounted(true)
    setView('files')
  }, [])
  // 评审时改目标分支 / 当前分支只改这份对比的入参：当前分支选回「工作区」就是评审结束，
  // 编辑器回到会话自己的工作目录。
  const changeReviewBase = useCallback((value) => {
    setReviewTarget((current) => (current ? { ...current, base: value?.ref || null } : current))
  }, [])
  const changeReviewHead = useCallback((value) => {
    setReviewTarget((current) => (current && value?.ref ? { ...current, head: value.ref } : null))
  }, [])
  // 工具调用详情里的「在编辑器中打开」：内容来自内存（工具参数/输出），不是工作区文件。
  // 走同一个 FilesView 实例与 openFile 的迟挂载兜底，只是把文档本身排队带过去。
  const openDocumentInView = useCallback((document) => {
    if (!document) return
    setFilesMounted(true)
    setView('files')
    const files = filesRef.current
    if (files) {
      void files.openDocument(document)
      return
    }
    pendingFileOpenRef.current = { document }
  }, [])
  // 顶栏的编辑器按钮：在主窗口里把主区切成编辑器（与路径链接、插件评审同一个视图），
  // 再点一次回到对话——顶栏左侧那个「返回对话」做的是同一件事，两者都留着。
  const toggleFilesView = useCallback(() => {
    setFilesMounted(true)
    setView((current) => (current === 'files' ? 'chat' : 'files'))
  }, [])
  /**
   * The top-bar entry is a real editor window. In-window `view=files` remains
   * the fallback for browsers, tool documents and PR review deep links.
   */
  const openProjectEditor = useCallback(() => {
    if (view === 'files') {
      setView('chat')
      return
    }
    const target = reviewTarget?.cwd || activeCwd
    if (target && typeof window.micaClient?.openEditorWindow === 'function') {
      void window.micaClient.openEditorWindow(target).catch(() => toggleFilesView())
      return
    }
    toggleFilesView()
  }, [activeCwd, reviewTarget?.cwd, toggleFilesView, view])
  // 网页端的终端文件链接由 transport 派发到应用内编辑器（Electron 走本机 VS Code）
  useEffect(() => {
    const handler = (event) => {
      const detail = event.detail || {}
      if (detail.path) void openChatFile(detail.path, detail)
    }
    window.addEventListener('mica:open-file', handler)
    return () => window.removeEventListener('mica:open-file', handler)
  }, [openChatFile])
  /**
   * 从访达 / 资源管理器把文件拖进窗口（对话页、预览弹窗上都算）＝用编辑器打开：文件开
   * 页签、文件夹把文件树切过去。已经在编辑器那一页时由 `FilesView` 自己接（它会
   * stopPropagation，还带一块「松开即可打开」的提示）；输入框与终端各自也认领了自己
   * 的拖放并 preventDefault，这里按 `defaultPrevented` 让路，不重复处理。
   */
  useEffect(() => {
    const acceptsFiles = (event) => Array.from(event.dataTransfer?.types || []).includes('Files')
    const onDragOver = (event) => {
      if (!acceptsFiles(event)) return
      // 不 preventDefault 的话 Electron 会拿这个文件导航整个窗口到 file://
      event.preventDefault()
      event.dataTransfer.dropEffect = 'copy'
    }
    const onDrop = (event) => {
      if (event.defaultPrevented || !acceptsFiles(event)) return
      event.preventDefault()
      const paths = droppedFilePaths({
        files: Array.from(event.dataTransfer.files || []),
        uriList: event.dataTransfer.getData('text/uri-list'),
        resolve: window.micaClient?.filePath
      }).filter(Boolean)
      if (!paths.length) return
      setFilePreview(null)
      setFilesMounted(true)
      setView('files')
      const files = filesRef.current
      if (files?.openPaths) void files.openPaths(paths)
      else pendingFileOpenRef.current = { paths }
    }
    window.addEventListener('dragover', onDragOver)
    window.addEventListener('drop', onDrop)
    return () => {
      window.removeEventListener('dragover', onDragOver)
      window.removeEventListener('drop', onDrop)
    }
  }, [])
  const openChatTerminal = useCallback(() => {
    openTerminalPanel()
  }, [openTerminalPanel])
  const createChatSession = useCallback(
    (cwd = null) => {
      setView('chat')
      // 返回节点 id：插件要「在新会话里跑一段提示词」时，得知道把那次启动交给哪个节点
      // （见 ChatView 的 launchPluginSession）。
      return createTerminal({ cwd: cwd || recentChatCwd() || null })
    },
    [createTerminal]
  )
  // 独立插件页也可以开一条真正的 Mica 草稿。页面不会被关掉，插件自己的对话面板
  // 直接通过 node id 发第一条消息，仍然由同一个 ChatView / app-server 承载。
  const createPluginPageSession = useCallback(
    ({ cwd = null } = {}) => {
      const targetCwd = cwd || recentChatCwd() || null
      setView('chat')
      const id = createTerminal({ cwd: targetCwd, forceNew: true })
      return id ? { id, cwd: targetCwd, title: '新对话' } : null
    },
    [createTerminal]
  )
  /**
   * 配置页里的插件动作要「开一个新会话，把提示词摆进输入框」。
   *
   * 建页签、草稿复用都归这里；「要跑什么」交给那个即将挂载的 ChatView（`plugin-launch.js`），
   * 它读完历史才执行，`send: false` 时只填字不发。关掉配置页是为了让人一眼看见摆好的提示词，
   * 剩下按不按回车由用户决定。
   */
  const launchPluginFromConfig = useCallback(
    (task) => {
      const prompt = typeof task?.prompt === 'string' ? task.prompt.trim() : ''
      if (!prompt) return false
      const target = createChatSession(task.cwd || null)
      if (!target) return false
      queuePluginLaunch(target, { prompt, role: task.role, send: task.send })
      closeConfigPage()
      // 插件动作常常顺手撤掉自己上报的提示：
      // 丢掉缓存让侧栏立刻重算，别等 30 秒轮询。
      invalidatePluginsDetails()
      return true
    },
    [closeConfigPage, createChatSession]
  )
  /**
   * 换当前会话的项目目录。
   *
   * 目录按钮是输入框上方的高频操作，不能让用户等一次 IPC / 云端 PATCH 才看到切换。
   * 这里先乐观更新页签和输入框上方的目录按钮，选择器随即关闭；宿主在后台做目录校验、
   * chdir 和落盘。成功回包只补齐最近路径 / 默认目录 / Git 信息，失败则在仍是这次选择
   * 时回滚并提示。连续切换时用 token 丢弃旧请求的回滚，避免乱序回包把新选择覆盖掉。
   */
  const changeChatCwd = useCallback(
    (cwd) => {
      const dir = typeof cwd === 'string' && cwd.trim() ? cwd.trim() : null
      const id = activeRef.current
      if (!dir || !id) return false
      const node = nodesRef.current.find((item) => item.id === id)
      const session =
        node?.sessionId && sessionsRef.current.find((item) => item.id === node.sessionId)
      if (session?.hasConversation) {
        setCwdSwitchError('已有对话的执行目录不可修改；请新建会话')
        return false
      }
      setCwdSwitchError('')
      const previousCwd = terminalCwd(id)
      const previousNodeCwd = node?.cwd
      if (previousCwd === dir) return true
      const token = Symbol('cwd-change')
      cwdMutationRef.current.set(id, { token, previousCwd, previousNodeCwd, nextCwd: dir })

      // 先更新页面，选择器可以立刻关闭；这不会绕过服务端校验，宿主仍是最终事实来源。
      setNodes((items) =>
        items.map((item) =>
          item.id === id && item.type === 'terminal'
            ? { ...item, cwd: dir, sessionId: item.sessionId }
            : item
        )
      )
      setCwdValid(true)

      const settle = (result, thrown) => {
        const message = thrown
          ? thrown instanceof Error
            ? thrown.message
            : String(thrown)
          : result?.error || '切换项目目录失败'
        const currentMutation = cwdMutationRef.current.get(id)
        const superseded = currentMutation && currentMutation.token !== token
        const currentNode = nodesRef.current.find((item) => item.id === id)
        const stillShowingRequest =
          currentNode?.type === 'terminal' && (currentNode.cwd === dir || terminalCwd(id) === dir)

        if (!result?.ok || thrown) {
          // 新选择已经接替了本次请求时，只提示失败，不回滚新选择。
          if (superseded) return
          if (stillShowingRequest) {
            setNodes((items) =>
              items.map((item) => {
                if (item.id !== id || item.type !== 'terminal') return item
                if (typeof previousNodeCwd === 'string') {
                  return { ...item, cwd: previousNodeCwd, sessionId: item.sessionId }
                }
                const next = { ...item }
                delete next.cwd
                return next
              })
            )
          }
          cwdMutationRef.current.delete(id)
          setCwdSwitchError(message)
          showToast(message, true)
          return
        }

        // 旧请求成功但当前已经切到了另一个目录：不要让旧回包改写当前页面的附属状态。
        if (superseded) return
        if (!stillShowingRequest) {
          cwdMutationRef.current.delete(id)
          return
        }
        const nextCwd = result.cwd || dir
        cwdMutationRef.current.delete(id)
        if (nextCwd !== dir) {
          setNodes((items) =>
            items.map((item) =>
              item.id === id && item.type === 'terminal'
                ? { ...item, cwd: nextCwd, sessionId: item.sessionId }
                : item
            )
          )
        }
        // 只有服务端确认成功后才写最近路径；失败的目录不会污染选择器。
        setUiState('recentCwds', withRecentCwd(uiStateKeys().recentCwds, nextCwd))
        // 默认目录与 Git 徽标晚一拍刷新，不挡住乐观切换后的首帧。
        window.setTimeout(() => {
          setUiState('chatDefaultCwd', nextCwd)
          refreshGit({ cwd: nextCwd })
        }, 0)
      }

      // 运行中的宿主自己改 cwd 并落盘；页面只负责立即展示，绝不把这次请求结果吞掉。
      let request
      try {
        request = window.mica.chat.setCwd({
          id,
          sessionId: node?.sessionId || null,
          cwd: dir
        })
      } catch (error) {
        // 统一走异步收尾，让上面的乐观 setNodes 先提交；否则同步抛错时 nodesRef
        // 仍可能指向旧快照，回滚判断会误以为页面尚未切换。
        request = Promise.reject(error)
      }
      void Promise.resolve(request)
        .then((result) => settle(result, null))
        .catch((error) => settle(null, error))

      // 原生面板已经收起；失败由上面的回滚和全局通知告知用户。
      return true
    },
    [activeRef, nodesRef, refreshGit, sessionsRef, showToast, terminalCwd]
  )

  const closeSearchFile = useCallback(
    () => view === 'files' && !!filesRef.current?.closeActive(),
    [view]
  )
  const canChangeBranch = useCallback(
    () =>
      filesRef.current?.hasDirty()
        ? '存在尚未保存、正在保存或正在打开的文件，请处理完成后再执行 Git 分支操作。'
        : '',
    []
  )
  const closeBranchPicker = useCallback((options) => {
    setBranchPickerOpen(false)
    // 选完分支收起时不把焦点送回触发按钮，否则提交那一次的脚本聚焦会被
    // :focus-visible 判成键盘焦点，按钮上挂着一圈蓝框；取消才还回去。
    if (options?.applied) return
    requestAnimationFrame(() => branchButtonRef.current?.focus())
  }, [])
  // 悬停预览收起时不要把焦点拉回按钮：鼠标只是路过工具栏，焦点该留在原来的输入框里。
  const dismissBranchPicker = useCallback(() => setBranchPickerOpen(false), [])
  const closeCwdPicker = useCallback((options) => {
    setCwdModalOpen(false)
    // 选完路径就收起：不把焦点送回触发按钮。提交（点选 / 回车 / 原生面板确认）
    // 之后的这次脚本聚焦会被 :focus-visible 判成键盘焦点，按钮上挂着一圈蓝框
    // 直到点别处才消失；取消（Esc / 点遮罩）才把焦点还回按钮。
    if (options?.applied) return
    requestAnimationFrame(() => cwdButtonRef.current?.focus())
  }, [])
  const dismissCwdPicker = useCallback(() => setCwdModalOpen(false), [])
  // 终端目录选择器只认点击：面板顶栏比底栏窄，鼠标从标签移到「+」时路过就弹一层
  // 大面板很碍事。选完同样不把焦点送回按钮（与上面两个选择器同一条规则）。
  const closeTermCwdPicker = useCallback((options) => {
    setTermCwdOpen(false)
    if (options?.applied) return
    requestAnimationFrame(() => termCwdButtonRef.current?.focus())
  }, [])
  const openTermCwdPicker = useCallback(() => {
    setCwdModalOpen(false)
    setBranchPickerOpen(false)
    setTermCwdError('')
    setTermCwdOpen(true)
  }, [])
  // 面板收起、切走会话或终端标签被关掉时选择器没有意义了，别让它浮在别的页面上。
  useEffect(() => {
    if (!terminalVisible || !rightActiveTerm) setTermCwdOpen(false)
  }, [rightActiveTerm, terminalVisible])
  const branchHover = useHoverOpen({
    enabled: !isMobile && !cwdModalOpen && !prompt,
    open: branchPickerOpen,
    onOpen: () => setBranchPickerOpen(true),
    onClose: dismissBranchPicker,
    triggerRef: branchButtonRef
  })
  const cwdHover = useHoverOpen({
    enabled: !isMobile && !branchPickerOpen && !prompt,
    open: cwdModalOpen,
    onOpen: () => {
      setTermCwdOpen(false)
      setCwdSwitchError('')
      setCwdModalOpen(true)
    },
    onClose: dismissCwdPicker,
    triggerRef: cwdButtonRef
  })
  const setCollapsed = () => {
    setSidebarCollapsed((value) => !value)
  }
  // 拖分隔条不能每个 pointermove 都 setState：那会把整个 App（长对话的 markdown、打开的文件
  // monaco、会话树）重渲染一遍，一次 move 就要几十毫秒，拖动直接卡住。拖动期间只改写根节点上
  // 的宽度变量（网格列宽与侧栏宽度都读它），松手才提交回状态（持久化/别的窗口读到的是最终值）。
  const startSidebarResize = useCallback((event) => {
    if (event.button !== 0) return
    event.preventDefault()
    const startX = event.clientX
    const startWidth = sidebarWidthRef.current
    let width = startWidth
    setResizingSidebar(true)
    document.body.classList.add('is-resizing-sidebar')

    const onMove = (moveEvent) => {
      width = Math.round(
        Math.min(
          MAX_SIDEBAR_WIDTH,
          Math.max(MIN_SIDEBAR_WIDTH, startWidth + moveEvent.clientX - startX)
        )
      )
      setLayoutVar(SIDEBAR_WIDTH_VAR, `${width}px`)
    }
    const finish = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', finish)
      window.removeEventListener('pointercancel', finish)
      document.body.classList.remove('is-resizing-sidebar')
      setResizingSidebar(false)
      setSidebarWidth(width)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', finish)
    window.addEventListener('pointercancel', finish)
  }, [])
  useEffect(() => {
    sidebarWidthRef.current = sidebarWidth
  }, [sidebarWidth])
  // 底部终端面板的高度拖拽：拖的是面板顶边，往上拖变高。同样拖动期间只改 DOM 上的高度、
  // 松手才提交回状态（提交后由写回 layout 的镜像 effect 持久化）。
  const startTerminalResize = useCallback((event) => {
    if (event.button !== 0) return
    event.preventDefault()
    const startY = event.clientY
    const startHeight = terminalHeightRef.current
    let height = startHeight
    setResizingTerminal(true)
    document.body.classList.add('is-resizing-terminal')

    const onMove = (moveEvent) => {
      const limit = terminalHeightLimit(window.innerHeight)
      height = Math.round(
        Math.min(limit, Math.max(MIN_TERMINAL_HEIGHT, startHeight + (startY - moveEvent.clientY)))
      )
      if (terminalPanelRef.current) terminalPanelRef.current.style.height = `${height}px`
    }
    const finish = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', finish)
      window.removeEventListener('pointercancel', finish)
      document.body.classList.remove('is-resizing-terminal')
      setResizingTerminal(false)
      setTerminalHeight(height)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', finish)
    window.addEventListener('pointercancel', finish)
  }, [])
  useEffect(() => {
    terminalHeightRef.current = terminalHeight
  }, [terminalHeight])
  // 窗口变小后已保存的面板高度可能超过上限：粘住上限，别让终端把对话全吃掉。
  useEffect(() => {
    const clamp = () => {
      setTerminalHeight((value) => {
        const limit = terminalHeightLimit(window.innerHeight)
        return value > limit ? Math.max(MIN_TERMINAL_HEIGHT, limit) : value
      })
    }
    clamp()
    window.addEventListener('resize', clamp)
    return () => window.removeEventListener('resize', clamp)
  }, [])
  // Ctrl+` 显示/隐藏底部终端面板（顶栏终端图标是同一个入口）。
  // 编辑器视图里同一条快捷键归编辑器自己的终端，所以那个视图里这里不装监听——
  // 两个面板各自管各自的显隐，不用在一个地方判断「现在该切谁」。
  // 插件整页（例如另一台机器的远程工作区）盖住对话时也不装：那时 `view` 仍是 chat，
  // 但用户面对的不是本机这条会话，Ctrl+` 不该在背后拉起本机终端。
  useEffect(() => {
    if (view !== 'chat' || pluginPage) return undefined
    const onKey = (event) => {
      if (!isTerminalToggleShortcut(event)) return
      event.preventDefault()
      event.stopPropagation()
      toggleTerminalPanel()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [pluginPage, toggleTerminalPanel, view])
  // ⌘/Ctrl+P 快速打开会话。编辑器视图里这个组合归文件快速搜索（QuickSearch 在那里
  // 才启用），盖住的弹窗 / 分支选择器打开时也不抢——那时用户面对的是另一个上下文。
  // 插件整页（含远程工作区那一页）盖着窗口时同样不抢：那里的会话在另一台机器上，
  // 弹出本机的会话列表等于把两个工作区混在一起。
  useEffect(() => {
    const onKey = (event) => {
      if (event.repeat || event.altKey || event.shiftKey) return
      if (!(event.metaKey || event.ctrlKey)) return
      if (String(event.key || '').toLowerCase() !== 'p') return
      if (view === 'files' || configPage || pluginPage || branchPickerOpen || prompt) return
      // The active dialog owns the keyboard, including nested session details and workspace pickers.
      if (
        !sessionQuickOpen &&
        event.target instanceof Element &&
        event.target.closest('[role="dialog"], [data-mica-config-modal]')
      )
        return
      event.preventDefault()
      event.stopPropagation()
      setSessionQuickOpen((open) => !open)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [view, configPage, pluginPage, branchPickerOpen, prompt, sessionQuickOpen])
  /**
   * ⌘/Ctrl+K 聚焦侧栏搜索框。它必须**在任何地方**都能用——最常见的位置恰恰是对话
   * 输入框（刚敲完一句话想翻旧会话），所以不能像以前那样见到 textarea 就放手。
   *
   * 不抢的只有三处：终端（⌘K 在那里是清屏）、编辑器（Monaco 自己的键位）、别的输入框
   * （改名、设置页、插件面板里 Ctrl+K 属于正在编辑的那一格）。macOS 文本里 Ctrl+K 是
   * 「删到行尾」，所以那里只接管 ⌘K。
   */
  useEffect(() => {
    const onKey = (event) => {
      if (event.repeat || event.altKey || event.shiftKey) return
      if (!(event.metaKey || event.ctrlKey)) return
      if (String(event.key || '').toLowerCase() !== 'k') return
      // 插件整页盖着窗口时不抢：那一页（例如另一台机器的远程工作区）的会话列表在下面，
      // 把焦点送到被盖住的侧栏等于对着看不见的东西搜索。
      if (shareView || configPage || pluginPage || branchPickerOpen || prompt) return
      const target = event.target instanceof Element ? event.target : null
      if (target?.closest('.xterm, .monaco-editor')) return
      const editable = target?.closest('input, textarea, [contenteditable="true"]')
      if (editable && !target.closest('.chat-view')) return
      if (editable && !event.metaKey && window.mica?.platform === 'darwin') return
      event.preventDefault()
      event.stopPropagation()
      // 侧栏收着（桌面折叠 / 手机抽屉）时先把它露出来，否则聚焦的是一个看不见的输入框。
      if (isMobile) setSessionsOpen(true)
      else if (sidebarCollapsed) setSidebarCollapsed(false)
      sendSidebarIntent({ kind: 'search' })
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [
    branchPickerOpen,
    configPage,
    pluginPage,
    isMobile,
    prompt,
    sendSidebarIntent,
    shareView,
    sidebarCollapsed
  ])

  // Embedded plugin conversations use the same ChatView callbacks as the main page. Keep this
  // adapter generic: the plugin surface does not know which plugin opened it.
  const pluginConversationCallbacks = useMemo(
    () => ({
      onOpenFile: openChatFile,
      onPreviewFile: openChatFilePreview,
      onOpenDocument: openDocumentInView,
      onOpenReview: openReviewInView,
      onOpenPage: openPluginPageForPlugin,
      onOpenTerminal: (target) => {
        const chatId = target?.sessionId
          ? openSession({ id: target.sessionId, cwd: target.cwd })
          : target?.nodeId
        if (!chatId) return
        if (!target.sessionId) {
          setActiveId(chatId)
          setView('chat')
        }
        createRightTerm({ chatId, cwd: target.cwd, sessionId: target.sessionId })
      },
      onOpenSettings: () => openConfigPage('config'),
      onOpenPluginSettings: (pluginId) => openConfigPage('plugins', pluginId),
      onSessionRenamed: refreshSessions,
      onShareSession: shareSession
    }),
    [
      openChatFile,
      openChatFilePreview,
      openDocumentInView,
      openReviewInView,
      openPluginPageForPlugin,
      openSession,
      createRightTerm,
      openConfigPage,
      refreshSessions,
      shareSession
    ]
  )

  const contextInComposer = view === 'chat' && !!activeId && !pluginPage
  const cwdButton = (contextInComposer || activeCwd) && (
    <StatusBarAction
      {...cwdHover.hoverProps}
      ref={cwdButtonRef}
      type="button"
      disabled={shareView}
      title={
        !cwdValid
          ? `${activeCwd}\n当前目录不存在或已被移动，点击切换正确的项目目录`
          : activeCwd || '选择工作目录'
      }
      aria-label="选择工作目录"
      aria-haspopup="dialog"
      aria-expanded={cwdModalOpen}
      tone={cwdValid ? undefined : 'danger'}
      className={
        contextInComposer
          ? undefined
          : `ml-auto min-w-0 truncate px-1.5 py-0.5 text-right ${cwdValid ? 'text-fg-dim' : ''}`
      }
      onClick={() => {
        cwdHover.pin()
        setTermCwdOpen(false)
        setCwdSwitchError('')
        setCwdModalOpen(true)
      }}
    >
      {contextInComposer ? (
        <>
          <IconFolder size={15} />
          <span>{splitCwd(normalizeCwd(activeCwd)).tail || activeCwd || '选择工作目录'}</span>
        </>
      ) : (
        activeCwd
      )}
    </StatusBarAction>
  )
  const branchName = gitIsCurrent && git.status?.root ? git.status.branch || 'detached' : null
  const branchButton = branchName && (
    <StatusBarAction
      {...branchHover.hoverProps}
      ref={branchButtonRef}
      type="button"
      disabled={shareView}
      title={`切换或创建 Git 分支 · ${branchName}`}
      aria-label="选择 Git 分支"
      aria-haspopup="dialog"
      aria-expanded={branchPickerOpen}
      className={
        contextInComposer
          ? undefined
          : `-ml-1.5 flex h-full items-center gap-1.5 px-1.5 mica-arco-row text-left ${
              activeCwd ? 'max-w-[min(45vw,20rem)] shrink-0' : 'min-w-0'
            }`
      }
      onClick={() => {
        branchHover.pin()
        setBranchPickerOpen(true)
      }}
    >
      <IconGitBranch size={contextInComposer ? 15 : 13} className="shrink-0" />
      <span className="truncate">{branchName}</span>
    </StatusBarAction>
  )

  return (
    <>
      <div
        className={
          isMobile ? 'relative flex size-full flex-col overflow-hidden'
            : shareView ? 'grid size-full grid-cols-1' : 'workspace-grid grid size-full'
        }
        data-sidebar-collapsed={!isMobile && !shareView && sidebarCollapsed || undefined}
      >
        {isMobile && sessionsOpen && !shareView && (
          <div
            className="mobile-drawer-backdrop fixed inset-0 z-[9050] bg-black/55"
            aria-hidden="true"
            onClick={closeMobileDrawer}
          />
        )}
        {!shareView && (
          <aside
            inert={isMobile ? !sessionsOpen : sidebarCollapsed}
            className={
              isMobile
                ? `safe-top safe-bottom absolute inset-y-0 left-0 z-[9100] flex w-[86vw] max-w-[330px] min-w-0 flex-col overflow-hidden border-r border-line bg-panel transition-transform duration-200 ${
                    sessionsOpen ? 'translate-x-0 shadow-2xl' : '-translate-x-full'
                  }`
                : 'safe-top safe-bottom relative flex min-w-0 flex-col overflow-hidden border-r border-line bg-panel'
            }
          >
            {!isMobile && !sidebarCollapsed && (
              <div
                role="separator"
                aria-orientation="vertical"
                aria-label="调整侧栏宽度"
                title="拖动调整侧栏宽度"
                className="workspace-sidebar-resizer absolute inset-y-0 right-0 z-10 w-1.5 cursor-col-resize touch-none select-none"
                data-resizing={resizingSidebar || undefined}
                onPointerDown={startSidebarResize}
              />
            )}
            {isMobile ? (
              <div className="flex h-8 shrink-0 items-center justify-between border-b border-line pl-3.5 pr-2">
                <span className="text-xs font-semibold text-fg-soft">会话</span>
                <ArcoAction
                  type="button"
                  iconOnly
                  title="关闭"
                  aria-label="关闭会话列表"
                  className="grid size-7 place-items-center"
                  onClick={closeMobileDrawer}
                >
                  <IconX size={15} />
                </ArcoAction>
              </div>
            ) : (
              <div className="h-8 shrink-0 drag-region" aria-hidden="true" />
            )}
            <nav className="no-drag shrink-0 px-2 pb-2 pt-1">
              {/* 清单显式声明 position: "top" 的入口才放在固定导航之前。 */}
              <PluginEntries position="top" onOpenPage={openPluginPage} session={pluginSession} />
              <ArcoAction
                type="button"
                title="New Session"
                className="flex h-7 w-full items-center gap-2 px-2.5 mica-arco-row text-left text-[13px] transition-colors"
                onClick={() => {
                  closeMobileDrawer()
                  createSession()
                }}
              >
                <IconRocket size={14} className="shrink-0 opacity-60" />
                <span>New Session</span>
              </ArcoAction>
              <ArcoAction
                type="button"
                title="打开 Mica 设置"
                className="flex h-7 w-full items-center gap-2 px-2.5 mica-arco-row text-left text-[13px] font-medium transition-colors"
                onClick={() => {
                  closeMobileDrawer()
                  openConfigPage('config')
                }}
              >
                <IconSettings size={14} className="shrink-0 opacity-75" />
                <span>Settings</span>
              </ArcoAction>
              {/* 插件声明的桌面入口（清单 `desktop.entry` + 插件目录里的 desktop.jsx）：
                  宿主只画一行和一张卡片 / 一层整页，里面是什么由插件决定。 */}
              <PluginEntries onOpenPage={openPluginPage} session={pluginSession} />
              {/* 插件入口排在最后：插件是「装进来的能力」，属于调整类入口，和 Server /
                  Settings 一起收在同一列末尾。点它进插件整页（目录 → 点一张卡进详情），
                  不做下拉面板。 */}
              {/* 有插件上报了「等人点一下」的事（手机端页面落后之类）时，这一行右侧点一个
                  提示点：那个动作藏在「Plugins → 某张卡 → 操作」里，不点开就永远看不见。
                  点进去直接落在那个插件的详情上，不用自己再找。 */}
              <ArcoAction
                type="button"
                title={
                  pluginAttention
                    ? `${pluginAttention.pluginName}：${pluginAttention.text}`
                    : '插件（查看已装载的插件与它们的设置）'
                }
                className="flex h-7 w-full items-center gap-2 px-2.5 mica-arco-row text-left text-[13px] font-medium transition-colors"
                onClick={() => {
                  closeMobileDrawer()
                  // 点开就算看过了：同一版本文案只点一次（插件那边点动作也会撤）。
                  void dismissPluginAttention()
                  openConfigPage('plugins', pluginAttention?.pluginId ?? null)
                }}
              >
                <IconBlocks size={14} className="shrink-0 opacity-75" />
                <span>Plugins</span>
                {pluginAttention ? (
                  <span
                    aria-hidden="true"
                    className={`ml-auto size-1.5 shrink-0 rounded-full ${
                      pluginAttention.tone === 'error' ? 'bg-danger' : 'bg-warn'
                    }`}
                  />
                ) : null}
              </ArcoAction>
            </nav>
            <SessionTree
              mobile={isMobile}
              suspended={isMobile && !sessionsOpen}
              busy={sidebarBusy}
              sessions={displayedSessions}
              machines={machineView.machines}
              localMachineId={machineView.id}
              pins={pins}
              sortOrder={sortOrder}
              projects={projects}
              draftGroups={draftGroups}
              draftTabs={draftTabs}
              openBySession={openBySession}
              activeSessionId={activeSessionId}
              selectedId={selectedId}
              unread={notifications.states}
              terminalSessions={sessionsWithRunningTerminal}
              draftNodes={draftNodes}
              annotations={annotations}
              sessionMenuPlugins={sessionMenuPlugins}
              sidebarIntent={sidebarIntent}
              documents={documents}
              activeDocumentId={openDocument?.id ?? null}
              onCreateDocument={createDocument}
              onOpenDocument={openDocumentFile}
              onRenameDocument={renameDocument}
              onDeleteDocument={deleteDocument}
              onReorderDocuments={reorderDocuments}
              onToggleAnnotation={toggleAnnotation}
              onReplaceAnnotationOptions={replaceAnnotationOptions}
              onRefreshAnnotations={refreshAnnotations}
              onRunSessionMenu={runSessionMenuAction}
              onOpenSession={(session, options) => {
                closeMobileDrawer()
                openSession(session, options)
              }}
              onSelectDraft={(node) => {
                closeMobileDrawer()
                selectNode(node)
              }}
              onTogglePin={togglePin}
              onMoveSession={moveSession}
              onSetSessionParent={setSessionParent}
              onMoveDraft={moveDraft}
              onReorderSessions={reorderSessions}
              onCreateGroup={createGroup}
              onRenameGroup={renameGroup}
              onMoveGroup={moveGroup}
              onDeleteGroup={deleteGroup}
              onCreateSessionInGroup={createSessionInGroup}
              onRenameSession={(sessionId, title) => {
                const text = (title || '').trim()
                if (text) {
                  // Inline rename closes its input immediately; show the accepted
                  // title at once instead of snapping back to the old text for a round-trip.
                  sessionReads.current?.invalidate()
                  setSessions((items) =>
                    items.map((item) => (item.id === sessionId ? { ...item, title: text } : item))
                  )
                  trackSidebarTask(window.mica.chat.renameSession(sessionId, text), { quiet: true })
                    .then((result) => {
                      if (result?.ok === false) {
                        showToast(result.error || '重命名失败', true)
                        refreshSessions()
                        return
                      }
                      // The mutation response already contains the accepted
                      // title. Paint it now; the indexed refresh can arrive
                      // later without making the row appear to lag behind.
                      sessionReads.current?.invalidate()
                      setSessions((items) =>
                        items.map((item) =>
                          item.id === sessionId && result?.title
                            ? { ...item, title: result.title }
                            : item
                        )
                      )
                      refreshSessions()
                    })
                    .catch((error) => {
                      showToast(`重命名失败：${error?.message || error}`, true)
                      refreshSessions()
                    })
                }
              }}
              onRenameDraft={(nodeId, title) => {
                const text = (title || '').trim()
                if (!text) return
                const node = nodesRef.current.find((item) => item.id === nodeId)
                // 给新对话起名字 = 这条会话此刻就要存在：宿主用它的常驻进程建出会话快照，
                // 手动标题一起写进去（之后自动起标题不会再覆盖），页面拿到 sessionId 立刻
                // 绑定，侧栏里就出现一条真实会话。失败时退回只改页签名，别让用户白打一遍字。
                setNodes((items) =>
                  items.map((item) => (item.id === nodeId ? { ...item, text } : item))
                )
                trackSidebarTask(window.mica.chat.renameDraft(nodeId, node?.cwd || null, text))
                  .then((result) => {
                    if (result?.ok === false) return showToast(result.error || '重命名失败', true)
                    if (result?.sessionId) setSessionId(nodeId, result.sessionId)
                  })
                  .catch((error) => showToast(`重命名失败：${error?.message || error}`, true))
              }}
              onDeleteSession={deleteSession}
              onDeleteDraft={deleteDraft}
              onShareSession={shareSession}
              onForkSession={forkSession}
              onNewMachine={() => {
                closeMobileDrawer()
                openConfigPage('plugins', 'mica-server')
              }}
            />
          </aside>
        )}
        <main className="relative flex min-w-0 min-h-0 flex-1 flex-col overflow-hidden bg-canvas">
          <header
            className={`safe-top drag-region flex shrink-0 items-center gap-1.5 border-b border-line bg-panel px-3 font-medium text-nav-fg transition-[padding] ${isMobile ? 'h-11 text-sm' : 'h-8 text-xs'} ${!isMobile && !shareView && sidebarCollapsed ? 'pl-30' : ''}`}
          >
            {isMobile && !shareView && (
              <ArcoAction
                type="button"
                iconOnly
                title="会话列表"
                aria-label="会话列表"
                aria-expanded={sessionsOpen}
                className="no-drag -ml-2 grid size-11 shrink-0 place-items-center"
                onClick={() => setSessionsOpen((open) => !open)}
              >
                <IconMenu2 size={19} />
              </ArcoAction>
            )}
            {/* 返回对话是主区顶栏最左的入口（与 CLI 的 prompt 前导一致）：非对话视图
                下始终出现在最前，不要挪回右侧（分享页也留着它：那页只是没有左侧会话
                列表，文件/终端都还在，需要回到对话）。
                视图名（Files / Stats）不再重复展示——各自页面自带标识，
                这一栏只留返回入口。 */}
            {view !== 'chat' && (
              <ArcoAction
                type="button"
                title="返回对话"
                aria-label="返回对话"
                className="no-drag flex h-6 shrink-0 items-center gap-1 px-1.5 transition-colors"
                onClick={() => setView('chat')}
              >
                <IconMessage size={13} />
                <span>返回对话</span>
              </ArcoAction>
            )}
            {view === 'chat' && parentSession && !shareView && !pluginPage && (
              <ArcoAction
                iconOnly
                className="no-drag session-parent-back"
                aria-label="返回父会话"
                title={`返回父会话 · ${parentSession.title || parentSession.id}`}
                onClick={() => openSession(parentSession, { reveal: false })}
              >
                <IconChevronLeft size={16} aria-hidden="true" />
              </ArcoAction>
            )}
            {view === 'chat' && (
              <span className="min-w-0 truncate text-fg-strong">
                {terminalNodes.find((node) => node.id === activeId)?.text || '对话'}
              </span>
            )}
            {/* 顶栏右侧的工具只在桌面布局挂载，避免手机上的会话标题被挤掉。 */}
            {!isMobile && (
              <div
                data-header-actions
                className="no-drag ml-auto flex shrink-0 items-center gap-0.5"
              >
                {/* 声明了 `desktop.entry.placement: "header"` 的插件入口：与侧栏那一行是
                  同一份数据，这里只画图标，落在这一簇的最左边（窗口类图标仍贴最右）。
                  分享视图不出现在这里——那页本来就没有侧栏，插件入口也跟着一起没有。 */}
                {!shareView && (
                  <PluginHeaderEntries onOpenPage={openPluginPage} session={pluginSession} />
                )}
                {activeTerminals.map((terminal) => {
                  const badge = terminalIconBadge(activeTerminals, terminal)
                  const title = terminalIconTitle(terminal)
                  const flashSeq = controlFlashes[`terminal:${terminal.id}`] || 0
                  return (
                    <ArcoAction
                      key={terminal.id}
                      // 有编号时按钮里多一个数字，`iconOnly` 不成立（见 BrowserWindowsButton）。
                      iconOnly={!badge}
                      type="button"
                      disabled={shareView}
                      title={title}
                      aria-label={title}
                      aria-pressed={terminal.windowVisible}
                      {...longPressHandlers(() => closeTerminalControl(terminal))}
                      onContextMenu={(event) => {
                        if (shareView) return
                        event.preventDefault()
                        closeTerminalControl(terminal)
                      }}
                      onClick={() => toggleTerminalControl(terminal)}
                      // 编号写在按钮里、图标右侧：挂在盒子外面会被 32px 高的顶栏切掉底边。
                      // 没有编号时仍是原来那格 24px 见方的纯图标位。
                      className={
                        badge
                          ? 'flex h-6 shrink-0 items-center justify-center gap-1 px-1 transition-colors'
                          : 'grid size-6 shrink-0 place-items-center transition-colors'
                      }
                    >
                      <IconTerminal
                        key={flashSeq}
                        size={14}
                        className={flashSeq ? 'control-icon-flash' : undefined}
                      />
                      {badge ? (
                        <span className="text-[10px] font-medium leading-none tabular-nums text-fg-muted">{badge}</span>
                      ) : null}
                    </ArcoAction>
                  )
                })}
                {/* 浏览器常驻一枚按钮：图标右边标窗口数量（有一扇就写 1），点一下展开窗口
                  列表，新建与切到哪一扇都在列表里选（见 BrowserWindowsButton）。
                  终端仍按窗口/会话一枚图标。 */}
                <BrowserWindowsButton
                  browsers={activeBrowsers}
                  flashes={controlFlashes}
                  disabled={shareView}
                  onToggle={toggleBrowser}
                  onClose={closeBrowser}
                  onCreate={createBrowser}
                />
                <ArcoAction
                  iconOnly
                  type="button"
                  disabled={shareView}
                  title={activeTerminalOpen ? '收起终端 (Ctrl+`)' : '展开终端 (Ctrl+`)'}
                  aria-label={activeTerminalOpen ? '收起终端' : '展开终端'}
                  aria-pressed={activeTerminalOpen}
                  className="grid size-6 place-items-center transition-colors"
                  onClick={toggleActiveTerminal}
                >
                  <IconTerminal2 size={14} />
                </ArcoAction>
                <ArcoAction
                  type="button"
                  iconOnly={!gitBadge}
                  disabled={shareView}
                  title={
                    view === 'files'
                      ? '返回对话'
                      : gitBadge
                        ? `${gitBadge.title}\n在独立窗口中打开编辑器`
                        : '在独立窗口中打开编辑器'
                  }
                  aria-label={
                    view === 'files'
                      ? '返回对话'
                      : gitBadge
                        ? `在独立窗口中打开编辑器（${gitBadge.title}）`
                        : '在独立窗口中打开编辑器'
                  }
                  aria-pressed={view === 'files'}
                  className="flex h-6 items-center gap-1 px-1 transition-colors"
                  onClick={openProjectEditor}
                >
                  <IconBrandVscode size={14} />
                  {/* 变更量：加绿减红，千位以上缩写（见 git-badge.js）。精确行数与
                    文件数在 tooltip 里，不为几个数字把顶栏撑宽。 */}
                  {gitBadge && (
                    <span className="flex items-center gap-1 text-[10px] font-medium leading-none tabular-nums">
                      {gitBadge.additions && (
                        <span className="text-success-soft">{gitBadge.additions}</span>
                      )}
                      {gitBadge.deletions && (
                        <span className="text-danger-soft">{gitBadge.deletions}</span>
                      )}
                      {gitBadge.fallback && (
                        <span className="text-fg-muted">{gitBadge.fallback}</span>
                      )}
                    </span>
                  )}
                </ArcoAction>
              </div>
            )}
          </header>
          <div ref={contentRef} className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
            {/* ⌘P 快速打开会话：主区顶部的一层浮层，盖住对话区但不盖侧栏。 */}
            {sessionQuickOpen && (
              <SessionQuickOpen
                sessions={displayedSessions}
                projects={projects}
                openBySession={openBySession}
                unread={notifications.states}
                onClose={() => setSessionQuickOpen(false)}
                onOpenSession={(session) => {
                  setSessionQuickOpen(false)
                  closeMobileDrawer()
                  openSession(session)
                }}
              />
            )}
            {/* 最近用过的会话各挂一个实例，只有当前这个可见：切走再切回来不重新加载，
                思考内容 / 回合日志 / TODO 这些只活在事件流里的状态因此不会丢（见 chat-cache.js）。 */}
            {(!pluginPage ? cachedChats : []).map((node) => (
              <ChatView
                key={node.id}
                node={node}
                // 会话归属：宿主已经把「别的机器创建的会话」投影成 remoteSource。
                // 输入区据此显示「本机 / 其他机器」，并在他机会话里只读。
                remoteSource={sessionRowsById.get(node.sessionId)?.remoteSource ?? null}
                // 派生会话（挂在父会话下面、侧栏标 subagent 的那些）与普通会话一样可操作：
                // 运行中宿主经本机控制通道接入（mica/host/attach）；这条只是列表给出的
                // 备用信号——没有控制通道的宿主（例如 TUI）仍按只读跟随显示。
                externalRunning={derivedRunningSessionIds.has(node.sessionId)}
                localRunAt={
                  notifications.states[node.id]?.running
                    ? notifications.states[node.id].lastEventAt
                    : null
                }
                takeInitialPreview={takeInitialPreview}
                onForegroundReady={allowBackgroundReads}
                leaseActive={leasedSessionIds.has(node.sessionId)}
                onRefreshSessions={refreshSessions}
                cwd={terminalCwd(node.id)}
                workspaceActions={
                  contextInComposer &&
                  node.id === activeId && (
                    <>
                      {cwdButton}
                      {branchButton}
                    </>
                  )
                }
                visible={view === 'chat' && node.id === activeId && !pluginPage}
                isMobile={isMobile}
                findRequest={findRequest?.nodeId === node.id ? findRequest : null}
                onFindRequestHandled={handleFindRequestHandled}
                onSessionBound={setSessionId}
                onSessionDirectory={restoreLinkedDirectory}
                onOpenFile={openChatFile}
                onPreviewFile={openChatFilePreview}
                onOpenDocument={openDocumentInView}
                onOpenReview={openReviewInView}
                onOpenPage={openPluginPageForPlugin}
                onNewSession={createChatSession}
                onResumeSession={openSession}
                onOpenTerminal={openChatTerminal}
                onOpenSettings={() => openConfigPage('config')}
                onOpenPluginSettings={(pluginId) => openConfigPage('plugins', pluginId)}
                onSessionRenamed={refreshSessions}
                onShareSession={shareSession}
              />
            ))}
            {!activeId && view === 'chat' && (
              <div className="pointer-events-none absolute inset-0 grid place-items-center text-[13px] text-fg-faint">
                选择或新建一个会话
              </div>
            )}
          </div>
          {/* 底部终端面板（VSCode 风格）：顶栏终端图标 / Ctrl+` 控制显隐，拖顶边调高度。
              收起时留在页面上，高度收到 0 并移出键盘顺序，PTY 与滚动缓冲不会被丢掉。 */}
          {terminalMounted && (
            <section
              ref={terminalPanelRef}
              aria-label="终端面板"
              inert={!terminalVisible}
              className={`terminal-panel relative flex shrink-0 flex-col overflow-hidden bg-panel ${
                terminalVisible ? 'is-open' : ''
              }`}
              style={{ '--terminal-height': `${terminalHeight}px` }}
            >
              {/* 内层固定成展开后的高度：外层只做 0 ↔ 高度的裁切动画，xterm 在抽屉
                  推拉过程中不会跟着 ResizeObserver 反复重排。 */}
              <div
                className="terminal-panel-inner flex shrink-0 flex-col"
                style={{ height: terminalHeight }}
              >
              <div
                role="separator"
                aria-orientation="horizontal"
                aria-label="调整终端高度"
                title="拖动调整终端高度"
                data-resizing={resizingTerminal}
                className="terminal-panel-resizer shrink-0"
                onPointerDown={startTerminalResize}
              />
              {/* 这一行就是面板顶部的第一行（拖拽手柄是覆盖在它顶边的绝对定位层，见
                  `.terminal-panel-resizer`），所以里面的图标和顶栏一样居中在这条 h-8 上；
                  pr-3 与顶栏（px-3）同一条右边线：两个 h-8 栏上下相邻，右侧按钮错开一格很明显。 */}
              <div className="no-drag flex h-8 shrink-0 items-center gap-0.5 border-b border-line pl-1 pr-3">
                {/* 这条终端现在在哪个目录：点开就是输入框上方那只路径选择器，选完
                    空闲终端就地换目录、跑着东西的另开一个标签（见 applyRightTermCwd）。 */}
                {rightActiveTerm && (
                  <>
                    <StatusBarAction
                      ref={termCwdButtonRef}
                      type="button"
                      className="mr-0.5 flex h-6 min-w-0 max-w-36 shrink-0 items-center gap-1 text-xs text-fg-soft hover:text-fg-max"
                      title={`${rightActiveTermCwd || '未指定目录'}\n切换终端目录（不影响对话的目录）`}
                      aria-label="切换终端目录"
                      aria-haspopup="dialog"
                      aria-expanded={termCwdOpen}
                      onClick={openTermCwdPicker}
                    >
                      <IconFolder size={13} className="shrink-0 opacity-75" />
                      <span className="min-w-0 truncate">
                        {splitCwd(normalizeCwd(rightActiveTermCwd)).tail ||
                          rightActiveTermCwd ||
                          '选择目录'}
                      </span>
                      <IconChevronDown size={11} className="shrink-0 opacity-60" />
                    </StatusBarAction>
                    <span aria-hidden="true" className="mx-1 h-3.5 w-px shrink-0 bg-line" />
                  </>
                )}
                <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto">
                  {rightTerms.map((node) => {
                    const active = node.id === rightActiveTerm
                    // 终端里手跑的 mica 结束一轮时会留下未读（dock 徽标与这里同一份状态）。
                    // 点这个标签、或者在这个终端里敲一下，就会把那条 PTY 标记已读。
                    const unread = !!notifications.states[node.id]?.unread
                    return (
                      <div
                        key={node.id}
                        className={`group flex h-6 min-w-0 shrink-0 items-center gap-1 rounded-md px-2 text-xs transition-colors ${
                          active
                            ? 'bg-active text-fg-max'
                            : 'text-fg-soft hover:bg-overlay hover:text-fg-max'
                        }`}
                      >
                        <button
                          type="button"
                          title={node.cwd ? `${node.text}\n${node.cwd}` : node.text}
                          className="flex min-w-0 items-center gap-1.5"
                          onClick={() => {
                            setRightActiveTermByChat((prev) => ({ ...prev, [activeId]: node.id }))
                            // 已经是当前标签时点它不会触发 activate，这里补一次「看过了」
                            notifications.markRead(node.id, 'terminal-tab')
                          }}
                        >
                          <IconTerminal2 size={12} className="shrink-0 opacity-75" />
                          <span className="max-w-36 truncate">{node.text}</span>
                          {unread ? (
                            <span
                              title="有未读结果"
                              className="size-1.5 shrink-0 rounded-full bg-info"
                            />
                          ) : null}
                        </button>
                        <ArcoAction
                          type="button"
                          iconOnly
                          title="关闭终端"
                          className={`grid h-4 w-4 shrink-0 place-items-center transition-opacity ${
                            isMobile ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
                          }`}
                          onClick={() => closeRightTerm(node.id)}
                        >
                          <IconX size={11} />
                        </ArcoAction>
                      </div>
                    )
                  })}
                </div>
                <ArcoAction
                  type="button"
                  iconOnly
                  title="新建终端（当前目录）"
                  aria-label="新建终端"
                  className="grid h-6 w-6 shrink-0 place-items-center transition-colors"
                  onClick={createRightTermHere}
                >
                  <IconPlus size={14} />
                </ArcoAction>
                <ArcoAction
                  type="button"
                  iconOnly
                  title="收起终端 (Ctrl+`)"
                  aria-label="收起终端"
                  className="grid h-6 w-6 shrink-0 place-items-center transition-colors"
                  onClick={() => setTerminalOpen(false)}
                >
                  <IconX size={13} />
                </ArcoAction>
              </div>
              <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
                {/* 分块还没到就先给个说明：空白面板和「终端坏了」在屏幕上是一样的。 */}
                <Suspense
                  fallback={
                    <div className="grid flex-1 place-items-center text-xs text-fg-muted">
                      正在加载终端…
                    </div>
                  }
                >
                  <TerminalHost
                    ref={terminalRef}
                    nodes={allRightTerms}
                    activeId={rightActiveTerm}
                    visible={terminalVisible}
                    pane="terminal"
                    docked={false}
                    sidebarCollapsed={sidebarCollapsed}
                    resolveCwd={rightTermCwd}
                    commandFor={commandFor}
                    onRead={(id, reason) => {
                      touchRightTerm(id)
                      notifications.markRead(id, reason)
                    }}
                    onMicaExit={closeRightTerm}
                  />
                </Suspense>
                {isMobile && rightActiveTerm && <TerminalKeyBar onSend={sendTerminalKey} />}
              </div>
              </div>
            </section>
          )}
          {/* 侧栏点开的文本文件占住对话区这一块（不盖侧栏、也不卸掉下面的对话）：
              关掉、或点任意一条会话就回到对话。 */}
          {openDocument && (
            <div className="document-pane-enter absolute inset-0 z-20 flex flex-col bg-canvas">
              <Suspense fallback={null}>
                <DocumentPane doc={openDocument} onClose={() => setOpenDocument(null)} />
              </Suspense>
            </div>
          )}
          {!contextInComposer && view !== 'files' && (
            <footer className="safe-bottom flex h-7 shrink-0 items-center justify-between gap-4 border-t border-line-soft bg-shade px-3 text-xs text-fg-soft no-drag">
              <div className="flex min-w-0 items-center gap-1">{branchButton}</div>
              {cwdButton}
            </footer>
          )}
        </main>
      </div>
      {filesMounted && (
        <section
          className={`fixed inset-0 z-50 flex flex-col overflow-hidden bg-canvas text-fg-strong ${
            view === 'files' ? '' : 'hidden'
          }`}
          role="dialog"
          aria-modal="true"
          aria-label="编辑器"
        >
          <header className="safe-top drag-region flex h-8 shrink-0 items-center border-b border-line bg-panel px-3 text-xs font-medium text-nav-fg">
            <span className="min-w-0 truncate">编辑器</span>
            <ArcoAction
              type="button"
              className="no-drag ml-auto flex h-6 items-center gap-1 px-1.5"
              title="返回对话"
              aria-label="关闭编辑器"
              onClick={() => setView('chat')}
            >
              <IconX size={13} />
              <span>关闭</span>
            </ArcoAction>
          </header>
          <Suspense fallback={null}>
            <FilesView
              ref={attachFilesRef}
              /* 评审一条 PR 时编辑器停在那个仓库上：它只是页面目录，会话 cwd 不变。 */
              root={reviewTarget?.cwd || activeCwd || null}
              contextKey={activeId}
              visible={view === 'files'}
              askText={askText}
              compare={reviewTarget}
              onCompareBaseChange={changeReviewBase}
              onCompareHeadChange={changeReviewHead}
              onGitChanged={() => refreshGit({ cwd: terminalCwd(activeRef.current), quiet: true })}
              onCornerResizeStart={null}
            />
          </Suspense>
        </section>
      )}
      {/* 编辑器里侧栏由视图让出，这枚开关此刻没有可切换的东西——留着只会点了没反应。 */}
      {!isMobile && !shareView && view !== 'files' && (
        <ArcoAction
          type="button"
          iconOnly
          title={sidebarCollapsed ? '展开侧栏' : '收起侧栏'}
          aria-label={sidebarCollapsed ? '展开侧栏' : '收起侧栏'}
          aria-expanded={!sidebarCollapsed}
          /* top-1 + size-6：中心与顶栏（h-8）里的图标同一水平线，别用 top-2 那种整体偏低的尺寸。 */
          className="workspace-sidebar-toggle no-drag fixed left-0 top-1 z-50 grid size-6 place-items-center"
          style={{
            translate: sidebarCollapsed
              ? `${SIDEBAR_TOGGLE_COLLAPSED_LEFT}px`
              : `calc(var(${SIDEBAR_WIDTH_VAR}) - ${SIDEBAR_TOGGLE_GUTTER}px)`
          }}
          onClick={setCollapsed}
        >
          <IconLayoutSidebarLeftCollapse size={16} />
        </ArcoAction>
      )}
      {view === 'files' && (
        <Suspense fallback={null}>
          <QuickSearch
            getRoot={getSearchRoot}
            openFile={openSearchFile}
            closeActiveFile={closeSearchFile}
            disabled={branchPickerOpen || !!prompt}
          />
        </Suspense>
      )}
      {branchPickerOpen && git.cwd && (
        <BranchPicker
          cwd={git.cwd}
          askText={askText}
          canOperate={canChangeBranch}
          onChanged={branchChanged}
          onClose={closeBranchPicker}
          autoFocus={!branchHover.byHover}
          // 移动端软键盘会改变可视高度，贴按钮定位容易算出屏幕外；窄屏仍用居中面板。
          anchorRef={isMobile ? null : branchButtonRef}
        />
      )}
      {prompt && <TextPrompt prompt={prompt} onClose={closePrompt} />}
      {filePreview && (
        <Suspense fallback={null}>
          <FilePreviewModal
            key={`${filePreview.path}:${filePreview.line ?? ''}:${filePreview.column ?? ''}`}
            target={filePreview}
            onClose={() => setFilePreview(null)}
            onOpenInEditor={(path, position) => openFileInView(path, position)}
          />
        </Suspense>
      )}
      {cwdModalOpen && (
        <CwdModal
          cwd={terminalCwd(activeId) || git.cwd || ''}
          invalid={!cwdValid}
          error={cwdSwitchError}
          recent={recentCwds}
          autoFocus={!cwdHover.byHover}
          anchorRef={isMobile ? null : cwdButtonRef}
          anchorAlign={contextInComposer ? 'start' : 'end'}
          onClose={closeCwdPicker}
          onApply={changeChatCwd}
        />
      )}
      {/* 终端自己的目录选择器：与输入框上方那只共用同一个组件和「最近路径」。 */}
      {termCwdOpen && terminalVisible && rightActiveTerm && (
        <CwdModal
          cwd={rightActiveTermCwd || ''}
          error={termCwdError}
          recent={recentCwds}
          autoFocus
          anchorRef={isMobile ? null : termCwdButtonRef}
          anchorAlign="start"
          ariaLabel="切换终端目录"
          onClose={closeTermCwdPicker}
          onApply={applyRightTermCwd}
        />
      )}
      {/* 设置 / 插件：盖住整个窗口的一层。留一条顶部拖动条，否则整页打开后窗口没法拖
          （macOS 的交通灯是系统画在页面之上的，不受这层影响）。 */}
      {configPage && (
        <div className="config-page-overlay fixed inset-0 z-[9500] flex flex-col bg-canvas">
          {/* 桌面端留一条拖动条：整页盖住窗口后没有别处可以拖（macOS 的交通灯由系统画在
              页面之上，不受这层影响）。手机上没有窗口可拖，省掉这条空档。 */}
          {!isMobile && (
            <div
              className="drag-region h-8 shrink-0 border-b border-line bg-panel"
              aria-hidden="true"
            />
          )}
          <div className="no-drag flex min-h-0 flex-1 flex-col">
            <Suspense
              fallback={
                <div className="grid flex-1 place-items-center text-xs text-fg-muted">
                  正在加载…
                </div>
              }
            >
              <SettingsView
                section={configPage.section}
                pluginId={configPage.pluginId}
                {...configTargetForSession({
                  activeNode,
                  activeSessionRow,
                  activeSessionId,
                  activeChatCwd
                })}
                onClose={closeConfigPage}
                onNewSession={launchPluginFromConfig}
                onOpenPluginPage={openPluginPageById}
              />
            </Suspense>
          </div>
        </div>
      )}
      {/* 插件的整页视图：与配置页同一层，盖住整个窗口，左上角返回对话。 */}
      {pluginPage && (
        <PluginPage
          entry={pluginPage}
          onClose={closePluginPage}
          onCreateSession={createPluginPageSession}
          onSessionBound={setSessionId}
          onPin={pinPluginPage}
          conversationCallbacks={pluginConversationCallbacks}
        />
      )}
    </>
  )
}
