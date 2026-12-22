import { copyText } from './transport'
import { confirmAction } from './desktop-dialog'
import Collapse from './Collapse'
import {
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  memo,
  useMemo,
  useReducer,
  useRef,
  useState,
  useId,
  useSyncExternalStore
} from 'react'
import { createPortal } from 'react-dom'
import {
  IconAdjustments,
  IconAlertCircle,
  IconAlertTriangle,
  IconCircle,
  IconCircleCheck,
  IconCircleDot,
  IconLayersSubtract,
  IconArrowUp,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconCopy,
  IconDots,
  IconExternalLink,
  IconGitCommit,
  IconGitFork,
  IconInfoCircle,
  IconLoader2,
  IconClock,
  IconPaperclip,
  IconPhotoOff,
  IconPlus,
  IconPuzzle,
  IconQuote,
  IconRefresh,
  IconShare,
  IconSquareFilled,
  IconStopwatch,
  IconTerminal,
  IconTrash,
  IconX
} from '@tabler/icons-react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { formatTokens as formatSharedTokens } from '@packages/mica-web-shared'
import { comparableText } from '@packages/mica-common/promptText.js'
import { isSystemEventText } from '@packages/mica-common/systemEvent.js'
import { keepsBackgroundTaskRow } from '@packages/mica-common/backgroundTaskVisibility.js'
import { keepsSubagentTaskRow } from '@packages/mica-common/subagentVisibility.js'
import {
  projectTodoSnapshot,
  resolveTodoPanel,
  summarizeTodoProgress,
  todoItemLabel
} from '@packages/mica-common/todoState.js'
import {
  ArcoAction,
  ArcoPopover,
  Button,
  Checkbox,
  Input,
  MenuItem,
  MenuList,
  PluginIcon,
  QrCode,
  resolvePluginIcon
} from '@mica-config-ui/web'
import { ChatLink, ChatPathContext, PathText, PathToken } from './PathToken'
import { ConversationMenu, ConversationMenuRow, ConversationMenuSeparator } from './ConversationMenu'
import { FloatingMenu } from './FloatingMenu'
import { composerDropText, droppedFilePaths } from './composer-drop'
import { ChatFind } from './ChatFind'
import { ChatPromptTimeline } from './ChatPromptTimeline'
import {
  mergeRequestContext,
  mergeSavedContext,
  ownsSessionProjectionUpdate
} from './chat-context-meta.js'
import { ChatContextUsage } from './ChatContextUsage'
import {
  previewChatActivity,
  readCachedTranscript,
  readRestoreTranscript,
  takeCachedTranscript,
  writeCachedTranscript
} from './chat-cache'
import { createChatResyncQueue } from './chat-resync'
import { externalDisplayRows, externalTurnPhase, startExternalFollow } from './chat-follow'
import {
  historyPageRequestStatus,
  historyPageState,
  noticeNeedsHistoryResync,
  prependedScrollTop
} from './chat-history-pages'
import { usePageVisible } from './use-page-visible'
import { transcriptMessagesForDisplay, updateStreamMessage } from './chat-stream'
import {
  bindTranscriptTurn,
  clearReplayAnchors,
  deliverTranscriptInput,
  insertTranscriptRow,
  markReplayAnchor,
  maxEventSequence,
  removePersistedSystemInput,
  restoreArchivedOrder
} from './chat-transcript-order'
export { resetTranscriptCache } from './chat-cache'
import { rollbackAttemptReasoning, rollbackAttemptText } from './chat/text-rollback'
import { collapseCompactToolNotes, compactToolDetailLines } from './chat/compact-notes'
import { mergeCompactCheckpoints } from './chat/compact-checkpoint'
import { findPresetForSearch } from './chat-find-preset'
import { splitMarkdownChunks } from './chat-markdown-chunks'
import {
  parsePathHref,
  remarkPathLinks,
  splitTextByImages,
  splitUserMessageImages
} from './chat-paths'
import { protectEmphasisAutolinks, remarkAutolinkPunctuation } from './chat-autolink'
import { ComposerImageStrip, resolveImageSource } from './composer-images'
import { pasteIntoComposer } from './composer-paste'
import { formatLogElapsed, turnLogHeadSummary } from './chat-tool-display'
import { askRemainingMs, formatAskCountdown } from './chat-ask'
import { ReasoningRow, ToolActivityRow } from './chat-tool-views'
import {
  findTurnToolIndex,
  groupActivityRounds,
  isActivityMessage,
  mergeTurnThinking,
  planThinkingFlow,
  turnActivitySettledAt
} from './chat-turn-activity'
import {
  clampThinkingHeight,
  nextThinkingViewportHeight,
  thinkingAutoMax,
  thinkingDragMax
} from './chat-thinking-height'
import { ModalMeta, ModalSection, ModalShell } from './chat-modal'
import { SectionActions, ToolDetailDialog } from './chat-tool-detail'
import { lazyView } from './lazy-view'

const TurnTimingDialog = lazyView(() => import('./TurnTimingDialog'), 'TurnTimingDialog', {
  overlay: true
})
const SessionSettingsDialog = lazyView(
  () => import('./SessionSettingsDialog'),
  'SessionSettingsDialog',
  {
    overlay: true
  }
)
const ContextDetailDialog = lazyView(() => import('./ContextDetailDialog'), 'ContextDetailDialog', {
  overlay: true
})

// 会话详情弹窗与侧栏会话行的「查看详情」是同一个组件（含用量页签），按需加载——
// stats 目录的代码不进对话框的启动路径。
const SessionDetailModal = lazyView(
  () => import('./stats/SessionDetailModal'),
  'SessionDetailModal',
  { overlay: true }
)
import { applyTurnTimingEvent, createTurnTimingState, summarizeTurnTiming } from './turn-timing'
import { CodeView } from './CodeView'
import { DigestNotice, DigestNoticeContent } from './DigestNotice'
import { restoreChatNotices, upsertChatNotice } from './chat-notices'
import { canCollapseMessage, measureChatCollapse } from './chat-collapse'
import { ChatTooltip } from './chat-hover-tooltip'
import { displayedModelId, modelPickerGroups, sameModelCatalogOptions } from './chat-model-identity'
import { notify } from './notify'
import {
  parseSessionMenuAction,
  runSessionMenuPluginAction,
  runSessionMenuPluginActionWithNotice,
  mergeMenuNotices,
  useSessionMenuPlugins
} from './session-menu-plugins'

function formatTokens(value) {
  return formatSharedTokens(value, { millionDecimals: 2 })
}

/**
 * 「用户在敲字」信号的最小间隔。
 *
 * 它只是给插件的提前量（自动压缩据此判断会话空闲了多久），不是每个按键都要通知：
 * 输入框每变一次就发一次请求，打一行字就是十几次往返。
 */
const INPUT_ACTIVITY_INTERVAL_MS = 2000

/** 补全浮层的空态文案：加载中 / 失败 / 没有匹配（文件侧与 CLI 的措辞一致）。 */
function completionEmptyText(kind, loading, failed) {
  if (kind === 'skill') {
    if (loading) return '正在加载…'
    if (failed) return '加载扩展能力失败'
    return '没有匹配的结果'
  }
  if (loading) return '正在搜索文件…'
  return failed ? '文件搜索失败' : '没有找到匹配文件'
}
import { CHAT_COMMANDS, findChatCommand } from './chat-commands'
import {
  CHAT_ACTION_COMMIT,
  CHAT_ACTION_QUICK_COMPACT,
  chatActionShortcut,
  chatShortcutBlockedTarget,
  chatShortcutLabel
} from './chat-shortcuts'
import {
  FILE_COMPLETION_DEBOUNCE_MS,
  activeCompletion,
  applyCompletion,
  collapsePluginCompletions,
  completionInsertText,
  fileCompletionOptions,
  filterSlashCompletionOptions,
  isPluginCompletion,
  slashCompletionOptions
} from './chat-completions'
import ComposerCompletionPalette from './ComposerCompletionPalette'
import { PluginPanels, PluginQuickBar } from './PluginPanels'
import {
  applyPanelResult,
  notifyPluginPanelStatusChanged,
  panelViewContext,
  prefixPanelDraft,
  readPanelSubmenu,
  submenuActionOpensPanel,
  usePluginPanels,
  withoutPlanReceipts,
  writePanelView
} from './plugin-panels'
import { queuePluginLaunch, subscribePluginLaunch, takePluginLaunch } from './plugin-launch'
import { usePopoverDismiss } from './Popover'
import {
  backgroundTaskStatusLabel,
  buildSubagentTimeline,
  isBackgroundTaskRunning,
  isSubagentRunning,
  isSubagentToolRunning,
  sameTaskDetail,
  subagentStatusLabel,
  subagentToolOf,
  taskElapsedMs,
  taskOutputWindowLabel,
  timelineSignature,
  waitTaskKindLabel,
  waitTaskSummary,
  waitTaskTooltip
} from './chat-task-detail'
import { longPressHandlers, useLatest } from './hooks'
import { timelineUserMessages } from './chat-conversation-nav'
import { messageTimeLabel, messageTimeMs } from './chat-message-time'

export { messageTimeLabel, messageTimeMs } from './chat-message-time'
import {
  readScrollEntry,
  resolveScrollRestore,
  turnLogScrollOffset,
  writeScrollEntry
} from './chat-scroll'
import { mergeRecalledDraft, resolveQueueRecall } from './chat-recall'
import {
  pruneSentQueueItems,
  queuedStateIds,
  staleQueueItemIds,
  staleQueueStateIds
} from './chat-queue-view'
import { uid } from './workspace'
import { setUiStateEntries, subscribeUiState, uiStateKeys } from './ui-state'
import {
  findQuoteBlocks,
  quoteIntoDraft,
  removeQuoteBlock,
  splitQuoteSegments
} from './quote-message'
import ChatComposer from './ChatComposer'
import { composerReadonlyReason } from './composer-readonly'
import { EditorState } from '@codemirror/state'
import { composerMarkdown, composerSpans } from './composer-markdown'
import { ReferenceTag } from './reference-tag'
import '../assets/main-chat.css'
import '../assets/chat-mobile.css'
import { PluginComposerControls } from './PluginComposerControls'
import {
  ComposerModelPicker,
  ComposerRolePicker,
  ComposerTags,
  MobileComposerChoices
} from './ComposerPickers'

const MAX_INPUT_ROWS = 10
const SCROLL_BOTTOM_THRESHOLD = 72
// 模型目录只在配置变化时才变：渲染层留一份，浮层展开时先画它、过一阵才后台刷新。
const MODEL_CATALOG_TTL_MS = 60_000
// 角色选择器与「+」菜单的角色二级菜单共用同一份选项：`label` 是人看的标题，`detail`
// 只是行尾那截灰色副标题（角色名字在两侧都写一遍没有意义，所以只说来源）。
function rolePickerOptions(roles) {
  return [
    { value: 'default', label: '默认角色', detail: '内置默认系统提示' },
    ...(roles || []).map((role) => {
      const name = typeof role === 'string' ? role : role?.name
      const pluginId = typeof role?.pluginId === 'string' ? role.pluginId.trim() : ''
      return {
        value: name,
        label: name,
        ...(role?.tag === 'plugin'
          ? { detail: pluginId && pluginId !== name ? `插件 · ${pluginId}` : '插件' }
          : {})
      }
    })
  ]
}
/** 队列状态的低频诊断日志：renderer-*.jsonl（level=info），留给「界面挂着排队行」复盘用。 */
function queueTrace(event, fields) {
  globalThis.window?.__micaLog?.info?.(event, fields)
}
// 回复流里的思考块：高度跟着内容长，上限按对话区实际的可用高度算（见
// `chat-thinking-height.js`）。拖动只作用于当前这一轮，双击手柄恢复自动高度。
const SUPPORTS_FIELD_SIZING =
  typeof CSS !== 'undefined' && typeof CSS.supports === 'function'
    ? CSS.supports('field-sizing', 'content')
    : false

const TOKEN_THRESHOLDS = [80_000, 120_000, 200_000, 300_000]
const RATIO_THRESHOLDS = [40, 50, 60, 70]
const TOKEN_LEVEL_CLASS = [
  '',
  'chat-status-blue',
  'chat-status-yellow',
  'chat-status-red',
  'chat-status-red'
]
const RATIO_LEVEL_CLASS = [
  '',
  'chat-status-blue',
  'chat-status-yellow',
  'chat-status-red',
  'chat-status-red'
]

function levelFor(value, thresholds) {
  let level = 0
  for (const threshold of thresholds) {
    if (value >= threshold) level += 1
  }
  return level
}

function useCopied(resetMs = 1400) {
  const [copied, setCopied] = useState(false)
  const copy = useCallback(
    (text) => {
      void copyText(text).then((ok) => {
        if (!ok) return
        setCopied(true)
        window.setTimeout(() => setCopied(false), resetMs)
      })
    },
    [resetMs]
  )
  return [copied, copy]
}

function nodeText(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(nodeText).join('')
  return nodeText(node.props?.children)
}

function CodeBlock({ children }) {
  const [copied, copy] = useCopied()
  const child = Array.isArray(children) ? children[0] : children
  const code = nodeText(child?.props?.children ?? children).replace(/\n$/, '')
  const language = /language-([^\s]+)/.exec(child?.props?.className || '')?.[1] || 'text'

  return (
    <div className="chat-code-block">
      <div className="chat-code-header">
        <span>{language}</span>
        <ArcoAction type="button" onClick={() => copy(code)} aria-label="复制代码">
          {copied ? <IconCheck size={11} /> : <IconCopy size={11} />}
          <span>{copied ? '已复制' : '复制'}</span>
        </ArcoAction>
      </div>
      <CodeView text={code} language={language} />
    </div>
  )
}

function isExternalHref(href) {
  return /^(https?:|mailto:)/i.test(href || '')
}

/** 引用条上那行摘要：首行、折叠空白、限长。 */
function quoteSummary(text) {
  const first = String(text ?? '')
    .split('\n')
    .find((line) => line.trim().length > 0)
  const line = (first ?? '').replace(/\s+/g, ' ').trim()
  return line.length > 42 ? `${line.slice(0, 42)}…` : line
}

/**
 * 输入框上方的引用条：草稿里有几个引用块就列几条，✕ 只删那一个块。
 *
 * 和 ComposerImageStrip 同源——都是从草稿文本反推出来的视图，不另存状态，所以它
 * 天然跟着草稿一起持久化、一起在窗口之间同步；用户删引用也不必自己划选 20 行代码。
 */
function ComposerQuoteStrip({ text, onRemove }) {
  const blocks = findQuoteBlocks(text)
  if (!blocks.length) return null
  return (
    <div className="chat-composer-quotes" aria-label="输入中的引用">
      {blocks.map((block) => (
        <div className="chat-composer-quote" key={`${block.start}:${block.end}`}>
          <IconQuote size={11} aria-hidden="true" />
          <span className="chat-composer-quote-label">{block.label}</span>
          <span className="chat-composer-quote-text">{quoteSummary(block.text)}</span>
          <span className="chat-composer-quote-size">{`${block.text.split('\n').length} 行`}</span>
          <ArcoAction
            iconOnly
            type="button"
            className="chat-composer-quote-remove"
            title="移除引用"
            aria-label="移除引用"
            onClick={() => onRemove(block)}
          >
            <IconX size={11} />
          </ArcoAction>
        </div>
      ))}
    </div>
  )
}

// `[Image](路径)` / `![alt](路径)` 里没有信息量的 alt：显示时退回路径本身。
const GENERIC_IMAGE_ALT = new Set(['Image', '图片', 'image', 'img', 'IMG'])
// 伪协议（`data:`/`blob:`）与被 urlTransform 拦下的写法：没有可点的路径，只留标签。
const IMAGE_URL_SCHEME = /^[a-z][a-z0-9+.-]*:/i
const IMAGE_LOCAL_PATH = /^(?:~[\\/]|\/|[a-zA-Z]:[\\/]|\.{1,2}[\\/])/

/**
 * 正文里不内联渲染图片：图片引用降级成可点的链接文本。
 *
 * 本地图片交给 PathToken（单击弹预览、⌘ 单击开编辑器，与正文里的图片路径同一套手感），
 * 远程图片按外链打开发送，`data:` 只留一个可读标签——否则满屏 base64。
 * 只有「已发送的用户消息」把图片抽成气泡上方的缩略图行（见 UserMessageImages）；
 * 助手正文、引用块、notice 仍然走这里，段落中间不插图。
 */
function ImageLink({ source, alt }) {
  const value = String(source || '').trim()
  if (/^https?:\/\//i.test(value)) {
    return (
      <a
        className="chat-image-link"
        href={value}
        onClick={(event) => {
          event.preventDefault()
          window.mica.terminal.openExternal(value).catch(() => {})
        }}
      >
        {alt || value}
      </a>
    )
  }
  if (!value || (IMAGE_URL_SCHEME.test(value) && !IMAGE_LOCAL_PATH.test(value))) {
    return <span className="chat-image-ref">{alt || '[图片]'}</span>
  }
  return <PathToken path={value} text={alt && !GENERIC_IMAGE_ALT.has(alt) ? alt : value} />
}

/**
 * 消息正文里的图片引用只保留链接文本（见 ImageLink），其余文本照旧走路径识别。
 *
 * 用户上传的图片在会话里就是一段 `[Image](~/.mica/images/xxx.jpg)` 文本，直接原样显示
 * 会带上多余的 `[Image](...)` 包装，所以按引用切成片段单独渲染。已发送的用户消息
 * 在到达这里之前就已经把图片抽成单独一行（见 splitUserMessageImages），这段链路留给
 * 助手正文、引用块与 notice。
 */
export function MessageText({ text }) {
  const segments = useMemo(() => splitTextByImages(text), [text])
  if (!segments.some((segment) => segment.type === 'image'))
    return <CapabilityAwareText text={text} />
  return segments.map((segment, index) =>
    segment.type === 'image' ? (
      <ImageLink
        key={`image:${index}:${segment.source}`}
        source={segment.source}
        alt={segment.alt}
      />
    ) : (
      <CapabilityAwareText key={`text:${index}`} text={segment.text} />
    )
  )
}

/**
 * 已发送消息里的富文本引用与输入框走同一份解析和同一枚标签。
 *
 * 原文不能改——编辑重发按文本定位，改了就落到别的消息上。这里只换渲染：
 * `composerMarkdown`/`composerSpans` 认出来的引用（`[skill:cooper](…)`、
 * `[mcp:…](…)`、`@file`、`[说明](url)`…）用输入框那枚 `ReferenceTag` 标签画出来，
 * 发送前后长得一样；其余文字照旧交给 `PathText`，路径与裸链接仍然可点。
 */
function referenceSpans(text) {
  try {
    const state = EditorState.create({ doc: text, extensions: [composerMarkdown] })
    return composerSpans(state).filter((span) => span.target)
  } catch {
    return []
  }
}

function RichReference({ span }) {
  const { kind, label, target } = span
  if (kind === 'image') return <ImageLink source={target} alt={label} />
  const tag = (
    <span className={`composer-ref composer-${kind}`}>
      <ReferenceTag span={span} hint="点击打开" />
    </span>
  )
  // HTTP 的 MCP server / 普通链接点开交给系统浏览器；skill、文件与本地 MCP
  // 指向本机文件（例如 `SKILL.md`），走路径那套打开/预览方式。
  if (/^https?:/i.test(target))
    return (
      <ChatLink url={target} text={label}>
        {tag}
      </ChatLink>
    )
  return (
    <PathToken path={target} text={label} className="chat-message-ref">
      {tag}
    </PathToken>
  )
}

function CapabilityAwareText({ text }) {
  const spans = useMemo(() => referenceSpans(text), [text])
  if (!spans.length) return <PathText text={text} />
  const parts = []
  let cursor = 0
  spans.forEach((span, index) => {
    if (span.from < cursor) return
    if (span.from > cursor)
      parts.push(<PathText key={`text:${index}:${cursor}`} text={text.slice(cursor, span.from)} />)
    parts.push(<RichReference key={`ref:${index}:${span.from}`} span={span} />)
    cursor = span.to
  })
  if (cursor < text.length)
    parts.push(<PathText key={`text:end:${cursor}`} text={text.slice(cursor)} />)
  return parts
}

/**
 * 用户消息正文：点「引用」插进来的引用块渲染成引用区，其余照旧。
 *
 * 只改渲染，**原文一个字都不改**——编辑重发按文本定位（comparableText +
 * promptOccurrenceFromEnd），改动文本会让定位落到别的消息上。
 */
export function UserMessageText({ text }) {
  const segments = useMemo(() => splitQuoteSegments(text), [text])
  if (segments.length <= 1) return <MessageText text={text} />
  return segments.map((segment, index) =>
    segment.type === 'quote' ? (
      <div className="chat-quote" key={`quote:${index}`}>
        <span className="chat-quote-label">{segment.label}</span>
        <div className="chat-quote-text">
          <PathText text={segment.text} />
        </div>
      </div>
    ) : (
      <MessageText key={`text:${index}`} text={segment.text.replace(/^\n+|\n+$/g, '')} />
    )
  )
}

/**
 * 长用户消息（自己贴的长文本、模型生成的压缩摘要都以 user 角色落库）默认只展示
 * 10 行：它们常常占满几十屏，把回答推到很远。折叠判定按 `scrollHeight` 与
 * computed `lineHeight` 算，换行与窗口宽度都算数。折叠态悬停弹浮层看全文
 * （`chat-hover-tooltip.jsx`，不用原生 title：长文本可换行、滚动查看）。
 */
function UserMessageBody({ text }) {
  const contentRef = useRef(null)
  const [collapsed, setCollapsed] = useState(false)
  const [totalLines, setTotalLines] = useState(0)
  const [expanded, setExpanded] = useState(false)

  useLayoutEffect(() => {
    const element = contentRef.current
    if (!element || !canCollapseMessage(text)) return undefined
    const measure = () => {
      const style = window.getComputedStyle(element)
      const lineHeight =
        Number.parseFloat(style.lineHeight) || Number.parseFloat(style.fontSize) * 1.28
      const next = measureChatCollapse({ scrollHeight: element.scrollHeight, lineHeight })
      setCollapsed((previous) => (previous === next.collapsible ? previous : next.collapsible))
      setTotalLines((previous) => (previous === next.totalLines ? previous : next.totalLines))
    }
    measure()
    // 宽度变化会改变折行数：同一段文字在窄窗口里可能从 8 行变成 20 行。
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [text])

  const clipped = collapsed && !expanded
  return (
    <>
      <ChatTooltip text={text} enabled={clipped}>
        <div
          ref={contentRef}
          className={`chat-message-collapsible ${clipped ? 'chat-message-collapsible-clipped' : ''}`}
        >
          <UserMessageText text={text} />
        </div>
      </ChatTooltip>
      {collapsed && (
        <ArcoAction
          type="button"
          className="chat-message-collapse-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? '收起' : `展开全部（共 ${totalLines} 行）`}
        </ArcoAction>
      )}
    </>
  )
}

// 远程/内联地址：预览与加载都原样用，不能被当成会话相对路径拼到 cwd 上。
const REMOTE_IMAGE_SOURCE = /^(?:https?:|data:|blob:)/i

/** 缩略图的读屏/悬停标签：alt 有信息量就用它，否则用文件名（`[Image](路径)` 的 alt 就是
 *  没有信息量的「Image」，path 本身又太长，贴成 title 会把气泡撑爆）。 */
function userImageLabel(image) {
  const alt = String(image.alt || '').trim()
  if (alt && !GENERIC_IMAGE_ALT.has(alt)) return alt
  const tail =
    String(image.source || '')
      .split(/[\\/]/)
      .filter(Boolean)
      .pop() || ''
  return tail.split(/[?#]/)[0] || '图片'
}

/**
 * 已发送消息里的一张图片。
 *
 * 点开的是对话里原有的那个图片预览（与正文里的图片路径同一个弹窗，见 ChatView 的
 * `previewImage`），所以这里只做排版与降级：本地相对路径按会话 cwd 解析，远程地址
 * 原样交给预览；文件被删掉/读不动时缩成一个「图片已不可用」的占位，不留破图。
 */
function UserMessageImage({ image, actions }) {
  const [failed, setFailed] = useState(false)
  const label = userImageLabel(image)
  const remote = REMOTE_IMAGE_SOURCE.test(image.source)
  const source = remote ? image.source : (actions?.resolvePath?.(image.source) ?? image.source)
  const open = () => {
    if (!actions) return
    if (actions.previewImage) actions.previewImage(image.source, label)
    else actions.preview?.(source, label)
  }
  return (
    <button
      type="button"
      className={`chat-message-image${failed ? ' chat-message-image-failed' : ''}`}
      title={failed ? `图片已不可用：${image.source}` : `预览图片：${source}`}
      aria-label={`预览图片 ${label}`}
      onClick={(event) => {
        // 这一层是「打开预览」，不是消息本身的点击（消息上的双击是编辑）
        event.stopPropagation()
        open()
      }}
    >
      {failed ? (
        <span className="chat-message-image-fallback">
          <IconPhotoOff size={16} aria-hidden="true" />
          <span>图片已不可用</span>
        </span>
      ) : (
        <img
          src={resolveImageSource(source)}
          alt={label}
          loading="lazy"
          decoding="async"
          draggable={false}
          onError={() => setFailed(true)}
        />
      )}
    </button>
  )
}

/**
 * 已发送消息的独立图片行：缩略图靠右、压在文字气泡上方（参考 VSCode 的用户消息）。
 *
 * 图片是从原文里抽出来的（见 splitUserMessageImages），所以纯图片消息没有空气泡；
 * 多张图换行排在同一个右对齐的行里。
 */
export function UserMessageImages({ images }) {
  const actions = useContext(ChatPathContext)
  if (!images.length) return null
  return (
    <div
      className={`chat-message-images${images.length > 1 ? ' chat-message-images-many' : ''}`}
      aria-label={`消息里的 ${images.length} 张图片`}
      data-chat-user-images={images.length}
    >
      {images.map((image) => (
        <UserMessageImage key={`${image.source}`} image={image} actions={actions} />
      ))}
    </div>
  )
}

// 「这条什么时候会发出去」。忙时的 Enter/Tab/Shift+Tab 都走 host 的 after_iteration
// 单槽（mica/queue/queued 扩展通知，注入活跃 turn），after_turn 只留给显式请求；
// 轮次已经结束（点了停止 / 这一轮失败）时排队条目仍留在单槽里等撤回，此刻已经
// 没有「正在跑的迭代」可注入，不能说还在等迭代边界。宿主占着会话做耗时工作
// （自动压缩的模型摘要）时等的是那段工作收尾，宿主会带 label 说明是哪一段。
export function queueSendTiming(items, running) {
  const first = items[0] || {}
  if (first.waitingFor === 'maintenance') return `${first.waitingLabel || '整理'}结束后发送`
  if (!running) return '下一轮开始时发送'
  if (first.queueMode === 'after_iteration') return '工具调用结束后发送'
  return '本轮结束后发送'
}

// 排队消息只在这里出现（不进对话历史，见 transcriptMessages 的过滤）：靠右的待发送气泡，
// 沿用用户消息的右侧气泡语法；气泡上方一行小字写「排队中 · 时机」与撤回动作，只有多条时
// 才显示序号。正文两行截断、悬停看全文；整条双击与按钮同为一次撤回（shift + ←）。
function QueueDock({ items, onRecall, recallingId, running, preview }) {
  if (!items.length) return null
  const timing = queueSendTiming(items, running)
  const numbered = items.length > 1
  return (
    <section className="chat-queue-dock" aria-label="等待发送的消息" inert={preview}>
      {items.map((item, index) => (
        <div
          key={item.id || `${index}:${item.text}`}
          className="chat-queue-dock-item"
          onDoubleClick={() => onRecall(item.id)}
        >
          <div className="chat-queue-dock-head">
            {numbered ? <span className="chat-queue-dock-index">{index + 1}</span> : null}
            <span className="chat-queue-dock-state">
              <IconLoader2 size={11} className="animate-spin" aria-hidden="true" />
              排队中
            </span>
            <span className="chat-queue-dock-when">{timing}</span>
            <span className="mica-config-ui is-embed chat-queue-dock-actions">
              <Button
                size="compact"
                className="chat-queue-dock-recall"
                // pending 只是「确认通知还没回来」的乐观行，同样要能撤回：否则
                // 确认一旦丢失，这一行就永远停在排队态（既发不出去也撤不回）。
                title="撤回到输入框（Shift + ←），也可以双击气泡"
                ariaLabel={`撤回排队消息 ${index + 1}`}
                disabled={Boolean(recallingId)}
                icon={
                  recallingId === item.id ? <IconLoader2 size={11} className="animate-spin" /> : undefined
                }
                onClick={() => onRecall(item.id)}
              >
                <span>撤回并编辑</span>
                {recallingId === item.id ? null : (
                  <>
                    <kbd className="chat-queue-dock-keys">⇧</kbd>
                    <kbd className="chat-queue-dock-keys">←</kbd>
                  </>
                )}
              </Button>
            </span>
          </div>
          <div className="chat-queue-dock-body" title={item.text}>
            {item.text}
          </div>
        </div>
      ))}
    </section>
  )
}

/**
 * 提问卡片的倒计时节拍。
 *
 * 头部徽章与「提交」按钮上的时间共用这一份：谁需要就自己挂一个（各自重渲染，
 * 不把整张卡片跟着 250ms 抖一次），暂停/继续都跟着 `ask` 上那三个字段走。
 */
function useAskRemaining(ask) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 250)
    return () => window.clearInterval(timer)
  }, [ask?.id, ask?.timeoutPaused, ask?.timeoutRemainingMs, ask?.timeoutUpdatedAt])
  if (!ask || !Number.isFinite(Number(ask.timeoutRemainingMs ?? ask.timeoutMs))) return null
  return askRemainingMs(ask, now)
}

function AskCountdown({ ask }) {
  const remaining = useAskRemaining(ask)
  if (remaining === null) return null
  return (
    <span
      className={`chat-ask-countdown${ask.timeoutPaused ? ' is-paused' : ''}`}
      role="timer"
      title={ask.timeoutPaused ? '你正在输入，倒计时已暂停' : '未输入时继续倒计时'}
    >
      {ask.timeoutPaused ? '已暂停 · ' : '剩余 '}
      {formatAskCountdown(remaining)}
    </span>
  )
}

/**
 * 「提交」按钮里那个时间：不写「剩余」两个字，只留数字，意思交给 title 说。
 *
 * 用户点下去之前该知道这道题多久之后会被当成没回复收掉。超时**不会**替他选，
 * 所以按钮上只写还剩多久，靠 title 说明「超时 = 没等到」，别让人以为它会自己提交。
 */
function AskSubmitTimer({ ask }) {
  const remaining = useAskRemaining(ask)
  if (remaining === null) return null
  return (
    <span
      className={`chat-ask-submit-timer${ask.timeoutPaused ? ' is-paused' : ''}`}
      aria-hidden="true"
      title={
        ask.timeoutPaused
          ? '你正在输入，倒计时已暂停'
          : '多久之后算没有回复：超时不会替你选，只会把「没等到」交回给模型'
      }
    >
      {ask.timeoutPaused ? '已暂停' : formatAskCountdown(remaining)}
    </span>
  )
}

export function AskDock({ ask, ...props }) {
  return ask ? <AskQuestion key={ask.id} ask={ask} {...props} /> : null
}

function AskQuestion({ ask, visible = true, submitting, onSubmit, onCancel, onActivity }) {
  const [selected, setSelected] = useState([])
  const [custom, setCustom] = useState('')
  const [collapsed, setCollapsed] = useState(false)
  const bodyId = useId()
  const typingTimer = useRef(null)
  const display = {
    icon: true,
    meta: ask.options.length > 1,
    detail: true,
    options: true,
    confirm: Boolean(ask.multiple),
    hint: true,
    dismiss: true,
    ...ask.display
  }
  const immediate = !ask.multiple && !display.confirm
  const actionRow =
    display.options &&
    immediate &&
    ask.options.length <= 2 &&
    ask.options.length > 0 &&
    ask.options.every((option) => !option.description)
  const numbered = display.options && !actionRow && ask.options.length > 0
  const canSubmit = selected.length > 0 || Boolean(custom.trim())
  const showConfirm =
    display.confirm || Boolean(custom.trim()) || (ask.multiple && selected.length > 0)
  const picked = ask.options
    .filter((option) => selected.includes(option.id))
    .map((option) => option.label)
  const hint =
    display.hint &&
    (picked.length
      ? `已选 ${picked.join('、')}`
      : custom.trim()
        ? '将提交你的补充'
        : immediate && numbered
          ? '点选后立即提交'
          : '')

  useEffect(
    () => () => {
      if (typingTimer.current === null) return
      window.clearTimeout(typingTimer.current)
      onActivity?.({ askId: ask.id, active: false })
    },
    [ask.id, onActivity]
  )

  useEffect(() => {
    if (!visible || !display.dismiss || submitting) return
    const escape = (event) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return
      if (event.target?.closest?.('.chat-popover, [role="dialog"]')) return
      event.preventDefault()
      onCancel?.()
    }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [visible, display.dismiss, submitting, onCancel])

  const submit = (optionIds = selected, text = custom) => {
    if (!submitting) onSubmit({ optionIds, custom: text.trim() })
  }
  // 补充与选项互斥，一次只交一个答案：点选项就把输入框收回，动键盘就把已选的取消。
  // 两边一起提交的话，模型只能自己猜「选了 A 又写了一句」到底是替代 A 还是追加在 A 后面。
  const stopTyping = () => {
    if (typingTimer.current === null) return
    window.clearTimeout(typingTimer.current)
    typingTimer.current = null
    onActivity?.({ askId: ask.id, active: false })
  }
  const choose = (id) => {
    if (immediate) return submit([id], '')
    if (custom) setCustom('')
    stopTyping()
    setSelected((previous) => {
      if (!ask.multiple) return [id]
      return previous.includes(id) ? previous.filter((value) => value !== id) : [...previous, id]
    })
  }
  const edit = (value) => {
    setCustom(value)
    if (value.trim() && selected.length) setSelected([])
    if (!onActivity) return
    onActivity({ askId: ask.id, active: true })
    window.clearTimeout(typingTimer.current)
    typingTimer.current = window.setTimeout(() => {
      typingTimer.current = null
      onActivity({ askId: ask.id, active: false })
    }, 800)
  }
  const navigateAnswers = (event) => {
    if (
      !event.target.closest('.chat-ask-option') ||
      event.nativeEvent.isComposing ||
      event.altKey ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey
    )
      return
    const fields = Array.from(event.currentTarget.querySelectorAll('.chat-ask-option, input'))
    const current = fields.indexOf(event.target.closest('button'))
    let next
    switch (event.key) {
      case 'ArrowDown':
        next = Math.min(current + 1, fields.length - 1)
        break
      case 'ArrowUp':
        next = Math.max(0, current - 1)
        break
      case 'Home':
        next = 0
        break
      case 'End':
        next = fields.length - 1
        break
      default:
        if (!/^[1-9]$/.test(event.key)) return
        next = Number(event.key) - 1
    }
    if (!fields[next]) return
    event.preventDefault()
    fields[next].focus()
  }

  return (
    <section
      className="chat-ask-card"
      inert={!visible}
      data-actions={actionRow || undefined}
      role="region"
      aria-label={ask.passive ? '需要你确认' : '等你做一个选择'}
      data-no-chat-focus
    >
      <div className="chat-ask-head">
        {display.icon && (
          <span className="chat-ask-mark" aria-hidden="true">
            ?
          </span>
        )}
        <span className="chat-ask-title">{ask.title}</span>
        {display.meta && (
          <span className="chat-ask-meta">
            {ask.multiple ? '多选' : '单选'} · {ask.options.length} 项
          </span>
        )}
        <span className="chat-ask-spacer" />
        <AskCountdown ask={ask} />
        {display.dismiss && (
          <ArcoAction
            iconOnly
            className="chat-ask-close"
            title="取消这个问题（Esc）"
            aria-label="取消这个问题"
            disabled={submitting}
            onClick={onCancel}
          >
            <IconX size={14} />
          </ArcoAction>
        )}
        <ArcoAction
          iconOnly
          className="chat-ask-collapse"
          aria-controls={bodyId}
          aria-expanded={!collapsed}
          aria-label={collapsed ? '展开提问' : '折叠提问'}
          title={collapsed ? '展开提问' : '折叠提问'}
          onClick={() => setCollapsed((value) => !value)}
        >
          {collapsed ? <IconChevronRight size={15} /> : <IconChevronDown size={15} />}
        </ArcoAction>
      </div>
      <div id={bodyId} className="chat-ask-body" hidden={collapsed}>
        {display.detail && ask.detail && (
          <div className="chat-ask-detail">
            {ask.detail.split(/(```[^\n`]*\n[\s\S]*?\n```)/g).map((part, index) => {
              const block = /^```([^\n`]*)\n([\s\S]*)\n```$/.exec(part)
              return block ? (
                <CodeView key={index} language={block[1].trim() || 'text'} text={block[2]} />
              ) : (
                part
              )
            })}
          </div>
        )}
        <div className="chat-ask-answers" onKeyDown={navigateAnswers}>
          {numbered &&
            ask.options.map((option, index) => (
              <button
                key={option.id}
                type="button"
                className="chat-ask-option"
                aria-pressed={immediate ? undefined : selected.includes(option.id)}
                disabled={submitting}
                onClick={() => choose(option.id)}
              >
                <span className="chat-ask-number" aria-hidden="true">
                  {index + 1}
                </span>
                <span className="chat-ask-option-copy">
                  <span className="chat-ask-option-label">{option.label}</span>
                  {option.description && (
                    <span className="chat-ask-option-desc">{option.description}</span>
                  )}
                </span>
                {selected.includes(option.id) && <IconCheck size={15} aria-hidden="true" />}
              </button>
            ))}
          <label className="chat-ask-input-row">
            {numbered && (
              <span className="chat-ask-number" aria-hidden="true">
                {ask.options.length + 1}
              </span>
            )}
            <Input
              className="chat-ask-input"
              value={custom}
              aria-label="自定义回答"
              placeholder="输入自定义答案"
              disabled={submitting}
              onChange={edit}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' || event.nativeEvent.isComposing || !canSubmit) return
                event.preventDefault()
                submit()
              }}
            />
          </label>
        </div>
      </div>
      {!collapsed && (actionRow || showConfirm || hint) ? (
        <div className="chat-ask-bar">
          {actionRow &&
            ask.options.map((option, index) => (
              <ArcoAction
                key={option.id}
                type="button"
                appearance={index === 0 ? 'primary' : 'secondary'}
                tone={index === 0 ? 'accent' : undefined}
                disabled={submitting}
                onClick={() => choose(option.id)}
              >
                {option.label}
              </ArcoAction>
            ))}
          {hint && <span className="chat-ask-hint">{hint}</span>}
          {showConfirm && (
            <ArcoAction
              type="button"
              className="chat-ask-submit"
              appearance="primary"
              disabled={submitting || !canSubmit}
              onClick={() => submit()}
            >
              {submitting && <IconLoader2 size={12} className="animate-spin" />}
              {submitting ? '提交中' : '提交'}
              {!submitting && <AskSubmitTimer ask={ask} />}
            </ArcoAction>
          )}
        </div>
      ) : null}
    </section>
  )
}

function isLocalPath(value) {
  return /^(?:~\/|\/|[a-zA-Z]:[\\/])/.test(String(value || '')) && !String(value).startsWith('//')
}

function ImagePreviewModal({ source, alt, onClose, onReveal, onOpenFile }) {
  useEffect(() => {
    const onKeyDown = (event) => event.key === 'Escape' && onClose()
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  const local = isLocalPath(source)
  return (
    <div
      className="chat-image-preview-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="图片预览"
      onClick={(event) => event.target === event.currentTarget && onClose()}
    >
      <div className="chat-image-preview">
        <img src={resolveImageSource(source)} alt={alt || '图片预览'} />
        <div className="chat-image-preview-actions">
          {local && (
            <>
              <span className="chat-image-preview-path" title={source}>
                {source}
              </span>
              <ArcoAction type="button" onClick={() => onOpenFile?.(source)}>
                在编辑器中打开
              </ArcoAction>
              <ArcoAction type="button" onClick={() => void onReveal?.(source)}>
                在 Finder 中显示
              </ArcoAction>
            </>
          )}
          <ArcoAction type="button" onClick={() => void copyText(source)}>
            复制路径
          </ArcoAction>
          <ArcoAction type="button" onClick={onClose} aria-label="关闭图片预览">
            关闭
          </ArcoAction>
        </div>
      </div>
    </div>
  )
}

/** 按需弹窗的可关闭占位；慢线路下无需等代码下载完才能返回。 */
function DialogLoading({ onClose }) {
  return (
    <ModalShell onClose={onClose} title="正在加载…">
      <div className="chat-modal-empty" role="status">
        正在加载…
      </div>
    </ModalShell>
  )
}

export function chatUrlTransform(url) {
  if (!url) return ''
  if (
    isExternalHref(url) ||
    url.startsWith('#') ||
    url.startsWith('file://') ||
    /^[a-zA-Z]:[\\/]/.test(url)
  ) {
    return url
  }
  if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(url)) return ''
  return url
}

export function fileTarget(href) {
  if (!href || href.startsWith('#') || isExternalHref(href)) return null
  let decoded = href
  if (href.startsWith('file://')) {
    try {
      const fileUrl = new URL(href)
      let pathname = fileUrl.pathname
      try {
        pathname = decodeURIComponent(pathname)
      } catch {
        // Keep the encoded path when it contains malformed escapes.
      }
      decoded = `${fileUrl.host ? `//${fileUrl.host}` : ''}${pathname}${fileUrl.hash}`
      if (/^\/[a-zA-Z]:\//.test(decoded)) decoded = decoded.slice(1)
    } catch {
      return null
    }
  } else {
    try {
      decoded = decodeURIComponent(href)
    } catch {
      // Keep the original href when it is not URI encoded.
    }
  }
  const hashLine = /#L(\d+)(?:C(\d+))?$/.exec(decoded)
  if (hashLine) {
    return {
      path: decoded.slice(0, hashLine.index),
      line: Number(hashLine[1]),
      column: Number(hashLine[2]) || 1
    }
  }
  const suffix = /^(.*?):(\d+)(?::(\d+))?$/.exec(decoded)
  if (suffix) {
    return {
      path: suffix[1],
      line: Number(suffix[2]),
      column: Number(suffix[3]) || 1
    }
  }
  return { path: decoded, line: 1, column: 1 }
}

export function resolveChatPath(target, cwd) {
  if (
    !target ||
    !cwd ||
    target.startsWith('~') ||
    target.startsWith('\\\\') ||
    /^(?:\/|[a-zA-Z]:[\\/])/.test(target)
  ) {
    return target
  }
  const windows = /^[a-zA-Z]:[\\/]/.test(cwd)
  const separator = windows ? '\\' : '/'
  const base = cwd.replace(/[\\/]+$/, '')
  const relative = target.replace(/^[\\/]+/, '').replace(windows ? /\//g : /\\/g, separator)
  return `${base}${separator}${relative}`
}

function MarkdownLink({ href, children, onOpenFile }) {
  // remark 插件把普通文本里的路径换成了 `#mica-path=` 链接（见 chat-paths.js），
  // 这里把它还原成可点的路径元素，DOM 里不会留下这个 href。
  const pathTarget = parsePathHref(href)
  if (pathTarget) {
    const text = nodeText(children)
    return (
      <PathToken
        path={pathTarget.path}
        text={text || pathTarget.path}
        line={pathTarget.line}
        column={pathTarget.column}
      />
    )
  }
  const target = fileTarget(href)
  return (
    <a
      href={href}
      onClick={(event) => {
        event.preventDefault()
        if (target && onOpenFile) {
          onOpenFile(target.path, { line: target.line, column: target.column })
          return
        }
        if (isExternalHref(href)) window.mica.terminal.openExternal(href).catch(() => {})
      }}
    >
      {children}
    </a>
  )
}

// 插件数组必须是稳定引用，否则每次渲染都会让 react-markdown 重新解析整篇文档
const CHAT_REMARK_PLUGINS = [remarkAutolinkPunctuation, remarkGfm, remarkPathLinks]

// 流式输出时把正文切成「已定型前缀 + 增长尾部」：前面的块按内容 memo，父组件每帧
// 重渲染时不会重解析，只有最后一块（通常是一个段落）重新解析。见 chat-markdown-chunks。
const MarkdownChunk = memo(function MarkdownChunk({ source, components }) {
  return (
    <ReactMarkdown
      remarkPlugins={CHAT_REMARK_PLUGINS}
      components={components}
      urlTransform={chatUrlTransform}
      skipHtml
    >
      {source}
    </ReactMarkdown>
  )
})

function MarkdownView({ text, muted = false, onOpenFile, streaming = false }) {
  const source = useMemo(() => protectEmphasisAutolinks(text || ''), [text])
  const components = useMemo(
    () => ({
      a: ({ href, children }) => (
        <MarkdownLink href={href} onOpenFile={onOpenFile}>
          {children}
        </MarkdownLink>
      ),
      pre: CodeBlock,
      table: ({ children }) => (
        <div className="chat-table-wrap">
          <table>{children}</table>
        </div>
      ),
      input: ({ checked }) => (
        <Checkbox checked={Boolean(checked)} label="任务状态" disabled onChange={() => {}} />
      ),
      // markdown 图片同样不内联渲染：`![alt](src)` 降级成链接文本（见 ImageLink）
      img: ({ alt, src }) => <ImageLink source={src} alt={alt} />
    }),
    [onOpenFile]
  )

  // 引用式链接 / 脚注的定义可能在文末，切开会让前面的引用失效；这类正文不切块。
  const chunks = useMemo(() => {
    if (!streaming || source.length < 800) return [source]
    if (/^ {0,3}\[[^\]]+\]:/m.test(source)) return [source]
    return splitMarkdownChunks(source)
  }, [source, streaming])

  return (
    <div className={`chat-markdown ${muted ? 'chat-markdown-muted' : ''}`}>
      {chunks.map((chunk, index) => (
        <MarkdownChunk key={index} source={chunk} components={components} />
      ))}
    </div>
  )
}

// react-markdown 每次渲染都会重新解析整篇 markdown，而 ChatView 在运行中每 250ms
// 就要重渲染一次（状态行计时）。memo 之后只有内容真的变了的消息才会重新解析——
// 前提是调用方别每次渲染都传新的 onOpenFile（见 transcript 那段）。
export const Markdown = memo(MarkdownView)

function compactLine(value, max = 110) {
  const line = String(value || '')
    .replace(/\s+/g, ' ')
    .trim()
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

// 后台 subagent / 后台任务与 CLI TaskStatusBar 对齐：状态来自 app-server 的
// mica/*Tasks/updated 快照通知（跨 turn 常驻，不依赖当前 running 状态）。
function buildTaskForest(tasks) {
  const byId = new Map(tasks.map((task) => [task.taskId, task]))
  const childrenByParent = new Map()
  const roots = []
  for (const task of tasks) {
    const parentId = task.parentTaskId
    if (parentId && byId.has(parentId) && parentId !== task.taskId) {
      const list = childrenByParent.get(parentId) || []
      list.push(task)
      childrenByParent.set(parentId, list)
      continue
    }
    roots.push(task)
  }
  const byStarted = (a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt)
  roots.sort(byStarted)
  for (const children of childrenByParent.values()) children.sort(byStarted)
  return { roots, childrenByParent }
}

function shellBaseName(shell) {
  return (
    String(shell || '')
      .split('/')
      .filter(Boolean)
      .pop() || 'shell'
  )
}

// 详情字段可能是对象（工具结果 / 错误对象），直接渲染会抛 React 子节点错误。
function textOf(value) {
  if (value == null) return ''
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2)
}

function SubagentTaskRowView({ task, childrenByParent, depth = 0, nowMs, onOpen }) {
  const activities = (task.activities || []).filter((activity) => activity.toolName !== 'agent')
  const childTasks = childrenByParent.get(task.taskId) || []
  const endMs = Date.parse(task.finishedAt) || nowMs
  const age = formatLogElapsed(Math.max(0, endMs - (Date.parse(task.startedAt) || endMs)))
  // 子层从轨道的标签列（`--chat-rail-label-x`）起画 `⎿`，每深一层再进 14px。
  const indent = Math.min(Math.max(0, depth - 1) * 14, 42)
  // 与 CLI SubagentTaskRow 对齐：嵌套行（depth > 0）和活动行共用同一个
  // ` ⎿ ` 前缀（⎿ 列对齐），并随深度缩进；5 列 grid 放不下第 6 个前缀格，
  // 嵌套行改用 flex 布局。
  const summaryRow = (
    <>
      {depth > 0 && <span className="chat-task-child-prefix"> ⎿ </span>}
      <span className="chat-task-kind">🤖(subagent)</span>
      <span
        className={`chat-task-status ${task.status === 'running' ? 'chat-task-status-running' : ''}`}
      >
        {task.status}
      </span>
      <span className="chat-task-runtime">{age}</span>
      <span className="chat-task-type">{task.subagentType}</span>
      <span className="chat-task-description">{compactLine(task.description, 180)}</span>
    </>
  )
  return (
    <div className="chat-task-group">
      <button
        type="button"
        className={`chat-task-summary-row chat-task-openable ${
          depth > 0 ? 'chat-task-summary-row-nested' : ''
        }`}
        style={
          depth > 0 ? { paddingLeft: `calc(var(--chat-rail-label-x) + ${indent}px)` } : undefined
        }
        title="查看 subagent 详情"
        onClick={() => onOpen?.(task)}
      >
        {summaryRow}
      </button>
      {activities.map((activity) => (
        <div
          className="chat-task-child"
          key={activity.id}
          style={{ paddingLeft: `calc(var(--chat-rail-label-x) + ${indent}px)` }}
        >
          <span className="chat-task-child-prefix"> ⎿ </span>
          <span className="chat-task-description">{compactLine(activity.summary, 180)}</span>
        </div>
      ))}
      {childTasks.map((child) => (
        <SubagentTaskRowView
          key={child.taskId}
          task={child}
          childrenByParent={childrenByParent}
          depth={depth + 1}
          nowMs={nowMs}
          onOpen={onOpen}
        />
      ))}
    </div>
  )
}

function SubagentStatusDock({ tasks, now = Date.now(), onOpen }) {
  const { roots, childrenByParent } = useMemo(() => buildTaskForest(tasks), [tasks])
  if (!roots.length) return null
  return (
    <section className="chat-task-dock chat-subagent-dock" aria-label="Subagent 任务">
      {roots.map((task) => (
        <SubagentTaskRowView
          key={task.taskId}
          task={task}
          childrenByParent={childrenByParent}
          nowMs={now}
          onOpen={onOpen}
        />
      ))}
    </section>
  )
}

export function BackgroundTasksDock({ tasks, now = Date.now(), onOpen, onKill, killingId }) {
  if (!tasks.length) return null
  return (
    <section className="chat-task-dock chat-background-dock" aria-label="运行中的后台任务">
      {tasks.map((task) => {
        const age = formatLogElapsed(Math.max(0, now - (Date.parse(task.startedAt) || now)))
        const shell = shellBaseName(task.shell)
        return (
          <div className="chat-task-row" key={task.id}>
            <button
              type="button"
              className="chat-task-summary-row chat-task-openable"
              title="查看输出"
              onClick={() => onOpen?.(task)}
            >
              <span className="chat-task-kind">$ ({shell})</span>
              <span className="chat-task-status chat-task-status-running">{task.status}</span>
              <span className="chat-task-runtime">{age}</span>
              <span className="chat-task-type">{task.id}</span>
              <span className="chat-task-description">{compactLine(task.command, 180)}</span>
            </button>
            <ArcoAction
              iconOnly
              type="button"
              className="chat-task-action"
              title="终止后台任务"
              aria-label={`终止后台任务 ${task.id}`}
              disabled={killingId === task.id}
              onClick={() => onKill(task)}
            >
              ✕
            </ArcoAction>
          </div>
        )
      })}
    </section>
  )
}

export function WaitTasksDock({ tasks, now = Date.now(), onOpen }) {
  if (!tasks.length) return null
  return (
    <section className="chat-task-dock chat-wait-dock" aria-label="等待中的条件">
      {tasks.map((task) => {
        const age = formatLogElapsed(Math.max(0, now - (Date.parse(task.startedAt) || now)))
        return (
          <div className="chat-task-row" key={task.id}>
            <button
              type="button"
              className="chat-task-summary-row chat-task-openable"
              title={waitTaskTooltip(task)}
              onClick={() => onOpen?.(task)}
            >
              <span className="chat-task-kind">⏳ {waitTaskKindLabel(task.kind)}</span>
              <span className="chat-task-status chat-task-status-waiting">等待中</span>
              <span className="chat-task-runtime">已等 {age}</span>
              <span className="chat-task-type">{task.id}</span>
              <span className="chat-task-description">
                {compactLine(waitTaskSummary(task), 180)}
              </span>
            </button>
          </div>
        )
      })}
    </section>
  )
}

function useTaskPolling({ task, isRunning, intervalMs, load }) {
  const [detail, setDetail] = useState(null)
  const [error, setError] = useState(null)
  const mountedRef = useRef(true)
  const inFlightRef = useRef(false)

  const poll = useCallback(async () => {
    if (inFlightRef.current) return
    // 页面在后台时不再请求：任务记录只活在 host 里，没人看的时候刷新等于白花往返。
    if (document.visibilityState === 'hidden') return
    inFlightRef.current = true
    try {
      const res = await load()
      if (!mountedRef.current) return
      if (!res?.ok) {
        setError(res?.error || '获取详情失败')
        return
      }
      // host 侧成功，但 app-server 说这个任务不存在（已被回收/从未存在）。
      if (res.result?.ok === false) {
        setError(res.result.message || '获取详情失败')
        return
      }
      // 内容没变就复用旧对象，避免每秒把整棵弹窗重渲染一次（见 sameTaskDetail）。
      setDetail((previous) => (sameTaskDetail(previous, res.result) ? previous : res.result))
      setError(null)
    } catch (err) {
      if (mountedRef.current) setError(String(err?.message || err))
    } finally {
      inFlightRef.current = false
    }
  }, [load])

  useEffect(() => {
    mountedRef.current = true
    poll()
    return () => {
      mountedRef.current = false
    }
  }, [poll])

  const running = isRunning(detail?.task || task)

  useEffect(() => {
    if (!running) return undefined
    const timer = window.setInterval(poll, intervalMs)
    return () => clearInterval(timer)
  }, [running, intervalMs, poll])

  return { detail, error, running }
}

/**
 * 一行自适应计时（`6m 16s`）。
 *
 * 以前弹窗自己拿 `now` 每 250ms/1s 重渲染整棵树，只为了让一个数字变化；
 * 计时收进这个组件后，父级不再跟着跳。
 */
function ElapsedText({ task, running }) {
  const pageVisible = usePageVisible()
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    if (!running) {
      setNow(Date.now())
      return undefined
    }
    if (!pageVisible) return undefined
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [running, pageVisible])

  const elapsed = taskElapsedMs(task, now)
  if (elapsed == null) return null
  return <span className="tabular-nums">{formatLogElapsed(elapsed)}</span>
}

function useStickToBottom(watch) {
  const bodyRef = useRef(null)
  const stickToBottomRef = useRef(true)

  // 与思考块一致：只有读者停留在底部时才跟随滚动。
  useLayoutEffect(() => {
    const body = bodyRef.current
    if (body && stickToBottomRef.current) body.scrollTop = body.scrollHeight
  }, [watch])

  const onBodyScroll = (event) => {
    const body = event.currentTarget
    stickToBottomRef.current =
      body.scrollHeight - body.scrollTop - body.clientHeight < SCROLL_BOTTOM_THRESHOLD
  }

  return { bodyRef, onBodyScroll }
}

function TaskDetailModal({
  title,
  icon,
  subtitle,
  meta,
  actions,
  onClose,
  bodyRef,
  onBodyScroll,
  /** 阅读版（耗时分析、子代理、等待）：大标题 + 大留白；命令与日志类详情走默认外壳。 */
  reading = true,
  children
}) {
  return (
    <ModalShell
      reading={reading}
      title={title}
      icon={icon}
      subtitle={subtitle}
      meta={meta}
      actions={actions}
      onClose={onClose}
      bodyRef={bodyRef}
      onBodyScroll={onBodyScroll}
      className="chat-modal-task"
    >
      {children}
    </ModalShell>
  )
}

/** 时间线默认只渲染末尾这么多步，更早的折成一行按钮（长任务动辄上百步）。 */
const SUBAGENT_STEP_WINDOW = 24

/**
 * 插件要「在新会话里跑一段提示词」时的确认弹窗。
 *
 * 让用户先看见**将要发出去的全部内容**：这一下要开一个新会话、跑一整轮请求，代价不小，
 * 而提示词里带着时间窗、频道清单这类会随手改的东西。所以文本可编辑，改完再点开始。
 */
function PluginTaskDialog({ task, onChange, onConfirm, onClose }) {
  return (
    <ModalShell
      title="在新会话里运行"
      subtitle="确认后会开一个新会话，把下面这段作为它的第一条消息发出去"
      meta={task.role ? <ModalMeta items={[`角色：${task.role}`]} /> : null}
      onClose={onClose}
      className="chat-modal-prompt"
      footer={
        <>
          <Button onClick={onClose}>取消</Button>
          <Button variant="accent" onClick={onConfirm} disabled={!task.prompt.trim()}>
            开始
          </Button>
        </>
      }
    >
      <Input.TextArea
        className="chat-modal-textarea"
        value={task.prompt}
        spellCheck={false}
        onChange={onChange}
      />
    </ModalShell>
  )
}

/**
 * 插件声明的表格弹窗（需求环境这类链接清单）。
 *
 * 插件只给列与格子，排版与点击行为都在这里：超长链接单行省略（完整地址留在 `title`），
 * 带 `link` 的格子点了交给系统浏览器——页面自己跳转会把整个应用导航走。
 *
 * 两种内容各管一件事：`qr` 是「扫一下就走」的一段地址（手机访问那种），`configure`
 * 是「还没配好」时的下一步——弹窗把话说清楚，按钮负责把人送到插件自己的设置页。
 */
function PluginTableDialog({ dialog, onClose, onOpenPluginSettings, onOpenPluginPanel, onAction }) {
  const configure = dialog.configure && dialog.pluginId ? dialog.configure : null
  const panel = dialog.panel && dialog.pluginId ? dialog.panel : null
  const hasTable = Boolean(dialog.columns && dialog.columns.length > 0)
  // 弹窗里的动作按钮（`dialog.actions`）：点了把它交回插件自己的 `action` 处理器，
  // 和面板里的按钮同一条通路，所以这里只负责画与转发。插件可以回一段话、开个会话、
  // 打开文件，也可以换一个弹窗内容（例如「查看详情」二级说明）。
  const actions = dialog.pluginId && Array.isArray(dialog.actions) ? dialog.actions : []
  return (
    <ModalShell
      title={dialog.title}
      subtitle={dialog.subtitle || null}
      onClose={onClose}
      // 没有表格时收成窄弹窗：一张 208px 的二维码摆在 860px 的白板中央只是空。
      className={hasTable ? 'chat-modal-table' : 'chat-modal-qr'}
      footer={
        <>
          {actions.map((action) => (
            <Button
              key={`${action.id}:${action.key || ''}`}
              variant={
                action.tone === 'primary'
                  ? 'accent'
                  : action.tone === 'danger'
                    ? 'danger'
                    : 'default'
              }
              icon={action.icon ? <PluginIcon name={action.icon} size={13} /> : undefined}
              disabled={action.disabled === true}
              title={action.label}
              onClick={() => onAction?.(action)}
            >
              {action.label}
            </Button>
          ))}
          {configure ? (
            <Button
              variant="accent"
              onClick={() => {
                onClose()
                onOpenPluginSettings?.(dialog.pluginId)
              }}
            >
              {configure.label || '去插件页面配置'}
            </Button>
          ) : null}
          {panel ? (
            <Button
              onClick={() => {
                onClose()
                onOpenPluginPanel?.(dialog.pluginId)
              }}
            >
              {panel.label || '打开面板'}
            </Button>
          ) : null}
          <Button onClick={onClose}>关闭</Button>
        </>
      }
    >
      {dialog.qr ? (
        <div className="chat-plugin-dialog-qr">
          <QrCode value={dialog.qr.value} label={dialog.title} size={208} />
          {dialog.qr.caption ? <p className="chat-plugin-table-note">{dialog.qr.caption}</p> : null}
        </div>
      ) : null}
      {dialog.text ? <p className="chat-plugin-dialog-text">{dialog.text}</p> : null}
      {dialog.markdown ? (
        <div className="chat-plugin-dialog-markdown">
          <Markdown text={dialog.markdown} />
        </div>
      ) : null}
      {hasTable ? (
        <div className="chat-plugin-table-wrap">
          <table className="chat-plugin-table">
            <thead>
              <tr>
                {dialog.columns.map((column) => (
                  <th key={column}>{column}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {(dialog.rows || []).map((row, rowIndex) => (
                <tr key={rowIndex}>
                  {row.map((cell, cellIndex) => (
                    <td key={cellIndex} className={cell.tone ? `tone-${cell.tone}` : undefined}>
                      {cell.link ? (
                        <a
                          href={cell.link}
                          title={cell.text}
                          className="chat-plugin-table-link"
                          onClick={(event) => {
                            event.preventDefault()
                            if (isExternalHref(cell.link)) {
                              window.mica.terminal.openExternal(cell.link).catch(() => {})
                            }
                          }}
                        >
                          {cell.text}
                        </a>
                      ) : (
                        <span title={cell.text}>{cell.text}</span>
                      )}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {dialog.note && <p className="chat-plugin-table-note">{dialog.note}</p>}
    </ModalShell>
  )
}

/**
 * subagent 的活动记录：**与主对话共用一套展示件**。
 *
 * 思考与工具行直接用回合日志那份（`chat-tool-views.jsx`）：思考整段折行、工具行
 * 只占一行、完整入参和输出点开到同一个 `ToolDetailDialog`。以前这里另画了一套可以
 * 就地展开的 `chat-timeline-*` 步骤，同一个工具在主对话和 subagent 详情里长得不一样，
 * 点开看详情也是两套交互。
 *
 * 正文（`text`）按回答渲染，过程行套一层日志排版（`.chat-activity-log`），字号与
 * 主对话「回答 + 回合日志」的关系保持一致。
 */
function SubagentTranscript({ steps, task, onOpenTool }) {
  const [showAll, setShowAll] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const pageVisible = usePageVisible()
  const hidden = showAll ? 0 : Math.max(0, steps.length - SUBAGENT_STEP_WINDOW)
  const visible = hidden > 0 ? steps.slice(hidden) : steps
  // Older hosts do not project activeToolIds. Keep their conservative
  // single-pending fallback, but never use it when the host supplied ids.
  const hasActiveToolIds = Array.isArray(task?.activeToolIds)
  let legacyPendingKey = ''
  if (!hasActiveToolIds) {
    for (let index = steps.length - 1; index >= 0; index -= 1) {
      const step = steps[index]
      if (step.kind === 'tool' && subagentToolOf(step, false).status === 'unknown') {
        legacyPendingKey = step.key
        break
      }
    }
  }
  const hasRunningTool =
    steps.some((step) => isSubagentToolRunning(step, task)) ||
    (!hasActiveToolIds && Boolean(legacyPendingKey))
  useEffect(() => {
    if (!pageVisible || !hasRunningTool) return undefined
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [pageVisible, hasRunningTool])

  return (
    <div className="chat-timeline">
      {hidden > 0 ? (
        <ArcoAction
          type="button"
          className="chat-timeline-earlier"
          onClick={() => setShowAll(true)}
        >
          显示更早的 {hidden} 步
        </ArcoAction>
      ) : null}
      {visible.map((step) => {
        if (step.kind === 'text') {
          return (
            <div className="chat-timeline-text" key={step.key}>
              <Markdown text={step.text} />
            </div>
          )
        }
        const tool =
          step.kind === 'thinking'
            ? null
            : subagentToolOf(
                step,
                hasActiveToolIds
                  ? isSubagentToolRunning(step, task)
                  : task.status === 'running' && step.key === legacyPendingKey
              )
        return (
          <div className="chat-activity-log" key={step.key}>
            {tool ? (
              <ToolActivityRow tool={tool} now={now} onOpen={() => onOpenTool(tool)} />
            ) : (
              <ReasoningRow text={step.text} />
            )}
          </div>
        )
      })}
    </div>
  )
}

function subagentStatusClass(status) {
  if (status === 'running') return 'is-running'
  if (status === 'partial') return 'is-partial'
  if (status === 'failed') return 'is-error'
  return 'is-done'
}

function backgroundTaskStatusClass(status) {
  if (status === 'starting' || status === 'running') return 'is-running'
  if (status === 'failed' || status === 'unknown_exited') return 'is-error'
  if (status === 'killed') return 'is-unknown'
  return 'is-done'
}

function SubagentDetailTabs({ active, onChange, steps, hasPrompt, hasResult, hasError, idPrefix }) {
  const tabs = [
    { id: 'activity', label: '活动', detail: steps ? `${steps} 步` : '' },
    ...(hasPrompt ? [{ id: 'prompt', label: '任务说明', detail: '' }] : []),
    ...(hasResult ? [{ id: 'result', label: '结果', detail: hasError ? '失败' : '' }] : [])
  ]

  const move = (offset) => {
    const index = tabs.findIndex((tab) => tab.id === active)
    const next = tabs[(index + offset + tabs.length) % tabs.length]
    if (next) onChange(next.id)
  }

  return (
    <div className="chat-task-detail-tabs" role="tablist" aria-label="Subagent 详情">
      {tabs.map((tab) => (
        <ArcoAction
          key={tab.id}
          type="button"
          role="tab"
          id={`${idPrefix}-tab-${tab.id}`}
          aria-controls={`${idPrefix}-panel-${tab.id}`}
          aria-selected={active === tab.id}
          tabIndex={active === tab.id ? 0 : -1}
          className={`chat-task-detail-tab ${active === tab.id ? 'is-active' : ''}`}
          onClick={() => onChange(tab.id)}
          onKeyDown={(event) => {
            if (event.key === 'ArrowRight') {
              event.preventDefault()
              move(1)
            } else if (event.key === 'ArrowLeft') {
              event.preventDefault()
              move(-1)
            } else if (event.key === 'Home') {
              event.preventDefault()
              onChange(tabs[0].id)
            } else if (event.key === 'End') {
              event.preventDefault()
              onChange(tabs.at(-1).id)
            }
          }}
        >
          <span>{tab.label}</span>
          {tab.detail ? <span className="chat-task-detail-tab-detail">{tab.detail}</span> : null}
        </ArcoAction>
      ))}
    </div>
  )
}

// `runKey` 是持有这个 run 的节点 id（工作区只有一份，所以就是本节点的 id）：
// 任务记录只活在 host 进程里，所以详情/停止必须打到那个 run 上。
function SubagentDetailModalView({
  runKey,
  task: initialTask,
  onClose,
  onStop,
  onRestart,
  onOpenInEditor
}) {
  const load = useCallback(
    () => window.mica.chat.subagentDetail(runKey, initialTask.taskId),
    [runKey, initialTask.taskId]
  )
  const { detail, error, running } = useTaskPolling({
    task: initialTask,
    isRunning: isSubagentRunning,
    intervalMs: 1500,
    load
  })
  const [stopping, setStopping] = useState(false)
  const [restarting, setRestarting] = useState(false)
  // 点开的工具详情：就用主对话那一个弹窗，参数/输出/「在编辑器中打开」都在里面。
  const [openTool, setOpenTool] = useState(null)
  const detailId = useId().replaceAll(':', '')
  const task = detail?.task || initialTask
  // 时间线是 append-only 的，用内容指纹当依赖：轮询给的数组引用每秒都新，
  // 直接依赖它会让所有步骤跟着重建，memo 全部失效。
  const signature = timelineSignature(task)
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 指纹已经覆盖 timeline 内容
  const steps = useMemo(() => buildSubagentTimeline(task), [signature])
  // 只在步骤数变化时贴底：内容长高不算（否则展开一段输出就被拽回底部）。
  const [activeSection, setActiveSection] = useState('activity')
  const hasPrompt = Boolean(task.prompt)
  const hasResult = Boolean(task.result || task.error || !running)
  const availableSections = [
    'activity',
    ...(hasPrompt ? ['prompt'] : []),
    ...(hasResult ? ['result'] : [])
  ]
  const section = availableSections.includes(activeSection) ? activeSection : 'activity'
  const { bodyRef, onBodyScroll } = useStickToBottom(
    section === 'activity' ? `activity:${steps.length}` : `section:${section}`
  )
  useLayoutEffect(() => {
    if (section !== activeSection) setActiveSection(section)
  }, [activeSection, section])
  useLayoutEffect(() => {
    if (bodyRef.current && section !== 'activity') bodyRef.current.scrollTop = 0
  }, [bodyRef, section])
  const usage = task.usage

  const stop = async () => {
    if (stopping) return
    setStopping(true)
    try {
      await onStop?.(task.taskId)
    } finally {
      setStopping(false)
    }
  }

  return (
    <TaskDetailModal
      icon="🤖"
      title={task.subagentType || 'subagent'}
      subtitle={compactLine(task.description, 90)}
      meta={
        <ModalMeta
          items={[
            <span className={`chat-modal-status ${subagentStatusClass(task.status)}`} key="status">
              {subagentStatusLabel(task.status)}
            </span>,
            <ElapsedText task={task} running={running} key="elapsed" />,
            task.model,
            task.effort,
            usage
              ? `↑${formatTokens(usage.inputTokens)} ↓${formatTokens(usage.outputTokens)} · 缓存 ${formatTokens(usage.cachedInputTokens)} · ${usage.records} 次请求`
              : null,
            steps.length ? `${steps.length} 步` : null,
            <span className="chat-modal-id" title={task.taskId} key="id">
              {compactLine(task.taskId, 28)}
            </span>
          ]}
        />
      }
      onClose={onClose}
      bodyRef={bodyRef}
      onBodyScroll={onBodyScroll}
      actions={
        running ? (
          <Button size="compact" variant="danger-ghost" disabled={stopping} onClick={stop}>
            停止
          </Button>
        ) : (
          <Button
            size="compact"
            variant="ghost"
            disabled={restarting}
            title="创建新任务，使用原任务和最近活动作为上下文；不是从断点继续"
            onClick={async () => {
              if (restarting) return
              setRestarting(true)
              try {
                await onRestart?.(task.taskId)
              } finally {
                setRestarting(false)
              }
            }}
          >
            {restarting ? '正在创建…' : '创建替代任务'}
          </Button>
        )
      }
    >
      {error && <div className="chat-modal-note is-warn">{error}</div>}
      <SubagentDetailTabs
        active={section}
        onChange={setActiveSection}
        steps={steps.length}
        hasPrompt={hasPrompt}
        hasResult={hasResult}
        hasError={Boolean(task.error)}
        idPrefix={detailId}
      />
      {section === 'activity' ? (
        <div
          role="tabpanel"
          id={`${detailId}-panel-activity`}
          aria-labelledby={`${detailId}-tab-activity`}
        >
          {task.error ? <div className="chat-task-detail-alert">{textOf(task.error)}</div> : null}
          {task.timelineTruncated ? (
            <div className="chat-modal-note">较早的步骤已被丢弃（只保留最近 120 步）。</div>
          ) : null}
          {steps.length ? (
            <SubagentTranscript steps={steps} task={task} onOpenTool={setOpenTool} />
          ) : (
            <div className="chat-modal-empty">
              {running ? '正在等待第一个步骤…' : '没有步骤记录。'}
            </div>
          )}
        </div>
      ) : null}
      {section === 'prompt' && hasPrompt ? (
        <div
          role="tabpanel"
          id={`${detailId}-panel-prompt`}
          aria-labelledby={`${detailId}-tab-prompt`}
        >
          <ModalSection title="任务说明">
            {/* 提示词就是「这个 subagent 收到的用户消息」：用主对话那条用户消息的样子，
              但放在独立页签里，长提示词不会把正在运行的活动推到屏幕底部。 */}
            <div className="chat-message chat-message-user chat-timeline-prompt">
              <div className="chat-message-marker">▌</div>
              <div className="chat-message-body">
                <UserMessageText text={textOf(task.prompt)} />
              </div>
            </div>
          </ModalSection>
        </div>
      ) : null}
      {section === 'result' && hasResult ? (
        <div
          role="tabpanel"
          id={`${detailId}-panel-result`}
          aria-labelledby={`${detailId}-tab-result`}
        >
          <ModalSection title={task.error ? '失败信息' : '最终结果'}>
            {task.result ? (
              // 结果是一家「回答」：与主对话的 assistant 消息同一种块，前面带 ● 标记。
              <div className="chat-message chat-message-assistant">
                <div className="chat-message-marker">●</div>
                <div className="chat-message-body">
                  <Markdown text={textOf(task.result)} />
                </div>
              </div>
            ) : null}
            {task.error ? <div className="chat-modal-error">{textOf(task.error)}</div> : null}
            {!task.result && !task.error ? (
              <div className="chat-modal-empty">（没有最终结果）</div>
            ) : null}
          </ModalSection>
        </div>
      ) : null}
      {openTool && (
        <ToolDetailDialog
          tool={openTool}
          nested
          onOpenInEditor={onOpenInEditor}
          onClose={() => setOpenTool(null)}
        />
      )}
    </TaskDetailModal>
  )
}

const SubagentDetailModal = memo(SubagentDetailModalView)

function BackgroundTaskModalView({ runKey, task: initialTask, onClose, onKill, onOpenInEditor }) {
  const load = useCallback(
    () => window.mica.chat.backgroundTaskOutput(runKey, initialTask.id, 32000),
    [runKey, initialTask.id]
  )
  const { detail, error, running } = useTaskPolling({
    task: initialTask,
    isRunning: isBackgroundTaskRunning,
    intervalMs: 1500,
    load
  })
  const task = detail?.task || initialTask
  const content = detail?.content || ''
  const command = String(task.command || '').trim()
  const { bodyRef, onBodyScroll } = useStickToBottom(detail)

  return (
    <TaskDetailModal
      // 命令与输出都是日志面：与 `ToolDetailDialog` 同一套默认外壳与小标题分段，
      // 不用阅读版的大标题和大留白（浅色下代码块会跟着糊在背景上）。
      reading={false}
      icon={<IconTerminal size={14} aria-hidden="true" />}
      title="后台任务"
      subtitle={command ? compactLine(command, 90) : compactLine(task.cwd, 60)}
      meta={
        <ModalMeta
          items={[
            <span
              className={`chat-modal-status ${backgroundTaskStatusClass(task.status)}`}
              key="status"
            >
              {backgroundTaskStatusLabel(task.status)}
            </span>,
            <ElapsedText task={task} running={running} key="elapsed" />,
            task.exitCode != null ? `exit ${task.exitCode}` : null,
            task.signal,
            detail ? <span className="tabular-nums">{taskOutputWindowLabel(detail)}</span> : null,
            shellBaseName(task.shell),
            <span className="chat-modal-id" title={task.id} key="id">
              {compactLine(task.id, 28)}
            </span>,
            <span title={task.cwd}>{compactLine(task.cwd, 60)}</span>
          ]}
        />
      }
      onClose={onClose}
      bodyRef={bodyRef}
      onBodyScroll={onBodyScroll}
      actions={
        running ? (
          <Button
            size="compact"
            variant="danger-ghost"
            disabled={!onKill}
            onClick={() => onKill(task)}
          >
            终止
          </Button>
        ) : null
      }
    >
      {error && <div className="chat-modal-note is-warn">{error}</div>}
      {command ? (
        <ModalSection
          title="命令"
          extra={
            <SectionActions
              text={command}
              language="shell"
              title={`后台任务 ${task.id} 命令`}
              documentId={`${task.id}:command`}
              copyTitle="复制命令"
              onOpenInEditor={onOpenInEditor}
              onClose={onClose}
            />
          }
        >
          <CodeView className="chat-modal-pre" text={command} language="shell" wrap />
        </ModalSection>
      ) : null}
      <ModalSection
        title="输出"
        extra={
          content ? (
            <SectionActions
              text={content}
              language="log"
              title={`后台任务 ${task.id} 输出`}
              documentId={`${task.id}:output`}
              copyTitle="复制输出"
              onOpenInEditor={onOpenInEditor}
              onClose={onClose}
            />
          ) : null
        }
      >
        {content ? (
          <CodeView className="chat-modal-pre" text={content} language="log" wrap />
        ) : (
          <div className="chat-modal-note">{running ? '还在运行，暂无输出…' : '（暂无输出）'}</div>
        )}
      </ModalSection>
    </TaskDetailModal>
  )
}

// 输出可能有几万行，主对话每 250ms 的计时重渲染不该把它整棵树 diff 一遍。
const BackgroundTaskModal = memo(BackgroundTaskModalView)

// wait_for 的等待记录只活在 app-server 进程里，快照里就是全部信息（条件标签、
// 原因、已轮询次数、最近一次观察），所以详情不需要额外的 host 请求；dock 每秒
// 收到新快照，弹窗用同一份数据跟着刷新。
function WaitTaskModal({ task, now, onClose }) {
  const elapsed = taskElapsedMs(task, now)
  const polls = Number(task.polls)
  const label = String(task.label || '').trim() || '等待条件'
  const detail = String(task.detail || '').trim()
  return (
    <TaskDetailModal
      icon="⏳"
      title={waitTaskKindLabel(task.kind)}
      subtitle={compactLine(waitTaskSummary(task), 90)}
      meta={
        <ModalMeta
          items={[
            '等待中',
            elapsed != null ? (
              <span className="tabular-nums">已等 {formatLogElapsed(elapsed)}</span>
            ) : null,
            Number.isFinite(polls) && polls > 0 ? `已轮询 ${polls} 次` : null,
            task.id
          ]}
        />
      }
      onClose={onClose}
    >
      <ModalSection title="条件">
        <pre className="chat-modal-pre">{textOf(label)}</pre>
      </ModalSection>
      {task.reason && (
        <ModalSection title="为什么等">
          <div className="chat-modal-prose">{textOf(task.reason)}</div>
        </ModalSection>
      )}
      <ModalSection title="最近一次检查">
        {detail ? (
          <pre className="chat-modal-pre">{textOf(detail)}</pre>
        ) : (
          <div className="chat-modal-note">（还没有观测结果）</div>
        )}
      </ModalSection>
    </TaskDetailModal>
  )
}

function estimateTokens(text) {
  let ascii = 0
  let cjk = 0
  for (const char of String(text || '')) {
    const code = char.codePointAt(0)
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x20000 && code <= 0x2ceaf) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1
    } else {
      ascii += 1
    }
  }
  return Math.max(1, Math.ceil(ascii / 4 + cjk / 1.5))
}

function usageValues(usage) {
  if (!usage) return null
  const total = usage.total_tokens ?? usage.totalTokens ?? usage.total ?? null
  const input = usage.prompt_tokens ?? usage.inputTokens ?? usage.input ?? null
  const output = usage.completion_tokens ?? usage.outputTokens ?? usage.output ?? null
  const cached = usage.cachedInputTokens ?? usage.cacheRead ?? usage.cache?.read ?? null
  if (total == null && input == null && output == null && cached == null) return null
  return { total, input, output, cached }
}

function metaUsageFromStepTokens(tokens) {
  if (!tokens || typeof tokens !== 'object') return null
  const total = tokens.total_tokens ?? tokens.totalTokens ?? tokens.total ?? null
  const input = tokens.prompt_tokens ?? tokens.inputTokens ?? tokens.input ?? null
  const output = tokens.completion_tokens ?? tokens.outputTokens ?? tokens.output ?? null
  const cached = tokens.cachedInputTokens ?? tokens.cacheRead ?? tokens.cache?.read ?? null
  if (total == null && input == null && output == null && cached == null) return null
  return {
    totalTokens: Number(total) || 0,
    inputTokens: Number(input) || 0,
    outputTokens: Number(output) || 0,
    cachedInputTokens: Number(cached) || 0
  }
}

function tokenCount(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return ''
  if (number < 1000) return String(Math.round(number))
  return `${(number / 1000).toFixed(number < 10_000 ? 1 : 0)}K`
}

// 时间解析与格式化在 `chat-message-time.js`：提问列表（`ChatPromptTimeline.jsx`）也要用同一份，
// 从 ChatView 里 import 会绕成环。这里保留同名 re-export，旧的引用与测试不用改。

// 消息对象上的时间字段只在真有时刻时才写进去（历史行可能根本没有），
// 这样「没有时间」不会被一个假值顶成「刚发」。
function timeField(value, key) {
  const at = messageTimeMs(value)
  return at == null ? {} : { [key]: at }
}

/** 脚注上那一轮耗时只认正数：0、缺失或没法解释的值都不占位置（不写「已完成 · 0ms」）。 */
function durationField(value) {
  const ms = messageTimeMs(value)
  return ms == null ? {} : { turnDurationMs: Math.floor(ms) }
}

function turnElapsedLabel(value) {
  const ms = messageTimeMs(value)
  return ms == null ? '' : `已完成 · ${formatLogElapsed(Math.floor(ms))}`
}

/** 本轮最后一条「已经收尾的正文」是哪一行：脚注上的耗时挂在它上面。
 *  只认本轮（`turnId` 必须给得上）的助手消息——历史行没有 turnId，所以重放、恢复
 *  出来的旧行永远轮不到；notice / 工具行 / 还在流式输出那条不算正文。 */
function turnDurationRowIndex(messages, turnId) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.kind !== 'message' || message.role !== 'assistant') continue
    if (message.turnId !== turnId) continue
    if (message.done !== true || !String(message.text || '').trim()) continue
    return index
  }
  return -1
}

/**
 * 把这一轮的耗时标到它最后一条已完成正文行上——那个脚注常显「已完成 · 8.4s」。
 *
 * 没得标就原样返回：耗时缺失 / 为 0、这一轮只有工具或 notice、没有正文、`turnId` 说不清
 * 是哪一轮，都算没有证据，宁可不显示。
 */
export function markTurnDuration(messages, { turnId, durationMs } = {}) {
  const ms = messageTimeMs(durationMs)
  if (!turnId || ms == null || !Array.isArray(messages)) return messages
  const index = turnDurationRowIndex(messages, turnId)
  if (index < 0) return messages
  const total = Math.floor(ms)
  if (messages[index].turnDurationMs === total) return messages
  return messages.map((message, rowIndex) =>
    rowIndex === index ? { ...message, turnDurationMs: total } : message
  )
}

/**
 * 状态行还要不要报上一轮的结果。
 *
 * 完成的一轮把耗时交给对话里那条脚注（`turnDurationMs`），状态行不再重复一遍；只有
 * 「完成了但没有正文可以挂」时才留在状态行——否则这段时间会凭空消失。失败与中断
 * 跟完成与否无关，照旧报。
 */
export function statusLineLastRun(lastRun) {
  if (!lastRun?.state) return null
  if (lastRun.state === 'completed' && lastRun.inTranscript) return null
  const label =
    lastRun.state === 'completed' ? '已完成' : lastRun.state === 'aborted' ? '已停止' : '请求失败'
  return {
    state: lastRun.state,
    label,
    elapsed: lastRun.durationMs > 0 ? formatLogElapsed(lastRun.durationMs) : ''
  }
}

/** 一段流式内容收尾。`recorded` 说的是这个时刻到底是事件带来的，还是本地补的：
 *  补出来的时刻只用来排序与测耗时，不写进 `finishedAt`——脚注宁可空着，
 *  也不要给一条旧回答盖上「刚刚」的完成时间。
 *  已经收尾的行（从存档恢复出来的那份带着存档时刻）也不改写：重放 buffered 事件时
 *  `step_finish` 只是「宿主发出这条事件」的时刻，比 provider 记的完成时刻粗，
 *  拿它覆盖存档会让脚注在重开后跳一下。 */
export function finishedStreamMessage(message, finishedAt, recorded = true) {
  const archived = message?.done === true && messageTimeMs(message?.finishedAt) != null
  return { ...message, done: true, ...(recorded && !archived ? { finishedAt } : {}) }
}

function MessageFooter({
  text,
  at,
  kind = 'user',
  turnDurationMs,
  thinking,
  onFork,
  forkDisabled = false
}) {
  const [copied, copy] = useCopied()
  const time = messageTimeLabel(at, kind)
  const elapsed = turnElapsedLabel(turnDurationMs)
  const label = copied ? '已复制' : '复制消息'
  // 复制按钮自己的 title / aria-label 也带上时间：悬停或聚焦在图标上就知道什么时候发/答的，
  // 不必先看见脚注那行字。
  const title = time ? `${label} · ${time.full}` : label
  const forkTitle = forkDisabled ? '会话运行中，结束后可 Fork' : '从这条消息分叉出新会话'
  return (
    <div className="chat-message-footer">
      <ArcoAction
        iconOnly
        type="button"
        aria-label={title}
        title={title}
        onClick={() => copy(text)}
      >
        {copied ? <IconCheck size={15} /> : <IconCopy size={15} />}
      </ArcoAction>
      {onFork ? (
        <ArcoAction
          iconOnly
          type="button"
          aria-label={forkTitle}
          title={forkTitle}
          disabled={forkDisabled}
          onClick={onFork}
        >
          <IconGitFork size={15} />
        </ArcoAction>
      ) : null}
      {/* 这一轮的思考入口：跑完的轮次不再在回复流里挂一行「已思考」，而是和复制 / 耗时
          并排放在脚注里，点开才把原文铺回这条回复下面。 */}
      {thinking ? (
        <button
          type="button"
          className={`chat-message-thinking${thinking.open ? ' is-open' : ''}`}
          aria-expanded={thinking.open}
          title={thinking.title}
          onClick={thinking.onToggle}
        >
          {thinking.label}
        </button>
      ) : null}
      {/* 耗时常显，位置固定在操作按钮与时间之间。 */}
      {elapsed ? <span className="chat-message-elapsed">{elapsed}</span> : null}
      {time ? (
        <time className="chat-message-time" dateTime={time.dateTime} title={time.full}>
          {time.chip}
        </time>
      ) : null}
    </div>
  )
}

/** 双击用户消息进入的就地编辑：确认由 host 侧（app-server 的 mica/turn/editMessage）
 *  截断该消息及其之后的会话历史并用新文本重跑。截断后的历史不能与在跑的 turn
 *  竞争，所以确认只在 mica 空闲（!running）且有内容时可用。 */
export function canSubmitMessageEdit({ running, text }) {
  return !running && String(text ?? '').trim().length > 0
}

/** 同文本的用户消息在会话里出现多次时，被编辑的是从末尾数第几条（1 起）。
 *  持久化历史没有逐条消息 id，app-server 只能按文本定位，必须用同一套计数。
 *  归一化就是 app-server 侧那份（`@packages/mica-common/promptText`）：把图片
 *  占位符整体剥掉再折叠空白——界面侧的「[图片]」、provider 侧的「[Image]」与
 *  输入原文的「[Image](路径)」写法各不相同，只做替换仍然对不上。 */
/** 助手消息定位：同文本的多条回答里，从末尾数被点的是第几条（1 起）。 */
export function assistantOccurrenceFromEnd(messages = [], messageId) {
  const index = messages.findIndex((message) => message.id === messageId)
  if (index < 0) return 1
  const key = comparableText(messages[index]?.text)
  if (!key) return 1
  let occurrence = 1
  for (let cursor = index + 1; cursor < messages.length; cursor++) {
    const message = messages[cursor]
    if (message?.role !== 'assistant' || message.kind === 'reasoning') continue
    if (comparableText(message.text) === key) occurrence += 1
  }
  return occurrence
}

export function promptOccurrenceFromEnd(messages = [], messageId) {
  const index = messages.findIndex((message) => message.id === messageId)
  if (index < 0) return 1
  const key = comparableText(messages[index]?.text)
  if (!key) return 1
  let occurrence = 1
  for (let cursor = index + 1; cursor < messages.length; cursor++) {
    const message = messages[cursor]
    if (message?.role !== 'user' || message.queued) continue
    if (comparableText(message.text) === key) occurrence += 1
  }
  return occurrence
}

/** 编辑框的初始文本：历史行里的用户消息正文是投影（文本块照原样拼、图片块折成
 *  「[图片]」），而桌面端发出的消息本来就在文本里带着同一张图的 `[Image](路径)`。
 *  两个都留着，编辑框显示的是 `[Image](路径)[图片] …`，确认后还会把字面的「[图片]」
 *  当成正文再发一次。没有引用的消息（外部写进来的历史）保留占位符，那是它唯一的痕迹。 */
export function messageEditText(text) {
  const value = String(text ?? '')
  // A restored image block may follow its reference in either language. An adjacent
  // [Image](...) starts another attachment and must survive editing and resending.
  return value.replace(/(\[Image\]\([^)]+\))(?:[ \t]*(?:\[图片\]|\[Image\](?!\()))+/g, '$1')
}

export function retryPrompt(messages = []) {
  const message = messages.findLast((item) => item?.role === 'user' && !item.queued)
  const text = messageEditText(message?.text).trim()
  if (!text || text.includes('[图片]')) return ''
  return text
}

function UserMessageEditor({ text, busy, canSubmit, onChange, onCancel, onSubmit }) {
  const ref = useRef(null)
  useEffect(() => {
    const element = ref.current
    if (!element) return undefined
    // composer 的聚焦也在 mouseup 的 rAF 里排队，编辑框必须更晚拿到焦点。
    const frame = requestAnimationFrame(() => {
      element.focus()
      element.setSelectionRange(element.value.length, element.value.length)
    })
    return () => cancelAnimationFrame(frame)
  }, [])
  return (
    <div className="chat-message-edit" data-no-chat-focus>
      <Input.TextArea
        ref={(instance) => {
          ref.current = instance?.dom ?? null
        }}
        className="chat-message-edit-input"
        value={text}
        spellCheck={false}
        aria-label="编辑消息"
        onChange={onChange}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return
          if (event.key === 'Escape') {
            event.preventDefault()
            onCancel()
            return
          }
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault()
            if (canSubmit) onSubmit()
          }
        }}
      />
      <div className="chat-message-edit-actions">
        {busy && <span className="chat-message-edit-hint">Mica 正在运行，空闲后才能确认</span>}
        <ArcoAction type="button" className="chat-message-edit-cancel" onClick={onCancel}>
          取消
        </ArcoAction>
        <ArcoAction
          type="button"
          className="chat-message-edit-confirm"
          disabled={!canSubmit}
          title={busy ? 'Mica 正在运行，空闲后才能确认' : '改写这条消息并重新运行 mica'}
          onClick={onSubmit}
        >
          确认
        </ArcoAction>
      </div>
    </div>
  )
}

/**
 * 对话里的 `todo_write` 工具行 → 当前清单。
 *
 * 与 TUI 插件共用 `mica-common/todoState`：解析归一化、投影、暂停规则都只有一份。
 * 只有「完成态」的工具行算数——运行中的那条入参还在流式拼接。
 */
export function todoSnapshotFromMessages(messages) {
  const entries = []
  for (const message of messages) {
    if (message.kind !== 'tool' || message.tool?.tool !== 'todo_write') continue
    if (message.tool.status !== 'completed') continue
    entries.push({ input: message.tool.input, turnId: message.turnId || null })
  }
  return projectTodoSnapshot(entries)
}

export function latestTodoItems(messages) {
  return todoSnapshotFromMessages(messages).items
}

/**
 * 当前轮次的清单正常显示；中断或失败后保留未完成清单并投影为暂停。
 */
export function todoPanelForTurn(
  messages,
  turnId,
  running,
  hidden = false,
  interrupted = false,
  persistedInput = null
) {
  let snapshot = todoSnapshotFromMessages(messages)
  if (
    !messages.some(
      (message) =>
        message.kind === 'tool' &&
        message.tool?.tool === 'todo_write' &&
        message.tool.status === 'completed'
    ) &&
    persistedInput
  ) {
    snapshot = projectTodoSnapshot([{ input: persistedInput }])
  }
  const live = running && turnId != null && snapshot.turnId === turnId
  const pending = snapshot.items.some((item) => item.status !== 'completed')
  return resolveTodoPanel(snapshot, {
    running: live,
    open: live || (interrupted && pending),
    turnId,
    hidden
  })
}

export function restoredTodoInterrupted(meta, state) {
  if (!state || state.running || state.remoteRunning) return false
  return ['running', 'aborted', 'error'].includes(meta?.turnState)
}

export function TodoDock({ panel }) {
  const [expanded, setExpanded] = useState(null)
  // 折叠态悬停时给一份完整清单：停靠区常驻的只有一行摘要，清单要看的时候才铺开。
  const [previewOpen, setPreviewOpen] = useState(false)
  if (!panel.visible) return null

  const { items } = panel
  const progress = summarizeTodoProgress(items)
  // 默认折叠：跑一轮时清单会跟着变长，常驻展开会把输入区一路顶上去；摘要行已经报了
  // 进度与当前项，清单靠悬停预览（浮层）或点一下（钉在停靠区里）看。
  const open = expanded ?? false
  const current = items.find((item) => item.status === 'in_progress')
  const progressPercent = progress.total > 0 ? (progress.completed / progress.total) * 100 : 0
  const currentLabel = current ? todoItemLabel(current) : progress.remaining ? '等待开始' : '全部完成'
  // 已经点开了清单，浮层再盖一层只会挡住它。
  const preview = previewOpen && !open

  // 两个形态共用一份数据与行结构，只换密度：
  // - 浮层（picker）用共享选择器的行语言（`.mica-picker-row`：15px 图标位、13px 主文、
  //   行尾 meta），和目录 / 提问历史 / 模型选择那些弹窗同一套；
  // - 钉在停靠区里的那份跟着停靠区的 20px 行高，状态压成一枚 6px 圆点。
  const planItems = (picker = false) => (
    <ul className={`chat-plan-items${picker ? ' is-picker' : ''}`}>
      {items.map((item) => (
        <li
          key={item.id}
          className={`chat-plan-row${picker ? ' mica-picker-row' : ''}`}
          data-status={item.status}
        >
          {picker ? (
            item.status === 'completed' ? (
              <IconCircleCheck size={15} role="img" aria-label="已完成" />
            ) : item.status === 'in_progress' ? (
              <IconCircleDot size={15} role="img" aria-label="进行中" />
            ) : (
              <IconCircle size={15} role="img" aria-label="待办" />
            )
          ) : (
            // 停靠区里只有 20px 一行：图标换成一枚 6px 圆点，三态的圆心固定在同一列。
            <span
              className="chat-plan-item-marker"
              role="img"
              aria-label={
                item.status === 'completed'
                  ? '已完成'
                  : item.status === 'in_progress'
                    ? '进行中'
                    : '待办'
              }
            />
          )}
          {/* 一条 todo 只占一行：超出省略，全文在 `title` 里。折成两行会让行高忽高忽低。 */}
          <span
            className={picker ? 'mica-picker-label' : 'chat-plan-item-label'}
            title={todoItemLabel(item)}
          >
            {todoItemLabel(item)}
          </span>
          {item.status === 'in_progress' && (
            <span className={picker ? 'chat-plan-item-state mica-picker-meta' : 'chat-plan-item-state'}>
              进行中
            </span>
          )}
        </li>
      ))}
    </ul>
  )

  return (
    <section className="chat-plan" aria-label="计划">
      {/* 摘要行既是开关也是预览的锚点：悬停铺出完整清单，点一下才把它钉在停靠区里。 */}
      <ArcoPopover
        className="chat-plan-preview mica-picker-surface"
        content={
          preview ? (
            <div className="chat-plan-preview-body">
              <div className="chat-plan-preview-head">
                <span className="chat-plan-preview-title">计划</span>
                <span className="chat-plan-preview-count">
                  {progress.completed}/{progress.total}
                </span>
              </div>
              {/* 表头下面一条 2px 的进度线：横贯整张卡片，比在标题行中间塞一根短条
                  干净，也不占一行高度。 */}
              <span className="chat-plan-preview-track" aria-hidden="true">
                <span style={{ width: `${progressPercent}%` }} />
              </span>
              {planItems(true)}
            </div>
          ) : null
        }
        popupVisible={preview}
        onVisibleChange={(next) => setPreviewOpen(next && !open)}
        // 只认悬停：点击留给「钉住」这条路径，否则点一下会先弹浮层再关掉。
        trigger={['hover']}
        position="tl"
        triggerProps={{
          showArrow: false,
          mouseEnterDelay: 160,
          mouseLeaveDelay: 120,
          popupHoverStay: true,
          mouseLeaveToClose: true,
          popupAlign: { bottom: 6 }
        }}
        getPopupContainer={() => document.body}
      >
        <ArcoAction
          type="button"
          className="chat-todo-toggle mica-arco-row"
          aria-label={`计划，已完成 ${progress.completed} 项，共 ${progress.total} 项`}
          aria-expanded={open}
          onClick={() => {
            setPreviewOpen(false)
            setExpanded(!open)
          }}
        >
          {/* 与子代理 / 后台任务行同一张列宽表：「计划」占 1~2 列（和它们的 `$ (sh)`
              同一起点）、已完成数占状态列、进度条占数值列、当前项吃掉最后两列。
              行首不再挂收放箭头——那一格会让「计划」比任务行右移一列，整块停靠区
              最左边就有一截参差；展开 / 收起是点这一行，悬停本来就会铺出清单。 */}
          <span className="chat-plan-kind">计划</span>
          <span className="chat-plan-count">
            {progress.completed}/{progress.total}
          </span>
          <span className="chat-plan-progress" aria-hidden="true">
            <span style={{ width: `${progressPercent}%` }} />
          </span>
          <span className="chat-plan-current" title={currentLabel}>
            {currentLabel}
          </span>
        </ArcoAction>
      </ArcoPopover>
      <Collapse open={open}>{planItems()}</Collapse>
    </section>
  )
}

function CommandRow({ message, onCommandAction }) {
  return (
    <div className={`chat-command-result chat-command-${message.variant || 'info'}`}>
      <IconTerminal className="chat-notice-icon" size={16} aria-hidden="true" />
      <div className="chat-command-result-body">
        <div className="chat-command-result-title">{message.title}</div>
        {message.detail && (
          <pre>
            <PathText text={message.detail} />
          </pre>
        )}
      </div>
      {message.action && (
        <ArcoAction type="button" onClick={() => onCommandAction?.(message)}>
          {message.action === 'terminal' && <IconTerminal size={12} />}
          {message.actionLabel || '打开'}
          <IconExternalLink size={10} />
        </ArcoAction>
      )}
    </div>
  )
}

/**
 * 当前轮次的活动行（思考 / 工具）。
 *
 * `turnId` 取自 `turn/started` 转来的 `step_start`。窗口在轮次中途才附着上来时
 * （切走再切回、重开窗口、另一个窗口发起的那一轮），重放的是 host 的事件缓冲，
 * 它有 500 条上限——一轮跑得久，`step_start` 早就被挤出去了。那时重放出来的
 * 思考与工具行一条轮次键都拿不到，`turnId` 也是 null：按 null 过滤会把整块日志
 * 清空，状态行明明写着 thinking，页面上却什么都没有。
 *
 * 所以 `turnId` 为 null 按「这一轮的行都没有键」处理，而不是「没有当前轮次」：
 * 有键时仍然严格匹配，跨轮不会串；没键时只放行同样没键的行，历史里那些带键的
 * 旧行依旧不会冒出来。
 */
export function currentTurnActivityMessages(messages, turnId) {
  return messages.filter((message) => {
    if (!isActivityMessage(message)) return false
    return turnId ? message.turnId === turnId : !message.turnId
  })
}

export function activityTurnIdForDisplay(messages, turnId, running) {
  if (turnId) return turnId
  // 没有 step_start 的运行中重放使用 null；旧检查点的合成 id 不能遮住实时行。
  if (running && messages.some((message) => isActivityMessage(message) && !message.turnId))
    return null
  return (
    messages.findLast((message) => isActivityMessage(message) && message.turnId)?.turnId || null
  )
}

function TurnLogItemView({ message, now, onOpen }) {
  if (message.kind === 'reasoning') {
    return <ReasoningRow text={message.text} />
  }
  return <ToolActivityRow tool={message.tool} now={now} onOpen={() => onOpen?.(message)} />
}

// 回合日志每 250ms 随 chat-status-line 一起重渲染，已完成的行没必要跟着 `now` 重算
// （多行输出展开后一次重渲染就是几千个节点）。
const TurnLogItem = memo(TurnLogItemView, (previous, next) => {
  if (previous.message !== next.message) return false
  if (previous.onOpen !== next.onOpen) return false
  const status = next.message?.tool?.status
  const settled = status && !['pending', 'running'].includes(status)
  return settled ? true : previous.now === next.now
})

/**
 * 最新一轮的过程行：思考合并成一块 + 工具行一行行排。
 *
 * 历史轮次整块不再显示。思考区回答的是「这一轮现在在想什么」，前一轮的原文留在
 * 对话记录里就够了；把每一轮都摊在输入框上方，最该看的那几句反而被顶到看不见。
 *
 * `b` 变体只把思考留在台面上，工具行收成一条计数（点开才铺开），把停靠区压回
 * 两三行；`a` / `c` 仍保留逐行工具。
 */
function TurnLogRoundBody({
  messages,
  now,
  onOpenActivity,
  variant = 'a',
  toolsOpen = false,
  onToggleTools
}) {
  const rows = useMemo(() => mergeTurnThinking(messages), [messages])
  if (variant !== 'b') {
    return (
      <div className="chat-turn-log-round-body">
        {rows.map((message) => (
          <TurnLogItem key={message.id} message={message} now={now} onOpen={onOpenActivity} />
        ))}
      </div>
    )
  }
  const thoughts = rows.filter((message) => message.kind === 'reasoning')
  const tools = rows.filter((message) => message.kind !== 'reasoning')
  const toolsRunning = tools.some((message) =>
    ['pending', 'running'].includes(message.tool?.status)
  )
  return (
    <div className="chat-turn-log-round-body chat-turn-log-focus-body">
      {thoughts.map((message) => (
        <TurnLogItem key={message.id} message={message} now={now} onOpen={onOpenActivity} />
      ))}
      {tools.length > 0 && (
        <div className="chat-focus-tools">
          <button
            type="button"
            className="chat-focus-tools-toggle"
            aria-expanded={toolsOpen}
            title={toolsOpen ? '收起工具调用' : '展开工具调用'}
            onClick={onToggleTools}
          >
            <IconAdjustments size={12} aria-hidden="true" />
            <span>{tools.length} 个工具调用</span>
            {toolsRunning && <span className="chat-focus-tools-live">进行中</span>}
            <IconChevronDown
              size={12}
              aria-hidden="true"
              className={`chat-focus-tools-chevron${toolsOpen ? ' is-open' : ''}`}
            />
          </button>
          <Collapse open={toolsOpen}>
            <div className="chat-focus-tools-body">
              {tools.map((message) => (
                <TurnLogItem key={message.id} message={message} now={now} onOpen={onOpenActivity} />
              ))}
            </div>
          </Collapse>
        </div>
      )}
    </div>
  )
}

function useThinkingNow(active) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return undefined
    // 切回正在思考的缓存会话时先对一次表，别让标题上的耗时要等下一拍才追上。
    setNow(Date.now())
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [active])
  return now
}

/**
 * 回复流里的思考块。
 *
 * 它和模型回复共用一条消息的骨架（左侧标记 + 正文列），但内容是可收起的思考原文：
 * 最新一轮默认展开、跟着流式增长。跑完的轮次不再占位置——入口收进该轮回复的脚注
 * （复制 / 耗时那一行），从那里点开才用 `panel` 形态把原文铺回回复下面。
 */
function ThinkingBlock({
  round,
  latest = false,
  running = false,
  interrupted = false,
  panel = false,
  collapsed = false,
  visible = true,
  viewportHeight = 0,
  onOpenActivity
}) {
  const [manualOpen, setManualOpen] = useState(null)
  const open = panel || (manualOpen ?? (collapsed ? false : latest))
  // 隐藏的缓存实例不跑这块的表：切走时它的标题没人在看，每秒重渲染整块思考只是白做；
  // 重新可见（active 变 true）时 `useThinkingNow` 会立刻对一次表。
  const now = useThinkingNow(running && visible)
  // 拖动的高度只属于这一轮：换个轮次（或换会话）就回到自动值。存成全局值会让
  // 某一次拉高之后，每一轮的短思考都跟着留一大片空白。
  const [resized, setResized] = useState(null)
  const scrollRef = useRef(null)
  // 还在跑就跟着最新一段；已经结束的块从开头读。第一次挂载时按 running 决定，
  // 之后只在换轮次或者开始/结束跑的时候重置——运行中途用户往上翻不会被拽回去。
  const stickToBottomRef = useRef(running)
  const autoMax = thinkingAutoMax(viewportHeight)
  const height = resized?.key === round.key ? resized.height : null
  const paneStyle = height != null ? { height, maxHeight: 'none' } : { maxHeight: autoMax }
  const hasActivity = round.messages.some((message) => isActivityMessage(message))

  const settled = running ? now : (turnActivitySettledAt(round.messages) ?? now)
  const head = turnLogHeadSummary(round.messages, settled)
  // 回复流里的思考块不像日志那样报步数：只留「多久」，步数与工具次数都退到脚注。
  const meta = head?.elapsedMs > 0 ? formatLogElapsed(head.elapsedMs) : ''
  const state = running ? 'running' : interrupted && latest ? 'interrupted' : 'done'
  // 标题只留英文一个词：中文长标签在这块里比正文还显眼，读者先看到的是状态而不是想法。
  const label = running ? 'Thinking' : state === 'interrupted' ? 'Thinking stopped' : 'Thought'
  useLayoutEffect(() => {
    stickToBottomRef.current = running
  }, [round.key, running])
  useLayoutEffect(() => {
    const scroll = scrollRef.current
    // 隐藏（display:none）时浏览器量不到 scrollHeight，也不该在看不见的时候写滚动位置。
    // 而且切走的缓存实例仍在收事件、块内内容还会长：隐藏那一刻的偏移量会在重新显示时
    // 被还原成「旧位置的底部」，不补一次贴底的话要等下一段思考增量才跳到最新（切回正在
    // 思考的会话就抖一下）。所以重新可见这一帧也要补一次贴底。
    if (!scroll || !visible) return
    if (stickToBottomRef.current) scroll.scrollTop = scroll.scrollHeight
  }, [round.messages, height, autoMax, open, visible])
  const startResize = useCallback(
    (event) => {
      if (event.button !== 0) return
      const scroll = scrollRef.current
      if (!scroll) return
      event.preventDefault()
      document.body.classList.add('is-resizing-terminal')
      const startY = event.clientY
      const startHeight = scroll.getBoundingClientRect().height || 0
      const maxHeight = thinkingDragMax(viewportHeight)
      const onMove = (moveEvent) => {
        const delta = startY - moveEvent.clientY
        setResized({
          key: round.key,
          height: clampThinkingHeight(startHeight + delta, maxHeight)
        })
      }
      const finish = () => {
        document.body.classList.remove('is-resizing-terminal')
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', finish)
        window.removeEventListener('pointercancel', finish)
      }
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', finish)
      window.addEventListener('pointercancel', finish)
    },
    [round.key, viewportHeight]
  )
  const resetHeight = useCallback(() => setResized(null), [])
  if (!hasActivity && !running) return null

  return (
    <div
      className="chat-thinking"
      data-state={state}
      data-panel={panel || undefined}
      data-collapsed={open ? undefined : 'true'}
      aria-label="思考过程"
    >
      <div className="chat-thinking-main">
        {/* 从脚注展开的形态不再重复一遍标题行：那一行已经把「看的是哪一轮的思考」说完了。 */}
        {panel ? null : open ? (
          <div
            className="chat-thinking-head"
            data-resizable="true"
            title="拖动调整高度，双击恢复自动高度"
            onPointerDown={(event) => {
              if (event.target.closest?.('button')) return
              startResize(event)
            }}
            onDoubleClick={(event) => {
              if (event.target.closest?.('button')) return
              resetHeight()
            }}
          >
            <span className="chat-thinking-label">{label}</span>
            {meta && <span className="chat-thinking-meta">{meta}</span>}
            <div className="chat-thinking-actions">
              <button
                type="button"
                className="chat-thinking-collapse"
                aria-expanded={true}
                aria-label="收起思考"
                title="收起思考"
                onClick={() => setManualOpen(false)}
              >
                收起
                <IconChevronDown
                  size={11}
                  aria-hidden="true"
                  className="chat-thinking-chevron is-open"
                />
              </button>
            </div>
          </div>
        ) : (
          // 收起时整行就是一层可点的摘要：标题、最近一条活动、耗时与箭头并排，
          // 不再把「展开」单独挂在下面一行——那条脚注会让人以为这块是空的。
          <button
            type="button"
            className="chat-thinking-head"
            aria-expanded={false}
            aria-label="展开思考"
            title="展开思考原文"
            onClick={() => setManualOpen(true)}
          >
            <span className="chat-thinking-label">{label}</span>
            {latest && head?.doing && (
              <span className="chat-thinking-summary">{head.doing}</span>
            )}
            {meta && <span className="chat-thinking-meta">{meta}</span>}
            <IconChevronDown size={11} aria-hidden="true" className="chat-thinking-chevron" />
          </button>
        )}
        <Collapse open={open}>
          <div
            ref={scrollRef}
            className="chat-thinking-scroll"
            style={paneStyle}
            onScroll={(event) => {
              const element = event.currentTarget
              if (element.clientHeight === 0) return
              stickToBottomRef.current =
                element.scrollHeight - element.scrollTop - element.clientHeight < 24
            }}
          >
            <div className="chat-thinking-body">
              {hasActivity ? (
                // 和原来底栏里的那套完全一致：思考与工具行按真实出现顺序平铺，
                // 只合并相邻的思考段，绝不把工具行挪到末尾再折起来。
                <TurnLogRoundBody
                  messages={round.messages}
                  now={now}
                  onOpenActivity={onOpenActivity}
                  variant="a"
                />
              ) : (
                <div className="chat-thinking-empty">正在整理思路…</div>
              )}
            </div>
          </div>
        </Collapse>
        {/* 收起时由标题行自己承担开合；展开时高度手柄与「收起」都在上方那一栏，
            正文再长也不用滚到底才摸得到操作。展开的 panel 由脚注收起，没有标题栏。 */}
      </div>
    </div>
  )
}

function readTranscriptSelection() {
  const selection = window.getSelection?.()
  if (!selection || selection.isCollapsed) return null
  const text = selection.toString().trim()
  if (!text) return null
  const containerOf = (node) => {
    const element = node instanceof Element ? node : node?.parentElement
    return element?.closest('.chat-scroll, .chat-turn-log') ? element : null
  }
  const start = containerOf(selection.anchorNode)
  const end = containerOf(selection.focusNode)
  if (!start || !end) return null
  const ownerOf = (element) => element.closest('.chat-message-user, .chat-message-assistant')
  const startOwner = ownerOf(start)
  const sameOwner = startOwner && startOwner === ownerOf(end)
  const role = sameOwner
    ? startOwner.classList.contains('chat-message-user')
      ? 'user'
      : 'assistant'
    : null
  return { text, role }
}

/** 选中对话文字后浮在选区上方的操作条，替代右键菜单里的「引用」。 */
function ChatSelectionBar({ bar, onQuote, onCopy, copied }) {
  const ref = useRef(null)
  const [pos, setPos] = useState({ left: bar.x, top: bar.y })
  useLayoutEffect(() => {
    if (!ref.current) return
    const width = ref.current.offsetWidth
    const height = ref.current.offsetHeight
    const left = Math.min(Math.max(8, bar.x - width / 2), window.innerWidth - width - 8)
    const top = bar.y - height - 8 < 8 ? bar.y + height + 8 : bar.y - height - 8
    setPos({ left, top })
  }, [bar.x, bar.y, bar.text])
  return (
    <div
      className="chat-selection-bar"
      ref={ref}
      style={{
        left: pos.left,
        top: pos.top
      }}
    >
      <ArcoAction
        type="button"
        className="chat-selection-bar-btn"
        onMouseDown={(event) => event.preventDefault()}
        onClick={onQuote}
      >
        引用
      </ArcoAction>
      <ArcoAction
        type="button"
        className="chat-selection-bar-btn"
        onMouseDown={(event) => event.preventDefault()}
        onClick={onCopy}
      >
        {copied ? '已复制' : '复制'}
      </ArcoAction>
    </div>
  )
}

function ChatContextMenu({ menu, onAction, onClose, commitRunning = false, pluginItems = [] }) {
  // 插件贡献的项（清单 `desktop.sessionMenu`）：和侧栏会话行是同一份清单，宿主不认识
  // 任何具体插件。动作要读会话内容，没有会话时给不出东西，所以跟着「分享链接」的门槛走。
  const pluginAction = (item) => {
    const hint = chatShortcutLabel(item.action)
    return {
      id: item.action,
      label: item.label,
      // 图标是插件按行声明的（清单里的名字），页面只负责按名字取组件；没声明任何图标时
      // 才回落到插件系统的占位图标。
      icon: item.icon ? resolvePluginIcon(item.icon) : IconPuzzle,
      disabled: !menu.hasSession,
      ...(hint ? { hint } : {})
    }
  }
  const declaredPlugins = Array.isArray(pluginItems) ? pluginItems : []
  // 清单声明 `position: top` 的插件项（会话压缩）摆在菜单最上面，其余仍跟在宿主项之后。
  const topPluginActions = declaredPlugins
    .filter((item) => item.position === 'top')
    .map(pluginAction)
  const otherPluginActions = declaredPlugins
    .filter((item) => item.position !== 'top')
    .map(pluginAction)
  const shareView = window.mica?.shareView === true
  const allItems = [
    ...topPluginActions,
    ...(topPluginActions.length ? [{ separator: true }] : []),
    {
      id: 'retry',
      label: '重试',
      title: '保留已有对话，重新发送最近一条用户消息；模型可能再次执行工具',
      icon: IconRefresh,
      disabled: menu.running || !menu.canRetry
    },
    {
      id: CHAT_ACTION_COMMIT,
      label: 'Commit',
      icon: IconGitCommit,
      hint: chatShortcutLabel(CHAT_ACTION_COMMIT),
      // commit 是独立的 `mica commit` 一次性进程（只看 cwd 的 git 变化），不碰会话、不拿
      // turn lease，所以一轮跑着也能用；只有上一次 commit 还没结束才拦。
      disabled: commitRunning,
      title: commitRunning ? 'commit 任务正在执行' : undefined
    },
    // 分享链接里的对话只保留本轮操作（压缩、重试、Commit）；Fork / 再次分享 / 会话详情 /
    // 耗时分析 / 插件菜单 / Clear 都不属于分享对象，不能给拿到链接的人操作。
    ...(shareView
      ? []
      : [
          {
            id: 'fork',
            label: 'Fork',
            icon: IconGitFork,
            disabled: !menu.hasSession || menu.running
          },
          {
            id: 'share',
            label: '分享链接',
            title: '复制一条指向这个会话的地址：打开的人从这条会话开始，看到的界面与本机一样',
            icon: IconShare,
            disabled: !menu.hasSession
          },
          {
            id: 'detail',
            label: '查看详情',
            title: '这条会话的详情：对话记录 / Context 分析 / 耗时 / 系统提示词 / 用量',
            icon: IconInfoCircle,
            disabled: !menu.hasSession
          },
          {
            id: 'timing',
            label: '耗时分析',
            title: '这一轮的时间去哪了：等模型 / 模型输出 / 工具执行（含还在跑的这一轮）',
            icon: IconStopwatch,
            disabled: !menu.hasSession
          },
          ...otherPluginActions,
          { separator: true },
          { id: 'clear', label: 'Clear', icon: IconTrash, disabled: menu.running, danger: true }
        ])
  ].filter(Boolean)
  // 去掉落到首尾的多余分隔线
  const items = allItems.filter(
    (item, index, all) => !item.separator || (index > 0 && index < all.length - 1)
  )
  return (
    <ConversationMenu x={menu.x} y={menu.y} onClose={onClose}>
      {items.map((item, index) =>
        item.separator ? (
          <ConversationMenuSeparator key={`separator-${index}`} />
        ) : (
          <ConversationMenuRow
            key={item.id}
            icon={item.icon}
            label={item.label}
            title={item.title}
            hint={item.hint}
            danger={item.danger}
            disabled={item.disabled}
            onClick={() => onAction(item.id)}
          />
        )
      )}
    </ConversationMenu>
  )
}

export function shortPath(path, max = 46) {
  if (!path) return ''
  const value = String(path)
  if (value.length <= max) return value
  const parts = value.split(/[\\/]/).filter(Boolean)
  let head = ''
  let tail = ''
  if (value.startsWith('/')) head = '/'
  else if (/^[a-zA-Z]:[\\/]/.test(value)) head = value.slice(0, 3)
  const budget = max - head.length - 3
  for (const part of parts) {
    if (tail.length + part.length + 1 <= budget) tail = tail ? `${tail}/${part}` : part
    else break
  }
  return `${head}…/${tail}`.slice(0, max)
}

function PhaseElapsedLabel({ startedAt, visible = true }) {
  const pageVisible = usePageVisible(visible)
  const [elapsed, setElapsed] = useState(() =>
    startedAt ? Math.max(0, Date.now() - startedAt) : 0
  )
  useEffect(() => {
    if (!startedAt) {
      setElapsed(0)
      return undefined
    }
    if (!pageVisible) return undefined
    const update = () => setElapsed(Math.max(0, Date.now() - startedAt))
    update()
    const timer = window.setInterval(update, 250)
    return () => clearInterval(timer)
  }, [startedAt, pageVisible])
  if (elapsed <= 0) return null
  return <span className="chat-status-phase-elapsed">{formatLogElapsed(elapsed)}</span>
}

// 运行耗时单独成一个组件：它每 250ms 刷新一次，留在 ChatView 里会让整个会话面板
// （含全部消息行）每秒重渲染 4 次。这里只重渲染这一个 span。
function RunElapsedLabel({ runStartedAt, visible = true }) {
  const pageVisible = usePageVisible(visible)
  const [elapsed, setElapsed] = useState(() =>
    runStartedAt ? Math.max(0, Date.now() - runStartedAt) : 0
  )
  useEffect(() => {
    if (!runStartedAt) {
      setElapsed(0)
      return undefined
    }
    if (!pageVisible) return undefined
    const update = () => setElapsed(Math.max(0, Date.now() - runStartedAt))
    update()
    const timer = window.setInterval(update, 250)
    return () => clearInterval(timer)
  }, [runStartedAt, pageVisible])
  return (
    <span className="chat-status-elapsed" title="本次任务总运行时间">
      {formatLogElapsed(elapsed)}
    </span>
  )
}

// 重试状态要实时走秒（倒计时 → 本次请求已等多久），和上面几个计时器一样单独成组件：
// 留在 ChatView 里会让整个会话面板每秒重渲染 4 次。
function RetryStatusLabel({ retryInfo, visible = true }) {
  const pageVisible = usePageVisible(visible)
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    setNow(Date.now())
    if (!pageVisible) return undefined
    const update = () => setNow(Date.now())
    const timer = window.setInterval(update, 250)
    return () => clearInterval(timer)
  }, [pageVisible, retryInfo])
  const view = retryStatusView(retryInfo, now)
  if (!view) return null
  return (
    <span className="chat-status-retry" data-phase={view.phase} title={view.title}>
      <span className="chat-status-retry-text">{view.text}</span>
      {view.error && <span className="chat-status-retry-error">{view.error}</span>}
    </span>
  )
}

/**
 * 压缩折叠出来的工具调用说明：一行摘要，悬停看原文。
 *
 * 逐条渲染时每条都是一整段助手消息（`●` + 截断的绝对路径），几百条下来把对话
 * 顶掉好几屏；摘要只回答「清掉了几轮、动了哪些工具」，原文留给悬停。
 */
function CompactNoteRow({ message }) {
  const detail = useMemo(() => compactToolDetailLines(message.detail), [message.detail])
  return (
    <ChatTooltip text={detail} label="压缩掉的工具调用">
      <div className="chat-notice chat-notice-compact">
        <IconLayersSubtract className="chat-notice-icon" size={16} aria-hidden="true" />
        <div className="chat-notice-body">
          <span className="chat-notice-text">{message.text}</span>
        </div>
      </div>
    </ChatTooltip>
  )
}

/**
 * 压缩块：一次模型压缩在会话里只占一行「压了多少、保留了什么」，摘要按需展开。
 *
 * 摘要正文本来是给模型看的 checkpoint（含英文小节），不是用户说的话，所以既不给
 * 用户消息的高亮，也不参与「编辑重发」。
 */
function CompactCheckpointRow({ message, onOpenFile }) {
  const [open, setOpen] = useState(false)
  const meta = message.compact || {}
  const headline = compactHeadline(meta)
  return (
    <div className={`chat-compact-block${open ? ' is-open' : ''}`}>
      <button
        type="button"
        className="chat-compact-head"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="chat-compact-caret">{open ? '▾' : '▸'}</span>
        <span className="chat-compact-title">已压缩上下文</span>
        {headline && <span className="chat-compact-meta">{headline}</span>}
      </button>
      {open && (
        <div className="chat-compact-body">
          <Markdown text={message.text || ''} onOpenFile={onOpenFile} />
        </div>
      )}
    </div>
  )
}

/** 「1.19M → 131.7K · 保留最近 9 条 · 14:36」；老记录只有边界元数据缺失时只说压缩过。 */
function compactHeadline(meta) {
  const parts = []
  if (meta.beforeTokens) {
    parts.push(
      meta.keptTokens
        ? `${formatTokens(meta.beforeTokens)} → ${formatTokens(meta.keptTokens)}`
        : formatTokens(meta.beforeTokens)
    )
  }
  if (meta.keptCount) parts.push(`保留最近 ${meta.keptCount} 条`)
  const at = meta.createdAt ? new Date(meta.createdAt) : null
  if (at && !Number.isNaN(at.getTime())) {
    parts.push(
      at.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })
    )
  }
  return parts.join(' · ')
}

const warningNotice = { label: '提醒', tone: 'warning', icon: IconAlertTriangle }
const noticeStates = {
  info: { label: '提示', tone: 'info', icon: IconInfoCircle },
  compact: { label: '上下文压缩', tone: 'info', icon: IconLayersSubtract },
  running: { label: '进行中', tone: 'running', icon: IconLoader2 },
  success: { label: '已完成', tone: 'success', icon: IconCircleCheck },
  warn: warningNotice,
  warning: warningNotice,
  error: { label: '出错了', tone: 'error', icon: IconAlertCircle }
}

// 回执只有纯文本。优先展示显式结论，普通命令取标题后的第一行，其余段落按原顺序保留。
function CompactCommandBrief({ lines, command, state }) {
  const [open, setOpen] = useState(false)
  const Marker = state.icon
  const [heading, ...body] = lines
  const title = heading.trim() || command
  const titleParts = title.split(' · ')
  const resultLabel = /^(结论|结果|摘要|总结)[:：]/
  const hasMetrics = body[0]?.length < 100 && body[0].includes(' · ') && !resultLabel.test(body[0])
  const metrics = hasMetrics ? body.shift().split(' · ').filter((part) => !titleParts.includes(part)) : []
  const result = body.findIndex((line) => resultLabel.test(line))
  const lead = result >= 0 ? result : body.findIndex((line) => line.trim())
  const summary = lead >= 0 ? body.splice(lead, 1)[0] : ''
  const details = body.join('\n').trim()
  const hasMore = Boolean(details) || summary.length > 160
  const showCommand = titleParts[0].replace(/^\//, '').toLowerCase() !== command.replace(/^\//, '').toLowerCase()
  return (
    <div className="chat-notice chat-notice-compact chat-command-brief" data-tone={state.tone}>
      <Marker className="chat-notice-icon" size={16} aria-label={state.label} />
      <div className="chat-notice-body">
        <div className="chat-brief-heading" title={command}>
          <strong>{title}</strong>
          {showCommand && <span>{command}</span>}
          {metrics.map((metric, index) => (
            <span key={index}>{metric}</span>
          ))}
        </div>
        {summary && (
          <div className="chat-brief-summary">
            <PathText text={!open && summary.length > 160 ? compactLine(summary, 160) : summary} />
          </div>
        )}
        {hasMore && (
          <ArcoAction
            type="button"
            className="chat-brief-toggle mica-arco-row"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            <IconChevronRight size={13} className="transition-transform" aria-hidden="true" />
            <span>{open ? '收起详情' : '查看详情'}</span>
          </ArcoAction>
        )}
        <Collapse open={open && Boolean(details)}>
          <div className="chat-brief-details">
            {details.split(/\n\s*\n/).map((paragraph, index) => (
              <div key={index} className="chat-notice-text">
                <PathText text={paragraph} />
              </div>
            ))}
          </div>
        </Collapse>
      </div>
    </div>
  )
}

export function MessageRowView({
  message,
  onOpenFile,
  onCommandAction,
  latestReply,
  edit,
  onEditStart,
  onEditChange,
  onEditCancel,
  onEditSubmit,
  thinkingLabel,
  thinkingOpen = false,
  onToggleThinking,
  onForkMessage,
  forkDisabled = false
}) {
  if (message.kind === 'command') {
    return <CommandRow message={message} onCommandAction={onCommandAction} />
  }
  if (message.kind === 'notice') {
    if (message.variant === 'digest') {
      return (
        <DigestNotice status={message.status}>
          <DigestNoticeContent
            text={message.text || ''}
            fullText={message.fullText}
            renderMarkdown={(text) => <Markdown text={text} onOpenFile={onOpenFile} />}
          />
        </DigestNotice>
      )
    }
    const state = noticeStates[message.status] || noticeStates[message.variant] || noticeStates.info
    const command = message.command
    const title = command && command !== '/error' ? command : state.label
    const noticeText = message.fullText ?? message.text
    const noticeLines = String(noticeText || '').split('\n')
    // The host persists pending and exhausted retries with the same error variant.
    // The first line states the outcome, the following lines carry the provider's diagnostic.
    if (command === '/retry') {
      const recovered = state.tone === 'success'
      const pending = noticeLines[0].startsWith('请求暂时失败')
      const tone = recovered ? 'success' : pending ? 'warning' : 'error'
      const StatusIcon = recovered ? IconCircleCheck : pending ? IconClock : IconAlertCircle
      const label = (
        <>
          <StatusIcon size={15} aria-hidden="true" />
          <span>{noticeLines[0]}</span>
        </>
      )
      if (noticeLines.length === 1)
        return (
          <div className="chat-retry-result" data-tone={tone}>
            {label}
          </div>
        )
      return (
        <details key={tone} className="chat-retry-result" data-tone={tone} open={tone === 'error'}>
          <summary>
            {label}
            <IconChevronDown size={12} aria-hidden="true" />
          </summary>
          <div className="chat-notice-text">
            <PathText text={noticeLines.slice(1).join('\n')} />
          </div>
        </details>
      )
    }
    if (command && message.variant === 'compact' && noticeLines.length > 1) {
      return <CompactCommandBrief lines={noticeLines} command={command} state={state} />
    }
    const Marker = state.icon
    return (
      <div
        className={`chat-notice chat-notice-${message.variant || 'info'}`}
        data-tone={state.tone}
      >
        <Marker className="chat-notice-icon" size={16} aria-hidden="true" />
        <div className="chat-notice-body">
          {(command || state !== noticeStates.info) && (
            <div className="chat-notice-title">
              {title}
              {command && title !== state.label && message.status && (
                <span className="chat-notice-status">{state.label}</span>
              )}
            </div>
          )}
          {message.variant === 'compact' && noticeLines.length > 1 ? (
            <>
              <span className="chat-notice-summary">{noticeLines[0]}</span>
              <span className="chat-notice-text">
                <PathText text={noticeLines.slice(1).join('\n')} />
              </span>
            </>
          ) : (
            <span className="chat-notice-text">
              {String(noticeText || '')
                .split(/(`[^`\r\n]+`)/g)
                .map((part, index) =>
                  index % 2 === 1 ? (
                    <code key={index}>{part.slice(1, -1)}</code>
                  ) : (
                    <PathText key={index} text={part} />
                  )
                )}
            </span>
          )}
        </div>
      </div>
    )
  }
  if (message.kind === 'tool') {
    return null
  }
  if (message.kind === 'reasoning') {
    return null
  }
  if (message.kind === 'compact') {
    return <CompactCheckpointRow message={message} onOpenFile={onOpenFile} />
  }
  if (message.compactNote) {
    return <CompactNoteRow message={message} />
  }
  if (message.role === 'user') {
    if (edit) {
      return (
        <div
          className="chat-message chat-message-user chat-message-editing"
          data-chat-user-message=""
          data-message-id={message.id}
        >
          <UserMessageEditor
            text={edit.text}
            busy={edit.busy}
            canSubmit={edit.canSubmit}
            onChange={onEditChange}
            onCancel={onEditCancel}
            onSubmit={onEditSubmit}
          />
        </div>
      )
    }
    const { images, text } = splitUserMessageImages(message.text)
    return (
      <div
        className={`chat-message chat-message-user${images.length ? ' chat-message-user-images' : ''}`}
        data-chat-user-message=""
        data-message-id={message.id}
        onDoubleClick={(event) => {
          // 脚注上的操作和时间不是正文：双击它们不该把消息切进编辑态。
          if (event.target.closest('button, .chat-message-footer')) return
          onEditStart?.(message)
        }}
      >
        {/* 图片单独一行（见 UserMessageImages），正文只剩抽掉引用之后的那段话：
            纯图片消息因此没有空气泡，图片也不会在气泡里重复成一条路径链接 */}
        <UserMessageImages images={images} />
        {text ? (
          <div className="chat-message-body whitespace-pre-wrap break-words">
            {/* 用户自己贴进来的路径同样可点：会话里读到的路径常常是用户先粘过来的 */}
            <UserMessageBody text={text} />
          </div>
        ) : null}
        {/* 复制与编辑用的始终是消息原文（含 `[Image](路径)`），不是这里剥过的正文 */}
        <MessageFooter text={messageEditText(message.text)} at={message.sentAt} />
      </div>
    )
  }
  return (
    <div
      data-message-id={message.id}
      data-latest-reply={latestReply || undefined}
      className={`chat-message chat-message-assistant ${message.done ? '' : 'chat-message-active'}`}
    >
      {/* 每一段返回前面一枚圆点：一轮里模型会分好几次说话（说完就调工具、回来说下一段），
          没有标记时几段正文连成一片，看不出这是几次返回。行是块布局（见 main-chat.css），
          标记绝对定位挂在正文左侧的留白里，正文因此统一缩进一个标记列的宽度。 */}
      <div className="chat-message-marker" aria-hidden="true">
        ●
      </div>
      <div className="chat-message-body">
        <Markdown text={message.text || ''} onOpenFile={onOpenFile} streaming={!message.done} />
      </div>
      {/* 只有真的完成（done）才有「完成」时间：流式中的那条不能提前报一个不存在的时刻 */}
      {message.done && (
        <MessageFooter
          text={message.text}
          at={message.finishedAt}
          kind="assistant"
          turnDurationMs={message.turnDurationMs}
          onFork={
            onForkMessage && String(message.text || '').trim()
              ? () => onForkMessage(message)
              : undefined
          }
          forkDisabled={forkDisabled}
          thinking={
            thinkingLabel
              ? {
                  label: thinkingLabel,
                  open: thinkingOpen,
                  title: thinkingOpen ? '收起思考原文' : '展开思考原文',
                  onToggle: () => onToggleThinking?.(message.turnId ?? '')
                }
              : null
          }
        />
      )}
    </div>
  )
}

// 长会话里 ChatView 会因为输入、耗时计时、任务 tick 等高频重渲染，若每一行都跟着重算，
// 整篇对话（可能上千条、每条一个 Markdown）每帧都要重新 reconcile 一遍。流式追加只换掉
// 当前那一条消息对象（见 appendStreamText 的 map），其余保持引用，所以按引用比较就够：
// 只有正在流式输出的那一行会重渲染。回调都由 useCallback/ref 提供，引用稳定。
const MessageRow = memo(MessageRowView, (previous, next) => {
  return (
    previous.message === next.message &&
    previous.edit === next.edit &&
    previous.thinkingLabel === next.thinkingLabel &&
    previous.thinkingOpen === next.thinkingOpen &&
    previous.onToggleThinking === next.onToggleThinking &&
    previous.onOpenFile === next.onOpenFile &&
    previous.onCommandAction === next.onCommandAction &&
    previous.latestReply === next.latestReply &&
    previous.onEditStart === next.onEditStart &&
    previous.onEditChange === next.onEditChange &&
    previous.onEditCancel === next.onEditCancel &&
    previous.onEditSubmit === next.onEditSubmit &&
    previous.onForkMessage === next.onForkMessage &&
    previous.forkDisabled === next.forkDisabled
  )
})

// 状态行展示用的阶段：`phase` 是一条工具结果回来后仍停在 `working`，而那时实际已经在等
// 下一次请求了——CLI 的 AgentRuntime 在 onToolResult 里就是当场把状态切回 connecting
// （显示为 waiting_model）。不换算的话，状态文本会退化成没有对象的 calling_tool，阶段计时
// 也会因为找不到 running 工具而失去锚点（见 PhaseElapsedLabel 的 startedAt），整段时间从界面消失。
export function statusLinePhase(phase, toolNames = []) {
  return phase === 'working' && toolNames.length === 0 ? 'connecting' : phase
}

export function statusLabel(phase, toolNames = []) {
  switch (phase) {
    case 'syncing':
      return '同步会话'
    case 'connecting':
      return '等待模型'
    case 'thinking':
      return '思考中'
    case 'streaming':
      return '正在回复'
    case 'saving':
      return '保存结果'
    case 'working':
      return toolNames.length ? toolNames.join(', ') : '正在调用工具'
    case 'stopping':
      return '正在停止'
    default:
      return '等待模型'
  }
}

// 重试是 host 内部行为（10 次，间隔 2/4/8/16s 后封顶 30s）。状态行要同时回答「为什么在
// 重试、第几次了、还要等多久 / 已经等了多久」：只有倒计时时，delay 一过就停在「即将
// 重试」（截图里的「即将重试（1/10）2m 14s」就是这种状态）——其实下一次请求早已发出，
// 只是卡在上游还没回来，耗时是「本次请求已等」，不是「距下次重试」。
// 所以分两段说，两段都带上一次失败的原因（状态行一行放不下，超长由 CSS 省略，完整内容
// 在 title 里）：
// - waiting：delay 还没走完，给距重发的秒数；
// - sending：delay 已走完，重试请求已经发出，报它已经等了多久。
export function retryStatusView(retryInfo, now = Date.now()) {
  if (!retryInfo) return null
  const attempt = `${Number(retryInfo.attempt) || 0}/${Number(retryInfo.maxAttempts) || 0}`
  const delayMs = Math.max(0, Number(retryInfo.delayMs) || 0)
  const startedAt = Number(retryInfo.startedAt) || Number(now)
  const elapsedMs = Math.max(0, Number(now) - startedAt)
  const remainingMs = delayMs - elapsedMs
  const error = compactLine(String(retryInfo.error || ''), 400)
  const errorLine = error ? `错误：${error}` : ''
  const stopHint = '重试期间可点输入框右侧的「停止」按钮结束本轮'
  if (remainingMs > 0) {
    const seconds = Math.ceil(remainingMs / 1000)
    return {
      phase: 'waiting',
      text: `请求失败，${seconds} 秒后重试（第 ${attempt} 次）`,
      error,
      title: [
        `模型请求暂时失败，正在自动重试（下一次是第 ${attempt} 次）`,
        `将在 ${seconds} 秒后重发`,
        errorLine,
        stopHint
      ]
        .filter(Boolean)
        .join('\n')
    }
  }
  // delay 到点后下一次请求已经发出：没有事件回来就说明还在等响应，时间锚点从那一刻起算。
  const waitedMs = Math.max(0, elapsedMs - delayMs)
  const hasWaited = Math.floor(waitedMs / 1000) > 0
  return {
    phase: 'sending',
    text: `正在重试（第 ${attempt} 次）· ${
      hasWaited ? `本次请求已等 ${formatLogElapsed(waitedMs)}` : '请求已发出，等待响应'
    }`,
    error,
    title: [
      `模型请求暂时失败，正在自动重试（第 ${attempt} 次）`,
      hasWaited
        ? `重试请求已发出，等待响应（本次请求已等 ${formatLogElapsed(waitedMs)}）`
        : '重试请求已发出，等待响应',
      errorLine,
      stopHint
    ]
      .filter(Boolean)
      .join('\n')
  }
}

export function retryNoticeText(retryInfo) {
  if (!retryInfo) return ''
  const seconds = Math.max(1, Math.ceil((Number(retryInfo.delayMs) || 0) / 1000))
  const line = `请求暂时失败，将在 ${seconds} 秒后重试（${retryInfo.attempt}/${retryInfo.maxAttempts}）`
  return retryInfo.error ? `${line}\n错误：${retryInfo.error}` : line
}

// 一轮失败的通知有两个来源：host 落盘的那条（重试耗尽时会写明「已重试 n/10 次」和原因）
// 与 turn/completed 透传的错误文案。两处都贴出来会把同一次失败读成两次，所以宿主那条
// 已经带着这句错误时不再追加；宿主没写（例如进程直接挂掉）时仍然兜底显示。
export function turnFailureExplained(previous, text) {
  const sample = compactLine(String(text ?? ''), 1000).slice(0, 40)
  if (!sample) return false
  const last = previous.at(-1)
  return last?.kind === 'notice' && last.variant === 'error' && String(last.text).includes(sample)
}

function eventKey(event) {
  try {
    return JSON.stringify(event)
  } catch {
    return `${event?.type}:${event?.timestamp}`
  }
}

export function mergeReplayEvents(buffered = [], pending = []) {
  const events = []
  const seen = new Set()
  let lastSequence = 0
  for (const record of buffered) {
    const event = record?.event || record
    const sequence = Number(record?.sequence) || 0
    if (sequence) lastSequence = Math.max(lastSequence, sequence)
    else seen.add(eventKey(event))
    events.push(event)
  }
  for (const record of pending) {
    const event = record?.event || record
    const sequence = Number(record?.sequence) || 0
    if (
      (event.type === 'notice' && Number.isInteger(event.noticeIndex)) ||
      (sequence ? sequence > lastSequence : !seen.has(eventKey(event)))
    )
      events.push(event)
  }
  return events
}

// Keep the existing share-view request sequence for compatibility, not authorization.
async function readSharedChatRestore(
  chat,
  { id, sessionId, from },
  { signal, isCurrent, getSessionId }
) {
  const [page, meta] = await Promise.all([
    sessionId ? chat.historyPage(sessionId, { id, from }, { signal }) : null,
    chat.meta(sessionId, undefined, { signal }).catch(() => null)
  ])
  if (!isCurrent()) return null
  const state = await chat.isRunning(id, sessionId || getSessionId() || null, { signal })
  return { page, meta, state }
}

export async function readChatRestore(api, payload, options) {
  const { signal, isCurrent, getSessionId } = options
  const result = await (api.shareView
    ? readSharedChatRestore(api.chat, payload, options)
    : api.chat.restore(payload, { signal }))
  if (!isCurrent()) return null

  const { page = null, meta = null, state: sampledState = null, errors } = result ?? {}
  if (payload.sessionId && (errors?.page || !Array.isArray(page?.rows))) {
    throw new Error(errors?.page || '暂时无法读取会话历史')
  }
  if (errors?.state) throw new Error(errors.state)
  let state = sampledState
  // The host can use the run's binding for an unbound draft. Only recheck the
  // lease if the renderer has since learned a binding not reflected in the reply.
  const boundSessionId = !api.shareView && !payload.sessionId && getSessionId()
  if (boundSessionId && state && state.sessionId !== boundSessionId) {
    state = await api.chat.isRunning(payload.id, boundSessionId, { signal })
    if (!isCurrent()) return null
  }
  if (!state) throw new Error('暂时无法读取会话运行状态')
  return { page, meta, state }
}

export function historyMessages(rows, key, noticeOffset = 0, rowOffset = 0) {
  let noticeIndex = noticeOffset
  // 压缩留下的 boundary（内部 JSON）与 checkpoint（摘要长文）先合成一块，压缩折叠
  // 出来的那串工具调用说明再并成一行「已清理 N 轮工具调用」。
  return collapseCompactToolNotes(
    mergeCompactCheckpoints(Array.isArray(rows) ? rows : []).map((row, index) => {
      const systemEvent = row.role === 'user' && isSystemEventText(row.text)
      const role = systemEvent ? 'notice' : row.role
      return {
      // Use the absolute row position, not the page's start cursor, so a
      // resync/older-page prepend keeps React identities stable for rows that
      // were already on screen.
      id: `history-${key}-${rowOffset + index}`,
      kind:
        row.kind === 'reasoning'
          ? 'reasoning'
          : row.kind === 'compact'
            ? 'compact'
            : role === 'notice'
              ? 'notice'
              : 'message',
      role,
      text: row.text || '',
      ...(typeof row.fullText === 'string' ? { fullText: row.fullText } : {}),
      ...(row.kind === 'compact' ? { compact: row.compact ?? {} } : {}),
      ...(row.kind === 'reasoning'
        ? {
            turnId: `interrupted-${key}`,
            resumableThinking: true,
            ...(row.activeCheckpoint ? { activeCheckpoint: true } : {})
          }
        : {}),
      variant: row.variant ?? (role === 'notice' ? (systemEvent ? 'info' : 'info') : undefined),
      command: row.command ?? undefined,
      status: row.status ?? undefined,
      ...(role === 'notice' ? { noticeIndex: noticeIndex++ } : {}),
      ...(typeof row.messageId === 'string' && row.messageId ? { messageId: row.messageId } : {}),
      ...(Number.isFinite(row.historySeq) ? { historySeq: Math.round(row.historySeq) } : {}),
      ...(typeof row.turnId === 'string' && row.turnId ? { turnId: row.turnId } : {}),
      usage: row.usage ?? null,
      // 宿主按行给出时刻（Unix ms）：用户行 `sentAt`、助手行 `finishedAt`。分页缓存与
      // resync 都会重读同一份 rows，值来自同一条历史，所以位置不会跳。缺就整条字段都不带。
      ...(role === 'user' ? timeField(row.sentAt, 'sentAt') : {}),
      ...(role === 'assistant' ? timeField(row.finishedAt, 'finishedAt') : {}),
      // 一轮耗时只由宿主投影在「那轮最后一条回答」上；缺就不带，脚注也就不显示
      ...(row.role === 'assistant' ? durationField(row.turnDurationMs) : {}),
      done: true
    }
    }),
    key
  )
}

export function historyPageMessages(page, key) {
  return historyMessages(page?.rows, key, page?.noticeOffset ?? 0, page?.start ?? 0)
}

// 会话里的用户文本把图片块渲染成 [图片] 占位符，输入框原文是 [Image](路径)，
// provider 历史里还有第三种写法；比对用户消息边界时统一剥掉这些占位符再折叠
// 空白，否则带图片的输入永远匹配不到（会补出重复的用户行）。
function promptKey(text) {
  return comparableText(text)
}

export function hasPersistedTurn(messages, prompt) {
  if (!prompt) return false
  const key = promptKey(prompt)
  const userIndex = messages.findLastIndex(
    (message) => message.role === 'user' && promptKey(message.text) === key
  )
  return (
    userIndex >= 0 &&
    messages
      .slice(userIndex + 1)
      .some(
        (message) => message.kind !== 'reasoning' && message.role === 'assistant' && message.text
      )
  )
}

export function historyBeforeRunReplay(messages, prompt, events = []) {
  if (!prompt) return messages
  const key = promptKey(prompt)
  // A follow-up can repeat the opening prompt verbatim. The first delivery
  // bounds the search, including local history where turnId may be absent.
  const firstInput = events.find((event) => event.type === 'steer_input')
  const matchesPrompt = (row) => row.role === 'user' && !row.queued && promptKey(row.text) === key
  let userIndex = messages.findLastIndex((row) => {
    if (!matchesPrompt(row)) return false
    if (!firstInput) return true
    if (firstInput.clientMessageId && row.id === firstInput.clientMessageId) return false
    return !(row.sentAt >= firstInput.timestamp)
  })
  if (userIndex < 0) return messages
  // Retain follow-ups for matching at delivery and leave any newer saved
  // turns intact, including their answers.
  const savedTurnId = messages[userIndex].turnId
  let end = messages.length
  if (savedTurnId) {
    userIndex = messages.findIndex((row) => row.turnId === savedTurnId && matchesPrompt(row))
    const nextTurn = messages.findIndex(
      (row, index) => index > userIndex && row.role === 'user' && row.turnId && row.turnId !== savedTurnId
    )
    if (nextTurn >= 0) end = nextTurn
  }
  // With only a suffix of the 500 buffered events, replay cannot reconstruct
  // the earlier exchanges. Keep their saved order up to the first event.
  let boundary = userIndex
  if (events.length && !events.some((event) => event.type === 'step_start')) {
    const first = events.find((event) => ACCUMULATING_EVENT_TYPES.has(event.type))
    if (!first) return messages
    const firstAt = messageTimeMs(first.timestamp)
    if (firstAt != null) {
      for (let i = userIndex + 1; i < end; i++) {
        const row = messages[i]
        if (row.queued || row.kind !== 'message') continue
        const at = messageTimeMs(row.role === 'user' ? row.sentAt : row.finishedAt)
        if (at != null && at >= firstAt) break
        if (at != null) boundary = i
      }
    }
  }
  const prefix = markReplayAnchor(messages.slice(0, boundary + 1), boundary)
  return [
    ...prefix,
    ...messages
      .slice(boundary + 1, end)
      .filter((message) => message.role === 'user' || message.resumableThinking),
    ...messages.slice(end)
  ]
}

/** The active checkpoint is merged after replay, so rollback events cannot alter it. */
export function thinkingBeforeReplay(messages, events, running) {
  const hasStart = events.some((event) => event?.type === 'step_start')
  return messages
    .filter((message) => !message.activeCheckpoint)
    .map((message) =>
      running && !hasStart && message.kind === 'reasoning' && message.resumableThinking
        ? { ...message, turnId: null }
        : message
    )
}

// Longest suffix of saved matching a prefix of replayed, in linear time.
function thinkingOverlap(saved, replayed) {
  if (!saved || !replayed) return 0
  const prefix = new Array(replayed.length).fill(0)
  for (let i = 1, length = 0; i < replayed.length; i++) {
    while (length && replayed[i] !== replayed[length]) length = prefix[length - 1]
    if (replayed[i] === replayed[length]) length++
    prefix[i] = length
  }
  let length = 0
  for (let i = 0; i < saved.length; i++) {
    while (length && (length === replayed.length || saved[i] !== replayed[length]))
      length = prefix[length - 1]
    if (saved[i] === replayed[length]) length++
  }
  // A single coincidental character is not enough evidence to discard live text.
  if (
    length >= 8 ||
    (length >= 3 &&
      (length === replayed.length || replayed.slice(length, length + 2) === '\n\n')) ||
    (length === saved.length && length === replayed.length)
  )
    return length
  return 0
}

// A host can disappear without sending a rollback. Restore the last durable
// checkpoint before showing that interrupted turn again.
export function thinkingAfterUnexpectedExit(messages, persisted, turnId) {
  const checkpoints = (Array.isArray(persisted) ? persisted : []).filter(
    (message) => message.kind === 'reasoning' && message.resumableThinking
  )
  const checkpoint = checkpoints.find((message) => message.activeCheckpoint) || checkpoints.at(-1)
  const result = []
  let insertion = -1
  for (const message of Array.isArray(messages) ? messages : []) {
    const current =
      message.kind === 'reasoning' && (message.resumableThinking || message.turnId === turnId)
    if (current) {
      if (insertion < 0) insertion = result.length
    } else {
      result.push(message)
    }
  }
  if (checkpoint)
    result.splice(insertion < 0 ? result.length : insertion, 0, {
      ...checkpoint,
      turnId,
      activeCheckpoint: false
    })
  return result
}

/** Merge a completed active checkpoint with a truncated event replay or crash recovery. */
export function reconcileActiveThinking(
  messages,
  restored,
  { running = false, hasStart = false } = {}
) {
  if (hasStart) return messages
  const checkpoint = restored.findLast(
    (message) => message.kind === 'reasoning' && message.activeCheckpoint
  )
  if (!checkpoint?.text) return messages
  let next = messages.filter((message) => !message.activeCheckpoint)
  const interrupted = next.findLast(
    (message) => message.kind === 'reasoning' && message.resumableThinking
  )
  let displayText = checkpoint.text
  if (interrupted?.text === displayText) {
    next = next.filter((message) => message !== interrupted)
  } else if (interrupted?.text && displayText.startsWith(`${interrupted.text}\n\n`)) {
    displayText = displayText.slice(interrupted.text.length + 2)
  }
  const replayRows = running
    ? next.filter(
        (message) => message.kind === 'reasoning' && !message.resumableThinking && !message.turnId
      )
    : []
  const replayed = replayRows.map((message) => message.text || '').join('\n\n')
  let remaining = thinkingOverlap(checkpoint.text, replayed)
  const edits = new Map()
  for (let i = 0; i < replayRows.length && remaining > 0; i++) {
    if (i > 0) remaining = Math.max(0, remaining - 2) // separator between reasoning rows
    if (!remaining) break
    const row = replayRows[i]
    const text = row.text || ''
    const consumed = Math.min(remaining, text.length)
    edits.set(row, text.slice(consumed))
    remaining -= consumed
  }
  if (edits.size) {
    next = next.flatMap((message) => {
      if (!edits.has(message)) return [message]
      const text = edits.get(message)
      return text ? [{ ...message, text }] : []
    })
  }
  const active = { ...checkpoint, text: displayText, turnId: running ? null : checkpoint.turnId }
  const insertAt = running
    ? next.findIndex(
        (message) => isActivityMessage(message) && !message.resumableThinking && !message.turnId
      )
    : -1
  next.splice(insertAt < 0 ? next.length : insertAt, 0, active)
  return next
}

/** Replace replayed reasoning with the completed display checkpoint from disk. */
export function reconcileInterruptedThinking(messages, restored, turnId, clearWhenMissing = false) {
  const checkpoint = restored.findLast(
    (message) =>
      message.kind === 'reasoning' && message.resumableThinking && !message.activeCheckpoint
  )
  const belongsToTurn = (message) =>
    message.kind === 'reasoning' &&
    (message.resumableThinking || (turnId && message.turnId === turnId))
  if (!checkpoint)
    return clearWhenMissing ? messages.filter((message) => !belongsToTurn(message)) : messages
  const index = messages.findIndex(belongsToTurn)
  const next = messages.filter((message) => !belongsToTurn(message))
  next.splice(index < 0 ? next.length : index, 0, {
    ...checkpoint,
    turnId: turnId || checkpoint.turnId
  })
  return next
}

/**
 * host 主动发起的一轮（after_turn 排队重放、另一个窗口发起的发送）不经过本页的
 * `send()`，用户气泡只能由 host 的 `chat:run-started` 补进对话——否则运行中只看得到回答，
 * 用户消息要等重新加载会话才出现。
 *
 * 幂等：本页已经为本轮插过行（乐观行的 id 就是 clientMessageId），或对话末尾还停着一条
 * 同样文本的用户消息（after_turn 排队行、编辑重发截断后留下的那一行）就不再追加。
 * 重复发送的同一句话仍是独立的用户消息。
 */
export function appendRunStartedMessage(messages, run) {
  const text = String(run?.prompt || '').trim()
  if (!text) return messages
  const id = run?.clientMessageId || null
  // 宿主报告的开始时刻就是这条消息真正被送出去的那一刻。本页乐观插入时记的是「按下回车」
  // （或排队创建）的时刻，排队过的消息可能隔了几分钟，所以宿主给了就以后者为准。
  const startedAt = messageTimeMs(run?.startedAt)
  if (id && messages.some((message) => message.id === id))
    return withSentAt(messages, id, startedAt)
  // 末尾最后一条 user/assistant 消息就是这一轮的上文：它还是一条未被回答的用户消息
  // （文本相同）时，本轮的用户行已经在列表里了；如果是 assistant 回答，则是新一轮。
  const lastTurnMessage = [...messages]
    .reverse()
    .find(
      (message) =>
        message?.kind !== 'reasoning' && (message?.role === 'user' || message?.role === 'assistant')
    )
  if (lastTurnMessage?.role === 'user' && promptKey(lastTurnMessage.text) === promptKey(text)) {
    return withSentAt(messages, lastTurnMessage.id, startedAt)
  }
  return [
    ...messages,
    {
      id: id || uid('msg'),
      kind: 'message',
      role: 'user',
      text,
      done: true,
      ...timeField(startedAt, 'sentAt')
    }
  ]
}

// 把这一行的发送时刻校准成宿主给的值；值没变就原样返回（重放/resync 再来一次不会换引用，
// 整篇对话也不会因此重渲染）。
function withSentAt(messages, id, sentAt) {
  if (sentAt == null || id == null) return messages
  const target = messages.find((message) => message.id === id)
  if (!target || target.sentAt === sentAt) return messages
  return messages.map((message) => (message === target ? { ...message, sentAt } : message))
}

export function isPersistedRunComplete(meta, startedAt) {
  if (!meta?.turnState || meta.turnState === 'running' || !startedAt) return false
  const updatedAt = Date.parse(meta.updatedAt || '')
  return Number.isFinite(updatedAt) && updatedAt > startedAt
}

function persistedTranscript(messages) {
  if (!Array.isArray(messages)) return []
  const result = []
  for (const message of messages) {
    if (message.kind !== 'message' && message.kind !== 'notice') continue
    const role = message.role
    const text = message.text || ''
    const previous = result.at(-1)
    if (previous?.role === role && role === 'assistant') previous.text += text
    else result.push({ role, text })
  }
  return result
}

export function canReuseVisualTranscript(cached, persisted, cachedMeta, persistedMeta) {
  if (cachedMeta !== undefined || persistedMeta !== undefined) {
    const key = (meta) => [meta?.providerId || '', meta?.protocol || '', meta?.apiBase || '']
    if (JSON.stringify(key(cachedMeta)) !== JSON.stringify(key(persistedMeta))) return false
  }
  return (
    JSON.stringify(persistedTranscript(cached)) === JSON.stringify(persistedTranscript(persisted))
  )
}

// 同一轮的助手片段按出现顺序匹配。进度通知可能只存在于重放中，不参与时间配对。
function transcriptEntries(messages) {
  const entries = []
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message?.kind !== 'message') continue
    const previous = entries.at(-1)
    if (previous?.role === 'assistant' && message.role === 'assistant') previous.rows.push(message)
    else entries.push({ role: message.role, rows: [message] })
  }
  return entries
}

function sameMessageText(first, second) {
  const text = comparableText(first?.text)
  // 剥掉媒体占位符后什么都不剩（纯图片消息）时没有可比文本，不能拿它当「这一行对上了」的证据
  return text.length > 0 && text === comparableText(second?.text)
}

/** 一段回答里的助手行怎么配对：段数相同时按位置逐行比；段数不同才按文本游标找
 *  「视觉行正好覆盖整数个磁盘行」的位置。配不上的行不配——宁可留着本地观察到的时刻，
 *  也不能把一轮的完成时间摊给每个小片段。 */
function pairEntryRows(visualRows, diskRows) {
  if (visualRows.length === diskRows.length) {
    // 段数相同也可能边界对不上（一半被改过），逐行核对正文再配
    return visualRows
      .map((row, index) => [row, diskRows[index]])
      .filter(([row, diskRow]) => sameMessageText(row, diskRow))
  }
  const pairs = []
  let cursor = 0
  for (const row of visualRows) {
    const target = comparableText(row.text)
    if (!target) continue
    let covered = ''
    let taken = 0
    while (cursor + taken < diskRows.length && covered.length < target.length) {
      covered += comparableText(diskRows[cursor + taken].text)
      taken += 1
    }
    // 正好覆盖整数个磁盘行才算配上：这一整块正文结束于最后一个磁盘行
    if (taken > 0 && covered === target) {
      pairs.push([row, diskRows[cursor + taken - 1]])
      cursor += taken
    }
  }
  return pairs
}

/**
 * 把存档里的发送 / 完成时刻搬回正文能逐段配对的视觉行。
 *
 * 复用的视觉 transcript 带着最初实时的时刻：助手行的 `finishedAt` 是本地看到
 * `step_finish` 的那一刻，存档里是 provider 记的（startedAt + duration），差几十毫秒
 * 就会跨秒，重开一次会话时间还会变。所以按出现顺序把存档的值搬到对应的行上：
 * - 只搬时间字段，视觉行的 id / 工具 / 思考 / 图片一概不动，也不换成磁盘行；
 * - 同一段正文重复出现时按顺序对齐，不按文本全局查找；
 * - 只有能一行对一行（或一行正好覆盖整数个磁盘行）的才校准，磁盘没记录的行保持原样。
 */
export function mergeArchivedMessageTimes(visual, persisted) {
  if (visual === persisted) return visual
  const visualEntries = transcriptEntries(visual)
  const diskEntries = transcriptEntries(persisted)
  if (!visualEntries.length || visualEntries.length !== diskEntries.length) return visual
  const updates = new Map()
  for (let index = 0; index < visualEntries.length; index += 1) {
    const visualEntry = visualEntries[index]
    const diskEntry = diskEntries[index]
    const role = visualEntry.role
    if (role !== diskEntry.role || (role !== 'user' && role !== 'assistant')) continue
    const pairs =
      role === 'assistant'
        ? pairEntryRows(visualEntry.rows, diskEntry.rows)
        : visualEntry.rows.length === 1 &&
            diskEntry.rows.length === 1 &&
            sameMessageText(visualEntry.rows[0], diskEntry.rows[0])
          ? [[visualEntry.rows[0], diskEntry.rows[0]]]
          : []
    for (const [row, diskRow] of pairs) {
      if (role === 'assistant' && !row.done) continue
      const key = role === 'assistant' ? 'finishedAt' : 'sentAt'
      const fields = {}
      const at = messageTimeMs(diskRow[key])
      if (at != null && row[key] !== at) fields[key] = at
      // 一轮耗时同样以存档为准：实时那一份是本地 step_finish 现算的
      if (role === 'assistant') {
        const total = messageTimeMs(diskRow.turnDurationMs)
        if (total != null && row.turnDurationMs !== Math.floor(total)) {
          fields.turnDurationMs = Math.floor(total)
        }
      }
      if (!Object.keys(fields).length) continue
      updates.set(row, { ...(updates.get(row) || {}), ...fields })
    }
  }
  if (!updates.size) return visual
  return visual.map((message) =>
    updates.has(message) ? { ...message, ...updates.get(message) } : message
  )
}

// 重放会重建助手行。等最后一个事件处理完，再用存档校准脚注，并恢复插件通知。
export function restoreReplayedTranscript(messages, archived, events) {
  const ordered = restoreArchivedOrder(messages, archived)
  return clearReplayAnchors(
    restoreChatNotices(mergeArchivedMessageTimes(ordered, archived), archived, events)
  )
}

/**
 * 滚动位置按节点记。缓存实例切走时只是被加上 `hidden`（display:none），而 display:none 会把
 * 滚动容器的 `scrollTop` 清成 0，再显示回来也不会自己恢复；显示回来那一下 React 还可能重建
 * 这段 DOM。所以位置只能自己记、自己放回去。判定见 chat-scroll.js。
 */
const scrollCache = new Map()

/**
 * 重放时会往消息列表上「追加」的事件类型：重放它们必须从磁盘历史重建，否则会与本轮
 * 已渲染的内容重复。其余事件（用量、后台任务/subagent/等待 快照）是整体替换语义，
 * 可以安全地叠加在已有的 transcript 之上。
 */
const ACCUMULATING_EVENT_TYPES = new Set([
  'step_start',
  'steer_input',
  'reasoning',
  'text',
  'text_rollback',
  'reasoning_rollback',
  'reasoning_reset',
  'tool_use',
  'error',
  'notice',
  'step_finish',
  'session_history_replaced'
])

export function activateQueuedMessage(messages, queuedMessageId, sentAt) {
  if (!queuedMessageId) return messages
  const index = messages.findIndex((message) => message.id === queuedMessageId)
  if (index < 0) return messages
  const queuedMessage = messages[index]
  // 激活只改变状态，不改变它在 transcript 中的槽位。原来这里先删除再放到
  // 数组尾部，迟到的当前 turn assistant/tool 行就会被排到这条用户消息之前，
  // 直接制造「旧回答落在新用户消息后面」的视觉乱序。
  const next = { ...queuedMessage, queued: false, ...timeField(sentAt, 'sentAt') }
  if (next.queued === queuedMessage.queued && next.sentAt === queuedMessage.sentAt) return messages
  return messages.map((message, messageIndex) => (messageIndex === index ? next : message))
}

// 会话顶部「最后一条用户消息」栏：取最后一条已发送的用户消息。排队中的消息不算
// （它们在输入框上方的 queue dock 里单独展示），空文本消息也不参与。
export function lastUserPromptText(messages = []) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'user' || message.queued) continue
    const text = typeof message.text === 'string' ? message.text.trim() : ''
    if (text) return text
  }
  return ''
}

// 输入框内 Tab / Shift+Tab 的行为：
// - agent 运行中（queueReady）：Tab 与 Shift+Tab 都把当前输入排队发送（after_iteration，
//   在下一个工具调用迭代边界注入当前 turn；与忙时 Enter 同一条路径）；
// - 空闲时 Shift+Tab：打开角色选择器，与 CLI 的 Shift+Tab 角色循环对齐；
// - 空闲 Tab：这里不处理。浏览器默认的焦点遍历由 `tab-key-guard.js` 在 window 捕获
//   阶段统一吃掉，所以它不会把焦点跳到下一个控件，也不做别的事。
export function resolveComposerTabAction({ shiftKey, queueReady }) {
  if (queueReady) return 'queue'
  if (shiftKey) return 'cycle-role'
  return null
}

// 模型切换的协议校验：有历史会话时同协议放行、跨协议拒绝；新会话或
// 无法判定协议（协议信息缺失）时保守放行。返回 { allowed: true } 或
// { allowed: false, reason }。reason 文案与 CLI 的跨协议提示保持一致。
export function resolveModelSwitchProtocol({ modelId, hasHistory, protocolMap, currentProtocol }) {
  if (!hasHistory) return { allowed: true }
  const nextProtocol = protocolMap?.[modelId]?.protocol
  if (!nextProtocol || !currentProtocol || nextProtocol === currentProtocol) {
    return { allowed: true }
  }
  return {
    allowed: false,
    reason: `当前会话使用 ${currentProtocol} 协议，目标模型使用 ${nextProtocol} 协议；跨协议切换会丢失会话历史，请先新建会话或清空当前会话`
  }
}

export function switchChatDraft(drafts, previousNodeId, nextNodeId, currentInput) {
  if (previousNodeId === nextNodeId) return currentInput
  if (previousNodeId) drafts.set(previousNodeId, currentInput)
  return drafts.get(nextNodeId) || ''
}

// 输入框历史浏览：direction < 0 为 ArrowUp（往旧），> 0 为 ArrowDown（往新）。
// cursor 为 -1 表示处于 draft 模式（未发送输入），>= 0 时直接索引 history（最新在末尾）。
// draft 只在首次 ArrowUp 进入历史时保存一次，浏览过程中不允许覆盖；
// 回到 draft 模式（cursor 回到 -1）时恢复原始输入。返回 null 表示无变化。
export function navigateChatHistory(drafts, history, cursorRef, direction, currentInput, nodeId) {
  if (!history.length) return null
  let cursor = cursorRef.current
  if (direction < 0) {
    if (cursor < 0) drafts.set(nodeId, currentInput)
    cursor = cursor < 0 ? history.length - 1 : Math.max(0, cursor - 1)
  } else {
    if (cursor < 0) return null
    cursor = Math.min(history.length, cursor + 1)
  }
  const nextCursor = cursor === history.length ? -1 : cursor
  cursorRef.current = nextCursor
  return nextCursor < 0 ? drafts.get(nodeId) || '' : history[nextCursor]
}

export function ChatView({
  node,
  remoteSource = null,
  externalRunning = false,
  localRunAt,
  takeInitialPreview,
  onForegroundReady,
  leaseActive = false,
  onRefreshSessions,
  cwd,
  workspaceActions,
  visible,
  isMobile = false,
  findRequest = null,
  onFindRequestHandled,
  onSessionBound,
  onSessionDirectory,
  onOpenFile,
  onPreviewFile,
  onOpenDocument,
  onOpenReview,
  onOpenPage,
  onNewSession,
  onResumeSession,
  onOpenTerminal,
  onOpenSettings,
  onOpenPluginSettings,
  onSessionRenamed,
  onShareSession
}) {
  const chat = window.mica.chat
  const shareView = window.mica?.shareView === true
  const pageVisible = usePageVisible(visible)

  // 别的机器创建的会话：这里只显示归属并禁用输入，不提供切换（切换还没做）。
  // 名字取宿主投影的 machineName，拿不到就退回 uuid 前 8 位——只给一串 uuid
  // 用户判断不出是哪台电脑。
  const foreignSession = Boolean(remoteSource?.machineId)
  const foreignLabel =
    remoteSource?.machineName ||
    (remoteSource?.machineId ? `${remoteSource.machineId.slice(0, 8)}…` : '')
  // 只读的原因只有一处判定（含文案），占位提示、发送按钮与拖进来的文本都读它。
  // 本机启动的会话（含 subagent 派生的子会话）不再只读：运行中经由本机控制通道接入，
  // 空闲时由桌面宿主续跑，与输入框发起的会话一样可操作。
  const readonlyReason = composerReadonlyReason({
    foreignLabel: foreignSession ? foreignLabel : ''
  })
  const visibleRef = useLatest(visible)
  const mobileRef = useLatest(isMobile)
  const nodeId = node?.id || null
  const nodeIdRef = useLatest(nodeId)
  const cwdRef = useLatest(cwd)
  const onSessionBoundRef = useLatest(onSessionBound)
  const onSessionDirectoryRef = useLatest(onSessionDirectory)
  const onOpenFileRef = useLatest(onOpenFile)
  const onPreviewFileRef = useLatest(onPreviewFile)
  const onOpenReviewRef = useLatest(onOpenReview)
  const onOpenPageRef = useLatest(onOpenPage)
  const onOpenDocumentRef = useLatest(onOpenDocument)
  const onNewSessionRef = useLatest(onNewSession)
  const onResumeSessionRef = useLatest(onResumeSession)
  const onOpenTerminalRef = useLatest(onOpenTerminal)
  const onOpenSettingsRef = useLatest(onOpenSettings)
  const onSessionRenamedRef = useLatest(onSessionRenamed)
  const onShareSessionRef = useLatest(onShareSession)
  const sessionIdRef = useRef(node?.sessionId || null)
  const streamRef = useRef({ id: null, kind: null, turnId: null })
  const turnRef = useRef(null)
  const activePromptRef = useRef({ prompt: '', clientMessageId: null })
  const lastEventSequenceRef = useRef(0)
  const eventStreamStateRef = useRef({ current: null, retired: new Set() })
  const finishedRef = useRef(true)
  // 当前 turn 的开始时间戳（ref 形式，applyEvent 闭包里可读），
  // 用于 step_finish 时计算整轮耗时并在状态行展示（对齐 CLI completed <elapsed>）。
  const turnStartedAtRef = useRef(0)
  const restoringRef = useRef(false)
  const restoreGenerationRef = useRef(0)
  const historyPageRef = useRef(null)
  const [loadedHistoryPage, setLoadedHistoryPage] = useState(null)
  const [loadingEarlier, setLoadingEarlier] = useState(false)
  const [historyPageError, setHistoryPageError] = useState('')
  // 远程隧道短暂断开时不要把失败伪装成空会话，也不要让加载占位永久卡住。
  const [historyLoadError, setHistoryLoadError] = useState('')
  const olderReadRef = useRef(null)
  const historyMutationRef = useRef(0)
  const prependScrollRef = useRef(null)
  const updateHistoryPage = useCallback((page) => {
    const state = historyPageState(page)
    historyPageRef.current = state
    setLoadedHistoryPage(state)
  }, [])
  const pendingEventsRef = useRef([])
  const liveStateVersionRef = useRef({ ask: 0, queue: 0 })
  const chatResyncRef = useRef(null)
  const pendingExitRef = useRef(null)
  const loadedNodeRef = useRef(null)
  // 未发送的草稿与运行时同源（ui-state 的 `drafts` 键）：切走、刷新、换个窗口打开都在，
  // 别的窗口改了同一个会话的草稿这里也跟着变。ref 形态只是为了不改动读写它的那些调用点
  // （switchChatDraft / navigateChatHistory 按 Map 的形状用它）。
  const draftsRef = useRef(null)
  if (!draftsRef.current) {
    draftsRef.current = {
      get: (id) => uiStateKeys().drafts?.[id] ?? '',
      set: (id, text) => setUiStateEntries('drafts', { [id]: String(text ?? '') })
    }
  }
  // 本页最后为某个节点设置过/应用过的草稿文本，用来区分「别的窗口改了」与「自己的回声」。
  const draftReportRef = useRef({ nodeId: null, text: '' })
  // 上一次把「用户在敲字」告诉 host 的时间（`{ nodeId, at }`）。按节点记：切到另一条
  // 会话时不该被上一条会话的节流窗口吞掉。
  const inputActivityRef = useRef({ nodeId: null, at: 0 })
  const todoHiddenRef = useRef(new Map())
  const todoInterruptedRef = useRef(new Map())
  // 输入历史与 CLI 共享（~/.mica/storage.json 的 inputHistory），跨节点共用
  // 一份数组；挂载时从磁盘加载，发送时异步回写。
  const inputHistoryRef = useRef([])
  const queuedMessageIdsRef = useRef([])
  const recallingQueueRef = useRef(null)
  const historyCursorRef = useRef(-1)
  const stickToBottomRef = useRef(true)
  const shellPointerRef = useRef(null)
  // 上一节点「最后一次滚动到哪」；切走时用它写进 scrollCache（那时旧节点已被隐藏，
  // 从 DOM 读 scrollTop 只会得到 0）。
  const scrollStateRef = useRef({ top: 0, stick: true })
  // 本节点待恢复的偏移；等 historyLoaded 之后再落到 DOM 上，早落会被夹到当时还很矮的内容里。
  const pendingScrollRestoreRef = useRef(null)
  const previousVisibleRef = useRef(visible)

  // 被淘汰的实例重新挂载时，首帧就用同一份消息和活动画面。发送、停止和跟随
  // 始终以宿主确认的运行态为准，缓存不接管这些操作。
  const [historyLoaded, setHistoryLoaded] = useState(false)
  const handoff =
    !historyLoaded && !historyLoadError
      ? readCachedTranscript(nodeId, node?.sessionId ?? null)
      : null
  const [messages, setMessages] = useState(() => handoff?.messages ?? [])
  // 会话菜单动作可能在模型压缩期间改写整份历史；保住等待中的 notice，直到动作回包。
  const pendingMenuNoticesRef = useRef(new Set())
  // 动作已经回包、但这次历史重载还没把它带回来的本地 notice。重载与回包谁先到
  // 不确定：如果回包先到就把 id 丢掉，晚到的那次重载会把结果行整行冲掉——用户
  // 只看到「快速压缩完成…」闪一下。等重载里真的出现同文 notice 才放手。
  const retainedMenuNoticesRef = useRef(new Set())
  const [input, setInput] = useState('')
  const inputRef = useLatest(input)
  const imagePasteCountRef = useRef(0)
  const [imagePastePending, setImagePastePending] = useState(false)
  const [attachmentUploads, setAttachmentUploads] = useState({})
  const [running, setRunning] = useState(false)
  const runningRef = useLatest(running)
  // 这个会话正被**另一个进程**跑着（终端里的 TUI / mica exec / 另一个运行时实例持着它的
  // turn lease）。同一运行时里的其它页面不算——工作区只有一份，它们跑的是同一个 run，
  // 事件流本来就会广播到这里。外部轮次只读跟随，不借用本节点的队列或中止入口。
  const [remoteRunning, setRemoteRunning] = useState(false)
  const remoteRunningRef = useLatest(remoteRunning)
  // 会话列表给出的同一个事实（见 `session-state.js`）：本地模式是宿主按本机租约算的，
  // 云模式是服务端按租约给的 `running`。派生会话（子代理）跑在独立进程里，宿主这段
  // 判断在云模式下永远是 false，只有这条能把它照出来。
  const externalRunningRef = useLatest(Boolean(externalRunning))
  const refreshSessionsRef = useLatest(onRefreshSessions)
  const [externalFrame, setExternalFrame] = useState(null)
  const [followDisconnected, setFollowDisconnected] = useState(false)
  // 焦点回到输入框、且这一轮没在跑：告诉常驻 host「人回来了」。自动压缩据此在用户还没
  // 敲字时就把落盘的历史压小，下一轮请求不必为膨胀的上下文付费。运行中不发——那时宿主
  // 正持着 turn lease，压缩没有间隙。
  const handleComposerFocus = useCallback(() => {
    if (runningRef.current || remoteRunningRef.current) return
    void window.mica?.chat?.inputFocus?.(nodeId)?.catch?.(() => {})
  }, [nodeId])
  // run 级操作（中止、撤回排队、任务详情/终止）打给谁。工作区只有一份，同一个会话在所有
  // 页面里就是同一个 chat 节点、同一个 run，所以就是本节点的 id——不再需要「附着到别的
  // 页签那个 run」的概念。
  const runKey = nodeId
  const [queuedItems, setQueuedItems] = useState([])
  const queuedItemsRef = useLatest(queuedItems)
  // 插件（工具）抛出、还没人回答的选择题。宿主把它和队列行一样当作「这一轮卡在这里」
  // 的输入：卡片就画在输入框上方，点了直接把答案送回还在 await 的那个工具。
  const [pendingAsk, setPendingAsk] = useState(null)
  const [askSubmitting, setAskSubmitting] = useState(false)
  const [recallingQueueId, setRecallingQueueId] = useState(null)
  // 跨 turn 常驻的后台任务 / subagent 状态（来自 app-server 快照通知，
  // 与 CLI TaskStatusBar 一致地展示在输入框上方）。
  const [backgroundTasks, setBackgroundTasks] = useState([])
  const [subagentTasks, setSubagentTasks] = useState([])
  // 正在阻塞 turn 的 wait_for 等待（来自 app-server 快照通知）。
  const [waitTasks, setWaitTasks] = useState([])
  const [taskNow, setTaskNow] = useState(() => Date.now())
  // 点开的任务详情弹窗（单槽位）：{ kind: 'subagent' | 'background', task } | null
  const [taskDetail, setTaskDetail] = useState(null)
  // 点开的回合日志详情（单槽位）：存消息 id 而不是快照，行还在流式更新时弹窗跟着刷新。
  const [activityDetailId, setActivityDetailId] = useState(null)
  // 从回复脚注展开的思考原文（单槽位，存轮次键）：一次只铺开一轮，换一轮就收起上一轮。
  const [openThinkingKey, setOpenThinkingKey] = useState(null)
  // 输入框右侧齿轮点开的「会话设置」弹窗。存当前分类（能力 / 插件），
  // null 表示关闭；三块开关都落在会话快照，不落到应用设置。
  const [settingsSection, setSettingsSection] = useState(null)
  const [killingTaskId, setKillingTaskId] = useState(null)
  const [stopping, setStopping] = useState(false)
  const [phase, setPhase] = useState('idle')
  // 当前 turn 正在 host 内部重试：{ attempt, maxAttempts, delayMs, error }。
  // 只在 running 时影响状态行，收到响应（step_start/text/...）后清空。
  const [retryInfo, setRetryInfo] = useState(null)
  const [runStartedAt, setRunStartedAt] = useState(0)
  // 最近一次 turn 的结束结果：{ state: 'completed' | 'error', durationMs }。
  // 运行结束后状态行左侧展示它（对齐 CLI：completed 绿色带耗时、error 红色、aborted 不展示）。
  const [lastRun, setLastRun] = useState(null)
  // 正在跑的这一轮的耗时分解（输入框「耗时分析」入口）。事件流按「等模型 / 输出 /
  // 跑工具」首尾相接切分，step_start 时重置；历史上已结束的轮次读会话里的记录（宿主在
  // 轮末落盘），所以这里只留现场这一轮。ref 保存最新值供每个 delta 延长当前段，state
  // 只在段结构变化（新工具、新一轮、结束）时更新，流式期间不重渲染。
  const turnTimingRef = useRef(createTurnTimingState())
  const [turnTimingState, setTurnTimingState] = useState(createTurnTimingState)
  const [turnTimingOpen, setTurnTimingOpen] = useState(false)
  const [sessionDetailOpen, setSessionDetailOpen] = useState(false)
  const [turnTimingNow, setTurnTimingNow] = useState(() => Date.now())
  const turnTiming = useMemo(
    () => summarizeTurnTiming(turnTimingState, turnTimingNow),
    [turnTimingState, turnTimingNow]
  )
  // 运行中的这一轮还没落盘（宿主在轮末才写），所以由界面现场传给弹窗；已结束的轮次
  // 一律读会话里的记录，两边不会重复出现同一轮。
  const liveTimingRound = useMemo(
    () =>
      turnTiming?.running
        ? { id: String(turnTimingState.startedAt), state: turnTimingState, live: true }
        : null,
    [turnTiming?.running, turnTimingState]
  )
  // 运行中打开时才每秒走表：这一轮还在跑，总耗时与仍打开的那一段要跟着长。
  const turnTimingRunning = Boolean(turnTiming?.running)
  useEffect(() => {
    if (!pageVisible || !turnTimingOpen || !turnTimingRunning) return undefined
    setTurnTimingNow(Date.now())
    const timer = window.setInterval(() => setTurnTimingNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [pageVisible, turnTimingOpen, turnTimingRunning])
  // 有活跃后台任务 / subagent / wait_for 等待时每秒刷新耗时，空闲时停表。
  const hasLiveTasks =
    backgroundTasks.some((task) => task.status === 'starting' || task.status === 'running') ||
    subagentTasks.some((task) => task.status === 'running') ||
    waitTasks.length > 0
  useEffect(() => {
    if (!pageVisible || !hasLiveTasks) return undefined
    setTaskNow(Date.now())
    const timer = window.setInterval(() => setTaskNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [hasLiveTasks, pageVisible])

  const [archivePreview, setArchivePreview] = useState(null)
  const previewRows =
    !historyLoaded &&
    !messages.length &&
    archivePreview?.nodeId === nodeId &&
    archivePreview.sessionId === node?.sessionId
      ? archivePreview.rows
      : null
  const archivedSessionId = node?.sessionId
  useEffect(() => {
    if (
      !visible ||
      !archivedSessionId ||
      historyLoaded ||
      !takeInitialPreview ||
      window.mica.shareView ||
      readCachedTranscript(nodeId, archivedSessionId)
    )
      return undefined
    const controller = new AbortController()
    const show = (rows) => {
      if (rows?.length && !controller.signal.aborted) {
        setArchivePreview({ nodeId, sessionId: archivedSessionId, rows })
      }
    }
    const pending = takeInitialPreview(archivedSessionId)
    // 切换时先发正常恢复，80ms 内完成就不必另发预览请求。
    // 慢连接则只问宿主有没有现成的短预览，不再排一次云端读取。
    let timer
    if (pending) void pending.then(show)
    else if (mobileRef.current && chat.cachedPreview) {
      timer = setTimeout(() => {
        void chat.cachedPreview(archivedSessionId, controller.signal).then(show)
      }, 80)
    }
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [archivedSessionId, chat, historyLoaded, mobileRef, nodeId, takeInitialPreview, visible])
  useEffect(() => {
    if (!visible || !(historyLoaded || historyLoadError || previewRows || messages.length)) return
    onForegroundReady?.()
  }, [historyLoadError, historyLoaded, messages.length, onForegroundReady, previewRows, visible])
  const [meta, setMeta] = useState(() => handoff?.meta ?? null)
  const metaRef = useLatest(meta)
  const [todoHidden, setTodoHidden] = useState(() => handoff?.activity?.todoHidden ?? false)
  const [todoInterrupted, setTodoInterrupted] = useState(false)
  // 会话右键菜单里的插件项（清单 `desktop.sessionMenu`），来自缓存的插件列表。这里是
  // 主会话区那一处，两处都出的项与只标了 `chat` 的项都进。
  const sessionMenuPlugins = useSessionMenuPlugins('chat')
  const overridesRef = useRef(new Map()) // nodeId -> { model, variant, role }
  const forceRender = useReducer((version) => version + 1, 0)[1]
  // 生效的覆盖项：输入条能临时改角色/模型，`forceRender` 让读它的地方（补全、状态行、
  // 插件面板）跟着更新，所以这里每次渲染现算。
  const activeOverrides = overridesRef.current.get(nodeId) || {}
  const activeRole = activeOverrides.role || meta?.role || 'default'
  const metaRole = meta?.role || 'default'
  // 会话的角色一旦落盘（meta 里是非默认角色，已经随某一轮生效过）就固定下来，本会话内
  // 不能再改。但只在输入条里选了、还没跑过一轮的角色只是待生效覆盖（override）：它还没
  // 进过任何一轮的提示词，不算锁定，随时可以取消或改选（标签上的 × 就是干这个的）。
  const roleLocked = metaRole !== 'default'
  // 「+」菜单里也要能打开插件面板（配置类入口不一定要一个常驻胶囊按钮）。
  const pluginPanels = usePluginPanels(activeRole)
  const [picker, setPicker] = useState(null) // { kind, title, options, loading, error }
  // 输入框补全（`@` 文件 / `/` skill）：选中后只往输入框插入文本，不执行任何动作
  const [completion, setCompletion] = useState(null) // { kind: 'file' | 'skill', start, query }
  const [completionItems, setCompletionItems] = useState([])
  const [completionIndex, setCompletionIndex] = useState(0)
  const [completionFilter, setCompletionFilter] = useState(null)
  const [completionPluginOpen, setCompletionPluginOpen] = useState(false)
  const [completionLoading, setCompletionLoading] = useState(false)
  const [completionFailed, setCompletionFailed] = useState(false)
  // 当前候选列表属于哪一类触发字符（`@` 文件 / `/` skill），换类时先清空旧结果
  const completionKindRef = useRef(null)
  const [contextMenu, setContextMenu] = useState(null)
  // 选中对话文字后浮出的引用/复制条：{ text, role, x, y } | null
  const [selectionBar, setSelectionBar] = useState(null)
  const [selectionCopied, setSelectionCopied] = useState(false)
  const [imagePreview, setImagePreview] = useState(null)
  const [contextDetail, setContextDetail] = useState(false)
  const [commitRunning, setCommitRunning] = useState(false)
  // 双击用户消息进入的就地编辑（单槽位）：{ id, prompt, text } | null
  const [messageEdit, setMessageEdit] = useState(null)
  // 插件要开新会话时先给用户看的提示词（确认后才真的建会话、发消息）。
  const [pluginTask, setPluginTask] = useState(null)
  // 插件声明的表格弹窗（需求环境这类链接清单）：{ title, subtitle?, columns, rows, note? } | null
  const [pluginDialog, setPluginDialog] = useState(null)
  const commitTaskRef = useRef(null) // { id, noticeId, cwd, nodeId }
  // 输入框区域手动设定的最小高度（px）；null 表示跟随默认 30px
  const [composerMinHeight, setComposerMinHeight] = useState(null)
  const messagesRef = useRef(messages)
  const transcriptMessagesRef = useRef([])
  const modelProtocolsRef = useRef(null) // { map: { [modelId]: { protocol, efforts } }, currentProtocol }
  // 模型档位表：状态行要按它判断当前模型有没有推理强度。等选择面板打开才拉不够——首屏会
  // 显示上一次会话留下的档位，看起来像这一轮会带着它发出去。
  const [modelEfforts, setModelEfforts] = useState(null)
  // 模型目录的渲染层缓存（级联两列 + 刷新时刻）：浮层展开时先画它，不等一次往返。
  // 收起浮层时也**不清空**——Arco 收起动画还在渲染弹层内容，`options` 一空就会闪一下
  // 「没有可用模型」。
  const [modelCatalog, setModelCatalog] = useState({ options: [], at: 0 })
  const modelCatalogRef = useLatest(modelCatalog)
  const protocolBlockRef = useRef('')
  const compactBusyRef = useRef(false)
  const listRef = useRef(null)
  const transcriptRef = useRef(null)
  const composerDockRef = useRef(null)
  // 思考块的上限跟着对话区实际的可用高度走：底部的计划 / 后台任务变高、窗口变矮，
  // 它能用的高度就少一些。量不到（还没挂载、页签隐藏）时 `thinkingAutoMax` 退回
  // 默认上限，不按 0 处理。
  const [transcriptViewportHeight, setTranscriptViewportHeight] = useState(0)
  useLayoutEffect(() => {
    const element = listRef.current
    if (!visible || !element || typeof ResizeObserver === 'undefined') return undefined
    const update = () => {
      const height = element.clientHeight
      if (!height) return
      // 死区而不是照抄每一像素：整步长以内的变化（状态行出现/消失、停靠区多一行）
      // 不换上限，思考块不会在相邻两档之间来回跳。
      setTranscriptViewportHeight((current) => nextThinkingViewportHeight(current, height))
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(element)
    return () => observer.disconnect()
  }, [visible])
  // 补全浮层贴着自己那个工具栏按钮展开（与「项目」「Git 分支」同一个定位规则）；
  // `@` 文件补全没有自己的按钮了，退回输入框所在的 dock 定位。
  const bottomScrollRef = useRef(null)
  const [pluginSummaryHost, setPluginSummaryHost] = useState(null)
  const [sidebarPlans, setSidebarPlans] = useState([])
  // 输入框下方动作栏里的插件小标签（`view.tag`，如当前会话的 Thread 名）。
  const [composerTags, setComposerTags] = useState([])
  const composerRef = useRef(null)
  // 「扩展能力」按钮：补全浮层从它向上展开（与「项目」「Git 分支」同一套锚点规则）。
  const capabilitiesButtonRef = useRef(null)
  const attachInputRef = useRef(null)
  // 动作区合并成一个「+」：悬停展开、点击也能开（触屏没有 hover）。
  const [moreOpen, setMoreOpen] = useState(null)
  const moreRoot = useRef(null)
  const moreTrigger = useRef(null)
  const moreHoverTimer = useRef(null)
  // 「+」菜单里带二级菜单的面板（清单 `desktop.panel.submenu`）：条目来自视图的 `view.submenu`，
  // 每次展开现取——有哪些 Thread / 工作区是运行期的事实，静态清单写不出来。
  const [moreSubmenu, setMoreSubmenu] = useState(null)
  const mobileRolePicker = isMobile && picker?.kind === 'role'
  const moreVisible = Boolean(moreOpen || mobileRolePicker)
  const moreSubmenuRef = useRef(null)
  const moreSubmenuSeq = useRef(0)
  const moreSubmenuOpenTimer = useRef(null)
  const moreSubmenuCloseTimer = useRef(null)
  const closeMoreSubmenu = useCallback(() => {
    clearTimeout(moreSubmenuOpenTimer.current)
    clearTimeout(moreSubmenuCloseTimer.current)
    moreSubmenuSeq.current += 1
    setMoreSubmenu(null)
  }, [])
  const closeMore = () => {
    clearTimeout(moreHoverTimer.current)
    closeMoreSubmenu()
    setMoreOpen(null)
    if (mobileRolePicker) setPicker(null)
  }
  usePopoverDismiss({
    active: visible && moreVisible,
    name: 'composer-more',
    ref: moreRoot,
    ignoreRef: moreSubmenuRef,
    onDismiss: (event) => {
      closeMore()
      if (event?.key === 'Escape' && moreRoot.current?.contains(document.activeElement)) {
        moreTrigger.current?.focus({ preventScroll: true })
      }
    }
  })
  useEffect(() => {
    if (!visible) {
      setMoreOpen(null)
      closeMoreSubmenu()
    }
    return () => {
      clearTimeout(moreHoverTimer.current)
      clearTimeout(moreSubmenuOpenTimer.current)
      clearTimeout(moreSubmenuCloseTimer.current)
    }
  }, [visible, closeMoreSubmenu])

  // 二级菜单：缓存里已有这份视图（状态行 / 抽屉问过的那份）就直接画出来，只有冷缓存
  // 才占位显示「正在读取…」；缓存过期先画旧的再后台刷新。慢请求回来时若已经换了
  // 别的入口（seq 变了）就丢掉。
  const fetchMoreSubmenu = useCallback(
    async (panel, x, y) => {
      const seq = (moreSubmenuSeq.current += 1)
      const context = panelViewContext(nodeId, sessionIdRef.current || null, cwdRef.current || null, activeRole || null)
      const cached = readPanelSubmenu(context, panel.id)
      const show = (submenu) => {
        if (seq !== moreSubmenuSeq.current) return
        if (!submenu) {
          setMoreSubmenu({
            kind: 'panel',
            panelId: panel.id,
            x,
            y,
            loading: false,
            items: [],
            note: '暂时没有可选项',
            failed: true
          })
          return
        }
        setMoreSubmenu({
          kind: 'panel',
          panelId: panel.id,
          x,
          y,
          loading: false,
          items: Array.isArray(submenu.items) ? submenu.items : [],
          note: submenu.note || '',
          failed: false
        })
      }
      if (cached) {
        show(cached.submenu)
        if (!cached.stale) return
      } else {
        setMoreSubmenu({
          kind: 'panel',
          panelId: panel.id,
          x,
          y,
          loading: true,
          items: [],
          note: '',
          failed: false
        })
      }
      let result = null
      try {
        result = await window.mica.chat.pluginPanels.view(nodeId, {
          pluginId: panel.id,
          sessionId: sessionIdRef.current || null,
          cwd: cwdRef.current || null,
          role: activeRole || null
        })
      } catch {
        result = null
      }
      if (seq !== moreSubmenuSeq.current) return
      const view = result && result.ok !== false ? result.view || result : null
      // 刷新失败就保留已经画出来的那份缓存，不把菜单清成「暂时没有可选项」。
      if (!view) {
        if (!cached) show(null)
        return
      }
      writePanelView(context, panel.id, view)
      show(view.submenu)
    },
    [nodeId, activeRole]
  )
  const openMoreSubmenu = useCallback(
    (panel, anchor) => {
      const rect = anchor?.getBoundingClientRect?.()
      if (!rect) return
      void fetchMoreSubmenu(panel, Math.round(rect.right + 4), Math.round(rect.top))
    },
    [fetchMoreSubmenu]
  )
  const scheduleMoreSubmenu = (panel, anchor) => {
    clearTimeout(moreSubmenuOpenTimer.current)
    clearTimeout(moreSubmenuCloseTimer.current)
    moreSubmenuOpenTimer.current = setTimeout(() => openMoreSubmenu(panel, anchor), 120)
  }
  const scheduleCloseMoreSubmenu = () => {
    clearTimeout(moreSubmenuOpenTimer.current)
    clearTimeout(moreSubmenuCloseTimer.current)
    moreSubmenuCloseTimer.current = setTimeout(() => closeMoreSubmenu(), 200)
  }
  // 「+」菜单里的「切换角色」走同一套二级菜单（与 Thread 等插件面板一致的级联展开）：
  // 条目来自 `window.mica.chat.roles()`，当前角色打勾。角色列表在本地、很便宜，仍在
  // 内存里留一份：划开菜单先画上次那份，再后台刷新。
  const roleMenuCacheRef = useRef(null)
  const fetchRoleSubmenu = useCallback(
    async (x, y) => {
      const seq = (moreSubmenuSeq.current += 1)
      const cached = roleMenuCacheRef.current
      const show = (options) => {
        if (seq !== moreSubmenuSeq.current) return
        setMoreSubmenu({
          kind: 'role',
          panelId: null,
          x,
          y,
          loading: false,
          items: options.map((option) => ({
            action: 'role',
            key: option.value,
            label: option.label,
            hint: option.detail || '',
            selected: option.value === activeRole
          })),
          note: '',
          failed: false
        })
      }
      if (cached) show(cached)
      else {
        setMoreSubmenu({
          kind: 'role',
          panelId: null,
          x,
          y,
          loading: true,
          items: [],
          note: '',
          failed: false
        })
      }
      let result = null
      try {
        result = await window.mica.chat.roles()
      } catch {
        result = null
      }
      if (seq !== moreSubmenuSeq.current) return
      if (!result?.ok) {
        // 有缓存就继续用旧的；冷缓存才把失败摆出来。
        if (!cached) {
          setMoreSubmenu({
            kind: 'role',
            panelId: null,
            x,
            y,
            loading: false,
            items: [],
            note: result?.error || '加载失败',
            failed: true
          })
        }
        return
      }
      const options = rolePickerOptions(result.roles)
      roleMenuCacheRef.current = options
      show(options)
    },
    [activeRole]
  )

  // 主对话区的查找条（Cmd/Ctrl+F）。`findFocusSignal` 只为「已经开着时再按一次」服务：
  // 变化一次就重新聚焦并全选查询，和 VS Code 的 find widget 一样。
  const [findOpen, setFindOpen] = useState(false)
  const [findFocusSignal, setFindFocusSignal] = useState(0)
  // 侧栏搜索带过来的查询（含 nonce）：打开查找条时一起下发，nonce 变了才重新套用。
  const [findPreset, setFindPreset] = useState(null)
  const consumedFindNonceRef = useRef(0)
  const closeFind = useCallback(() => {
    setFindOpen(false)
    if (!isMobile) composerRef.current?.focus({ preventScroll: true })
  }, [isMobile])

  // 侧栏点开一条搜索结果：等这一轮的历史到位再开查找条，否则扫不到任何东西。请求由 App 按
  // nodeId 存着（新会话的实例下一拍才挂上来），所以按 nonce 记一次消费，别每次渲染都重开。
  useEffect(() => {
    if (!findRequest || !visible || !historyLoaded) return
    if (consumedFindNonceRef.current === findRequest.nonce) return
    consumedFindNonceRef.current = findRequest.nonce
    // 消费即清：请求留在 App 里的话，切走再切回来这个实例重新挂载会再弹一次查找条。
    onFindRequestHandled?.()
    const preset = findPresetForSearch(findRequest.tokens)
    if (!preset) return
    setFindPreset({ ...preset, nonce: findRequest.nonce })
    setFindOpen(true)
    setFindFocusSignal((value) => value + 1)
  }, [findRequest, historyLoaded, onFindRequestHandled, visible])

  // 切走时收起查找条：命中高亮是整页共用的（`CSS.highlights`），留着会在别的页签里
  // 覆盖或残留下不属于当前对话的高亮。
  useEffect(() => {
    if (!visible) setFindOpen(false)
  }, [visible])

  // Cmd/Ctrl+F 只在焦点落在这块对话区（或干脆没焦点）时接管：在终端、编辑器里按下时
  // 不属于「查找对话」，别把键抢走。
  useEffect(() => {
    if (!visible) return undefined
    const onKeyDown = (event) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return
      if (event.key.toLocaleLowerCase() !== 'f') return
      const active = document.activeElement
      if (active && active !== document.body && !active.closest?.('.chat-view')) return
      event.preventDefault()
      event.stopPropagation()
      setFindOpen(true)
      setFindFocusSignal((value) => value + 1)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [visible])

  const updateMessages = useCallback((update) => {
    const next = typeof update === 'function' ? update(messagesRef.current) : update
    messagesRef.current = next
    setMessages(next)
  }, [])

  // History is authoritative for persisted rows, but not for a menu action's
  // local progress/result row. Every history replacement path (restore, replay,
  // resync and external follow) must use the same merge; otherwise one path can
  // make a compression notice disappear while session_history_replaced works.
  const replaceHistoryMessages = useCallback(
    (next, persisted = next) => {
      updateMessages((previous) =>
        mergeMenuNotices(
          previous,
          next,
          pendingMenuNoticesRef.current,
          retainedMenuNoticesRef.current,
          persisted
        )
      )
    },
    [updateMessages]
  )

  const loadEarlierHistory = useCallback(
    async (all = false) => {
      const current = historyPageRef.current
      const sessionId = sessionIdRef.current
      if (!current?.nextBefore || !sessionId || restoringRef.current || olderReadRef.current) return
      const request = {
        page: current,
        sessionId,
        controller: new AbortController(),
        generation: restoreGenerationRef.current,
        mutation: historyMutationRef.current
      }
      olderReadRef.current = request
      setLoadingEarlier(true)
      setHistoryPageError('')
      try {
        const older = await chat.historyPage(
          sessionId,
          { before: current.nextBefore, all },
          {
            signal: request.controller.signal
          }
        )
        const status = historyPageRequestStatus(
          request,
          {
            page: historyPageRef.current,
            sessionId: sessionIdRef.current,
            generation: restoreGenerationRef.current,
            mutation: historyMutationRef.current,
            restoring: restoringRef.current,
            visible: visibleRef.current
          },
          older
        )
        if (status === 'stale') return
        if (status === 'resync') {
          setHistoryPageError('历史已更新，正在重新同步…')
          chatResyncRef.current?.request()
          return
        }
        const list = listRef.current
        if (list) {
          prependScrollRef.current = {
            nodeId: nodeIdRef.current,
            top: list.scrollTop,
            height: list.scrollHeight
          }
          stickToBottomRef.current = false
        }
        updateHistoryPage({
          ...older,
          end: current.end,
          total: Math.max(current.total, older.total)
        })
        // Only prepend: replies/tools received while this request was in flight
        // remain the live tail, with their existing identities and stream refs.
        updateMessages((previous) => [...historyPageMessages(older, sessionId), ...previous])
      } catch {
        if (
          restoreGenerationRef.current === request.generation &&
          historyPageRef.current === current
        ) {
          setHistoryPageError('更早的记录加载失败，请重试')
        }
      } finally {
        if (olderReadRef.current === request) {
          olderReadRef.current = null
          setLoadingEarlier(false)
        }
      }
    },
    [nodeIdRef, updateHistoryPage, updateMessages, visibleRef]
  )

  // Find scans the rendered transcript. Explicitly opening it loads the missing
  // prefix, so search still covers the entire conversation rather than one page.
  useEffect(() => {
    if (
      findOpen &&
      visible &&
      historyLoaded &&
      loadedHistoryPage?.nextBefore &&
      !loadingEarlier &&
      !historyPageError
    )
      void loadEarlierHistory(true)
  }, [
    findOpen,
    visible,
    historyLoaded,
    loadedHistoryPage,
    loadingEarlier,
    historyPageError,
    loadEarlierHistory
  ])

  useEffect(() => {
    sessionIdRef.current = node?.sessionId || null
  }, [node?.sessionId])

  const finishStream = useCallback(
    (finishedAt = Date.now(), recorded = true) => {
      const activeId = streamRef.current.id
      if (!activeId) return
      updateMessages((previous) =>
        updateStreamMessage(previous, activeId, (message) =>
          finishedStreamMessage(message, finishedAt, recorded)
        )
      )
      streamRef.current = { id: null, kind: null, turnId: streamRef.current.turnId }
    },
    [updateMessages]
  )

  const finishPendingTools = useCallback(
    (status, timestamp = Date.now()) => {
      updateMessages((previous) =>
        previous.map((message) => {
          if (message.kind !== 'tool' || !['pending', 'running'].includes(message.tool.status)) {
            return message
          }
          return {
            ...message,
            tool: {
              ...message.tool,
              status,
              updatedAt: timestamp,
              finishedAt: timestamp,
              output:
                message.tool.output ||
                (status === 'aborted'
                  ? '工具执行随当前 turn 一起停止。'
                  : '工具调用结束前未收到结果。')
            }
          }
        })
      )
    },
    [updateMessages]
  )

  const appendPart = useCallback(
    (kind, text, timestamp = Date.now(), attemptId = undefined, recorded = true) => {
      if (!text) return
      updateMessages((previous) => {
        const active = streamRef.current
        if (active.id && active.kind === kind && active.attemptId === attemptId) {
          return updateStreamMessage(previous, active.id, (message) => ({
            ...message,
            text: `${message.text}${text}`,
            updatedAt: timestamp
          }))
        }

        const finalized = active.id
          ? updateStreamMessage(previous, active.id, (message) =>
              finishedStreamMessage(message, timestamp, recorded)
            )
          : previous
        const id = uid(kind === 'reasoning' ? 'thought' : 'msg')
        streamRef.current = { id, kind, turnId: turnRef.current, attemptId }
        return insertTranscriptRow(
          finalized,
          {
            id,
            kind: kind === 'reasoning' ? 'reasoning' : 'message',
            role: 'assistant',
            text,
            attemptId,
            done: false,
            turnId: turnRef.current,
            startedAt: timestamp,
            updatedAt: timestamp
          },
          { turnId: turnRef.current }
        )
      })
    },
    [updateMessages]
  )

  const appendNotice = useCallback(
    (text, variant = 'info', status = '', fullText, command) => {
      if (!text) return null
      const id = uid('notice')
      updateMessages((previous) =>
        insertTranscriptRow(
          previous,
          {
            id,
            kind: 'notice',
            role: 'notice',
            text,
            variant,
            status,
            ...(command ? { command } : {}),
            ...(typeof fullText === 'string' ? { fullText } : {})
          },
          { turnId: turnRef.current }
        )
      )
      return id
    },
    [updateMessages]
  )

  /** 打开「切换角色」的二级菜单（锚点是菜单行本身，和插件面板同一套定位）。 */
  const openRoleSubmenu = useCallback(
    (anchor, { notifyBlocked = false } = {}) => {
      if (shareView || roleLocked) return
      if (running) {
        if (notifyBlocked) appendNotice('当前 turn 仍在运行，请完成或停止后再切换')
        return
      }
      const rect = anchor?.getBoundingClientRect?.()
      if (!rect) return
      void fetchRoleSubmenu(Math.round(rect.right + 4), Math.round(rect.top))
    },
    [appendNotice, fetchRoleSubmenu, roleLocked, running, shareView]
  )
  const scheduleRoleSubmenu = (anchor) => {
    clearTimeout(moreSubmenuOpenTimer.current)
    clearTimeout(moreSubmenuCloseTimer.current)
    moreSubmenuOpenTimer.current = setTimeout(() => openRoleSubmenu(anchor), 120)
  }

  const appendTurnFailureNotice = useCallback(
    (text) => {
      if (!text) return null
      const line = compactLine(String(text), 1000)
      const id = uid('notice')
      updateMessages((previous) => {
        if (turnFailureExplained(previous, line)) return previous
        return insertTranscriptRow(
          previous,
          { id, kind: 'notice', role: 'notice', text: line, variant: 'error', status: '' },
          { turnId: turnRef.current }
        )
      })
      return id
    },
    [updateMessages]
  )

  // 复用同一条 notice（按 command 认领上一次的位置）：重试每次都刷新同一条，
  // 而不是往会话里堆 5 条。
  const upsertNotice = useCallback(
    (text, variant = 'info', command = '', status = '', replace = false, noticeIndex, fullText) => {
      if (!text) return null
      updateMessages((previous) => {
        const next = upsertChatNotice(
          previous,
          {
            id: uid('notice'),
            kind: 'notice',
            role: 'notice',
            text,
            variant,
            command,
            status,
            noticeIndex,
            fullText: typeof fullText === 'string' ? fullText : undefined
          },
          { replace }
        )
        if (next.length === previous.length) return next
        return insertTranscriptRow(previous, next.at(-1), { turnId: turnRef.current })
      })
    },
    [updateMessages]
  )

  const openTaskDetail = useCallback((kind, task) => setTaskDetail({ kind, task }), [])
  // 稳定的关闭回调：任务详情是 memo 组件，内联箭头会让它每次 tick 都重渲染。
  const closeTaskDetail = useCallback(() => setTaskDetail(null), [])
  // 回合日志的点开动作也必须是引用稳定的：TurnLogItem 是 memo 的，闭包一变，
  // 已经跑完的行就会跟着 250ms 计时器重渲染。
  const openActivityDetail = useCallback((message) => setActivityDetailId(message?.id ?? null), [])
  const toggleThinking = useCallback(
    (key) => setOpenThinkingKey((current) => (current === key ? null : key)),
    []
  )

  // 路径菜单里的「在 Finder 中打开」：目录交给 Finder 打开、文件在文件管理器里定位。
  // 路径可能来自另一台机器（页面连的是远程运行时），失败必须提示而不是静默。
  const revealPathInFinder = useCallback(
    async (target) => {
      try {
        const result = await window.mica.files.openPath(target)
        if (result && result.ok === false) {
          appendNotice(`打开路径失败：${result.error || target}`, 'warn')
        }
        return result
      } catch (error) {
        appendNotice(
          `打开路径失败：${error instanceof Error ? error.message : String(error)}`,
          'warn'
        )
        return { ok: false }
      }
    },
    [appendNotice]
  )

  const killBackgroundTask = useCallback(
    async (task) => {
      if (
        !(await confirmAction(
          `确定要终止后台任务 ${task.id} 吗？\n\n${compactLine(task.command, 160)}`
        ))
      ) {
        return
      }
      setKillingTaskId(task.id)
      try {
        const res = await window.mica.chat.killBackgroundTask(runKey, task.id)
        if (!res?.ok || res.result?.ok === false) {
          appendNotice(res?.error || res?.result?.message || '终止后台任务失败', 'error')
        } else if (res.result?.stillRunning) {
          appendNotice(res.result.message || '后台任务仍在运行', 'warn')
        }
      } catch (error) {
        appendNotice(`终止后台任务失败：${error?.message || error}`, 'error')
      } finally {
        setKillingTaskId(null)
      }
    },
    [appendNotice, runKey]
  )

  const stopSubagent = useCallback(
    async (taskId) => {
      if (!(await confirmAction('确定要停止这个 subagent 任务吗？'))) return
      try {
        const res = await window.mica.chat.killSubagent(runKey, taskId)
        if (!res?.ok || res.result?.ok === false) {
          appendNotice(res?.error || res?.result?.message || '停止 subagent 失败', 'error')
        }
      } catch (error) {
        appendNotice(`停止 subagent 失败：${error?.message || error}`, 'error')
      }
    },
    [appendNotice, runKey]
  )

  const restartSubagent = useCallback(
    async (taskId) => {
      try {
        const res = await window.mica.chat.restartSubagent(runKey, taskId)
        if (!res?.ok || res.result?.ok === false) {
          appendNotice(res?.error || res?.result?.message || '创建替代任务失败', 'error')
          return
        }
        setTaskDetail(null)
      } catch (error) {
        appendNotice(`创建替代任务失败：${error?.message || error}`, 'error')
      }
    },
    [appendNotice, runKey]
  )

  // 由用户发起的补全、引用和插入也进入编辑器撤销栈。手机端等受控值写回后再定位。
  const applyComposerEdit = useCallback(
    (text, caret, focus = true) => {
      const editor = composerRef.current
      if (editor?.replaceDraft) {
        editor.replaceDraft(text, caret)
        if (focus) editor.focus()
        return
      }
      draftsRef.current.set(nodeId, text)
      setInput(text)
      if (!focus) return
      requestAnimationFrame(() => {
        if (!editor || editor !== composerRef.current) return
        if (caret != null) editor.setSelectionRange(caret, caret)
        editor.focus()
      })
    },
    [nodeId]
  )

  // 把文本插到光标处（粘贴图片与移动端「上传照片」共用）。以输入框当前的值为准，
  // 因为选照片/上传是异步的，回调执行时闭包里的 input 可能已经过期。
  // `at` 用来固定在某个位置插入（插件回填的整段文字要落在末尾，而不是用户此刻的光标处）；
  // `focus` 给异步回填用，别在手机上把输入法弹到刚识别出的那段话上面。
  const insertComposerText = useCallback(
    (text, at, focus = true) => {
      if (!text) return
      const element = composerRef.current
      const current = element?.value ?? inputRef.current ?? ''
      const start = at ?? element?.selectionStart ?? current.length
      const end = at ?? element?.selectionEnd ?? current.length
      const next = current.slice(0, start) + text + current.slice(end)
      applyComposerEdit(next, focus ? start + text.length : null, focus)
    },
    [applyComposerEdit, inputRef]
  )

  // 图片粘贴会先经过剪贴板路径解析或写入磁盘；这段时间保留一个稳定的占位项，
  // 让用户知道粘贴已经接住，而不是误以为输入框卡住。用计数器避免连续粘贴时
  // 前一个异步保存先结束，把后一个仍在处理的动画提前收掉。
  const beginImagePaste = useCallback(() => {
    imagePasteCountRef.current += 1
    setImagePastePending(true)
  }, [])
  const endImagePaste = useCallback(() => {
    imagePasteCountRef.current = Math.max(0, imagePasteCountRef.current - 1)
    if (imagePasteCountRef.current === 0) setImagePastePending(false)
  }, [])

  // Async plugin input appends to the latest draft, preserving typing and selections.
  const appendComposerText = useCallback(
    (text) => {
      if (!text || !visibleRef.current) return
      const current = composerRef.current?.value ?? inputRef.current ?? ''
      // 识别出的是一段话，和已有草稿之间只补一个换行，不吞掉用户正在写的内容。
      insertComposerText(
        (current && !/\s$/.test(current) ? '\n' : '') + text,
        current.length,
        false
      )
      historyCursorRef.current = -1
    },
    [inputRef, insertComposerText, visibleRef]
  )

  // 把一条消息引用进草稿（消息脚注的「引用」按钮）。和 insertComposerText
  // 同源：以输入框当前的值为准，插完把光标落在引用块后面的空行上；同一条消息
  // 重复点不重复插入（quoteIntoDraft 负责），只把光标送回已有的那个块。
  const quoteMessage = useCallback(
    ({ role, text, label }) => {
      const element = composerRef.current
      const current = element?.value ?? inputRef.current ?? ''
      const caret = element ? element.selectionStart : current.length
      const next = quoteIntoDraft(current, caret, { role, text, label })
      applyComposerEdit(next.text, next.caret)
    },
    [applyComposerEdit, inputRef]
  )

  // 引用条上的 ✕：只删那一个引用块，用户自己写的正文不动。
  const removeQuoteFromComposer = useCallback(
    (block) => {
      const element = composerRef.current
      const current = element?.value ?? inputRef.current ?? ''
      const next = removeQuoteBlock(current, block)
      if (next === current) return
      applyComposerEdit(next)
    },
    [applyComposerEdit, inputRef]
  )

  // 补全触发器：`/` 只在行首且还没输入空白时算，`@` 要求词首；输入变化时重算一次，
  // 只在 kind/start/query 真的变了才换对象，避免每次按键都重渲染候选列表。
  useEffect(() => {
    const element = composerRef.current
    const caret = element && element.value === input ? element.selectionStart : input.length
    const next = activeCompletion(input, caret)
    setCompletion((current) =>
      current &&
      next &&
      current.kind === next.kind &&
      current.start === next.start &&
      current.query === next.query
        ? current
        : next
    )
  }, [input])

  // 候选：skill 走 host 现扫（项目级 + 用户级）并在这里排序；文件走 host 的 files:mention，
  // 它和 CLI 的 `@` 共用 mica-file-mentions（同一个工作区扫描 + 同一套评分，扫描结果按
  // 工作区缓存），这里只做「有查询挡 100ms 击键、空查询立即出列表」的防抖。
  useEffect(() => {
    if (!completion) {
      setCompletionFilter(null)
      completionKindRef.current = null
      setCompletionItems((items) => (items.length === 0 ? items : []))
      setCompletionLoading(false)
      setCompletionFailed(false)
      return undefined
    }
    // 换了触发字符（`/` ↔ `@`）就先清空：文件候选要等防抖，期间不能继续挂着 skill 的行
    if (completionKindRef.current !== completion.kind) {
      completionKindRef.current = completion.kind
      setCompletionFilter(null)
      setCompletionItems((items) => (items.length === 0 ? items : []))
      setCompletionLoading(true)
      setCompletionFailed(false)
    }
    let cancelled = false
    const settle = (items) => {
      if (cancelled) return
      setCompletionItems(items)
      setCompletionLoading(false)
      setCompletionFailed(false)
    }
    const fail = () => {
      if (cancelled) return
      setCompletionItems([])
      setCompletionLoading(false)
      setCompletionFailed(true)
    }

    if (completion.kind === 'skill') {
      setCompletionLoading(true)
      // `/` 的候选有三个来源：本地 skills、配置文档里的 MCP server、插件清单声明的条目。
      // 任一失败仍然展示其余，全都拿不到才算失败。
      Promise.allSettled([
        window.mica.skills.list(cwd || null, activeRole),
        window.mica.mcp.listCandidates(),
        // 老运行时（或连到别的机器上那台版本更早的）没有这个通道：退回空列表，不要连累另外两个来源
        window.mica.completions?.list(activeRole) ?? Promise.resolve([])
      ]).then(([skills, mcpServers, completions]) => {
        if (cancelled) return
        if (
          skills.status === 'rejected' &&
          mcpServers.status === 'rejected' &&
          completions.status === 'rejected'
        ) {
          fail()
          return
        }
        settle(
          slashCompletionOptions(
            {
              skills: skills.status === 'fulfilled' ? skills.value : [],
              mcpServers: mcpServers.status === 'fulfilled' ? mcpServers.value : [],
              completions: completions.status === 'fulfilled' ? completions.value : []
            },
            completion.query,
            Infinity
          )
        )
      })
      return () => {
        cancelled = true
      }
    }

    if (!cwd) {
      setCompletionItems((items) => (items.length === 0 ? items : []))
      return undefined
    }
    const timer = window.setTimeout(
      () => {
        setCompletionLoading(true)
        window.mica.files
          .mention(cwd, completion.query)
          .then((result) => settle(fileCompletionOptions(result)))
          .catch(fail)
      },
      completion.query ? FILE_COMPLETION_DEBOUNCE_MS : 0
    )
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
    // 角色也参与：插件带的 skill 可以只属于某些角色，切角色后候选跟着变。
  }, [completion, cwd, activeRole])

  useEffect(() => {
    setCompletionIndex(0)
    setCompletionPluginOpen(false)
  }, [completion, completionFilter])

  const filteredCompletionItems =
    completion?.kind === 'skill'
      ? filterSlashCompletionOptions(completionItems, completionFilter)
      : completionItems
  // `/` 空查询时把插件带来的条目收成一枚「插件」项（选中才展开）：每个插件各占一行小标题
  // 太占地方。按名字搜到的结果不收——一按回车就该插进去。
  const visibleCompletionItems = completionPluginOpen
    ? filteredCompletionItems.filter(isPluginCompletion)
    : completion?.kind === 'skill' && !completion.query
      ? collapsePluginCompletions(filteredCompletionItems)
      : filteredCompletionItems

  // 浮层里的「返回上一级」（Esc / 头部返回）：在插件子列表里就退回完整列表，否则收起浮层。
  const dismissCompletion = useCallback(() => {
    if (completionPluginOpen) {
      setCompletionPluginOpen(false)
      setCompletionIndex(0)
      return
    }
    setCompletion(null)
  }, [completionPluginOpen])

  // 把光标前那段触发文本整体换成候选的插入文本（`@src/a.ts ` / `/ask `），只改输入框。
  const selectCompletion = useCallback(
    (item) => {
      if (!item) return
      // 收起来的「插件」项不是候选：只展开它带来的那些条目，不往输入框里插东西。
      if (Array.isArray(item.pluginItems)) {
        setCompletionPluginOpen(true)
        setCompletionIndex(0)
        return
      }
      const element = composerRef.current
      const current = element?.value ?? inputRef.current ?? ''
      const caret = element?.selectionStart ?? current.length
      const { text: next, caret: nextCaret } = applyCompletion(
        current,
        caret,
        completion?.start ?? caret,
        completionInsertText(item)
      )
      applyComposerEdit(next, nextCaret)
      setCompletion(null)
      setCompletionItems([])
      setCompletionIndex(0)
      setCompletionPluginOpen(false)
    },
    [applyComposerEdit, completion, inputRef]
  )

  /**
   * 「扩展能力」按钮：等同在输入框里打一个 `/` 唤起能力浮层。
   *
   * 与手打 `/` 走同一条补全链路（同一个候选来源、同一个插入规则），区别只是草稿末尾
   * 没有 `/` 时替用户补上（前面已有内容就隔一个空格）；已经有 `/` 时不重复加。
   * 浮层已经由这枚按钮打开时再点一次收起，和 Esc 一样只收浮层、不删已经打进去的字。
   */
  const startCapabilityCompletion = useCallback(() => {
    if (completion?.kind === 'skill' && completion.fromButton) {
      setCompletion(null)
      return
    }
    const draft = composerRef.current?.value ?? inputRef.current ?? ''
    const next =
      draft.endsWith('/') && activeCompletion(draft, draft.length)?.query === ''
        ? draft
        : `${draft}${draft && !/\s$/.test(draft) ? ' ' : ''}/`
    applyComposerEdit(next, next.length)
    setPicker(null)
    const trigger = activeCompletion(next, next.length)
    setCompletion(trigger ? { ...trigger, fromButton: true } : null)
  }, [applyComposerEdit, completion, inputRef])

  // 相册/拍照选到的图片与粘贴一样：先落到 mica 的 images 目录，再把 [Image](...) 引用
  // 插进输入框（引用格式由 CLI 解析，见 host/chat-images.js）。
  /**
   * 「添加附件」：图片仍落成 `[Image](...)` 引用（模型要按图片读），其它文件上传到
   * `$MICA_HOME/attachments/` 后插入**绝对路径**——页面没有 preload，从 `File` 上
   * 拿不到原始路径，副本路径是模型唯一能读到的入口。
   */
  const attachFiles = useCallback(
    async (files) => {
      const list = Array.from(files || [])
      if (!list.length) return
      const parts = []
      for (const file of list) {
        const isImage =
          /^image\/(png|jpeg|webp|gif)$/i.test(file.type || '') ||
          (!file.type && /\.(png|jpe?g|webp|gif)$/i.test(file.name || ''))
        const uploadId = uid('upload')
        const onProgress = (progress) =>
          setAttachmentUploads((previous) => ({
            ...previous,
            [uploadId]: { ...progress, name: file.name || '文件' }
          }))
        try {
          if (isImage) {
            const result = await window.mica.chat.savePastedImage({ file, onProgress })
            if (result?.ok && result.ref) parts.push(`[Image](${result.ref})`)
            else appendNotice(result?.error || `上传 ${file.name || '图片'} 失败`, 'error')
          } else {
            const result = await window.mica.chat.saveAttachment({ file, onProgress })
            if (result?.ok && result.path) parts.push(result.path)
            else appendNotice(result?.error || `上传 ${file.name || '文件'} 失败`, 'error')
          }
        } catch (error) {
          appendNotice(`上传 ${file.name || '文件'} 失败：${error?.message || error}`, 'error')
        } finally {
          setAttachmentUploads((previous) => {
            const next = { ...previous }
            delete next[uploadId]
            return next
          })
        }
      }
      if (parts.length) insertComposerText(parts.join(' '))
    },
    [appendNotice, insertComposerText]
  )

  const updateNotice = useCallback(
    (id, text, variant = 'info', status = '') => {
      if (!id || !text) return
      updateMessages((previous) => {
        // 插件（压缩）把结果写进了会话，历史重载已经带回一条同文的 notice：这条本地
        // 进度行就是它的临时版本，收尾时让位，别在对话里并排留下两条一样的提示。
        const recorded = previous.some(
          (message) => message.kind === 'notice' && message.id !== id && message.text === text
        )
        if (recorded) return previous.filter((message) => message.id !== id)
        return previous.map((message) =>
          message.id === id ? { ...message, text, variant, status } : message
        )
      })
    },
    [updateMessages]
  )

  // A turn can finish while the next turn is already being started (for example
  // when a wait_for is interrupted by a user message).  Do not let the same
  // session create a burst of identical meta reads; the context update event is
  // already the authoritative fast path and this read is only the durable
  // fallback.
  const metaReadRef = useRef(null)
  const refreshMeta = useCallback(
    (sessionId = sessionIdRef.current, { force = false } = {}) => {
      if (!sessionId) return
      const targetNodeId = nodeIdRef.current
      const previous = metaReadRef.current
      // A history rewrite (most notably quick compaction) invalidates the read
      // that may still be in flight from the preceding turn. Reusing that
      // promise leaves the context badge on the pre-compaction estimate until
      // another request happens to arrive. Forced reads are only used after a
      // known rewrite; mergeSavedContext still rejects an older revision if
      // the superseded request resolves later.
      if (!force && previous?.sessionId === sessionId) return previous.promise
      const promise = chat
        .meta(sessionId)
        .then((value) => {
          if (value && nodeIdRef.current === targetNodeId && sessionIdRef.current === sessionId) {
            setMeta((previous) => mergeSavedContext(previous, value))
          }
        })
        .catch(() => {})
        .finally(() => {
          if (metaReadRef.current?.promise === promise) metaReadRef.current = null
        })
      metaReadRef.current = { sessionId, promise }
      return promise
    },
    [nodeIdRef]
  )

  const refreshMetaSoon = useCallback(
    (sessionId = sessionIdRef.current, options = {}) => {
      if (!sessionId) return
      refreshMeta(sessionId, options)
      // One immediate read plus one settle read is enough: live context updates
      // arrive through mica/sessionContext/updated.  Four overlapping reads made
      // a slow cloud meta endpoint look like a UI freeze and accounted for a
      // large part of the chat:meta tail in invoke logs.
      for (const delay of [1000]) {
        window.setTimeout(() => refreshMeta(sessionId, options), delay)
      }
    },
    [refreshMeta]
  )

  /** 队列状态只有一个落地口：live 推送和补读都走这里，消息行与单槽记录不会分叉。 */
  const applyQueueState = useCallback(
    (items) => {
      const next = Array.isArray(items) ? items : []
      setQueuedItems(next)
      const queuedIds = new Set(next.map((item) => item?.id))
      // 排队 id 列表只保留 host 现在真正持有的条目：消息投递（dequeue）之后
      // 残留的 id 会误判「已有一条排队消息」，把下一次 Enter 挡在本地。
      queuedMessageIdsRef.current = queuedMessageIdsRef.current.filter((queuedId) =>
        queuedIds.has(queuedId)
      )
      updateMessages((previous) => {
        let changed = false
        const messages = previous.map((message) => {
          const isQueued = queuedIds.has(message.id)
          if (message.queued === isQueued) return message
          changed = true
          return { ...message, queued: isQueued }
        })
        return changed ? messages : previous
      })
    },
    [updateMessages]
  )
  /** 只摘掉 host 已经确认不在队列里的条目；不碰刚发出去、还没收到回包的乐观行。 */
  const dropQueuedItems = useCallback(
    (ids) => {
      if (!ids || ids.size === 0) return
      setQueuedItems((items) => items.filter((item) => !ids.has(item.id)))
      queuedMessageIdsRef.current = queuedMessageIdsRef.current.filter((id) => !ids.has(id))
      updateMessages((previous) => {
        let changed = false
        const messages = previous.map((message) => {
          if (message.queued !== true || !ids.has(message.id)) return message
          changed = true
          return { ...message, queued: false }
        })
        return changed ? messages : previous
      })
    },
    [updateMessages]
  )
  const queueReadRef = useRef(false)
  /**
   * 队列快照是单发推送：multi-window 里 sender 被后一个页面换掉、或页面重连时
   * 丢掉一帧，dock 就会一直停在「排队中」。每次模型请求后（usage 事件）补读一次
   * host 的队列；只有当前确实有 host 确认过的排队项时才读，失败保持现状。
   */
  const reconcileQueue = useCallback(async () => {
    // 隐藏的缓存页不参与：它会顺手把 host 的 sender 换到自己身上，正在看的页面
    // 反而收不到后续事件。只让可见页补读。
    if (!visibleRef.current || queueReadRef.current) return
    // 对账集合不只看 host 队列快照（queuedItems），也看消息行上的 queued 标记：
    // 恢复/重挂后可能只剩缓存 transcript 里带 queued 的乐观行，快照已是空的。
    const before = queuedStateIds(queuedItemsRef.current, messagesRef.current)
    if (before.length === 0) return
    const id = nodeIdRef.current
    const sessionId = sessionIdRef.current || null
    if (!id) return
    queueReadRef.current = true
    try {
      const state = await chat.isRunning(id, sessionId)
      if (nodeIdRef.current !== id || !state || typeof state !== 'object') return
      // 只处理「补读出发前就挂着、现在还在、而 host 明确说已经不在队列里」的那几条：
      // 补读可能比一次新的发送更早出发，不能拿它去清掉还没被 host 确认的新乐观行。
      const tracked = new Set(queuedStateIds(queuedItemsRef.current, messagesRef.current))
      const stale = staleQueueStateIds(
        before.filter((itemId) => tracked.has(itemId)),
        state.queuedItems
      )
      if (stale.size === 0) return
      queueTrace('chat.queue-reconcile', { id, stale: stale.size })
      dropQueuedItems(stale)
    } catch {
      // 读不到就保持现状，等下一次 usage 或页面恢复。
    } finally {
      queueReadRef.current = false
    }
  }, [dropQueuedItems])

  const applyEvent = useCallback(
    (event) => {
      if (!event) return
      if (event.type === 'notice' || event.type === 'session_history_replaced')
        historyMutationRef.current += 1
      // 事件自带的时刻才作数；缺了就用「现在」只为内部排序与耗时，绝不拿它冒充某条消息的
      // 发送 / 完成时间——重放一条没有时间戳的旧事件时，脚注该是空的而不是「刚刚」。
      const eventTime = messageTimeMs(event.timestamp)
      const timestamp = eventTime ?? Date.now()
      // 耗时分解跟着同一份事件流走：段结构变化（新一轮、新工具、本轮结束）才触发
      // 重渲染，流式 delta 只延长当前段——否则每个 token 都要重算一次弹窗。
      const previousTiming = turnTimingRef.current
      const nextTiming = applyTurnTimingEvent(previousTiming, event)
      if (nextTiming !== previousTiming) {
        turnTimingRef.current = nextTiming
        if (
          nextTiming.segments.length !== previousTiming.segments.length ||
          nextTiming.openIndex !== previousTiming.openIndex ||
          nextTiming.endedAt !== previousTiming.endedAt
        ) {
          setTurnTimingState(nextTiming)
        }
      }
      switch (event.type) {
        case 'step_start': {
          remoteRunningRef.current = false
          setRemoteRunning(false)
          setExternalFrame(null)
          // A replayed start belongs to the original prompt, never to an
          // arbitrary follow-up still waiting at the next iteration boundary.
          const queuedMessageId = activePromptRef.current.clientMessageId
          if (queuedMessageId && queuedMessageIdsRef.current.includes(queuedMessageId)) {
            queuedMessageIdsRef.current = queuedMessageIdsRef.current.filter((id) => id !== queuedMessageId)
            updateMessages((previous) =>
              activateQueuedMessage(previous, queuedMessageId, timestamp)
            )
          }
          if (event.sessionID && !sessionIdRef.current) {
            sessionIdRef.current = event.sessionID
            onSessionBoundRef.current?.(nodeIdRef.current, event.sessionID)
          }
          turnRef.current = event.turnId || `${event.sessionID || nodeIdRef.current}:${timestamp}`
          const nextTurnId = turnRef.current
          updateMessages((previous) =>
            bindTranscriptTurn(
              previous.map((message) =>
                message.kind === 'reasoning' && message.resumableThinking && !message.turnId
                  ? { ...message, turnId: nextTurnId }
                  : message
              ),
              {
                turnId: nextTurnId,
                prompt: activePromptRef.current.prompt,
                clientMessageId: activePromptRef.current.clientMessageId
              }
            )
          )
          streamRef.current = { id: null, kind: null, turnId: turnRef.current }
          finishedRef.current = false
          turnStartedAtRef.current = timestamp
          setLastRun(null)
          setRunning(true)
          setStopping(false)
          setPhase('connecting')
          setRetryInfo(null)
          setRunStartedAt((current) => current || timestamp)
          break
        }
        case 'steer_input': {
          finishStream(timestamp, eventTime != null)
          queuedMessageIdsRef.current = queuedMessageIdsRef.current.filter((id) => id !== event.clientMessageId)
          updateMessages((previous) => deliverTranscriptInput(previous, event, turnRef.current))
          break
        }
        case 'reasoning':
          setPhase('thinking')
          setRetryInfo(null)
          appendPart(
            'reasoning',
            event.part?.text || '',
            timestamp,
            event.attemptId,
            eventTime != null
          )
          break
        case 'text':
          setPhase('streaming')
          setRetryInfo(null)
          appendPart('text', event.part?.text || '', timestamp, event.attemptId, eventTime != null)
          break
        case 'text_rollback':
        case 'reasoning_rollback': {
          updateMessages((previous) => {
            const rollback =
              event.type === 'text_rollback' ? rollbackAttemptText : rollbackAttemptReasoning
            const next = rollback(previous, turnRef.current, event.attemptId, event.length)
            if (
              streamRef.current.id &&
              !next.some((message) => message.id === streamRef.current.id)
            ) {
              streamRef.current = { id: null, kind: null, turnId: streamRef.current.turnId }
            }
            return next
          })
          break
        }
        case 'reasoning_reset':
          updateMessages((previous) =>
            previous.filter((message) => message.kind !== 'reasoning' || !message.resumableThinking)
          )
          break
        case 'tool_use': {
          finishStream(timestamp, eventTime != null)
          const part = event.part
          if (!part?.tool) break
          const callID = part.callID || uid('tool-call')
          const tool = {
            tool: part.tool,
            callID,
            status: part.state?.status || 'completed',
            input: part.state?.input ?? {},
            output: part.state?.output ?? part.state?.error ?? '',
            displayText: part.displayText || null,
            startedAt: timestamp,
            updatedAt: timestamp,
            ...((part.state?.status || 'completed') === 'pending' ? {} : { finishedAt: timestamp })
          }
          updateMessages((previous) => {
            const existing = findTurnToolIndex(previous, turnRef.current, callID)
            if (existing < 0) {
              return insertTranscriptRow(
                previous,
                { id: uid('tool'), kind: 'tool', role: 'tool', tool, turnId: turnRef.current },
                { turnId: turnRef.current }
              )
            }
            return previous.map((message, index) => {
              if (index !== existing) return message
              return {
                ...message,
                tool: {
                  ...message.tool,
                  ...tool,
                  startedAt: message.tool.startedAt || timestamp,
                  updatedAt: timestamp
                }
              }
            })
          })
          setPhase('working')
          setRetryInfo(null)
          break
        }
        case 'error':
          finishStream(timestamp, eventTime != null)
          appendNotice(event.error?.data?.message || event.error?.name || '运行出错', 'error')
          setPhase('error')
          break
        case 'retrying': {
          // host 内部重试：状态行显示第几次，会话里留一条可复用的提示
          // （command 固定，重试期间反复替换同一行）。
          const retry = {
            attempt: Number(event.attempt) || 0,
            maxAttempts: Number(event.maxAttempts) || 0,
            delayMs: Number(event.delayMs) || 0,
            error: String(event.error || ''),
            startedAt: Date.now()
          }
          setRetryInfo(retry)
          setPhase('retrying')
          upsertNotice(retryNoticeText(retry), 'error', '/retry')
          break
        }
        case 'finalizing':
          // 模型输出已结束、宿主在收尾（终态 checkpoint / 释放租约 / turn:after）：
          // 仍在 running，只把状态词换成「保存结果」，别再显示「正在回复」。
          if (runningRef.current) setPhase('saving')
          break
        case 'notice':
          // 插件进度与非致命提示都不改变正文流或 turn 状态。
          if (event.text) {
            if (event.command || Number.isInteger(event.noticeIndex)) {
              upsertNotice(
                event.text,
                event.variant || 'info',
                event.command,
                event.status || '',
                event.replace,
                event.noticeIndex,
                event.fullText
              )
            } else
              appendNotice(event.text, event.variant || 'info', event.status || '', event.fullText)
          }
          break
        case 'usage':
          // 实时用量（每次模型请求后到达）：只刷新状态栏数字，不改变 turn 状态。
          if (event.tokens)
            setMeta((previous) =>
              mergeRequestContext(previous, metaUsageFromStepTokens(event.tokens), event)
            )
          // 一次模型请求意味着上一个迭代边界已经结算：如果 dock 还挂着 host 的
          // 排队项，顺手向 host 对一次账，补上丢失的 dequeue 推送。
          void reconcileQueue()
          break
        case 'step_finish': {
          finishStream(timestamp, eventTime != null)
          finishPendingTools(event.part?.reason === 'aborted' ? 'aborted' : 'error', timestamp)
          const finishedTurnId = turnRef.current
          updateMessages((previous) =>
            previous.map((message) =>
              message.kind === 'reasoning' && message.turnId === finishedTurnId
                ? { ...message, resumableThinking: event.part?.reason !== 'completed' }
                : message
            )
          )
          // 计划不在这里收口：turn 正常结束不代表残留项做完了。清单保持模型写下的
          // 状态，中断或失败时只在展示中将进行中投影为暂停。
          // failed turn 的真实原因在 turn/completed 通知的 error 字段里透传，
          // 否则模型 400 / provider 配置错误等失败只会把 phase 置为 error，
          // 用户看到“运行了又马上停止”却没有任何提示。
          if (event.part?.reason === 'error' && event.part?.error) {
            appendTurnFailureNotice(event.part.error)
          }
          const usage = event.part?.tokens
          if (usage) {
            const turnId = turnRef.current
            updateMessages((previous) => {
              const index = previous.findLastIndex(
                (message) =>
                  message.kind === 'message' &&
                  message.role === 'assistant' &&
                  (!turnId || message.turnId === turnId)
              )
              if (index < 0) return previous
              return previous.map((message, messageIndex) =>
                messageIndex === index
                  ? {
                      ...message,
                      usage: {
                        total: usage.total,
                        input: usage.input,
                        output: usage.output,
                        cacheRead: usage.cache?.read
                      }
                    }
                  : message
              )
            })
          }
          finishedRef.current = true
          const interrupted = event.part?.reason !== 'completed'
          todoInterruptedRef.current.set(nodeIdRef.current, interrupted)
          setTodoInterrupted(interrupted)
          setRunning(false)
          setStopping(false)
          setRetryInfo(null)
          setPhase(event.part?.reason === 'error' ? 'error' : 'idle')
          // 运行结束后状态行左侧展示结果（对齐 CLI WorkingStatus 的 completed/error）。
          const turnStartedAt = turnStartedAtRef.current
          const durationMs = turnStartedAt ? Math.max(0, timestamp - turnStartedAt) : 0
          const reason = event.part?.reason
          if (reason === 'completed') {
            // 耗时的落脚点是本轮最后一条正文行的脚注（常显「已完成 · 8.4s」）：只有真的
            // 有正文、且确实是这一轮的行才标得上去，标上了状态行就不再重复。
            const completedTurnId = turnRef.current
            let inTranscript = false
            updateMessages((previous) => {
              const next = markTurnDuration(previous, { turnId: completedTurnId, durationMs })
              inTranscript = next !== previous
              return next
            })
            setLastRun({ state: 'completed', durationMs, inTranscript })
          } else if (reason === 'error') setLastRun({ state: 'error', durationMs })
          else if (reason === 'aborted') setLastRun({ state: 'aborted', durationMs })
          else setLastRun(null)
          if (event.sessionID) refreshMetaSoon(event.sessionID)
          break
        }
        case 'background_tasks':
          // Host 快照：整体替换后台任务列表（跨 turn 常驻展示）。
          setBackgroundTasks(Array.isArray(event.tasks) ? event.tasks : [])
          break
        case 'subagent_tasks':
          // Host 快照：整体替换运行中的 subagent 列表（结束的不进 dock）。
          setSubagentTasks(Array.isArray(event.tasks) ? event.tasks : [])
          break
        case 'wait_tasks':
          // Host 快照：整体替换 wait_for 正在等待的条件（阻塞 turn 期间常驻）。
          setWaitTasks(Array.isArray(event.tasks) ? event.tasks : [])
          break
        case 'session_history_replaced': {
          // host 侧替换了持久化历史（编辑重跑、压缩；主进程已重新
          // 读取会话快照）：立即用新历史替换消息列表，而不是保留旧记录直到
          // 会话重开。流式行随替换一并丢弃（turn 已完成，紧随其后的
          // step_finish 只做收尾）。
          finishStream(timestamp, eventTime != null)
          updateHistoryPage(event.historyPage)
          const rows = historyPageMessages(event.historyPage, event.sessionID || nodeIdRef.current)
          updateMessages((previous) => {
            // 排队中的乐观行和菜单动作的进度通知在 `messages` 里还要留着：
            // 输入框上方的 dock 靠这些行补出「确认通知还没回来」的待发送项
            // （queuedDisplayItems 的 pending）；进度通知等动作回包后原位更新。
            // 插件自己把结果写进会话的（压缩）已经在 `rows` 里了，本地那条同文的进度行让位。
            // 动作已经回包、重载晚到的（retained）同样要留到这份记录真的带上它。
            return mergeMenuNotices(
              previous,
              rows,
              pendingMenuNoticesRef.current,
              retainedMenuNoticesRef.current,
              rows
            )
          })
          // 历史被改写通常也改了上下文占用（压缩写 displayUsage），徽标要跟着走。
          // 正常路径直接使用同一份替换历史时读出的 meta；旧宿主/旧协议可能只推
          // historyPage，这时强制补一读，不能复用改写前仍在途的 meta 请求。
          if (event.meta) setMeta((previous) => mergeSavedContext(previous, event.meta))
          else if (event.sessionID) refreshMetaSoon(event.sessionID, { force: true })
          setHistoryLoaded(true)
          break
        }
      }
    },
    [
      appendNotice,
      appendPart,
      finishPendingTools,
      finishStream,
      setHistoryLoaded,
      nodeIdRef,
      onSessionBoundRef,
      reconcileQueue,
      refreshMetaSoon,
      updateHistoryPage,
      updateMessages,
      setBackgroundTasks,
      setSubagentTasks,
      upsertNotice
    ]
  )
  const applyEventRef = useLatest(applyEvent)

  const processExit = useCallback(
    (payload) => {
      finishStream()
      finishPendingTools(payload?.aborted ? 'aborted' : 'error')
      const finished = finishedRef.current
      if (!finished && payload?.error) {
        const message = compactLine(payload.error, 1000)
        appendNotice(message || 'mica 进程异常退出', 'error')
      }
      if (!finished && payload?.exitCode && !payload?.error) {
        appendNotice(`mica 进程已退出（code ${payload.exitCode}）`, 'error')
      }
      if (!finished) {
        todoInterruptedRef.current.set(nodeIdRef.current, true)
        setTodoInterrupted(true)
        if (payload?.aborted || payload?.error || payload?.exitCode) {
          setLastRun({ state: payload.aborted ? 'aborted' : 'error', durationMs: 0 })
        }
        if (metaRef.current?.protocol) {
          const exitNodeId = nodeIdRef.current
          const exitTurnId = turnRef.current
          void window.mica.chat
            .historyPage(sessionIdRef.current || exitNodeId)
            .then((page) => {
              if (
                nodeIdRef.current !== exitNodeId ||
                turnRef.current !== exitTurnId ||
                !finishedRef.current
              )
                return
              const persisted = historyPageMessages(page, exitNodeId)
              updateMessages((previous) =>
                thinkingAfterUnexpectedExit(previous, persisted, exitTurnId)
              )
            })
            .catch(() => {})
        }
      }
      finishedRef.current = true
      setRunning(false)
      setStopping(false)
      // 别处那一轮结束（或被中止）：只读状态立刻解除，不必再等 3s 复查。
      setRemoteRunning(false)
      // step_finish 已到达时保留其 phase（error 保持 error 以展示 turn log），
      // 否则（进程异常退出）回落到 idle。
      setPhase((current) => (finished ? current : 'idle'))
      if (payload?.sessionId) {
        refreshMetaSoon(payload.sessionId)
      }
    },
    [
      appendNotice,
      finishPendingTools,
      finishStream,
      metaRef,
      nodeIdRef,
      refreshMetaSoon,
      updateMessages
    ]
  )
  const processExitRef = useLatest(processExit)

  useEffect(() => {
    if (!nodeId) return undefined
    // 事件流是广播给所有页面的，帧里带的是持有 run 的那个节点的 id：工作区只有一份，
    // 所以「本会话的 run」在所有页面里都是同一个 node id，认领它就是认领本节点。
    const currentRunKey = () => nodeIdRef.current
    const offEvent = chat.onEvent(({ id, streamId, sequence, event }) => {
      // A maintenance action such as idle compaction can run in a temporary
      // host whose id differs from this tab's resident host.  Persisted session
      // projections are owned by sessionId, not by that transport id; otherwise
      // the host's history/meta replacement notification is silently dropped.
      if (id !== currentRunKey() && !ownsSessionProjectionUpdate(event, sessionIdRef.current))
        return
      const eventSequence = Number(sequence) || 0
      const currentRun = id === currentRunKey()
      if (currentRun) {
        // Host generations are authoritative for sequence resets. Older
        // clients had to infer a restart from `step_start`; keep that fallback
        // for old hosts but prefer the explicit stream id whenever present.
        const streamState = eventStreamStateRef.current
        if (streamId && streamState.retired.has(streamId)) return
        if (streamId && streamState.current !== streamId) {
          if (streamState.current) streamState.retired.add(streamState.current)
          streamState.current = streamId
          lastEventSequenceRef.current = 0
        }
        // The sequence is monotonic for one host. A freshly spawned host starts
        // at 1 again; treat that boundary as a new stream for legacy hosts.
        if (!streamId && eventSequence === 1 && event?.type === 'step_start' && lastEventSequenceRef.current > 1) {
          lastEventSequenceRef.current = 0
        }
        if (eventSequence && eventSequence <= lastEventSequenceRef.current) return
        if (eventSequence) lastEventSequenceRef.current = eventSequence
      }
      if (event?.type === 'session_context_updated') {
        if (sessionIdRef.current && event.sessionID !== sessionIdRef.current) return
        setMeta((previous) => mergeSavedContext(previous, event.meta))
        return
      }
      // 被删除的 notice 可能不在当前窗口内；从磁盘重新取得槽位，不能用旧序号猜。
      // 队列在首次 await 之前即打开 restoring，随后到达的事件由现有缓冲接管。
      if (noticeNeedsHistoryResync(historyPageRef.current, event)) {
        historyMutationRef.current += 1
        chatResyncRef.current?.request()
      }
      if (restoringRef.current) pendingEventsRef.current.push({ sequence, event })
      else applyEventRef.current(event)
    })
    // 插件（工具）抛出的选择题：像事件流一样按节点认领，`ask: null` 表示这道题已经结束
    // （别人答了 / 超时 / 这一轮被中止），卡片要跟着消失而不是停在最后那个选项上。
    const offAsk = chat.onAsk((payload) => {
      if (payload.id !== currentRunKey()) return
      liveStateVersionRef.current.ask += 1
      setPendingAsk(payload.ask || null)
      setAskSubmitting(false)
    })
    const offExit = chat.onExit((payload) => {
      if (payload.id !== currentRunKey()) return
      // An idle resident host can exit while we're watching a different writer. Its
      // exit cannot release that writer's lease; recheck instead of enabling Send.
      if (remoteRunningRef.current) {
        chatResyncRef.current?.request()
        return
      }
      liveStateVersionRef.current.ask += 1
      // 这一轮结束了（跑完 / 中止 / 宿主退出），那道题已经没有人等：宿主崩掉时它来不及
      // 推 `ask: null`，卡片若留着，用户点下去只会拿到一句「没有人在等回答」。
      setPendingAsk(null)
      setAskSubmitting(false)
      if (restoringRef.current) pendingExitRef.current = payload
      else processExitRef.current(payload)
    })
    const offQueueState = chat.onQueueState((payload) => {
      if (payload.id !== currentRunKey()) return
      liveStateVersionRef.current.queue += 1
      // 同步消息的排队标记：host 的 after_iteration 排队（mica/queue/queued
      // 扩展通知）也会把对应乐观消息标记为排队，dequeue 后恢复，与本地
      // after_turn 排队展示一致。补读走同一个入口（见 reconcileQueue）。
      applyQueueState(payload.queuedItems)
      queueTrace('chat.queue-state', {
        id: payload.id,
        count: Array.isArray(payload.queuedItems) ? payload.queuedItems.length : 0
      })
    })
    const offQueueError = chat.onQueueError((payload) => {
      if (payload.id !== nodeIdRef.current) return
      // turn/start 或 turn/steer 被 host 拒绝：这条消息从未进入队列，撤回
      // 乐观气泡（否则它会永远显示为"已排队"），输入框空闲时把原文放回去，
      // 语义对齐 CLI 撤回排队消息。
      const rejectedId = payload.clientMessageId
      if (rejectedId) {
        queuedMessageIdsRef.current = queuedMessageIdsRef.current.filter((id) => id !== rejectedId)
        updateMessages((previous) => previous.filter((message) => message.id !== rejectedId))
        setQueuedItems((items) => items.filter((item) => item.id !== rejectedId))
      }
      if (payload.text && !(inputRef.current || '').trim()) {
        draftsRef.current.set(nodeIdRef.current, payload.text)
        setInput(payload.text)
      }
      // silent：host 已经用同一条 turn.error 通知报过错的场合（host 启动即退出），
      // 这里只撤回气泡，不再叠一条一样的 /error。
      if (!payload.silent) appendNotice(payload.error || '消息发送失败', 'error')
    })
    const offRunStarted = chat.onRunStarted((payload) => {
      if (payload.id !== currentRunKey()) return
      // 恢复过程中先丢弃：restore() 自己会按运行态快照的 prompt 补这一行，
      // 而且它要等磁盘历史读完才能确定位置（不同轮次可能发送相同的文本，末尾那条用户行
      // 未必是本轮的）。
      if (restoringRef.current) {
        chatResyncRef.current?.request()
        return
      }
      activePromptRef.current = {
        prompt: String(payload.prompt || '').trim(),
        clientMessageId: payload.clientMessageId || null
      }
      updateMessages((previous) => appendRunStartedMessage(previous, payload))
    })
    return () => {
      offEvent?.()
      offAsk?.()
      offExit?.()
      offQueueState?.()
      offQueueError?.()
      offRunStarted?.()
    }
  }, [
    appendNotice,
    applyQueueState,
    applyEventRef,
    nodeId,
    nodeIdRef,
    processExitRef,
    remoteRunningRef,
    updateMessages
  ])

  // 输入框内容变了就写进共享草稿表（本地立刻生效，别的窗口稍后收到广播）。发送、清空、
  // 撤回排队消息这些路径都经由 setInput，所以在这里统一同步，不必逐个调用点去改。
  //
  // 必须在下面那个切换 effect 已经为**本节点**定过稿之后才写：effect 按声明顺序执行，
  // 挂载（或切到新节点）那一帧 input 还是空的/上一个会话的，此时按 nodeId 写下去会把
  // 这个节点已存的草稿抹成空串（第二个窗口一打开就把第一个窗口没发出去的文本清掉）。
  useEffect(() => {
    if (!nodeId || draftReportRef.current.nodeId !== nodeId) return
    const text = input || ''
    const reported = draftReportRef.current
    if (reported.nodeId === nodeId && reported.text === text) return
    draftReportRef.current = { nodeId, text }
    draftsRef.current.set(nodeId, text)
  }, [input, nodeId])

  // 开始敲字就给常驻 host 一个「这个人回来了」的信号（节流 2s，空输入不算）：
  // 会话空闲够久时自动压缩会趁这个间隙先把历史压小，下一轮请求不必再为膨胀的上下文付费。
  // 没有常驻进程时 host 直接吞掉，不 spawn；失败也不影响输入。
  useEffect(() => {
    if (!nodeId || !input || !input.trim() || remoteRunningRef.current) return
    const now = Date.now()
    const last = inputActivityRef.current
    if (last.nodeId === nodeId && now - last.at < INPUT_ACTIVITY_INTERVAL_MS) return
    inputActivityRef.current = { nodeId, at: now }
    void window.mica?.chat?.inputActivity?.(nodeId)?.catch?.(() => {})
  }, [input, nodeId, remoteRunningRef])

  // 别的窗口改了本会话的草稿：跟它走（单一实例下两边是同一个界面）。自己的回声由 ui-state
  // 的广播入口统一认领（见 applyRemote），不会走到这里。
  //
  // 只订阅**本节点**那一条草稿，而不是整张表：整表每次按键都会换新对象，按表订阅会让同时
  // 挂着的每个 ChatView 跟着重渲染各自整段消息列表。getSnapshot 返回字符串，
  // 值没变时 React 直接跳过重渲染。
  const remoteDraft = useSyncExternalStore(
    subscribeUiState,
    () => {
      const drafts = uiStateKeys().drafts
      const text = drafts && typeof drafts === 'object' ? drafts[nodeId] : undefined
      return typeof text === 'string' ? text : ''
    },
    () => ''
  )
  useEffect(() => {
    if (!nodeId) return
    if (remoteDraft === (inputRef.current || '')) return
    // 正在翻输入历史时输入框里的内容不是草稿，别覆盖它。
    if (historyCursorRef.current >= 0) return
    draftReportRef.current = { nodeId, text: remoteDraft }
    setInput(remoteDraft)
  }, [nodeId, remoteDraft])

  useEffect(() => {
    if (!nodeId) return undefined
    const previousNodeId = loadedNodeRef.current
    if (previousNodeId && previousNodeId !== nodeId) {
      // 旧节点此刻已经隐藏，scrollTop 读出来是 0，只能用滚动时记下的那份
      writeScrollEntry(scrollCache, previousNodeId, scrollStateRef.current)
    }
    const nextInput = switchChatDraft(draftsRef.current, previousNodeId, nodeId, inputRef.current)
    draftReportRef.current = { nodeId, text: nextInput || '' }
    loadedNodeRef.current = nodeId
    let cachedEntry = readRestoreTranscript(
      nodeId,
      previousNodeId,
      messagesRef.current,
      metaRef.current,
      historyPageRef.current,
      sessionIdRef.current
    )
    let cachedTranscript = cachedEntry?.messages ?? null
    updateHistoryPage(cachedEntry?.historyPage ?? null)
    setHistoryPageError('')
    setHistoryLoadError('')
    setLoadingEarlier(false)
    olderReadRef.current = null
    prependScrollRef.current = null
    const generation = ++restoreGenerationRef.current
    lastEventSequenceRef.current = 0
    eventStreamStateRef.current = { current: null, retired: new Set() }
    const controller = new AbortController()
    const request = { signal: controller.signal }
    restoringRef.current = false
    pendingEventsRef.current = []
    pendingExitRef.current = null
    const scrollRestore = resolveScrollRestore(readScrollEntry(scrollCache, nodeId))
    stickToBottomRef.current = scrollRestore.stick
    scrollStateRef.current = { top: scrollRestore.top, stick: scrollRestore.stick }
    pendingScrollRestoreRef.current = scrollRestore.stick
      ? null
      : { nodeId, top: scrollRestore.top }
    updateMessages(cachedTranscript || [])
    setInput(nextInput)
    setTodoHidden(todoHiddenRef.current.get(nodeId) ?? cachedEntry?.activity?.todoHidden ?? false)
    setTodoInterrupted(todoInterruptedRef.current.get(nodeId) === true)
    setPicker(null)
    queuedMessageIdsRef.current = []
    pendingMenuNoticesRef.current.clear()
    retainedMenuNoticesRef.current.clear()
    recallingQueueRef.current = null
    setRunning(false)
    setRemoteRunning(false)
    setExternalFrame(null)
    setFollowDisconnected(false)
    setQueuedItems([])
    setRecallingQueueId(null)
    setBackgroundTasks([])
    setSubagentTasks([])
    setWaitTasks([])
    setStopping(false)
    setPhase('idle')
    setRunStartedAt(0)
    setLastRun(null)
    setMeta(cachedEntry?.meta ?? null)
    setHistoryLoaded(false)
    streamRef.current = { id: null, kind: null, turnId: null }
    turnRef.current = null
    finishedRef.current = true
    historyCursorRef.current = -1
    let restoreQueueVersion = liveStateVersionRef.current.queue
    const restoreFinalSession = async (finalSessionId) => {
      if (!sessionIdRef.current) {
        sessionIdRef.current = finalSessionId
        onSessionBoundRef.current?.(nodeId, finalSessionId)
      }
      const [finalPage, finalMeta] = await Promise.all([
        chat.historyPage(
          finalSessionId,
          { id: nodeId, from: historyPageRef.current?.startCursor },
          request
        ),
        window.mica.chat.meta(finalSessionId, undefined, request).catch(() => null)
      ])
      if (generation !== restoreGenerationRef.current || nodeIdRef.current !== nodeId) return false
      updateHistoryPage(finalPage)
      const finalMessages = historyPageMessages(finalPage, finalSessionId)
      const liveTranscript = messagesRef.current
      const visualTranscript = canReuseVisualTranscript(liveTranscript, finalMessages)
        ? liveTranscript
        : cachedTranscript &&
            canReuseVisualTranscript(cachedTranscript, finalMessages, cachedEntry?.meta, finalMeta)
          ? cachedTranscript
          : finalMessages
      const transcript = ['aborted', 'error'].includes(finalMeta?.turnState)
        ? reconcileInterruptedThinking(visualTranscript, finalMessages, turnRef.current, true)
        : visualTranscript
      replaceHistoryMessages(
        restoreReplayedTranscript(
          transcript,
          finalMessages,
          pendingEventsRef.current.map((record) => record.event || record)
        ),
        finalMessages
      )
      if (finalMeta) setMeta((previous) => mergeSavedContext(previous, finalMeta))
      if (finalMeta) {
        const interrupted = restoredTodoInterrupted(finalMeta, {
          running: false,
          remoteRunning: false
        })
        todoInterruptedRef.current.set(nodeId, interrupted)
        setTodoInterrupted(interrupted)
      }
      setHistoryLoaded(true)
      setRunning(false)
      if (restoreQueueVersion === liveStateVersionRef.current.queue) setQueuedItems([])
      setStopping(false)
      setPhase('idle')
      finishedRef.current = true
      if (pendingEventsRef.current.length || pendingExitRef.current)
        chatResyncRef.current?.request()
      pendingEventsRef.current = []
      restoringRef.current = false
      if (pendingExitRef.current) {
        processExitRef.current(pendingExitRef.current)
        pendingExitRef.current = null
      }
      return true
    }

    const isCurrentRestore = () =>
      generation === restoreGenerationRef.current && nodeIdRef.current === nodeId
    const restore = async (resync = false) => {
      const sessionId = sessionIdRef.current
      const liveStateVersion = { ...liveStateVersionRef.current }
      restoreQueueVersion = liveStateVersion.queue
      const result = await readChatRestore(
        window.mica,
        {
          id: nodeId,
          sessionId,
          from: historyPageRef.current?.startCursor,
          // 后续补读用现有游标保留已加载范围，旋转屏幕无需重跑恢复。
          ...(mobileRef.current && !historyPageRef.current?.startCursor ? { limit: 16 } : {}),
          ...(remoteRunningRef.current && !externalRunningRef.current ? { following: true } : {})
        },
        { ...request, isCurrent: isCurrentRestore, getSessionId: () => sessionIdRef.current }
      )
      if (!result || !isCurrentRestore()) return
      const { page, meta: sessionMeta, state } = result
      const restored = historyPageMessages(page, sessionId || nodeId)
      const stateSessionId = state.sessionId || sessionIdRef.current
      activePromptRef.current = {
        prompt: String(state?.prompt || '').trim(),
        clientMessageId: null
      }
      // 已保存部分回复时还要核对轮次是否刚结束。在这次等待之前提交存档会让
      // 页面先画一遍没有实时活动的历史，再把思考和计划插回来。
      let persistedRunComplete = false
      if (state.running && stateSessionId && hasPersistedTurn(restored, state.prompt)) {
        const latestMeta = await chat.meta(stateSessionId, undefined, request).catch(() => null)
        if (!isCurrentRestore()) return
        persistedRunComplete = isPersistedRunComplete(latestMeta, state.startedAt)
      }
      setHistoryLoadError('')
      if (sessionId && sessionMeta?.cwd && !cwdRef.current) {
        onSessionDirectoryRef.current?.(nodeId, sessionId, sessionMeta.cwd)
      }
      updateHistoryPage(page)
      setHistoryPageError('')
      replaceHistoryMessages(restored, restored)
      setMeta((previous) => mergeSavedContext(previous, sessionMeta))
      setHistoryLoaded(true)

      if (resync) {
        streamRef.current = { id: null, kind: null, turnId: null }
        turnRef.current = null
        finishedRef.current = true
        setRunning(false)
        setStopping(false)
        setPhase('idle')
      }
      // 云端租约由会话目录提供，同机写者的实时进度另走只读跟随。
      remoteRunningRef.current =
        Boolean(state?.remoteRunning) || (Boolean(externalRunningRef.current) && !state?.running)
      setRemoteRunning(remoteRunningRef.current)
      setExternalFrame(null)
      setFollowDisconnected(false)
      const interrupted = !remoteRunningRef.current && restoredTodoInterrupted(sessionMeta, state)
      todoInterruptedRef.current.set(nodeId, interrupted)
      setTodoInterrupted(interrupted)
      if (liveStateVersion.queue === liveStateVersionRef.current.queue) {
        setQueuedItems(Array.isArray(state?.queuedItems) ? state.queuedItems : [])
      }
      // 中途附着上来的页面同样要看到那道还没答的选择题（它不进事件缓冲）。
      if (liveStateVersion.ask === liveStateVersionRef.current.ask)
        setPendingAsk(state?.ask || null)
      if (remoteRunningRef.current && !pendingEventsRef.current.length && !pendingExitRef.current) {
        // The local replay and task controls belong to a previous writer. Keep the
        // archived rows (including its current checkpoint) as the observer's base —
        // cloud sessions carry the running turn's active thinking as one such row.
        setBackgroundTasks([])
        setSubagentTasks([])
        setWaitTasks([])
        restoringRef.current = false
        return
      }
      // host 的任务快照（后台 shell 任务 / 运行中 subagent）刻意不进事件缓冲，而是随
      // 运行态单独回传：重放前先补上，中途附着上来的窗口才不会漏掉这一轮已经推过
      // 的那次快照（dock 一直空着）。
      const replayEventsOf = (events, pending) => {
        lastEventSequenceRef.current = Math.max(
          lastEventSequenceRef.current,
          maxEventSequence([...(Array.isArray(events) ? events : []), ...(Array.isArray(pending) ? pending : [])])
        )
        return [
          ...(Array.isArray(state?.snapshots) ? state.snapshots : []),
          ...mergeReplayEvents(events, pending)
        ]
      }
      if (persistedRunComplete) {
        const replay = replayEventsOf(state.events, pendingEventsRef.current)
        replaceHistoryMessages(historyBeforeRunReplay(restored, state.prompt, replay), restored)
        for (const event of replay) applyEventRef.current(event)
        pendingEventsRef.current = []
        setRunning(false)
        await restoreFinalSession(stateSessionId)
        return
      }
      const pendingFinished = pendingEventsRef.current.some(
        (record) => (record?.event || record)?.type === 'step_finish'
      )
      const pendingSessionId = pendingEventsRef.current.find(
        (record) => (record?.event || record)?.sessionID
      )?.event?.sessionID
      if (state?.finished && Array.isArray(state.events) && state.events.length > 0) {
        const replay = replayEventsOf(state.events, pendingEventsRef.current)
        const replayFinished = replay.some((event) => event?.type === 'step_finish')
        replaceHistoryMessages(historyBeforeRunReplay(restored, state.prompt, replay), restored)
        for (const event of replay) applyEventRef.current(event)
        if (!replayFinished) {
          finishPendingTools(state.exit?.aborted ? 'aborted' : 'error')
          setRunning(false)
        }
        pendingEventsRef.current = []
        const finalSessionId = state.sessionId || sessionIdRef.current || pendingSessionId
        if (finalSessionId) await restoreFinalSession(finalSessionId)
        else {
          restoringRef.current = false
          setRunning(false)
          finishedRef.current = true
          // An unbound draft can finish without a final session read to drain this exit.
          if (pendingExitRef.current) {
            processExitRef.current(pendingExitRef.current)
            pendingExitRef.current = null
          }
        }
        if (!replayFinished && state.exit?.error) {
          appendNotice(compactLine(state.exit.error, 1000), 'error')
        }
        return
      }
      if (
        !state?.running &&
        pendingFinished &&
        (state?.sessionId || sessionIdRef.current || pendingSessionId)
      ) {
        const finalSessionId = state?.sessionId || sessionIdRef.current || pendingSessionId
        for (const event of replayEventsOf(state?.events, pendingEventsRef.current)) {
          applyEventRef.current(event)
        }
        pendingEventsRef.current = []
        await restoreFinalSession(finalSessionId)
        return
      }
      const replayEvents = replayEventsOf(state?.events, pendingEventsRef.current)
      const replayHasStart = replayEvents.some((event) => event?.type === 'step_start')
      let usingCachedTranscript = false
      // 磁盘上的中间 checkpoint（每个工具迭代边界保存）与完成保存已经把本轮
      // 已生成的回答写进 conversationMessages，host 的事件缓冲又会重建同一段
      // 内容：重放前必须先裁掉本轮已持久化的 assistant 输出，否则切换节点
      // 回来会看到同一条消息渲染两遍。
      const trimActiveTurn = (messages) =>
        replayEvents.length > 0 ? historyBeforeRunReplay(messages, state?.prompt, replayEvents) : messages

      if (state?.running) {
        if (state.sessionId && !sessionIdRef.current) {
          sessionIdRef.current = state.sessionId
          onSessionBoundRef.current?.(nodeId, state.sessionId)
        }
        // 事件缓冲里只有「整体替换」语义的快照事件时，重放不会与本轮已渲染的内容
        // 冲突，可以直接接在上次留下的 transcript 上——它含磁盘历史没有的思考与
        // TODO，比从 conversationMessages 重建完整。有累积型事件（文本/工具）时
        // 必须从磁盘重建，否则那段内容会被追加第二遍。
        const needsRebuild = replayEvents.some((event) => ACCUMULATING_EVENT_TYPES.has(event?.type))
        const reusable =
          !needsRebuild &&
          !restored.some((message) => message.activeCheckpoint) &&
          canReuseVisualTranscript(cachedTranscript, restored, cachedEntry?.meta, sessionMeta)
        usingCachedTranscript = reusable
        replaceHistoryMessages(
          thinkingBeforeReplay(
            reusable ? cachedTranscript : trimActiveTurn(restored),
            replayEvents,
            true
          ),
          restored
        )
        // 裁剪后本轮用户消息仍在列表里；只有匹配不到边界（例如带图片的输入
        // 文本与会话展示文本不一致）时才补一条，避免重复渲染同一条用户消息。
        if (state.prompt) {
          const key = promptKey(state.prompt)
          const hasPrompt = messagesRef.current.some(
            (message) => message.role === 'user' && promptKey(message.text) === key
          )
          if (!hasPrompt) {
            updateMessages((previous) => [
              ...previous,
              {
                id: uid('msg'),
                kind: 'message',
                role: 'user',
                text: state.prompt,
                done: true,
                // 运行态里的 startedAt 就是这一轮开始跑的时刻；没给就什么都不写，
                // 不用「现在」冒充历史里的发送时间。
                ...timeField(state.startedAt, 'sentAt')
              }
            ])
          }
        }
        setRunStartedAt(state.startedAt || Date.now())
        setRunning(true)
        finishedRef.current = false
      } else if (
        cachedTranscript &&
        !restored.some((message) => message.activeCheckpoint) &&
        canReuseVisualTranscript(cachedTranscript, restored, cachedEntry?.meta, sessionMeta)
      ) {
        usingCachedTranscript = true
        replaceHistoryMessages(
          thinkingBeforeReplay(trimActiveTurn(cachedTranscript), replayEvents, false),
          restored
        )
      } else {
        replaceHistoryMessages(
          thinkingBeforeReplay(trimActiveTurn(restored), replayEvents, false),
          restored
        )
      }

      for (const event of replayEvents) {
        applyEventRef.current(event)
      }
      if (!usingCachedTranscript) {
        updateMessages((previous) =>
          reconcileActiveThinking(previous, restored, {
            running: Boolean(state?.running),
            hasStart: replayHasStart
          })
        )
      }
      replaceHistoryMessages(
        restoreReplayedTranscript(messagesRef.current, restored, replayEvents),
        restored
      )
      // 重建出来的 messages（尤其复用缓存 transcript 时）可能还带着「排队中」的乐观行：
      // 队列快照以 host 为准，恢复完成后再和 live 推送走同一个落地口清一次标记。
      if (liveStateVersion.queue === liveStateVersionRef.current.queue) {
        applyQueueState(Array.isArray(state?.queuedItems) ? state.queuedItems : [])
        queueTrace('chat.queue-restore', {
          count: Array.isArray(state?.queuedItems) ? state.queuedItems.length : 0
        })
      }
      pendingEventsRef.current = []
      restoringRef.current = false
      if (pendingExitRef.current) {
        processExitRef.current(pendingExitRef.current)
        pendingExitRef.current = null
      }
    }
    let initialRestore = true
    const queue = createChatResyncQueue(
      async () => {
        const resync = !initialRestore
        initialRestore = false
        restoringRef.current = true
        if (resync) {
          cachedEntry = {
            messages: messagesRef.current,
            meta: metaRef.current,
            historyPage: historyPageRef.current
          }
          cachedTranscript = cachedEntry.messages
          pendingEventsRef.current = []
          pendingExitRef.current = null
        }
        await restore(resync)
        // The mounted view now owns the restored rows. Release the previous full snapshot,
        // but leave it available while restore is pending or its effect is being retried.
        if (generation === restoreGenerationRef.current && nodeIdRef.current === nodeId) {
          takeCachedTranscript(nodeId)
        }
        cachedEntry = null
        cachedTranscript = null
      },
      (error) => {
        if (generation !== restoreGenerationRef.current || nodeIdRef.current !== nodeId) return
        const detail = error instanceof Error ? error.message : String(error || '')
        setHistoryLoadError(detail ? `会话加载失败：${detail}` : '会话加载失败，请重试')
        const pending = pendingEventsRef.current
        pendingEventsRef.current = []
        restoringRef.current = false
        lastEventSequenceRef.current = Math.max(lastEventSequenceRef.current, maxEventSequence(pending))
        for (const record of pending) applyEventRef.current(record.event || record)
        if (pendingExitRef.current) processExitRef.current(pendingExitRef.current)
        pendingExitRef.current = null
      },
      { canRead: () => visibleRef.current !== false && !document.hidden }
    )
    const onTransportResync = () => queue.request()
    chatResyncRef.current = queue
    window.addEventListener('mica:transport-resync', onTransportResync)
    queue.request()
    return () => {
      window.removeEventListener('mica:transport-resync', onTransportResync)
      if (chatResyncRef.current === queue) chatResyncRef.current = null
      queue.dispose()
      controller.abort()
      olderReadRef.current?.controller.abort()
      if (generation === restoreGenerationRef.current) restoreGenerationRef.current += 1
    }
  }, [
    appendNotice,
    applyEventRef,
    applyQueueState,
    externalRunningRef,
    finishPendingTools,
    inputRef,
    nodeId,
    nodeIdRef,
    cwdRef,
    onSessionBoundRef,
    onSessionDirectoryRef,
    processExitRef,
    mobileRef,
    updateHistoryPage,
    updateMessages,
    replaceHistoryMessages,
    visibleRef
  ])

  useEffect(() => {
    if (pageVisible) chatResyncRef.current?.resume()
  }, [pageVisible])

  // 会话列表里的「正在跑」变了：派生会话的轮次事件永远到不了这里，这条事实就是它
  // 在界面里的运行状态。开始跑就转成只读跟随（状态行的转圈与进度刷新都由它驱动），
  // 跑完了再读一次存档收尾。
  useEffect(() => {
    if (!externalRunning) {
      if (remoteRunningRef.current) chatResyncRef.current?.request()
      return
    }
    if (runningRef.current || remoteRunningRef.current) return
    remoteRunningRef.current = true
    setRemoteRunning(true)
    // 初次装载正在读的那一份已经会按 externalRunningRef 判断，不必再排一次。
    if (!restoringRef.current) chatResyncRef.current?.request()
  }, [externalRunning])

  // 跟随的写入者收尾了：让会话列表立刻重读一次，别等下一拍 10 秒轮询——那段时间里
  // 状态行会一直说「正在跟随」，用户看不出它已经跑完。
  const lastListRefreshRef = useRef(0)
  const requestListRefresh = useCallback(() => {
    const now = Date.now()
    if (now - lastListRefreshRef.current < 3000) return
    lastListRefreshRef.current = now
    refreshSessionsRef.current?.()
  }, [refreshSessionsRef])

  // A turn can begin elsewhere after this tab's initial restore. The existing session
  // index already probes leases; don't start another polling loop in every idle tab.
  useEffect(() => {
    if (
      leaseActive &&
      pageVisible &&
      !restoringRef.current &&
      !runningRef.current &&
      !remoteRunningRef.current
    ) {
      chatResyncRef.current?.request()
    }
  }, [nodeId, leaseActive, pageVisible, remoteRunningRef, runningRef])

  const boundId = node?.sessionId
  useEffect(() => {
    const sessionId = boundId || sessionIdRef.current
    if (!remoteRunning || !pageVisible || !sessionId) return undefined
    return startExternalFollow({
      ready: () =>
        visibleRef.current &&
        !document.hidden &&
        !restoringRef.current &&
        remoteRunningRef.current &&
        !runningRef.current &&
        nodeIdRef.current === nodeId &&
        sessionIdRef.current === sessionId,
      range: () => historyPageRef.current,
      read: async (options, signal) => {
        if (!window.mica.shareView)
          return window.mica.chat.follow({ ...options, sessionId }, { signal })
        // Sharing a conversation does not grant access to another writer's private live tail.
        const state = await window.mica.chat.isRunning(nodeId, sessionId, { signal })
        return { status: state.remoteRunning ? 'unchanged' : 'ended' }
      },
      apply: ({ cursor, preview, archive }) => {
        if (archive) {
          updateHistoryPage(archive.page)
          replaceHistoryMessages(historyPageMessages(archive.page, sessionId))
          setMeta((previous) => mergeSavedContext(previous, archive.meta))
        }
        setFollowDisconnected(false)
        setExternalFrame((last) => {
          const base = last?.turn === cursor.turn ? last : null
          return {
            sessionId,
            turn: cursor.turn,
            preview,
            revision: archive ? archive.meta.revision : base?.revision,
            waiting: archive ? archive.meta.awaitingInput : base?.waiting
          }
        })
      },
      failed: () => setFollowDisconnected(true),
      ended: () => {
        chatResyncRef.current?.request()
        requestListRefresh()
      }
    })
  }, [
    remoteRunning,
    pageVisible,
    boundId,
    nodeId,
    nodeIdRef,
    requestListRefresh,
    runningRef,
    remoteRunningRef,
    visibleRef,
    updateHistoryPage,
    replaceHistoryMessages
  ])

  useLayoutEffect(() => {
    const list = listRef.current
    if (!list) return undefined
    const prepended = prependScrollRef.current
    if (prepended && prepended.nodeId === nodeId) {
      prependScrollRef.current = null
      list.scrollTop = prependedScrollTop(prepended, list.scrollHeight)
      scrollStateRef.current = { top: list.scrollTop, stick: false }
      return undefined
    }
    if (stickToBottomRef.current) {
      list.scrollTop = list.scrollHeight
      return undefined
    }
    // 恢复上次的偏移：必须等这一轮历史真的到位，否则会被夹到当时还很矮的内容里
    const pending = pendingScrollRestoreRef.current
    if (!pending || pending.nodeId !== nodeId || !historyLoaded) return undefined
    list.scrollTop = pending.top
    pendingScrollRestoreRef.current = null
    return undefined
  }, [messages, externalFrame, running, historyLoaded, nodeId])

  /**
   * 切走/切回时的滚动位置。
   *
   * 缓存住的实例切走时只是被加上 `hidden`（display:none），而 display:none 会把
   * `scrollTop` 清成 0，再显示回来也不会自己恢复。所以位置得自己记、自己放回去；同时
   * 切走还会让浏览器派发一次 clientHeight 为 0 的滚动事件，onScroll 里已经把它滤掉了。
   */
  useLayoutEffect(() => {
    const list = listRef.current
    const wasVisible = previousVisibleRef.current
    previousVisibleRef.current = visible
    if (!list || visible === wasVisible) return undefined
    if (!visible) {
      writeScrollEntry(scrollCache, nodeId, scrollStateRef.current)
      return undefined
    }
    const restore = resolveScrollRestore(readScrollEntry(scrollCache, nodeId))
    stickToBottomRef.current = restore.stick
    scrollStateRef.current = { top: restore.top, stick: restore.stick }
    // 重新显示时内容已经在 DOM 里（缓存实例不重放历史），直接落位置即可
    pendingScrollRestoreRef.current = null
    list.scrollTop = restore.stick ? list.scrollHeight : restore.top
    return undefined
  }, [visible, nodeId])

  useEffect(() => {
    const transcript = transcriptRef.current
    const composerDock = composerDockRef.current
    const list = listRef.current
    if ((!transcript && !composerDock) || typeof ResizeObserver === 'undefined') return undefined
    let previousLayout = null
    const observer = new ResizeObserver(() => {
      const target = listRef.current
      if (!target) return
      const viewportHeight = target.getBoundingClientRect().height
      if (viewportHeight <= 0) {
        previousLayout = null
        return
      }
      const log = composerDock?.querySelector(':scope > .chat-bottom-scroll > .chat-turn-log')
      const layout = { viewportHeight, logHeight: log?.getBoundingClientRect().height ?? 0 }
      const offset = turnLogScrollOffset(previousLayout, layout)
      previousLayout = layout
      if (stickToBottomRef.current) target.scrollTop = target.scrollHeight
      else if (offset > 0) target.scrollTop += offset
    })
    if (transcript) observer.observe(transcript)
    if (composerDock) observer.observe(composerDock)
    // 日志展开或长高会挤压视口：贴底时跟到底，否则只补偿日志挤掉的高度，
    // 把视口底部的文字向上推；收起日志或其它区域改变大小不挪动历史阅读位置。
    if (list) observer.observe(list)
    return () => observer.disconnect()
  }, [nodeId])

  // 输入框也可以手动拖高，但窗口变矮时不能让这份用户偏好反过来突破底部停靠区。
  // 只在真的有尺寸时夹紧，隐藏的缓存会话不应因为 clientHeight=0 被改成最小高度。
  useEffect(() => {
    if (isMobile || composerMinHeight == null) return undefined
    const dock = composerDockRef.current
    const layout = dock?.parentElement
    if (!dock || !layout || typeof ResizeObserver === 'undefined') return undefined
    const clampComposerHeight = () => {
      const available = layout.getBoundingClientRect().height
      if (available <= 0) return
      const editor = dock.querySelector('.chat-composer-input')
      if (!editor) return
      const scrollableHeight = bottomScrollRef.current?.offsetHeight ?? 0
      // Reserve the title, workspace row, attachments and toolbars when resizing the editor.
      const chrome = Math.max(0, dock.scrollHeight - scrollableHeight - editor.offsetHeight)
      const maxHeight = Math.max(30, Math.min(400, available - chrome))
      if (composerMinHeight > maxHeight) setComposerMinHeight(maxHeight)
    }
    const observer = new ResizeObserver(clampComposerHeight)
    observer.observe(layout)
    observer.observe(dock)
    clampComposerHeight()
    return () => observer.disconnect()
  }, [composerMinHeight, isMobile])

  // Keep the pending question in view when a phone rotates or the composer changes height.
  // Scrolling through earlier activity by hand releases the bottom pin.
  useLayoutEffect(() => {
    if (!pendingAsk?.id || !visible) return
    const scroll = bottomScrollRef.current
    if (!scroll) return
    let pinned = true
    const follow = () => {
      if (pinned) scroll.scrollTop = scroll.scrollHeight
    }
    const track = () => {
      pinned = scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop <= 2
    }
    follow()
    scroll.addEventListener('scroll', track, { passive: true })
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(follow)
    observer?.observe(scroll)
    const card = scroll.querySelector('.chat-ask-card')
    if (card) observer?.observe(card)
    return () => {
      observer?.disconnect()
      scroll.removeEventListener('scroll', track)
    }
  }, [pendingAsk?.id, visible])

  useEffect(() => {
    if (!visible || !nodeId || !historyLoaded) return
    // 查找条开着就别抢焦点：它自己要聚焦输入框，这里 40ms 后回填会让光标落在会话里
    if (findOpen || isMobile) return
    const timer = window.setTimeout(() => composerRef.current?.focus({ preventScroll: true }), 40)
    return () => clearTimeout(timer)
  }, [findOpen, historyLoaded, isMobile, nodeId, visible])

  // 挂载时加载与 CLI 共享的输入历史（~/.mica/storage.json）；失败静默，
  // 历史为空时上下键导航保持原样（无操作）。
  useEffect(() => {
    window.mica.chat.inputHistory
      .read()
      .then((history) => {
        if (Array.isArray(history) && history.length) inputHistoryRef.current = history
      })
      .catch(() => {})
  }, [])

  const resizeTextarea = useCallback(() => {
    const element = composerRef.current
    if (!element || SUPPORTS_FIELD_SIZING) return
    // Chromium 117+ 的 field-sizing: content 让 textarea 高度自动跟随内容，
    // 无需 JS 逐键测量（style.height='auto' + scrollHeight 读取会强制整页
    // 布局，模型流式渲染时表现为输入抖动）。旧内核才走这里。
    element.style.height = 'auto'
    element.style.height = `${Math.max(30, Math.min(element.scrollHeight, MAX_INPUT_ROWS * 22))}px`
  }, [])

  const startComposerResize = useCallback((event) => {
    event.preventDefault()
    event.stopPropagation()
    const startY = event.clientY
    const startH =
      composerDockRef.current?.querySelector('.chat-composer-input')?.offsetHeight ?? 30
    const resizer = event.currentTarget
    const onMove = (moveEvent) => {
      const delta = startY - moveEvent.clientY
      const next = Math.max(30, Math.min(400, startH + delta))
      setComposerMinHeight(next)
      composerDockRef.current?.style.setProperty('--chat-composer-min-h', `${next}px`)
      composerDockRef.current?.style.setProperty(
        '--chat-composer-max-h',
        `${Math.max(next, 180)}px`
      )
      resizer.classList.add('is-dragging')
    }
    const finish = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', finish)
      window.removeEventListener('pointercancel', finish)
      resizer.classList.remove('is-dragging')
      document.body.classList.remove('is-resizing-composer')
    }
    document.body.classList.add('is-resizing-composer')
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', finish)
    window.addEventListener('pointercancel', finish)
  }, [])

  const previousInputLength = useRef(0)
  useLayoutEffect(() => {
    if (isMobile) resizeTextarea()
    const inserted = input.length - previousInputLength.current
    previousInputLength.current = input.length
    const element = composerRef.current
    // 粘贴长文本后输入条会先长高再开始内部滚动，浏览器可能仍停在首行。
    if (
      isMobile &&
      (inserted > 1 || input.endsWith('\n')) &&
      element &&
      document.activeElement === element &&
      element.selectionStart === input.length &&
      element.selectionEnd === input.length
    ) {
      element.scrollTop = element.scrollHeight
    }
  }, [input, isMobile, resizeTextarea])

  const rememberInput = useCallback(
    (text) => {
      const history = inputHistoryRef.current
      inputHistoryRef.current = [...history.filter((item) => item !== text), text].slice(-200)
      // 与 CLI 的 storage.json inputHistory 共享；失败静默，不影响发送路径。
      window.mica.chat.inputHistory.append(text).catch(() => {})
      historyCursorRef.current = -1
      draftsRef.current.set(nodeId, '')
      setInput('')
    },
    [nodeId]
  )

  const applyOverride = useCallback(
    (kind, value) => {
      const current = overridesRef.current.get(nodeId) || {}
      const next = { ...current }
      if (kind === 'model') {
        next.model = value || undefined
      } else if (kind === 'variant') next.variant = value || undefined
      else if (kind === 'role') next.role = value || undefined
      overridesRef.current.set(nodeId, next)
      forceRender()
    },
    [forceRender, nodeId]
  )

  const canSwitchModelProtocol = useCallback(
    (modelId, hasHistory) => {
      const info = modelProtocolsRef.current
      const result = resolveModelSwitchProtocol({
        modelId,
        hasHistory,
        protocolMap: info?.map,
        currentProtocol: meta?.protocol || info?.currentProtocol
      })
      if (result.allowed) return true
      protocolBlockRef.current = result.reason
      appendNotice(result.reason, 'error')
      return false
    },
    [appendNotice, meta?.protocol]
  )

  /**
   * 记住一次 `chat.models()` 结果：协议切换判定、档位展示、换模型收敛 override、
   * 选择器的两列目录共用这一份。目录没变时保留旧数组，弹层不必重排。
   */
  const rememberModelCatalog = useCallback((result) => {
    const map = {}
    for (const item of result.models || [])
      map[item.id] = {
        protocol: item.protocol,
        efforts: item.efforts || [],
        defaultEffort: item.defaultEffort || null
      }
    modelProtocolsRef.current = { map, currentProtocol: result.currentProtocol }
    setModelEfforts(map)
    const options = modelPickerGroups(result.models || [])
    setModelCatalog((current) => ({
      options: sameModelCatalogOptions(current.options, options) ? current.options : options,
      at: Date.now()
    }))
  }, [])

  useEffect(() => {
    let cancelled = false
    window.mica.chat
      .models()
      .then((result) => {
        if (cancelled || !result?.ok) return
        rememberModelCatalog(result)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [rememberModelCatalog])

  const openPicker = useCallback(
    (kind) => {
      if (shareView && kind === 'role') return
      if (running) {
        appendNotice('当前 turn 仍在运行，请完成或停止后再切换')
        return
      }
      if (kind === 'role' && roleLocked) {
        notify({
          key: `chat-role-locked:${nodeId}`,
          level: 'warning',
          text: `角色已确定为「${activeRole}」，本会话内不能更改`,
          timeout: 3200
        })
        return
      }
      if (picker?.kind === kind) return
      // 选择面板与输入框补全不会同时用
      setCompletion(null)
      const titles = { model: '选择模型', role: '选择角色' }
      // 模型目录已经有缓存就先画出来，只有真的没拉过才进加载态。
      const cached = kind === 'model' ? modelCatalogRef.current : null
      const hasCatalog = Boolean(cached?.options?.length)
      const pending = {
        kind,
        title: titles[kind] || kind,
        options: [],
        loading: !hasCatalog,
        error: ''
      }
      setPicker(pending)
      // 刚刷过就不再发请求：悬停展开也算一次打开，划过几趟不该趟趟都往返一次。
      if (kind === 'model' && hasCatalog && Date.now() - cached.at < MODEL_CATALOG_TTL_MS) return
      const request = kind === 'model' ? window.mica.chat.models() : window.mica.chat.roles()
      request
        .then((result) => {
          // 模型目录同时喂给浮层里的模型行与底部的档位行：协议判定、档位展示、换模型收敛
          // override 都读这一份（见 rememberModelCatalog）。
          if (kind === 'model' && result?.ok) rememberModelCatalog(result)
          setPicker((current) => {
            if (current !== pending) return current
            if (!result?.ok)
              // 有缓存就继续用旧的：一次刷新失败不该把列表换成一句报错。
              return hasCatalog
                ? { ...current, loading: false, error: '' }
                : { ...current, loading: false, error: result?.error || '加载失败' }
            // 模型那两列由 `modelCatalog` 提供（见渲染处），这里只落 loading / error。
            if (kind === 'model') return { ...current, loading: false, error: '' }
            const options = rolePickerOptions(result.roles)
            return { ...current, loading: false, options }
          })
        })
        .catch((error) => {
          setPicker((current) =>
            current === pending && !hasCatalog
              ? {
                  ...current,
                  loading: false,
                  error: error instanceof Error ? error.message : String(error)
                }
              : current === pending
                ? { ...current, loading: false, error: '' }
                : current
          )
        })
    },
    [
      appendNotice,
      modelCatalogRef,
      picker?.kind,
      rememberModelCatalog,
      running,
      roleLocked,
      activeRole,
      nodeId,
      shareView
    ]
  )

  /** 换模型时收起不再适用的档位 override，返回被丢掉的档位（用于提示）。 */
  const dropUnsupportedVariant = useCallback(
    (modelId) => {
      const current = overridesRef.current.get(nodeId)?.variant
      if (!current) return undefined
      const efforts = modelProtocolsRef.current?.map?.[modelId]?.efforts
      // 拿不到新模型的档位就不猜：缓存里没有它时留给 host 侧收敛（ctx.warn 会提示）。
      if (!Array.isArray(efforts) || efforts.includes(current)) return undefined
      applyOverride('variant', '')
      return { level: current, hasLevels: efforts.length > 0 }
    },
    [applyOverride, nodeId]
  )

  /** 选一个角色：角色选择器与「+」菜单的角色二级菜单共用这一条。 */
  const chooseRole = useCallback(
    (value) => {
      if (roleLocked && value !== activeRole) {
        setPicker(null)
        notify({
          key: `chat-role-locked:${nodeId}`,
          level: 'warning',
          text: `角色已确定为「${activeRole}」，本会话内不能更改`,
          timeout: 3200
        })
        return
      }
      applyOverride('role', value)
      setPicker(null)
      notify({
        key: `chat-picker-role:${nodeId}`,
        level: 'success',
        text: value === 'default' ? '已恢复默认角色' : `角色已切换为 ${value}`,
        detail: isMobile ? undefined : '下次对话开始生效。提示词缓存可能失效，如上下文较大可在 Chat 区域右键选择 Compact',
        timeout: isMobile ? 2000 : 4200
      })
      if (!isMobile) requestAnimationFrame(() => composerRef.current?.focus())
    },
    [applyOverride, activeRole, isMobile, nodeId, roleLocked]
  )

  /** 标签右上角的 ×：撤掉还没生效的角色覆盖，回到已落盘的角色（通常是默认）。 */
  const clearRole = useCallback(() => {
    if (running || shareView || roleLocked) return
    chooseRole(metaRole)
  }, [chooseRole, metaRole, roleLocked, running, shareView])

  const selectPickerOption = useCallback(
    (option) => {
      const kind = picker?.kind
      if (!kind) return
      const value = typeof option === 'string' ? option : option?.value
      if (kind === 'model') {
        if (!canSwitchModelProtocol(value, messages.length)) return
        applyOverride('model', value)
        // 换模型就把上一档的 override 收回来：档位名是模型自己声明的（`xhigh` 和 `max`
        // 不是一回事），把 A 模型的档位套到 B 模型上，界面说"已切换"、请求里却什么都没发。
        const droppedVariant = dropUnsupportedVariant(value)
        notify({
          key: `chat-picker-model:${nodeId}`,
          level: 'success',
          text: `模型已设置为 ${value}`,
          detail:
            '下次对话开始生效。提示词缓存可能失效，如上下文较大可在 Chat 区域右键选择 Compact',
          timeout: 4200
        })
        if (droppedVariant) {
          notify({
            key: `chat-picker-effort:${nodeId}`,
            level: 'warning',
            text: droppedVariant.hasLevels
              ? `新模型没有「${droppedVariant.level}」档，推理强度已改回它自己的默认值`
              : '新模型不提供推理强度选项，这一轮不会发送推理参数',
            timeout: 4200
          })
        }
        // 选完就收起：档位是输入框旁边另一个按钮，浮层里已经没有可接着挑的东西。
        // 挂着不关只会挡住对话，还得等指针移开才消失。
        setPicker(null)
        if (!isMobile) requestAnimationFrame(() => composerRef.current?.focus())
        return
      }
      chooseRole(value)
    },
    [
      appendNotice,
      applyOverride,
      canSwitchModelProtocol,
      chooseRole,
      dropUnsupportedVariant,
      isMobile,
      messages.length,
      nodeId,
      picker
    ]
  )

  /** 独立推理强度选择器的一次选择。 */
  /** 改推理强度：单独的推理强度选择器与模型面板右栏共用这一份（面板里点档位也走这里）。 */
  const applyEffort = useCallback(
    (level) => {
      if (!level) return
      applyOverride('variant', level)
      setPicker(null)
      notify({
        key: `chat-picker-effort:${nodeId}`,
        level: 'success',
        text: `推理强度已切换为 ${level}`,
        detail: '下次对话开始生效',
        timeout: 3200
      })
      if (!isMobile) requestAnimationFrame(() => composerRef.current?.focus())
    },
    [applyOverride, isMobile, nodeId]
  )

  const closePicker = useCallback((event) => {
    setPicker(null)
    if (event?.key === 'Escape') composerRef.current?.focus({ preventScroll: true })
  }, [])

  const appendCommandResult = useCallback(
    (command, title, detail = '', options = {}) => {
      stickToBottomRef.current = true
      updateMessages((previous) => [
        ...previous,
        {
          id: uid('command'),
          kind: 'command',
          role: 'notice',
          command,
          title,
          detail,
          variant: options.variant || 'info',
          action: options.action,
          actionLabel: options.actionLabel
        }
      ])
    },
    [updateMessages]
  )

  const runSlashCommand = useCallback(
    async (parsed) => {
      const targetNodeId = nodeId
      const isCurrentNode = () => nodeIdRef.current === targetNodeId
      const command = findChatCommand(parsed.name)
      if (!parsed.preserveDraft) rememberInput(parsed.raw)
      if (!command) {
        appendCommandResult(
          parsed.raw,
          `未知命令 /${parsed.name || ''}`,
          '输入 /help 查看 Chat 支持的命令。未知 slash 命令不会发送给模型。',
          { variant: 'error' }
        )
        return
      }
      if (command.availability === 'terminal') {
        appendCommandResult(
          parsed.raw,
          `/${command.name} 需要交互式 Mica`,
          `${command.description}\nWeb Chat 暂不模拟该命令的 Ink 面板；可复制命令并在 Terminal 中运行 mica 后粘贴。`,
          { action: 'terminal', actionLabel: '复制并打开终端' }
        )
        return
      }
      if (parsed.name === 'help') {
        const chat = CHAT_COMMANDS.filter((item) => item.availability === 'chat')
          .map(
            (item) =>
              `/${item.name}${item.argument ? ` ${item.argument}` : ''}  ${item.description}`
          )
          .join('\n')
        const terminal = CHAT_COMMANDS.filter((item) => item.availability === 'terminal')
          .map((item) => `/${item.name}`)
          .join('  ')
        appendCommandResult(parsed.raw, 'Mica commands', `${chat}\n\nTerminal：${terminal}`)
        return
      }

      if (parsed.name === 'status') {
        appendCommandResult(
          parsed.raw,
          'Current session',
          [
            `session  ${sessionIdRef.current || '尚未创建'}`,
            `provider ${meta?.providerId || '—'}`,
            `model    ${meta?.model || '—'}`,
            `effort   ${meta?.effort || 'none'}`,
            `role     ${meta?.role || 'default'}`,
            `state    ${running ? statusLabel(phase) : meta?.turnState || 'idle'}`,
            `cwd      ${cwdRef.current || '—'}`
          ].join('\n')
        )
        return
      }

      if (parsed.name === 'context') {
        const usage = usageValues(meta?.lastUsage)
        const used = meta?.contextUsage?.totalTokens
        const percent =
          used != null && meta?.contextWindowSize
            ? `${Math.round((used / meta.contextWindowSize) * 100)}%`
            : '—'
        appendCommandResult(
          parsed.raw,
          'Context usage',
          [
            `context  ${used != null ? `${meta?.contextUsage?.estimated ? '~' : ''}${tokenCount(used)}` : '—'}`,
            `last in  ${usage?.input != null ? tokenCount(usage.input) : '—'}`,
            `last out ${usage?.output != null ? tokenCount(usage.output) : '—'}`,
            `cached   ${usage?.cached != null ? tokenCount(usage.cached) : '—'}`,
            `window   ${meta?.contextWindowSize ? tokenCount(meta.contextWindowSize) : '—'}`,
            `used     ${percent}`
          ].join('\n')
        )
        return
      }

      if (parsed.name === 'todo') {
        const action = parsed.args.toLowerCase()
        if (action && action !== 'show' && action !== 'hide') {
          appendCommandResult(parsed.raw, 'Usage: /todo [show|hide]', '', { variant: 'error' })
          return
        }
        const hidden = action === 'hide' ? true : action === 'show' ? false : !todoHidden
        todoHiddenRef.current.set(nodeId, hidden)
        setTodoHidden(hidden)
        appendCommandResult(parsed.raw, hidden ? '运行计划已隐藏' : '运行计划已显示')
        return
      }

      if (parsed.name === 'role') {
        const kind = 'role'
        if (running) {
          appendCommandResult(parsed.raw, '当前 turn 仍在运行，请完成或停止后再切换', '', {
            variant: 'error'
          })
          return
        }
        if (roleLocked) {
          appendCommandResult(
            parsed.raw,
            `角色已确定为「${activeRole}」，本会话内不能更改`,
            '需要另一个角色时，请新开一个会话。',
            { variant: 'error' }
          )
          return
        }
        const value = parsed.args
        if (!value) {
          openPicker(kind)
          return
        }
        const normalized = kind === 'variant' ? value.toLowerCase() : value
        applyOverride(kind, normalized)
        const title = normalized === 'default' ? '已恢复默认角色' : `角色已切换为 ${normalized}`
        appendCommandResult(
          parsed.raw,
          title,
          '下次对话开始生效。提示词缓存可能失效，如上下文较大可考虑 /compact'
        )
        return
      }

      if (parsed.name === 'config') {
        onOpenSettingsRef.current?.()
        if (isCurrentNode()) appendCommandResult(parsed.raw, '已打开 Mica 配置')
        return
      }

      if (parsed.name === 'rename') {
        if (!parsed.args) {
          appendCommandResult(parsed.raw, 'Usage: /rename <title>', '', { variant: 'error' })
          return
        }
        // 还没有会话时起名 = 这条会话现在就要存在：宿主会为它建出会话快照（名字记成
        // 手动标题），把 sessionId 交回来立刻绑到这一页上。见 host/chat.js 的
        // chat:rename-session。
        const result = sessionIdRef.current
          ? await window.mica.chat.renameSession(sessionIdRef.current, parsed.args)
          : await window.mica.chat
              .renameDraft(nodeIdRef.current, cwdRef.current || null, parsed.args)
              .catch((error) => ({ ok: false, error: String(error?.message || error) }))
        if (!isCurrentNode()) return
        if (!result?.ok || (!sessionIdRef.current && !result.sessionId)) {
          appendCommandResult(parsed.raw, '重命名失败', result?.error || '', { variant: 'error' })
          return
        }
        if (!sessionIdRef.current) onSessionBoundRef.current?.(nodeIdRef.current, result.sessionId)
        appendCommandResult(parsed.raw, `会话已重命名为 ${result.title || parsed.args}`)
        onSessionRenamedRef.current?.()
        return
      }

      if (parsed.name === 'new' || parsed.name === 'clear') {
        if (running) {
          appendCommandResult(parsed.raw, '当前 turn 仍在运行，请先停止再新建会话', '', {
            variant: 'error'
          })
          return
        }
        onNewSessionRef.current?.(cwdRef.current)
        return
      }

      if (parsed.name === 'compact') {
        if (running) {
          appendNotice('当前 turn 仍在运行，请先停止再压缩', 'error')
          return
        }
        const targetSessionId = sessionIdRef.current
        if (!targetSessionId) {
          appendNotice('暂无会话可压缩。发送第一条消息后即可压缩当前会话上下文。', 'error')
          return
        }
        if (compactBusyRef.current) {
          appendNotice('正在压缩中，请等待上一次压缩完成后再试。', 'compact')
          return
        }
        compactBusyRef.current = true
        const compactItem = sessionMenuPlugins.find(
          (item) => item.pluginId === 'session-compact' && item.pluginAction === 'compact'
        ) ?? { pluginId: 'session-compact', pluginAction: 'compact', label: '压缩' }
        const compactNoticeId = appendNotice(
          '正在压缩会话…',
          'compact',
          'running',
          undefined,
          'session-compact'
        )
        pendingMenuNoticesRef.current.add(compactNoticeId)
        try {
          const result = await runSessionMenuPluginAction({
            item: compactItem,
            target: {
              id: nodeIdRef.current,
              sessionId: targetSessionId,
              cwd: cwdRef.current
            }
          })
          if (!isCurrentNode()) return
          if (!result?.ok) {
            updateNotice(compactNoticeId, result?.message || '压缩失败', 'error', 'error')
            return
          }
          updateNotice(compactNoticeId, result.message, 'compact', 'success')
          refreshMetaSoon(targetSessionId, { force: true })
          const page = await window.mica.chat.historyPage(targetSessionId).catch(() => null)
          if (page && isCurrentNode() && sessionIdRef.current === targetSessionId) {
            const rows = historyPageMessages(page, targetSessionId)
            updateHistoryPage(page)
            // 压缩自己把结果落成了会话里的一条 notice：重载回来的历史里已经有它，
            // 再补一条本地行就是同一句话写两遍。
            const recorded = rows.some(
              (row) => row.kind === 'notice' && row.text === result.message
            )
            replaceHistoryMessages(
              recorded
                ? rows
                : [
                    ...rows,
                    {
                      id: compactNoticeId,
                      kind: 'notice',
                      role: 'notice',
                      text: result.message,
                      variant: 'compact',
                      status: 'success'
                    }
                  ],
              rows
            )
          }
        } catch (error) {
          if (isCurrentNode()) {
            updateNotice(
              compactNoticeId,
              `压缩失败：${error instanceof Error ? error.message : String(error)}`,
              'error',
              'error'
            )
          }
        } finally {
          // 回包不是「历史已经带上它」的证据：重载可能还在路上，先把 id 交给
          // retained，等 session_history_replaced 确认后再放手。
          pendingMenuNoticesRef.current.delete(compactNoticeId)
          retainedMenuNoticesRef.current.add(compactNoticeId)
          compactBusyRef.current = false
        }
        return
      }

      if (parsed.name === 'resume') {
        if (running) {
          appendCommandResult(parsed.raw, '当前 turn 仍在运行，请先停止再切换会话', '', {
            variant: 'error'
          })
          return
        }
        if (!parsed.args) {
          appendCommandResult(parsed.raw, 'Usage: /resume <session-id|title>', '', {
            variant: 'error'
          })
          return
        }
        try {
          const result = await window.mica.stats.listSessions()
          if (!isCurrentNode()) return
          const sessions = result?.sessions || []
          const target = sessions.find(
            (session) => session.id === parsed.args || session.title === parsed.args
          )
          if (!target) {
            const nearby = sessions
              .filter((session) =>
                `${session.id} ${session.title}`.toLowerCase().includes(parsed.args.toLowerCase())
              )
              .slice(0, 5)
              .map((session) => `${session.id}  ${session.title}`)
              .join('\n')
            appendCommandResult(
              parsed.raw,
              '未找到匹配会话',
              nearby ? `可能匹配：\n${nearby}` : '可在左侧 History 中选择会话。',
              { variant: 'error' }
            )
            return
          }
          onResumeSessionRef.current?.(target)
        } catch (error) {
          if (!isCurrentNode()) return
          appendCommandResult(
            parsed.raw,
            '加载会话列表失败',
            error instanceof Error ? error.message : String(error),
            { variant: 'error' }
          )
        }
      }
    },
    [
      applyOverride,
      appendCommandResult,
      appendNotice,
      cwdRef,
      onOpenSettingsRef,
      meta,
      nodeId,
      nodeIdRef,
      onNewSessionRef,
      onResumeSessionRef,
      onSessionBoundRef,
      onSessionRenamedRef,
      openPicker,
      phase,
      refreshMeta,
      rememberInput,
      running,
      replaceHistoryMessages,
      todoHidden,
      updateNotice,
      updateHistoryPage,
      updateMessages
    ]
  )

  const send = useCallback(
    (requestedInput, options = {}) => {
      const text = (typeof requestedInput === 'string' ? requestedInput : input).trim()
      if (!text || !nodeId) return
      // 会话正被别处跑着：host 会拒绝这一条，先在本地挡下，避免乐观消息闪现再回滚。
      if (remoteRunningRef.current) {
        appendNotice('该会话正在另一个进程里运行（终端或另一个运行时），请等待完成后再发送', 'warn')
        return
      }
      const optimisticId = uid('msg')
      const queueing = running || !finishedRef.current
      // 队列快照可能比消息行晚到（甚至丢失）：那条消息已经解除 queued 时，它就不再
      // 占单槽。先把这些 id 从本地记录里剔掉，否则下一次 Enter 会换来一句根本不存在
      // 的「已有一条排队消息」。
      const staleQueued = staleQueueItemIds(
        queuedMessageIdsRef.current.map((id) => ({ id })),
        messagesRef.current
      )
      if (staleQueued.size > 0) {
        queuedMessageIdsRef.current = queuedMessageIdsRef.current.filter(
          (id) => !staleQueued.has(id)
        )
      }
      const hasQueuedMessage = queuedMessageIdsRef.current.length > 0
      // 单槽排队（对齐 CLI）：已有排队消息时拒绝新的排队输入，避免乐观消息闪现后回滚。
      if (queueing && hasQueuedMessage) {
        appendNotice('已有一条排队消息，等待发送或重新编辑', 'warn')
        return
      }
      const previousTurnId = turnRef.current
      let acceptedIntoQueue = false
      stickToBottomRef.current = true
      // 按下发送的这一刻：排队时它只是「排队创建」时间，真正送出时由宿主的
      // `chat:run-started.startedAt`（或 step_start）校准成语义上的发送时刻。
      const sentAt = Date.now()
      updateMessages((previous) => [
        ...previous,
        {
          id: optimisticId,
          kind: 'message',
          role: 'user',
          text,
          done: true,
          queued: queueing,
          sentAt
        }
      ])
      if (queueing) queuedMessageIdsRef.current.push(optimisticId)
      if (!options.preserveDraft) rememberInput(text)
      if (!queueing) {
        activePromptRef.current = { prompt: text, clientMessageId: optimisticId }
        turnRef.current = `pending:${optimisticId}`
        streamRef.current = { id: null, kind: null, turnId: turnRef.current }
        finishedRef.current = false
        turnStartedAtRef.current = Date.now()
        setRemoteRunning(false)
        setRunning(true)
        setStopping(false)
        // 按下发送到 turn:started 之间是宿主在同步会话（领取/预热租约、刷新快照）；
        // 收到 step_start 才进入「等待模型」。
        setPhase('syncing')
        setRunStartedAt(Date.now())
      }
      const targetNodeId = nodeId

      const rollback = (message, variant = 'error') => {
        if (nodeIdRef.current !== targetNodeId) return
        updateMessages((previous) => previous.filter((item) => item.id !== optimisticId))
        appendNotice(message, variant)
        if (!options.preserveDraft) {
          draftsRef.current.set(nodeId, text)
          setInput(text)
        }
        if (queueing) {
          if (acceptedIntoQueue) {
            setQueuedItems((items) => items.filter((item) => item.id !== optimisticId))
          }
        } else {
          turnRef.current = previousTurnId
          setRunning(false)
          setPhase('idle')
          finishedRef.current = true
        }
      }

      const overrides = overridesRef.current.get(nodeId) || {}
      chat
        .start({
          id: nodeId,
          sessionId: sessionIdRef.current || null,
          cwd: cwdRef.current || null,
          prompt: text,
          clientMessageId: optimisticId,
          queueMode: options.queueMode || null,
          maxTurns: 9999,
          model: overrides.model || null,
          variant: overrides.variant || null,
          // 传当前生效角色而不是只传临时 override：会话宿主生成 MCP 配置时也要据此
          // 决定角色门控的插件能力是否接入。
          role: activeRole || null
        })
        .then((result) => {
          if (!result) return
          if (result.queued) {
            acceptedIntoQueue = true
            // A fast delivery on SSE may have overtaken the start response.
            if (queueing && !queuedMessageIdsRef.current.includes(optimisticId)) return
            if (!queuedMessageIdsRef.current.includes(optimisticId)) {
              queuedMessageIdsRef.current.push(optimisticId)
            }
            updateMessages((previous) =>
              previous.map((message) =>
                message.id === optimisticId ? { ...message, queued: true } : message
              )
            )
            setQueuedItems(Array.isArray(result.queuedItems) ? result.queuedItems : [])
            // 这一条其实还没开跑（宿主在轮次之外占着会话，比如正在压缩历史）：
            // 把乐观的「正在运行」收回去，界面上只剩一条排队中的消息——这才对得上
            // 宿主真正的状态，等它空闲了排队那条会自己发出去。
            if (!queueing) {
              setRunning(false)
              setPhase('idle')
              finishedRef.current = true
              if (turnRef.current === `pending:${optimisticId}`) turnRef.current = previousTurnId
            }
          } else {
            queuedMessageIdsRef.current = queuedMessageIdsRef.current.filter(
              (id) => id !== optimisticId
            )
            updateMessages((previous) =>
              previous.map((message) =>
                message.id === optimisticId ? { ...message, queued: false } : message
              )
            )
            setQueuedItems((items) => items.filter((item) => item.id !== optimisticId))
            if (result.error) rollback(result.error)
          }
        })
        .catch((error) => rollback(error instanceof Error ? error.message : String(error)))
    },
    [
      appendNotice,
      activeRole,
      cwdRef,
      input,
      nodeId,
      nodeIdRef,
      rememberInput,
      remoteRunningRef,
      running,
      updateMessages
    ]
  )

  /**
   * 停止时把排队消息放回输入框。
   *
   * host 已经把它们从队列里取走了（见 `recallQueuedForAbort`），这里只做界面收尾：
   * 摘掉对话里的乐观行与排队行，原文接在输入框现有内容后面——与 Shift+← 撤回同一
   * 种落地方式，用户改两字就能再发。
   */
  const restoreRecalledQueue = useCallback(
    (recalled, targetNodeId) => {
      const ids = recalled.map((item) => item?.id).filter(Boolean)
      const text = recalled
        .map((item) => String(item?.text || '').trim())
        .filter(Boolean)
        .join('\n\n')
      if (ids.length) {
        queuedMessageIdsRef.current = queuedMessageIdsRef.current.filter((id) => !ids.includes(id))
        setQueuedItems((items) => items.filter((item) => !ids.includes(item.id)))
        updateMessages((previous) => previous.filter((message) => !ids.includes(message.id)))
      }
      if (!text) return
      // 停止期间用户已经切到别的会话：文本仍写进那个节点的草稿，切回去就在输入框里。
      const current = nodeIdRef.current
      if (current !== targetNodeId) {
        draftsRef.current.set(
          targetNodeId,
          mergeRecalledDraft(draftsRef.current.get(targetNodeId), text)
        )
        return
      }
      setInput((previous) => {
        const next = mergeRecalledDraft(previous, text)
        draftsRef.current.set(targetNodeId, next)
        return next
      })
      historyCursorRef.current = -1
      requestAnimationFrame(() => {
        const element = composerRef.current
        if (!element) return
        element.focus()
        element.setSelectionRange(element.value.length, element.value.length)
      })
    },
    [nodeIdRef, updateMessages]
  )

  const stop = useCallback(() => {
    if (!nodeId || stopping) return
    const targetNodeId = nodeId
    setStopping(true)
    setPhase('stopping')
    chat
      // 中止打到持有这个 run 的节点上：附着在别的页签的 run 时是本节点不能直接停的，
      // 但用户看到的就是同一轮，允许他在这里停。
      .abort(runKey)
      .then((result) => {
        // host 在中断之前先把排队消息取了出来：它们没被发出去，回到输入框。
        const recalled = Array.isArray(result?.recalled) ? result.recalled : []
        if (recalled.length) restoreRecalledQueue(recalled, targetNodeId)
        if (nodeIdRef.current !== targetNodeId) return
        if (!result?.ok) {
          setStopping(false)
          chatResyncRef.current?.request()
        }
      })
      .catch((error) => {
        if (nodeIdRef.current !== targetNodeId) return
        setStopping(false)
        appendNotice(error?.message || '停止请求未送达，请重试', 'warn')
        chatResyncRef.current?.request()
      })
  }, [appendNotice, nodeId, nodeIdRef, restoreRecalledQueue, runKey, stopping])

  /**
   * 插件要求「把这段放进输入框」：填好、聚焦，**不发送**。
   *
   * 用户可能想改几个字、换个时间窗再发，所以这条路径不经过 send，也不发生任何请求；
   * 按回车才算数。草稿同样写进共享草稿表，切走再回来文本还在。
   */
  const composeFromPlugin = useCallback(
    (text, prefix = false) => {
      const target = nodeIdRef.current
      if (!target || !String(text ?? '').trim()) return
      const draft = composerRef.current?.value ?? draftsRef.current.get(target) ?? ''
      const value = prefix ? prefixPanelDraft(text, draft) : String(text)
      applyComposerEdit(value, value.length)
    },
    [applyComposerEdit, nodeIdRef]
  )

  const sendRef = useLatest(send)

  /**
   * 插件要求「在一个新会话里跑这段提示词」。
   *
   * 建会话是 App 的事（页签、草稿复用、cwd 都在那边），这里只负责把「要跑什么」交接给
   * 那个即将挂载的 ChatView（见 `plugin-launch.js`）；万一复用到的是当前这个空草稿，
   * 就直接在这里发。
   */
  const launchPluginSession = useCallback(
    (task) => {
      const prompt = String(task?.prompt ?? '').trim()
      if (!prompt) return
      const role = typeof task?.role === 'string' ? task.role.trim() : ''
      const stageOnly = task?.send === false
      const target = onNewSessionRef.current?.(task?.cwd || cwdRef.current || null)
      if (!target) {
        appendNotice('插件要新开一个会话，但当前没有可用的工作目录', 'error')
        return
      }
      if (target === nodeIdRef.current) {
        if (role)
          overridesRef.current.set(target, { ...(overridesRef.current.get(target) || {}), role })
        if (stageOnly) composeFromPlugin(prompt)
        else sendRef.current(prompt)
        return
      }
      queuePluginLaunch(target, { prompt, role, send: !stageOnly })
    },
    [appendNotice, composeFromPlugin, cwdRef, nodeIdRef]
  )

  /**
   * 取走并执行交给这个节点的那次启动（`send: false` 时只填进输入框）。
   *
   * 只能在读完历史后执行：草稿节点拿到 sessionId 之前发消息会另起一条会话，交接就丢在半路。
   */
  const runPluginLaunch = useCallback(() => {
    const target = nodeIdRef.current
    const task = takePluginLaunch(target)
    if (!task) return
    if (task.role) {
      overridesRef.current.set(target, {
        ...(overridesRef.current.get(target) || {}),
        role: task.role
      })
    }
    if (task.send === false) composeFromPlugin(task.prompt)
    else sendRef.current(task.prompt)
  }, [composeFromPlugin, nodeIdRef, sendRef])

  useEffect(() => {
    if (!nodeId || !historyLoaded) return
    runPluginLaunch()
  }, [historyLoaded, nodeId, runPluginLaunch])

  // 复用到的是已经挂着的空草稿时，它不会重新挂载，也就等不到上面那次 effect：
  // 交接单加进来时通知一声，在场的实例立刻来取（见 `plugin-launch.js`）。
  useEffect(() => {
    return subscribePluginLaunch((target) => {
      if (target === nodeIdRef.current) runPluginLaunch()
    })
  }, [nodeIdRef, runPluginLaunch])

  const closePluginTask = useCallback(() => setPluginTask(null), [])
  const closePluginDialog = useCallback(() => setPluginDialog(null), [])
  const changePluginTaskPrompt = useCallback((value) => {
    setPluginTask((current) => (current ? { ...current, prompt: value } : current))
  }, [])
  const confirmPluginTask = useCallback(() => {
    const task = pluginTask
    if (!task) return
    setPluginTask(null)
    launchPluginSession(task)
  }, [launchPluginSession, pluginTask])

  /**
   * 面板动作要开新会话时的确认弹窗。
   *
   * 开一个会话意味着一整轮请求、一个新页签、侧栏多一条记录，所以默认让用户先看到
   * **完整提示词**再决定（插件可以用 `confirm: false` 跳过，但那要它自己有把握）。
   * 提示词可编辑：看到「上次检查：…」发现时间窗不对时，就地改掉比取消重来省事。
   */
  const requestPluginSession = useCallback(
    (task) => {
      if (!task?.prompt) return
      // 只放进输入框的启动不弹确认：什么都不会发生，用户看到提示词再按回车就是确认。
      if (task.confirm === false || task.send === false) {
        launchPluginSession(task)
        return
      }
      setPluginTask({ prompt: task.prompt, role: task.role || '', cwd: task.cwd || '' })
    },
    [launchPluginSession]
  )

  /**
   * 不打开面板也能做的动作：入口本身就是动作（清单 `desktop.panel.open`），以及插件弹窗
   * 底部的按钮（`dialog.actions`）。
   *
   * 「手机访问」这类面板要的只是一个二维码弹窗，为它打开一整块 340px 抽屉、再让插件在
   * 抽屉里排版，两边都白费力气。声明了 `open` 的入口点了直接把那个动作交给插件；弹窗里的
   * 按钮同理——用户已经在弹窗里看过说明了，点下去就该发生，不该先关弹窗再找另一颗按钮。
   * 两者的结果都与面板里的按钮走同一套落点（`applyPanelResult`）。
   */
  const runPanelEntryAction = useCallback(
    async (panel, actionId = panel?.openAction, key = undefined, { closeDialog = false } = {}) => {
      const action = actionId
      if (!action) return
      // 弹窗里的按钮：这一下已经发生了，弹窗先收起；插件若回了新弹窗（二级说明）
      // 会被下面的 `applyPanelResult` 重新摆出来，不会闪空。
      if (closeDialog) setPluginDialog(null)
      let result
      try {
        result = await window.mica.chat.pluginPanels.action(nodeIdRef.current, {
          pluginId: panel.id,
          action,
          ...(key ? { key } : {}),
          sessionId: sessionIdRef.current || null,
          cwd: cwdRef.current || null,
          role: activeRole || null
        })
      } catch (cause) {
        appendNotice(`${panel.label}：${String(cause?.message || cause)}`, 'error')
        return
      }
      // 动作回包里带着动作后的最新视图：写进同一份缓存，紧接着打开「+」菜单或抽屉
      // 不必再取一遍，也不会先看到动作前的旧菜单。
      if (result?.ok !== false && result?.view) {
        writePanelView(
          panelViewContext(nodeIdRef.current, sessionIdRef.current || null, cwdRef.current || null, activeRole || null),
          panel.id,
          result.view
        )
      }
      applyPanelResult(result, {
        pluginId: panel.id,
        onCompose: composeFromPlugin,
        onLaunchSession: requestPluginSession,
        onDialog: (dialog) => setPluginDialog({ ...dialog, pluginId: panel.id }),
        onOpenPath: (path, line, options) =>
          onOpenFileRef.current?.(path, line ? { line } : {}, options),
        onOpenReview: (review) => onOpenReviewRef.current?.(review),
        onOpenPage: (pluginId, search) => onOpenPageRef.current?.(pluginId, search)
      })
      // 入口动作也会改插件状态（如 Thread 绑定）：让输入框上方的快捷栏与标签立即重取视图，
      // 不能等 30 秒轮询。抽屉里的动作走 PluginPanels 自己那条通知，这里补的是入口动作。
      notifyPluginPanelStatusChanged()
      if (result?.ok === false) {
        appendNotice(`${panel.label}：${result.error || '插件没有响应'}`, 'error')
      }
      return result
    },
    [appendNotice, composeFromPlugin, requestPluginSession, activeRole]
  )

  /** 「+」菜单二级菜单的一行：执行它的动作；默认成功后把这个插件的侧栏打开看结果，动作回 `openPanel: false` 时只执行不弹侧栏。 */
  const runMoreSubmenuItem = async (panel, item) => {
    if (shareView || !panel || !item || item.disabled === true) return
    closeMoreSubmenu()
    closeMore()
    const result = await runPanelEntryAction(panel, item.action, item.key)
    if (!submenuActionOpensPanel(result)) return
    setPluginPanelOpen(panel.id)
    setPluginPanelSection('')
  }

  const startMessageEdit = useCallback((message) => {
    if (!message?.id || message.queued) return
    // prompt 留作定位依据：会话历史里没有逐条消息 id，host 只能按原文匹配。
    const prompt = String(message.text ?? '')
    setMessageEdit({ id: message.id, prompt, text: messageEditText(prompt) })
  }, [])

  const changeMessageEdit = useCallback((value) => {
    setMessageEdit((current) => (current ? { ...current, text: value } : current))
  }, [])

  const cancelMessageEdit = useCallback(() => setMessageEdit(null), [])

  const submitMessageEdit = useCallback(() => {
    const current = messageEdit
    if (!current || running || remoteRunning) return
    const text = current.text.trim()
    if (!text) return
    const targetNodeId = nodeId
    setMessageEdit(null)
    // 编辑重发走 host 的就地改写（截断历史 + 新 turn），不是 send：send 会追加
    // 一条新的用户消息，旧问答仍留在上下文里。成功后由 mica/sessionHistory/replaced
    // 事件把 transcript 换成截断后的历史；失败则把编辑框交还给用户。
    const overrides = overridesRef.current.get(nodeId) || {}
    window.mica.chat
      .editMessage({
        id: nodeId,
        sessionId: sessionIdRef.current || null,
        cwd: cwdRef.current || null,
        prompt: current.prompt,
        text,
        occurrenceFromEnd: promptOccurrenceFromEnd(messagesRef.current, current.id),
        model: overrides.model || null,
        variant: overrides.variant || null,
        role: overrides.role || null
      })
      .then((result) => {
        if (nodeIdRef.current !== targetNodeId) return
        if (result?.ok) return
        appendNotice(result?.error || '编辑重发失败', 'error')
        setMessageEdit(current)
      })
      .catch((error) => {
        if (nodeIdRef.current !== targetNodeId) return
        appendNotice(
          `编辑重发失败：${error instanceof Error ? error.message : String(error)}`,
          'error'
        )
        setMessageEdit(current)
      })
  }, [appendNotice, cwdRef, messageEdit, nodeId, nodeIdRef, running, remoteRunning])

  /** 从一条助手消息分叉：新会话只继承到该消息节点为止的历史，挂在当前会话下面。 */
  const forkFromMessage = useCallback(
    async (message) => {
      if (!message || message.role !== 'assistant') return
      if (running || remoteRunning) {
        appendNotice('会话正在运行，等这一轮结束后再 Fork', 'error')
        return
      }
      const sessionId = sessionIdRef.current
      if (!sessionId) {
        appendNotice('发送第一条消息后才能分叉会话', 'error')
        return
      }
      const target = {
        text: String(message.text ?? ''),
        occurrenceFromEnd: assistantOccurrenceFromEnd(messagesRef.current, message.id),
        ...(Number.isFinite(message.finishedAt) ? { finishedAt: message.finishedAt } : {}),
        ...(message.messageId ? { messageId: message.messageId } : {})
      }
      try {
        const forked = await window.mica.chat.fork(sessionId, { fromMessage: target })
        onSessionRenamedRef.current?.()
        onResumeSessionRef.current?.(forked)
      } catch (error) {
        appendNotice(
          `分叉会话失败：${error instanceof Error ? error.message : String(error)}`,
          'error'
        )
      }
    },
    [appendNotice, remoteRunning, running]
  )

  // 编辑中的消息从历史里消失（clear / compact / 恢复快照）时收起编辑框；
  // 切换会话（nodeId 变化）同样收起。
  useEffect(() => {
    setMessageEdit(null)
  }, [nodeId])

  useEffect(() => {
    if (!messageEdit) return
    if (messages.some((message) => message.id === messageEdit.id)) return
    setMessageEdit(null)
  }, [messageEdit, messages])

  const navigateInputHistory = useCallback(
    (direction) => {
      const value = navigateChatHistory(
        draftsRef.current,
        inputHistoryRef.current,
        historyCursorRef,
        direction,
        inputRef.current,
        nodeId
      )
      if (value === null) return
      setInput(value)
      requestAnimationFrame(() => {
        const element = composerRef.current
        if (element) element.setSelectionRange(value.length, value.length)
      })
    },
    [inputRef, nodeId]
  )

  const observed =
    !running && remoteRunning && externalFrame?.sessionId === sessionIdRef.current
      ? externalFrame
      : null
  const displayMessages = useMemo(
    () => externalDisplayRows(messages, observed),
    [messages, observed]
  )
  const showEmpty = historyLoaded && !running && !remoteRunning && displayMessages.length === 0
  // remoteRunning（尤其是附着在别的窗口那一轮上）时不能排队：单槽队列属于那个 run 的
  // 所有者，这里只能看。输入框不再提示「可排队」，避免点下去只换来一条警告。
  const queueReady = running && !remoteRunning && input.trim().length > 0

  // 快速来回切换可能在恢复完成前再次卸载，此时继续交接正在显示的那份快照。
  const previewActivity =
    !running && !remoteRunning && handoff?.messages === messages
      ? previewChatActivity(handoff, localRunAt, leaseActive)
      : null
  const activity = previewActivity ?? {
    sessionId: sessionIdRef.current,
    localRunAt,
    turnId: turnRef.current,
    running,
    remoteRunning,
    phase,
    streamId: streamRef.current.id,
    retryInfo,
    runStartedAt,
    lastRun,
    todoHidden,
    todoInterrupted,
    backgroundTasks,
    subagentTasks,
    waitTasks
  }
  // 这两类推送不等事件重放。即使推送的是空队列或已关闭的问题也要立即覆盖预览。
  const previewAsk = Boolean(previewActivity && !liveStateVersionRef.current.ask)
  const previewQueue = Boolean(previewActivity && !liveStateVersionRef.current.queue)
  const displayAsk = previewAsk ? activity.pendingAsk : pendingAsk
  const {
    turnId: currentTurnId,
    running: displayRunning,
    todoInterrupted: displayInterrupted
  } = activity
  const activityTurnId = useMemo(
    () => activityTurnIdForDisplay(messages, currentTurnId, displayRunning),
    [messages, currentTurnId, displayRunning]
  )
  const liveActivityTurnKey = observed?.preview
    ? observed.turn
    : activity.remoteRunning
      ? messages.findLast((message) => message.activeCheckpoint)?.turnId ?? `external:${nodeId}`
      : activityTurnId
  const turnActivityMessages = useMemo(
    () => currentTurnActivityMessages(displayMessages, liveActivityTurnKey),
    [liveActivityTurnKey, displayMessages]
  )
  const transcriptMessages = useMemo(() => {
    const rows = withoutPlanReceipts(displayMessages, sidebarPlans)
    const next = transcriptMessagesForDisplay(rows, transcriptMessagesRef.current)
    transcriptMessagesRef.current = next
    return next
  }, [displayMessages, sidebarPlans])
  const promptMessagesRef = useRef([])
  const promptMessages = useMemo(() => {
    promptMessagesRef.current = timelineUserMessages(transcriptMessages, promptMessagesRef.current)
    return promptMessagesRef.current
  }, [transcriptMessages])
  // 思考跟着回复流走：还在跑的那一轮在回复流里挂一个可收起的块，跑完就收进该轮回复
  // 的脚注（入口「Thought」，点开才铺原文）。这样思考有上下文位置，底栏只负责计划
  // 和后台任务。
  const activityRounds = useMemo(() => groupActivityRounds(displayMessages), [displayMessages])
  const thinkingRunning = displayRunning || activity.remoteRunning
  const queuedDisplayItems = useMemo(() => {
    // 排队消息只在输入框上方的 dock 里出现（对话历史过滤掉它们）。host 确认之前
    // 那条乐观行只在 `messages` 里带 queued，这里补成一条待发送项，免得确认通知
    // 还没回来时 dock 是空的、用户看着像没排上。
    // 反过来，host 的 dequeue 快照迟到/丢失时，消息行已经解除 queued 了，dock
    // 不能还挂着同一条——这会让「已经发出去的话」看起来一直在排队。
    const items = [...pruneSentQueueItems(queuedItems, messages)]
    for (const message of messages) {
      if (!message.queued || items.some((item) => item.id === message.id)) continue
      items.push({ id: message.id, text: message.text, pending: true, queueMode: 'after_turn' })
    }
    return items
  }, [messages, queuedItems])
  const displayQueue = previewQueue
    ? (activity.queuedItems ?? queuedDisplayItems)
    : queuedDisplayItems

  // 回答插件抛出的选择题。答案不会开一轮新对话：它只是让还在 await 的那个工具拿到结果，
  // 同一个 run 继续往下跑。成功时卡片由宿主推来的 `ask: null` 关掉（本地不抢先关，
  // 否则宿主那边如果没收到，界面会显示「已选」但工具一直卡着）。
  const submitAsk = useCallback(
    async ({ optionIds, custom, cancelled }) => {
      const ask = pendingAsk
      if (!nodeId || !ask || askSubmitting) return
      setAskSubmitting(true)
      const result = await chat
        .answerAsk(nodeId, {
          askId: ask.id,
          optionIds: Array.isArray(optionIds) ? optionIds : [],
          custom,
          cancelled: cancelled === true
        })
        .catch((error) => ({ ok: false, error: error?.message || String(error) }))
      if (result?.ok === true) return
      setAskSubmitting(false)
      appendNotice(result?.error || '选择没有送达宿主', 'error')
    },
    [appendNotice, askSubmitting, nodeId, pendingAsk]
  )

  const updateAskActivity = useCallback(
    ({ askId, active }) => {
      if (!nodeId || !askId) return
      void chat.askActivity(nodeId, { askId, active: active === true }).catch(() => {})
    },
    [nodeId]
  )

  // 关掉卡片 = 明确「不用了」，与「选了空」不同：阻塞中的工具会收到 cancelled，
  // 自己决定停下来还是按推荐项继续。
  const cancelAsk = useCallback(
    () => submitAsk({ optionIds: [], custom: '', cancelled: true }),
    [submitAsk]
  )

  const recallQueued = useCallback(
    async (requestedId) => {
      if (!nodeId || recallingQueueRef.current) return
      const item = requestedId
        ? queuedDisplayItems.find((candidate) => candidate.id === requestedId)
        : queuedDisplayItems[queuedDisplayItems.length - 1]
      if (!item) return
      const targetNodeId = nodeId
      recallingQueueRef.current = item.id
      setRecallingQueueId(item.id)
      const restoreDraft = (text) => {
        const recalledText = String(text || '')
        if (!recalledText) return
        setInput((current) => {
          const next = mergeRecalledDraft(current, recalledText)
          draftsRef.current.set(nodeId, next)
          return next
        })
        historyCursorRef.current = -1
        requestAnimationFrame(() => {
          const element = composerRef.current
          if (!element) return
          element.focus()
          element.setSelectionRange(element.value.length, element.value.length)
        })
      }
      try {
        // 先冻结这条排队消息，再把它撤回输入框：host 的 after_iteration 注入
        // 就在迭代边界上，不冻结的话用户点开「重新编辑」的同一瞬间文本可能已经
        // 发给模型了——这正是「编辑到一半被发出去」。hold 与 recall 都走 host 的
        // stdin，顺序有保证，所以冻结一定先于撤回生效。
        await window.mica.chat.holdQueued(runKey, item.id).catch(() => null)
        const result = await window.mica.chat.recallQueued(runKey, item.id)
        if (nodeIdRef.current !== targetNodeId) return
        const queuedItems = Array.isArray(result?.queuedItems) ? result.queuedItems : []
        const runActive = !finishedRef.current
        const outcome = resolveQueueRecall({
          id: item.id,
          pending: item.pending === true,
          ok: Boolean(result?.ok),
          queuedItems: Array.isArray(result?.queuedItems) ? result.queuedItems : null,
          runActive
        })
        queueTrace('chat.recall-queued', {
          id: item.id,
          pending: item.pending === true,
          outcome,
          queued: queuedItems.length,
          runActive
        })
        // 撤回没成功（消息已经在跑）时必须解冻，否则它会在队列里一直等着。
        if (outcome !== 'restore') {
          await window.mica.chat.holdQueued(runKey, item.id, false).catch(() => null)
        }
        queuedMessageIdsRef.current = queuedMessageIdsRef.current.filter((id) => id !== item.id)
        if (outcome === 'keep') {
          setQueuedItems(queuedItems)
          appendNotice(result?.error || '排队消息撤回失败', 'error')
          return
        }
        setQueuedItems(
          outcome === 'restore'
            ? queuedItems.filter((candidate) => candidate.id !== item.id)
            : queuedItems
        )
        if (outcome === 'sent') {
          // 这条消息已经开始发送了：行留在对话里，只是不再排队，不能停在一个
          // 既排着队、又撤不回来的状态。
          updateMessages((previous) =>
            previous.map((message) =>
              message.id === item.id ? { ...message, queued: false } : message
            )
          )
          appendNotice(result?.error || '该消息已开始发送，无法撤回', 'warn')
          return
        }
        updateMessages((previous) => previous.filter((message) => message.id !== item.id))
        restoreDraft(result?.text || item.text)
      } catch (error) {
        if (nodeIdRef.current === targetNodeId) {
          appendNotice(
            `排队消息撤回失败：${error instanceof Error ? error.message : String(error)}`,
            'error'
          )
        }
      } finally {
        if (recallingQueueRef.current === item.id) recallingQueueRef.current = null
        if (nodeIdRef.current === targetNodeId) setRecallingQueueId(null)
      }
    },
    [appendNotice, nodeId, nodeIdRef, queuedDisplayItems, runKey, updateMessages]
  )
  // 点开详情时按 id 取当下的那条消息：工具还在跑的时候，输出是流式长出来的。
  const activityDetailMessage = activityDetailId
    ? displayMessages.find((message) => message.id === activityDetailId) || null
    : null
  const runningToolNames = useMemo(
    () =>
      turnActivityMessages
        .filter(
          (message) =>
            message.kind === 'tool' && ['pending', 'running'].includes(message.tool?.status)
        )
        .map((message) => message.tool?.tool)
        .filter(Boolean),
    [turnActivityMessages]
  )
  // 状态文本与阶段计时都按换算后的 displayPhase（理由见 statusLinePhase）：工具结果回来后
  // 它是 waiting_model 而不是 calling_tool，计时也从那一刻重新起算。
  const displayPhase = statusLinePhase(activity.phase, runningToolNames)
  const waitingForTurnStart = running && turnRef.current?.startsWith('pending:')
  // 当前工具（working）阶段的实时耗时：取最早 running 工具的 startedAt。
  const activeToolStartedAt = useMemo(() => {
    if (activity.phase !== 'working') return null
    const starts = turnActivityMessages
      .filter(
        (message) =>
          message.kind === 'tool' && ['pending', 'running'].includes(message.tool?.status)
      )
      .map((message) => message.tool?.startedAt)
      .filter(Boolean)
    return starts.length ? Math.min(...starts) : null
  }, [activity.phase, turnActivityMessages])

  // 同一轮、同一阶段从预览交给实时事件时沿用起点，避免耗时先消失再从零计时。
  const lastViewRef = useRef(null)
  const previousActivity = previewActivity ?? lastViewRef.current?.activity
  const samePhase =
    previousActivity?.running &&
    previousActivity.turnId === currentTurnId &&
    previousActivity.displayPhase === displayPhase
  const phaseElapsedStartedAt =
    !displayRunning || displayPhase === 'idle'
      ? 0
      : displayPhase === 'working'
        ? activeToolStartedAt
        : samePhase
          ? previousActivity.phaseStartedAt
          : Date.now()
  // 交接同一次渲染里的消息和活动，不能把刚收到的消息与上一帧的运行态拼在一起。
  useEffect(() => {
    lastViewRef.current = {
      messages,
      meta,
      historyPage: loadedHistoryPage ?? handoff?.historyPage,
      activity: {
        ...activity,
        displayPhase,
        phaseStartedAt: phaseElapsedStartedAt,
        pendingAsk: displayAsk,
        queuedItems: displayQueue
      }
    }
  })
  useEffect(() => {
    if (!nodeId) return undefined
    return () => {
      const last = lastViewRef.current
      writeCachedTranscript(nodeId, last.messages, last.meta, last.historyPage, last.activity)
    }
  }, [nodeId])
  const activeStreamId = activity.streamId
  const activeStreamTokenEstimate = useMemo(() => {
    if (!activeStreamId || !['thinking', 'streaming'].includes(activity.phase)) return 0
    const text = messages.findLast((message) => message.id === activeStreamId)?.text || ''
    return text ? estimateTokens(text) : 0
  }, [activeStreamId, messages, activity.phase])
  const todoPanel = useMemo(() => {
    return todoPanelForTurn(
      messages,
      activityTurnId,
      thinkingRunning,
      todoHidden,
      displayInterrupted,
      meta?.todoInput
    )
  }, [activityTurnId, messages, thinkingRunning, todoHidden, displayInterrupted, meta?.todoInput])
  const activeModel = displayedModelId(activeOverrides.model, meta?.model, meta?.providerId)
  const activeEffort = activeOverrides.variant || meta?.effort || null
  const activeEffortKey = activeModel
  const activeEffortLevels = modelEfforts?.[activeEffortKey]?.efforts
  // 状态行显示「这一轮真正会发出去的档位」，而不是上一次会话留下的值：
  // 模型没有任何档位时发不出推理参数（显示 `—`）；当前档位不属于这个模型时，host 每轮会把它
  // 收敛到模型自己的默认档位（`normalizeModelEffort`），这里提前显示同一个结果。
  const activeEffortLabel = resolveDisplayedEffort(
    activeEffort,
    activeEffortLevels,
    modelEfforts?.[activeEffortKey]?.defaultEffort
  )
  // 模型与推理强度合并在一枚选择器里（触发器写作 `模型_档位`），用量是它右边那行 `79.5K (cached 99%, ctx 8%)`。
  // 插件面板（清单 `desktop.panel`）的开合状态：按钮在状态行里，抽屉在 `.chat-view` 直属
  // 子节点上，两处共享这一份状态。
  // 插件面板：打开的是哪个插件、以及要展开它的哪一块（快捷按钮「频道设置」这类入口）。
  const [pluginPanelOpen, setPluginPanelOpen] = useState('')
  const [pluginPanelSection, setPluginPanelSection] = useState('')
  const closePluginPanel = useCallback(() => {
    setPluginPanelOpen('')
    setPluginPanelSection('')
  }, [])
  const contextUsage = usageValues(meta?.lastUsage)
  const contextTokens = meta?.contextUsage?.totalTokens ?? null
  const windowSize = meta?.contextWindowSize ?? 0
  const inputTokens = contextUsage?.input ?? 0
  const hasContext = contextTokens > 0
  const cacheRatio =
    meta?.cachedRate ??
    (inputTokens > 0 && contextUsage?.cached != null ? contextUsage.cached / inputTokens : null)
  const cachedPct =
    cacheRatio != null && Number.isFinite(Number(cacheRatio))
      ? Math.min(100, Math.max(0, Math.round(cacheRatio * 100)))
      : null
  const hasContextWindow = hasContext && windowSize > 0
  const contextPct = hasContextWindow
    ? Math.min(100, Math.max(0, Math.round((contextTokens / windowSize) * 100)))
    : 0
  const tokenClass = hasContext ? TOKEN_LEVEL_CLASS[levelFor(contextTokens, TOKEN_THRESHOLDS)] : ''
  const ctxClass = hasContextWindow ? RATIO_LEVEL_CLASS[levelFor(contextPct, RATIO_THRESHOLDS)] : ''
  const closeContextMenu = useCallback(() => setContextMenu(null), [])
  // 选中对话里的文字时浮出「引用 / 复制」条。这条浮层的状态**只跟选区走**：
  // 选区还在就显示（滚动、改窗口大小都重算位置，跟着选区跑），选区没了才收起。
  // 别写成「按下 / 滚动就 hide」——那两件事都发生在指针事件里，之后不一定有新的
  // selectionchange（例如按住又松开同一段字、或流式输出时的自动贴底滚动），
  // 结果就是选区还高亮着、工具栏却再也不回来。
  useEffect(() => {
    let timer = null
    // 点到对话区外面（侧栏、输入框）时收起，且这次选区没清空的话也不再浮出来。
    let dismissed = false
    let lastKey = ''
    const update = () => {
      const selection = readTranscriptSelection()
      const range = selection ? window.getSelection?.()?.getRangeAt?.(0) : null
      const rect = range?.getBoundingClientRect?.()
      // 选区整段滚出视口时没有可依附的位置，收起；还露出一部分就贴着选区走。
      const onScreen =
        Boolean(rect && (rect.width || rect.height)) &&
        rect.bottom > 0 &&
        rect.top < window.innerHeight
      const key = selection ? `${selection.role || ''}\u0000${selection.text}` : ''
      // 换了一段新文字就等于重新选择：之前点到外面去的那次不算数了。
      if (key && key !== lastKey) dismissed = false
      if (!selection || !onScreen || dismissed) {
        setSelectionBar(null)
        return
      }
      if (key !== lastKey) {
        lastKey = key
        setSelectionCopied(false)
      }
      const x = rect.left + rect.width / 2
      const y = rect.top
      setSelectionBar((prev) => {
        // 滚动期间这里会被连续调用：位置没变就交回同一个对象，别让这个巨型组件重渲染。
        if (
          prev &&
          prev.text === selection.text &&
          prev.role === selection.role &&
          Math.abs(prev.x - x) < 1 &&
          Math.abs(prev.y - y) < 1
        ) {
          return prev
        }
        return { ...selection, x, y }
      })
    }
    const scheduleUpdate = () => {
      if (timer) window.clearTimeout(timer)
      timer = window.setTimeout(update, 60)
    }
    const onPointerDown = (event) => {
      const target = event?.target
      if (target?.closest?.('.chat-selection-bar')) return
      dismissed = !target?.closest?.('.chat-scroll, .chat-turn-log')
      setSelectionBar(null)
    }
    // 在对话区里按下之后松手再补一次：这一段里选区可能压根没变（还是刚才那段字），
    // selectionchange 不会触发，不补就只剩高亮、没有工具栏。
    const onPointerUp = () => {
      if (!dismissed) scheduleUpdate()
    }
    document.addEventListener('selectionchange', scheduleUpdate)
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('pointerup', onPointerUp, true)
    window.addEventListener('scroll', scheduleUpdate, true)
    window.addEventListener('resize', scheduleUpdate)
    return () => {
      if (timer) window.clearTimeout(timer)
      document.removeEventListener('selectionchange', scheduleUpdate)
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('pointerup', onPointerUp, true)
      window.removeEventListener('scroll', scheduleUpdate, true)
      window.removeEventListener('resize', scheduleUpdate)
    }
  }, [])
  const openChatContextMenu = useCallback(
    (event) => {
      // 长按输入区要保留系统选词、粘贴和移动光标菜单。
      if (isMobile && event.target.closest?.('.chat-composer-dock, textarea, input')) return
      event.preventDefault()
      setPicker(null)
      setContextMenu({
        x: event.clientX,
        y: event.clientY,
        hasSession: Boolean(sessionIdRef.current),
        canRetry: Boolean(retryPrompt(messagesRef.current)),
        running: running || remoteRunning
      })
    },
    [isMobile, running, remoteRunning]
  )
  const startCommitTask = useCallback(() => {
    if (commitTaskRef.current) return
    const commitId = uid('commit')
    const cwd = cwdRef.current
    const noticeId = appendNotice('commit: 正在分析 Git 变化...', 'info')
    commitTaskRef.current = { id: commitId, noticeId, cwd, nodeId: nodeIdRef.current }
    setCommitRunning(true)
    window.mica.chat
      // `sessionId` 必须是真会话 id：宿主按它核归属（外机会话不能在本机 commit）。
      // 以前这里塞的是页签 id，宿主既认不出会话也升不起那道守卫。`id` 仍带上，草稿页签
      // 与老宿主都能按它反查自己那条 run。
      .commit({ commitId, cwd, id: nodeIdRef.current, sessionId: sessionIdRef.current || null })
      .then((result) => {
        if (!result?.ok) {
          const error = result?.error || 'commit 任务启动失败'
          updateNotice(noticeId, `commit 启动失败：${compactLine(error, 400)}`, 'error')
          commitTaskRef.current = null
          setCommitRunning(false)
        }
      })
      .catch((error) => {
        updateNotice(noticeId, `commit 启动失败：${compactLine(String(error), 400)}`, 'error')
        commitTaskRef.current = null
        setCommitRunning(false)
      })
  }, [appendNotice, cwdRef, nodeIdRef, updateNotice])

  useEffect(() => {
    const offExit = window.mica.chat.onCommitExit(({ commitId, exitCode, error, summary }) => {
      const task = commitTaskRef.current
      if (!task || task.id !== commitId) return
      commitTaskRef.current = null
      setCommitRunning(false)
      if (error) {
        updateNotice(task.noticeId, `commit 失败：${compactLine(error, 400)}`, 'error')
      } else if (exitCode !== 0) {
        updateNotice(task.noticeId, `commit 异常退出（code ${exitCode}）`, 'error')
      } else {
        const text = (summary || '').trim()
        updateNotice(
          task.noticeId,
          text ? `commit: 已完成 ${compactLine(text, 300)}` : 'commit: 已完成',
          'info'
        )
      }
    })
    return () => {
      offExit?.()
    }
  }, [updateNotice])

  const runContextMenuAction = useCallback(
    async (action) => {
      setContextMenu(null)
      // 插件提供的那几项：转发给这条会话的常驻 host（插件就在那个进程里），结果里的
      // `copyText` 在页面写剪贴板。和侧栏会话行共用同一个执行器，行为不会分叉。
      const pluginMenu = parseSessionMenuAction(action)
      if (pluginMenu) {
        const sessionId = sessionIdRef.current
        const targetNodeId = nodeIdRef.current
        if (!sessionId) {
          appendNotice('发送第一条消息后才能复制会话内容', 'error')
          return
        }
        const item = sessionMenuPlugins.find((entry) => entry.action === action)
        const result = await runSessionMenuPluginActionWithNotice({
          item: { ...pluginMenu, label: item?.label },
          target: { id: nodeIdRef.current, sessionId, cwd: cwdRef.current },
          appendNotice,
          updateNotice,
          onPendingChange: (id, pending) => {
            if (pending) pendingMenuNoticesRef.current.add(id)
            else {
              pendingMenuNoticesRef.current.delete(id)
              retainedMenuNoticesRef.current.add(id)
            }
          }
        })
        // The compaction result is calculated from the rewritten snapshot, but
        // the menu response only contains the human-readable summary. Refresh
        // the authoritative session meta after the action so the composer
        // badge adopts the same estimate instead of waiting for a later turn.
        if (
          result?.ok &&
          pluginMenu.pluginId === 'session-compact' &&
          nodeIdRef.current === targetNodeId
        ) {
          refreshMetaSoon(sessionId, { force: true })
        }
        return
      }
      if (action === 'retry') {
        const prompt = retryPrompt(messagesRef.current)
        if (!running && prompt) send(prompt, { preserveDraft: true })
        return
      }
      if (action === 'clear') {
        await runSlashCommand({
          name: action,
          args: '',
          raw: 'Clear',
          preserveDraft: true
        })
        return
      }
      if (action === 'commit') {
        startCommitTask()
        return
      }
      if (action === 'share') {
        const sessionId = sessionIdRef.current
        if (!sessionId) {
          appendNotice('发送第一条消息后才能分享会话', 'error')
          return
        }
        onShareSessionRef.current?.(sessionId)
        return
      }
      if (action === 'detail') {
        if (!sessionIdRef.current) {
          appendNotice('发送第一条消息后才有会话详情', 'error')
          return
        }
        setSessionDetailOpen(true)
        return
      }
      if (action === 'timing') {
        if (!sessionIdRef.current) {
          appendNotice('发送第一条消息后才有耗时记录', 'error')
          return
        }
        setTurnTimingNow(Date.now())
        setTurnTimingOpen(true)
        return
      }
      if (action !== 'fork') return
      const sessionId = sessionIdRef.current
      if (!sessionId) {
        appendNotice('发送第一条消息后才能分叉会话', 'error')
        return
      }
      try {
        const forked = await window.mica.chat.fork(sessionId)
        onSessionRenamedRef.current?.()
        onResumeSessionRef.current?.(forked)
      } catch (error) {
        appendNotice(
          `分叉会话失败：${error instanceof Error ? error.message : String(error)}`,
          'error'
        )
      }
    },
    [
      appendNotice,
      onResumeSessionRef,
      onSessionRenamedRef,
      onShareSessionRef,
      runSlashCommand,
      running,
      sessionMenuPlugins,
      send,
      refreshMetaSoon,
      startCommitTask,
      updateNotice
    ]
  )

  /** 对话页快捷键派发：与右键菜单同一套动作，不在这里写具体插件的执行细节。 */
  const runChatActionShortcut = useCallback(
    (action) => {
      setContextMenu(null)
      if (action === CHAT_ACTION_COMMIT) {
        startCommitTask()
        return
      }
      if (action === CHAT_ACTION_QUICK_COMPACT) {
        // 走与 /compact 同一条流程：会话正忙 / 没有会话时的提示、压缩中保护与成功后的
        // 历史、meta 刷新都和命令入口一致。
        void runSlashCommand({
          name: 'compact',
          args: '',
          raw: '/compact',
          preserveDraft: true
        }).catch((error) => {
          appendNotice(
            `快速压缩失败：${error instanceof Error ? error.message : String(error)}`,
            'error'
          )
        })
      }
    },
    [appendNotice, runSlashCommand, startCommitTask]
  )
  const runChatActionShortcutRef = useLatest(runChatActionShortcut)

  // 对话页的窗口级快捷键（Commit ⇧⌘G / 快速压缩 ⇧⌘E）：只在可见的对话页响应，且
  // 终端、Monaco、弹窗与设置页、对话区之外的输入框、输入法组合输入时都不抢。
  useEffect(() => {
    if (!visible) return undefined
    const onKeyDown = (event) => {
      const action = chatActionShortcut(event)
      if (!action) return
      if (chatShortcutBlockedTarget(event.target)) return
      // 设置页盖住窗口时对话页仍是 visible（只是被盖住），别在背后执行提交 / 压缩。
      if (document.querySelector('.config-page-overlay')) return
      event.preventDefault()
      event.stopPropagation()
      runChatActionShortcutRef.current(action)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [visible, runChatActionShortcutRef])

  const focusComposerFromShell = useCallback((event) => {
    if (event.button != null && event.button !== 0) return
    const target = event.target
    if (!(target instanceof Element)) return
    if (
      target.closest(
        // 模型浮层挂在 `.chat-composer` 上（不再在 `[data-no-chat-focus]` 的触发器里面），
        // 点它的边框和留白也不该把焦点抢回输入框。
        'button, a, input, textarea, select, [contenteditable="true"], [role="button"], [role="listbox"], [role="option"], .chat-completion-palette, .chat-popover, .composer-model-menu, [data-no-chat-focus]'
      )
    ) {
      shellPointerRef.current = null
      return
    }

    if (event.type === 'pointerdown') {
      shellPointerRef.current = {
        x: event.clientX,
        y: event.clientY,
        moved: false,
        inTranscript: Boolean(target.closest('.chat-scroll, .chat-transcript, .chat-turn-log'))
      }
      if (shellPointerRef.current.inTranscript) return
      composerRef.current?.focus({ preventScroll: true })
      return
    }

    const pointer = shellPointerRef.current
    shellPointerRef.current = null
    if (pointer?.inTranscript) {
      requestAnimationFrame(() => {
        const selection = window.getSelection?.()
        if (pointer.moved || (selection && !selection.isCollapsed)) return
        composerRef.current?.focus({ preventScroll: true })
      })
      return
    }

    const selection = window.getSelection?.()
    if (selection && !selection.isCollapsed) return
    composerRef.current?.focus({ preventScroll: true })
  }, [])

  const trackShellPointerMove = useCallback((event) => {
    const pointer = shellPointerRef.current
    if (!pointer) return
    if (Math.abs(event.clientX - pointer.x) > 3 || Math.abs(event.clientY - pointer.y) > 3) {
      pointer.moved = true
    }
  }, [])

  const lastRunNotice = statusLineLastRun(activity.lastRun)
  const statusLine = (
    <div className="chat-status-line">
      <div className="chat-status-primary">
        {displayRunning ? (
          <>
            <IconLoader2 size={11} className="animate-spin" />
            {activity.retryInfo && !stopping ? (
              // 重试状态自带计时（倒计时 / 本次请求已等多久），不再叠一个没有说明的
              // 阶段耗时。
              <RetryStatusLabel retryInfo={activity.retryInfo} visible={visible} />
            ) : (
              <>
                <span>{statusLabel(displayPhase, runningToolNames)}</span>
                <PhaseElapsedLabel startedAt={phaseElapsedStartedAt} visible={visible} />
              </>
            )}
            {activeStreamTokenEstimate > 0 && (
              <span className="chat-status-token-delta">↓{activeStreamTokenEstimate} tokens</span>
            )}
          </>
        ) : activity.remoteRunning ? (
          <>
            <IconLoader2 size={11} className="animate-spin" />
            <span title="本页只读。发送、停止或回答提问请在执行这轮的窗口操作。">
              {followDisconnected
                ? '进度连接中断，正在重试'
                : observed?.waiting
                  ? `等待在原窗口回答：${observed.waiting}`
                  : observed?.preview
                    ? statusLabel(externalTurnPhase(observed.preview, runningToolNames), runningToolNames)
                    : window.mica.shareView
                      ? '正在其他进程运行'
                      : '正在跟随其他进程的已保存进度'}{' '}
              · 只读
            </span>
          </>
        ) : lastRunNotice ? (
          // 完成的一轮把「已完成 · 耗时」交给对话里那条脚注，状态行只在没有正文可挂、
          // 失败或中断时才说话（判定见 statusLineLastRun）
          <span className={`chat-status-last-run chat-status-${lastRunNotice.state}`}>
            {lastRunNotice.label}
            {lastRunNotice.elapsed && (
              <span className="chat-status-elapsed"> {lastRunNotice.elapsed}</span>
            )}
          </span>
        ) : null}
      </div>
      <div className="chat-status-meta">
        {input.length > 4000 && <span>{input.length.toLocaleString()} 字符</span>}
        {displayRunning && (
          <RunElapsedLabel runStartedAt={activity.runStartedAt} visible={visible} />
        )}
      </div>
    </div>
  )

  // 打开文件 / 预览图片的回调要跨渲染保持同一引用：Markdown 的 memo 与它内部的
  // components useMemo 都按引用比较，换新会每次都让 react-markdown 重新解析整篇
  // markdown（运行中 ChatView 每 250ms 重渲染一次）。
  // 对话里的文件链接默认走预览弹窗（宿主提供 onPreviewFile 时）；没有弹窗宿主的嵌入
  // 场景退回 onOpenFile，保持原来的编辑器视图落点。
  const transcriptOpenFile = useCallback((path, position) => {
    const resolved = resolveChatPath(path, cwdRef.current)
    if (onPreviewFileRef.current) {
      onPreviewFileRef.current(resolved, position)
      return
    }
    onOpenFileRef.current?.(resolved, position)
  }, [])
  // 工具详情里的「在编辑器中打开」：内容在内存里，不需要按 cwd 解析路径。
  const openToolDocument = useCallback((document) => onOpenDocumentRef.current?.(document), [])
  // 必须稳定：内联箭头每次渲染都换新引用，会让 MessageRow 的 memo 全部失效。
  const handleCommandAction = useCallback((item) => {
    if (item.action !== 'terminal') return
    void copyText(item.command)
    onOpenTerminalRef.current?.()
  }, [])
  // 聊天文本、notice、回合日志里的路径统一走这里：cwd 只在 ChatView 里解析一次
  // （cwdRef 是 ref，所以这个对象可以稳定），子组件（PathToken）只负责决定
  // 「单击 / ⌘ 单击 / 图片」分别触发哪个动作。
  // 必须 useMemo：context 值每次渲染都换新会强制所有 PathToken 重渲染，把
  // Markdown / TurnLogItem 的 memo 一起废掉。
  const pathActions = useMemo(
    () => ({
      resolvePath: (raw) => resolveChatPath(raw, cwdRef.current),
      openFile: transcriptOpenFile,
      preview: (path, text) =>
        setImagePreview({
          source: resolveChatPath(path, cwdRef.current),
          alt: String(path).split(/[\\/]/).filter(Boolean).pop() || text || '图片'
        }),
      // 已发送消息的缩略图与输入框上方的附件缩略图共用同一个预览弹窗；这里多留一个
      // 不按 cwd 解析的入口：远程地址（`https://…/a.png`）交给 resolveChatPath 会被
      // 拼成 `<cwd>/https://…`，本地相对路径才需要按 cwd 解析。
      previewImage: (source, alt) =>
        setImagePreview({
          source: REMOTE_IMAGE_SOURCE.test(source)
            ? source
            : resolveChatPath(source, cwdRef.current),
          alt
        }),
      reveal: (path) => revealPathInFinder(resolveChatPath(path, cwdRef.current))
    }),
    [revealPathInFinder, transcriptOpenFile]
  )
  const jumpToPrompt = useCallback((row) => {
    const list = listRef.current
    if (!list || !list.contains(row)) return
    stickToBottomRef.current = false
    list.scrollTop += row.getBoundingClientRect().top - list.getBoundingClientRect().top
    scrollStateRef.current = { top: list.scrollTop, stick: false }
  }, [])

  // Composer input and task clocks don't change the transcript. Keep the element list as well
  // as MessageRow's memo stable, so those updates don't walk/reconcile the whole history.
  const transcriptRows = useMemo(() => {
    const lastReply = transcriptMessages.findLast(
      (item) => item.role === 'assistant' && item.kind === 'message'
    )
    const messageRow = (message, thinkingLabel) => (
      <MessageRow
        key={message.id}
        message={message}
        thinkingLabel={thinkingLabel}
        thinkingOpen={thinkingLabel != null && openThinkingKey === (message.turnId ?? '')}
        onToggleThinking={toggleThinking}
        onOpenFile={transcriptOpenFile}
        onCommandAction={handleCommandAction}
        edit={
          messageEdit?.id === message.id
            ? {
                text: messageEdit.text,
                busy: running || remoteRunning,
                canSubmit: canSubmitMessageEdit({
                  running: running || remoteRunning,
                  text: messageEdit.text
                })
              }
            : null
        }
        onEditStart={remoteRunning ? undefined : startMessageEdit}
        onEditChange={changeMessageEdit}
        onEditCancel={cancelMessageEdit}
        onEditSubmit={submitMessageEdit}
        onForkMessage={window.mica?.shareView ? undefined : forkFromMessage}
        forkDisabled={running || remoteRunning}
        latestReply={message === lastReply}
      />
    )
    // 思考块的位置与归属见 `planThinkingFlow`：回复流里的那一块**始终在最底部**（所有
    // 对话行之后：模型出了正文时先读回复，过程收在回复下面），位置不按 turnId 找落点；
    // 跑完的轮次把入口收进该轮回复的脚注（复制 / 耗时那一行），点开才把原文铺回来。
    // 同一时刻流里只有一个块：并排挂两个时读者分不清哪个是这一轮的思考。
    const renderThinking = ({
      round,
      panel = false,
      collapsed = false,
      running: blockRunning = false,
      latest = false
    }) => (
      <ThinkingBlock
        key={`thinking:${round.key}`}
        round={round}
        panel={panel}
        collapsed={collapsed}
        latest={latest}
        running={blockRunning}
        interrupted={displayInterrupted}
        visible={visible}
        viewportHeight={transcriptViewportHeight}
        onOpenActivity={openActivityDetail}
      />
    )
    return planThinkingFlow(transcriptMessages, {
      rounds: activityRounds,
      thinkingRunning,
      following: activity.remoteRunning,
      liveTurnKey: liveActivityTurnKey,
      openKey: openThinkingKey
    }).map((entry) =>
      entry.type === 'message'
        ? messageRow(entry.message, entry.footnote ? 'Thought' : undefined)
        : renderThinking(entry)
    )
  }, [
    transcriptMessages,
    activityRounds,
    thinkingRunning,
    activity.remoteRunning,
    liveActivityTurnKey,
    openThinkingKey,
    toggleThinking,
    displayInterrupted,
    openActivityDetail,
    transcriptOpenFile,
    handleCommandAction,
    messageEdit,
    running,
    transcriptViewportHeight,
    startMessageEdit,
    changeMessageEdit,
    cancelMessageEdit,
    submitMessageEdit,
    forkFromMessage,
    remoteRunning,
    visible
  ])

  /**
   * 输入框标签右上角的 ×：执行视图给的取消动作（如 Thread 取消绑定），不打开面板。
   * 插件在视图里决定这次选择能不能取消（`tag.clear` 只在允许时才给），动作回包的
   * `message` 就是给用户看的结果（已取消 / 已不能取消），标签随状态变化消息刷新消失；
   * 这个面板正开着时一并收起，免得留着一张已经解绑的侧栏。定义在 pluginPanelOpen
   * 状态之后：deps 里要读它，早了会踩 TDZ 整页渲染失败。
   */
  const clearComposerTag = useCallback(
    async (panel, tag) => {
      if (shareView || !panel || !tag?.clear?.action) return
      const result = await runPanelEntryAction(panel, tag.clear.action, tag.clear.key)
      if (typeof result?.message === 'string' && result.message) appendNotice(result.message)
      if (pluginPanelOpen === panel.id) setPluginPanelOpen('')
    },
    [appendNotice, pluginPanelOpen, runPanelEntryAction, shareView]
  )

  const mobilePanel =
    isMobile && moreOpen && moreSubmenu?.kind === 'panel'
      ? pluginPanels.find((panel) => panel.id === moreSubmenu.panelId)
      : null
  const mobileChoices = mobileRolePicker
    ? {
        title: picker.title,
        items: picker.options.map(({ value, label, detail }) => ({
          key: value,
          label,
          hint: detail,
          selected: value === activeRole,
          disabled: shareView
        })),
        loading: picker.loading,
        error: picker.error,
        onSelect: (item) => selectPickerOption({ value: item.key })
      }
    : mobilePanel && {
        title: mobilePanel.label,
        items: moreSubmenu.items,
        loading: moreSubmenu.loading,
        error: moreSubmenu.note,
        onSelect: (item) => void runMoreSubmenuItem(mobilePanel, item)
      }
  // 待生效角色能不能在标签上用 × 取消：覆盖层选了个跟已落盘角色不一样的、且这一轮
  // 没在跑（跑起来之后这次选择就要进提示词了，不能半路撤）。
  const roleClearable = Boolean(
    activeOverrides.role && activeOverrides.role !== metaRole && !running && !shareView
  )
  const contextTags = (
    <ComposerTags
      isMobile={isMobile}
      role={activeRole}
      roleClearable={roleClearable}
      onClearRole={clearRole}
      tags={composerTags}
      openPanel={pluginPanelOpen}
      onToggle={(id) => {
        if (pluginPanelOpen === id) {
          setPluginPanelOpen('')
          return
        }
        setPluginPanelOpen(id)
        setPluginPanelSection('')
      }}
      onClearTag={shareView ? undefined : clearComposerTag}
    />
  )

  return (
    <ChatPathContext.Provider value={pathActions}>
      <div
        className={`chat-view main-chat no-drag ${isMobile ? 'is-mobile ' : ''}${visible ? 'flex' : 'hidden'}`}
        // 性能探针（`perf-probe.js`）按它把采样归到具体会话：嵌在 DOM 里比让探针去问
        // 状态更省事，也不需要在页面里维护第二份「当前会话」。
        data-perf-session={visible && node?.sessionId ? node.sessionId : undefined}
        onPointerDownCapture={isMobile ? undefined : focusComposerFromShell}
        onPointerMoveCapture={isMobile ? undefined : trackShellPointerMove}
        onMouseUp={isMobile ? undefined : focusComposerFromShell}
        onContextMenu={openChatContextMenu}
        {...longPressHandlers(openChatContextMenu)}
      >
        <div className={`chat-conversation-layout${showEmpty ? ' chat-start' : ''}`}>
          <div className="chat-transcript-pane">
            <div
              ref={listRef}
              className="chat-scroll"
              onScroll={(event) => {
                const element = event.currentTarget
                const atBottom =
                  element.scrollHeight - element.scrollTop - element.clientHeight <
                  SCROLL_BOTTOM_THRESHOLD
                // 隐藏时浏览器会把 scrollTop 清成 0 并派发一次滚动事件（clientHeight 也是 0），
                // 那不是用户滚的，别拿它覆盖记下来的位置。
                if (element.clientHeight === 0) return
                stickToBottomRef.current = atBottom
                scrollStateRef.current = { top: element.scrollTop, stick: atBottom }
              }}
            >
              <div ref={transcriptRef} className="chat-transcript">
                {!historyLoaded && !historyLoadError && !previewRows && !messages.length && (
                  <div className="chat-loading" role="status">
                    正在加载会话…
                  </div>
                )}
                {historyLoadError && (
                  <div className="chat-loading chat-loading-error" role="alert">
                    <span>{historyLoadError}</span>
                    <Button
                      onClick={() => {
                        setHistoryLoadError('')
                        chatResyncRef.current?.retryNow()
                      }}
                    >
                      重试
                    </Button>
                  </div>
                )}
                {historyLoaded && loadedHistoryPage?.nextBefore && (
                  <div className="chat-loading" role="status">
                    <Button
                      disabled={loadingEarlier}
                      onClick={() => void loadEarlierHistory(findOpen)}
                    >
                      {loadingEarlier
                        ? findOpen
                          ? '正在加载全文…'
                          : '正在加载更早记录…'
                        : `加载更早记录（还有 ${loadedHistoryPage.start} 条）`}
                    </Button>
                    {historyPageError && <span>{historyPageError}</span>}
                  </div>
                )}
                {previewRows && (
                  <section aria-label="最近保存的消息预览" className="px-3 py-2">
                    {!historyLoadError && (
                      <div className="chat-loading" role="status">
                        已显示最近保存的消息，正在同步完整会话…
                      </div>
                    )}
                    {previewRows.map(({ role, text }, index) => (
                      <p
                        className={`my-2 whitespace-pre-wrap break-words text-sm ${role === 'user' ? 'bg-panel rounded-md px-3 py-2' : 'px-3 py-2'}`}
                        key={index}
                      >
                        <strong className="block text-xs text-fg-muted">
                          {role === 'user' ? '你' : 'Mica'}
                        </strong>
                        {text}
                      </p>
                    ))}
                  </section>
                )}
                {transcriptRows}
              </div>
            </div>
            {visible &&
              historyLoaded &&
              (promptMessages.length >= 2 || loadedHistoryPage?.nextBefore) && (
                <ChatPromptTimeline
                  key={nodeId}
                  prompts={promptMessages}
                  listRef={listRef}
                  onJump={jumpToPrompt}
                  hasOlder={Boolean(loadedHistoryPage?.nextBefore)}
                  loadingOlder={loadingEarlier}
                  historyError={historyPageError}
                  onLoadOlder={loadEarlierHistory}
                />
              )}
          </div>

          {findOpen && loadedHistoryPage?.nextBefore && (
            <div className="chat-find no-drag" role="status" data-no-chat-focus>
              <span>{historyPageError || '正在加载完整会话以供查找…'}</span>
              {historyPageError && (
                <Button disabled={loadingEarlier} onClick={() => void loadEarlierHistory(true)}>
                  重试
                </Button>
              )}
              <ArcoAction iconOnly aria-label="关闭查找" onClick={closeFind}>
                <IconX size={13} />
              </ArcoAction>
            </div>
          )}
          <ChatFind
            open={findOpen && !loadedHistoryPage?.nextBefore}
            focusSignal={findFocusSignal}
            preset={findPreset}
            presetSignal={findPreset ? `${findPreset.nonce}:${loadedHistoryPage?.start ?? 0}` : 0}
            targetRef={transcriptRef}
            onClose={closeFind}
          />

          {/* 输入条本身固定在最底下；日志、任务与 Ask 卡片统一放进上面的可滚动区。
            这些区域再长也只能挤压自己的滚动视口，不能把真正的输入框推出聊天区域。 */}
          <div ref={composerDockRef} className="chat-bottom-dock">
            {showEmpty && <h2 className="chat-start-title">今天想做点什么？</h2>}
            <div ref={bottomScrollRef} className="chat-bottom-scroll">
              <QueueDock
                items={activity.remoteRunning ? [] : displayQueue}
                preview={previewQueue}
                onRecall={recallQueued}
                recallingId={recallingQueueId}
                running={displayRunning}
              />
              {settingsSection && (
                <Suspense fallback={<DialogLoading onClose={() => setSettingsSection(null)} />}>
                  <SessionSettingsDialog
                    nodeId={nodeId}
                    sessionId={sessionIdRef.current}
                    cwd={cwd}
                    role={activeRole}
                    running={running || remoteRunning}
                    section={settingsSection}
                    onOpenPluginPanel={(id) => {
                      setPluginPanelOpen(id)
                      setPluginPanelSection('')
                      setSettingsSection(null)
                    }}
                    onClose={() => setSettingsSection(null)}
                  />
                </Suspense>
              )}
              <div ref={setPluginSummaryHost} />
              <AskDock
                ask={activity.remoteRunning ? null : displayAsk}
                visible={visible && !previewAsk}
                submitting={askSubmitting}
                onSubmit={submitAsk}
                onCancel={cancelAsk}
                onActivity={updateAskActivity}
              />
            </div>
            {/* 计划和后台任务固定在整个输入操作区之上：在 workspace 工具条、插件按钮
                和发送区之前，不跟对话滚动，也不被这些操作按钮挤到下面。 */}
            <div className="chat-status-dock">
              <div className="chat-task-grid" inert={Boolean(previewActivity)}>
                <TodoDock key={`${nodeId}:${activityTurnId}`} panel={todoPanel} />
                <SubagentStatusDock
                  tasks={activity.subagentTasks.filter((task) => keepsSubagentTaskRow(task))}
                  now={taskNow}
                  onOpen={(task) => openTaskDetail('subagent', task)}
                />
                <BackgroundTasksDock
                  tasks={activity.backgroundTasks.filter(keepsBackgroundTaskRow)}
                  now={taskNow}
                  onOpen={(task) => openTaskDetail('background', task)}
                  onKill={killBackgroundTask}
                  killingId={killingTaskId}
                />
                <WaitTasksDock
                  tasks={activity.waitTasks}
                  now={taskNow}
                  onOpen={(task) => openTaskDetail('wait', task)}
                />
              </div>
            </div>
            <div className="chat-composer-dock">
              <div
                className="chat-workspace-toolbar"
                role="group"
                aria-label="对话上下文与快捷操作"
                inert={window.mica.shareView ? true : undefined}
                aria-disabled={window.mica.shareView ? 'true' : undefined}
              >
                {foreignSession ? (
                  <span
                    className="chat-session-origin is-foreign"
                    title={`这条会话由「${foreignLabel}」创建，只能在那里继续`}
                  >
                    其他机器：{foreignLabel}
                  </span>
                ) : null}
                <PluginComposerControls
                  session={{
                    id: nodeId,
                    sessionId: node?.sessionId || null,
                    cwd
                  }}
                  visible={pageVisible}
                  isMobile={isMobile}
                  appendText={appendComposerText}
                  onOpenPluginSettings={onOpenPluginSettings}
                />
                {(workspaceActions || showEmpty) && <>{workspaceActions}</>}
                {/* 「扩展能力」：等同输入框里打 `/`，把 Skill / MCP / 插件条目的浮层叫出来。
                    外部点击判定放行这枚按钮：它自己负责开合，被先关掉再打开就等于关不上。 */}
                <ArcoAction
                  ref={capabilitiesButtonRef}
                  type="button"
                  data-popover-trigger="completion"
                  iconOnly={isMobile}
                  className="chat-context-action"
                  aria-label="扩展能力"
                  title="扩展能力（/）"
                  aria-expanded={completion?.kind === 'skill'}
                  onClick={startCapabilityCompletion}
                >
                  <IconPuzzle size={isMobile ? 18 : 15} />
                  {!isMobile && <span>扩展能力</span>}
                </ArcoAction>
                <PluginQuickBar
                  summaryHost={pluginSummaryHost}
                  onPlansChange={setSidebarPlans}
                  onComposerTagsChange={setComposerTags}
                  running={running}
                  nodeId={nodeId}
                  sessionId={node?.sessionId || sessionIdRef.current || null}
                  cwd={cwd}
                  role={activeRole}
                  visible={visible}
                  openPlugin={pluginPanelOpen}
                  focusSection={pluginPanelSection}
                  onTogglePanel={(id, section) => {
                    setPluginPanelOpen(id)
                    setPluginPanelSection(section || '')
                  }}
                  onCompose={composeFromPlugin}
                  onLaunchSession={requestPluginSession}
                  onDialog={setPluginDialog}
                  onOpenPath={(path, line, options) => {
                    closePluginPanel()
                    onOpenFileRef.current?.(path, line ? { line } : {}, options)
                  }}
                  onOpenReview={(review) => {
                    closePluginPanel()
                    onOpenReviewRef.current?.(review)
                  }}
                  onOpenPage={(pluginId, search) => {
                    closePluginPanel()
                    onOpenPageRef.current?.(pluginId, search)
                  }}
                />
              </div>
              <div
                className={`chat-composer ${displayRunning ? 'chat-composer-running' : ''} ${queueReady ? 'chat-composer-queue' : ''}`}
                style={
                  !isMobile && composerMinHeight != null
                    ? {
                        '--chat-composer-min-h': `${composerMinHeight}px`,
                        '--chat-composer-max-h': `${Math.max(composerMinHeight, 180)}px`
                      }
                    : undefined
                }
              >
                {!isMobile && (
                  <button
                    type="button"
                    className="chat-composer-resizer"
                    aria-label="拖动调整输入框高度"
                    title="拖动调整输入框高度"
                    onPointerDown={startComposerResize}
                  >
                    <IconDots size={14} stroke={1.6} />
                  </button>
                )}
                {queueReady ? (
                  <span className="chat-composer-frame-label">本次工具调用结束后发送</span>
                ) : null}
                <input
                  ref={attachInputRef}
                  type="file"
                  multiple
                  className="sr-only"
                  aria-hidden="true"
                  tabIndex={-1}
                  onChange={(event) => {
                    const files = Array.from(event.target.files || [])
                    // 先取走 FileList 再清空，否则同一个文件不会二次触发 change
                    event.target.value = ''
                    void attachFiles(files)
                  }}
                />
                {isMobile && contextTags}
                <div className="chat-composer-attachments">
                  <ComposerImageStrip
                    text={input}
                    pending={imagePastePending}
                    uploads={Object.values(attachmentUploads)}
                    onPreview={(source, alt) => setImagePreview({ source, alt })}
                  />
                  <ComposerQuoteStrip text={input} onRemove={removeQuoteFromComposer} />
                </div>
                <ChatComposer
                  key={nodeId}
                  role={activeRole}
                  value={input}
                  isMobile={isMobile}
                  disabled={Boolean(readonlyReason)}
                  placeholder={
                    readonlyReason ||
                    (displayRunning
                      ? '消息会在下一个工具调用迭代后发送'
                      : showEmpty
                        ? '描述你想做的事…'
                        : '继续对话…')
                  }
                  composerRef={composerRef}
                  onFocus={handleComposerFocus}
                  onChange={(nextValue) => {
                    draftsRef.current.set(nodeId, nextValue)
                    historyCursorRef.current = -1
                    setInput(nextValue)
                  }}
                  onPaste={(event) => {
                    // 图片转 `[Image](路径)`，文件（文件夹 / Excel…）转成它的绝对路径
                    void pasteIntoComposer(event, {
                      insertText: insertComposerText,
                      notify: appendNotice,
                      onImagePasteStart: beginImagePaste,
                      onImagePasteEnd: endImagePaste
                    })
                  }}
                  onDragOver={(event) => {
                    // 从访达拖文件进来是「把它的路径填进输入框」，和粘贴同一条规则；
                    // 不让这一步 preventDefault，Electron 会把整个窗口导航到 file://
                    if (event.dataTransfer.types.includes('Files')) {
                      event.preventDefault()
                      event.dataTransfer.dropEffect = 'copy'
                      return
                    }
                    if (event.dataTransfer.types.includes('application/x-mica-session')) {
                      event.preventDefault()
                      event.dataTransfer.dropEffect = 'copy'
                    }
                  }}
                  onDrop={(event) => {
                    const dropped = Array.from(event.dataTransfer.files || [])
                    if (dropped.length) {
                      event.preventDefault()
                      // 路径只有外壳的隔离桥拿得到（`File.path` 从 Electron 32 起已删除），
                      // 拿不到时的降级规则见 composer-drop.js；一条都拿不到就如实提示。
                      const paths = droppedFilePaths({
                        files: dropped,
                        uriList: event.dataTransfer.getData('text/uri-list'),
                        resolve: window.micaClient?.filePath
                      })
                      const text = composerDropText(dropped, paths)
                      if (text) insertComposerText(text)
                      else appendNotice('拿不到拖进来的文件路径，请手动输入', 'error')
                      return
                    }
                    const text = event.dataTransfer.getData('application/x-mica-session')
                    if (!text) return
                    event.preventDefault()
                    insertComposerText(text)
                  }}
                  onKeyDown={(event) => {
                    // 补全打开时优先吃掉方向键/Enter/Tab/Esc，避免直接发送或移动光标
                    if (completion && event.key === 'Escape') {
                      event.preventDefault()
                      dismissCompletion()
                      return
                    }
                    if (completion && visibleCompletionItems.length > 0) {
                      if (event.key === 'ArrowDown') {
                        event.preventDefault()
                        setCompletionIndex(
                          (value) =>
                            (Math.min(value, visibleCompletionItems.length - 1) + 1) %
                            visibleCompletionItems.length
                        )
                        return
                      }
                      if (event.key === 'ArrowUp') {
                        event.preventDefault()
                        setCompletionIndex(
                          (value) =>
                            (Math.min(value, visibleCompletionItems.length - 1) -
                              1 +
                              visibleCompletionItems.length) %
                            visibleCompletionItems.length
                        )
                        return
                      }
                      if (
                        (event.key === 'Enter' || event.key === 'Tab') &&
                        !event.shiftKey &&
                        !event.nativeEvent.isComposing
                      ) {
                        event.preventDefault()
                        selectCompletion(
                          visibleCompletionItems[
                            Math.min(completionIndex, visibleCompletionItems.length - 1)
                          ]
                        )
                        return
                      }
                    }
                    if (
                      event.key === 'ArrowLeft' &&
                      event.shiftKey &&
                      !event.altKey &&
                      !event.ctrlKey &&
                      !event.metaKey &&
                      // 与 CLI 的 TerminalInput 同一条规则：输入框为空时 shift + ← 才是
                      // 「撤回排队消息」，非空时留给输入框自己扩展选区。
                      input.length === 0 &&
                      queuedDisplayItems.length > 0 &&
                      !event.nativeEvent.isComposing
                    ) {
                      event.preventDefault()
                      void recallQueued()
                      return
                    }
                    // 输入历史只由 Alt+↑/↓ 触发；单独的 ↑/↓ 交给输入框自己移动光标
                    // （多行输入里逐行上下移动，不做「到首/末行就翻历史」的隐式切换）。
                    if (event.altKey && event.key === 'ArrowUp' && !event.nativeEvent.isComposing) {
                      event.preventDefault()
                      navigateInputHistory(-1)
                      return
                    }
                    if (
                      event.altKey &&
                      event.key === 'ArrowDown' &&
                      !event.nativeEvent.isComposing
                    ) {
                      event.preventDefault()
                      navigateInputHistory(1)
                      return
                    }
                    if (event.key === 'Tab' && !event.nativeEvent.isComposing) {
                      const tabAction = resolveComposerTabAction({
                        shiftKey: event.shiftKey,
                        queueReady
                      })
                      if (tabAction === 'queue') {
                        event.preventDefault()
                        send(null, { queueMode: 'after_iteration' })
                        return
                      }
                      if (tabAction === 'cycle-role') {
                        event.preventDefault()
                        openPicker('role')
                        return
                      }
                    }
                    if (
                      event.key === 'Enter' &&
                      !event.shiftKey &&
                      !event.nativeEvent.isComposing
                    ) {
                      event.preventDefault()
                      // 忙时排队只有一种时机：after_iteration（在下一个工具调用迭代
                      // 边界注入当前 turn）。与 Tab/Shift+Tab 排队同一条路径，不再等
                      // 整个 turn 结束才作为下一条消息发出。
                      send(null, running ? { queueMode: 'after_iteration' } : undefined)
                    }
                  }}
                />
                <div className="chat-composer-actions">
                  <div className="composer-input-tools">
                    <div
                      ref={moreRoot}
                      className="chat-composer-more"
                      onPointerEnter={(event) => {
                        if (isMobile || event.pointerType === 'touch' || picker || completion) return
                        clearTimeout(moreHoverTimer.current)
                        moreHoverTimer.current = setTimeout(
                          () => setMoreOpen((mode) => mode || 'hover'),
                          140
                        )
                      }}
                      onPointerLeave={(event) => {
                        if (event.pointerType === 'touch') return
                        clearTimeout(moreHoverTimer.current)
                        moreHoverTimer.current = setTimeout(
                          () => setMoreOpen((mode) => (mode === 'hover' ? null : mode)),
                          180
                        )
                      }}
                    >
                      <ArcoAction
                        ref={moreTrigger}
                        type="button"
                        iconOnly
                        className={`chat-composer-more-trigger${moreVisible ? ' is-active' : ''}`}
                        title="添加附件或使用插件"
                        aria-label="更多"
                        aria-haspopup="menu"
                        aria-expanded={moreVisible}
                        data-popover-trigger="composer-more"
                        onKeyDown={(event) => {
                          if (event.key !== 'ArrowDown') return
                          event.preventDefault()
                          clearTimeout(moreHoverTimer.current)
                          setMoreOpen('keyboard')
                        }}
                        onClick={(event) => {
                          clearTimeout(moreHoverTimer.current)
                          if (isMobile && moreVisible) return closeMore()
                          const next = event.detail === 0 ? 'keyboard' : 'pinned'
                          setMoreOpen((mode) => (mode && mode !== 'hover' ? null : next))
                        }}
                      >
                        <IconPlus size={isMobile ? 18 : 13} />
                      </ArcoAction>
                      {mobileChoices ? (
                        <MobileComposerChoices
                          key={mobilePanel ? `panel:${mobilePanel.id}` : 'role'}
                          {...mobileChoices}
                          onBack={() => {
                            closeMore()
                            setMoreOpen('pinned')
                          }}
                          onClose={closeMore}
                        />
                      ) : moreOpen ? (
                        <MenuList
                          className="chat-composer-more-menu mica-picker-surface"
                          aria-label="添加附件或使用插件"
                          autoFocus={moreOpen === 'keyboard'}
                          onClose={() => {
                            closeMore()
                            moreTrigger.current?.focus({ preventScroll: true })
                          }}
                        >
                          <MenuItem
                            icon={<IconPaperclip size={15} />}
                            className="mica-picker-row"
                            onClick={() => {
                              closeMore()
                              attachInputRef.current?.click()
                            }}
                          >
                            <span className="mica-picker-label">添加附件</span>
                          </MenuItem>
                          <MenuItem
                            icon={<IconAdjustments size={15} />}
                            className="mica-picker-row"
                            disabled={shareView}
                            title={shareView ? '分享链接中不能调整会话设置' : undefined}
                            onClick={() => {
                              if (shareView) return
                              closeMore()
                              setSettingsSection('capabilities')
                            }}
                          >
                            <span className="mica-picker-label">会话设置</span>
                          </MenuItem>
                          <div
                            className="chat-composer-submenu-anchor"
                            onPointerEnter={(event) => {
                              if (isMobile || shareView || roleLocked || event.pointerType === 'touch') return
                              scheduleRoleSubmenu(
                                event.currentTarget.firstElementChild || event.currentTarget
                              )
                            }}
                            onPointerLeave={(event) => {
                              if (isMobile || event.pointerType === 'touch') return
                              scheduleCloseMoreSubmenu()
                            }}
                          >
                            <MenuItem
                              icon={<PluginIcon name="mascot-role-switch" variant="brand" size={16} />}
                              className="mica-picker-row"
                              disabled={shareView || roleLocked}
                              title={
                                shareView
                                  ? '分享链接中不能切换角色'
                                  : roleLocked
                                    ? `角色已确定为「${activeRole}」，本会话内不能更改`
                                    : undefined
                              }
                              aria-haspopup="menu"
                              aria-expanded={moreSubmenu?.kind === 'role'}
                              onClick={(event) => {
                                if (shareView) return
                                if (isMobile) {
                                  closeMore()
                                  openPicker('role')
                                  return
                                }
                                event.stopPropagation()
                                // 悬停已经把它展开了：点击只保持展开，不再切换关闭（移开指针自己会收）。
                                if (moreSubmenu?.kind === 'role') return
                                openRoleSubmenu(event.currentTarget, { notifyBlocked: true })
                              }}
                            >
                              <span className="mica-picker-label">
                                {isMobile && roleLocked ? `已固定 · ${activeRole}` : '切换角色'}
                              </span>
                              <IconChevronRight
                                size={14}
                                className="chat-composer-submenu-caret"
                                aria-hidden="true"
                              />
                            </MenuItem>
                          </div>
                          {/* 插件面板的入口在这里也要有：工具栏只在插件给了快捷按钮
                          时才出现，而「配置」这类常见用途不一定需要一个常驻按钮。入口来自清单
                          （`desktop.panel`），宿主不认识任何具体插件。 */}
                          {pluginPanels
                            .filter((panel) => panel.menu !== false)
                            .map((panel) =>
                              panel.submenu ? (
                                <div
                                  key={`panel-${panel.id}`}
                                  className="chat-composer-submenu-anchor"
                                  onPointerEnter={(event) => {
                                    if (shareView || isMobile || event.pointerType === 'touch') return
                                    scheduleMoreSubmenu(
                                      panel,
                                      event.currentTarget.firstElementChild || event.currentTarget
                                    )
                                  }}
                                  onPointerLeave={(event) => {
                                    if (isMobile || event.pointerType === 'touch') return
                                    scheduleCloseMoreSubmenu()
                                  }}
                                >
                                  <MenuItem
                                    icon={<PluginIcon name={panel.icon} variant="brand" size={16} />}
                                    className="mica-picker-row"
                                    disabled={shareView}
                                    title={shareView ? '分享链接中不能打开插件面板' : undefined}
                                    aria-haspopup="menu"
                                    aria-expanded={moreSubmenu?.panelId === panel.id}
                                    onClick={(event) => {
                                      if (shareView) return
                                      event.stopPropagation()
                                      // 悬停已经把它展开了：点击只保持展开，不再切换关闭（移开指针自己会收）。
                                      if (moreSubmenu?.panelId === panel.id) return
                                      openMoreSubmenu(panel, event.currentTarget)
                                    }}
                                  >
                                    <span className="mica-picker-label">{panel.label}</span>
                                    <IconChevronRight
                                      size={14}
                                      className="chat-composer-submenu-caret"
                                      aria-hidden="true"
                                    />
                                  </MenuItem>
                                </div>
                              ) : (
                                <MenuItem
                                  key={`panel-${panel.id}`}
                                  icon={<PluginIcon name={panel.icon} variant="brand" size={16} />}
                                  className="mica-picker-row"
                                  disabled={shareView}
                                  title={shareView ? '分享链接中不能打开插件面板' : undefined}
                                  onClick={() => {
                                    if (shareView) return
                                    closeMore()
                                    // 入口自己就是一个动作时不打开抽屉（「手机访问」只弹二维码）。
                                    if (panel.openAction) {
                                      void runPanelEntryAction(panel)
                                      return
                                    }
                                    setPluginPanelOpen(panel.id)
                                    setPluginPanelSection('')
                                  }}
                                >
                                  {/* 图标来自插件清单：所有面板都画同一个插头时，「手机访问」和
                                「SSH」在菜单里就只剩文字能区分。 */}
                                  <span className="mica-picker-label">{panel.label}</span>
                                </MenuItem>
                              )
                            )}
                        </MenuList>
                      ) : null}
                      {!isMobile && moreOpen && moreSubmenu
                        ? createPortal(
                            <div
                              ref={moreSubmenuRef}
                              onPointerEnter={(event) => {
                                if (event.pointerType === 'touch') return
                                clearTimeout(moreSubmenuOpenTimer.current)
                                clearTimeout(moreSubmenuCloseTimer.current)
                              }}
                              onPointerLeave={(event) => {
                                if (event.pointerType === 'touch') return
                                scheduleCloseMoreSubmenu()
                              }}
                            >
                              <FloatingMenu
                                x={moreSubmenu.x}
                                y={moreSubmenu.y}
                                minWidth={248}
                                ignoreSelector=".chat-composer-more, .chat-composer-submenu"
                                onClose={closeMoreSubmenu}
                              >
                                <MenuList
                                  className="chat-composer-submenu"
                                  aria-label={moreSubmenu.kind === 'role' ? '切换角色' : '二级菜单'}
                                  onClose={closeMoreSubmenu}
                                >
                                  {moreSubmenu.loading ? (
                                    <span className="plugin-menu-loading">正在读取…</span>
                                  ) : moreSubmenu.items.length === 0 ? (
                                    <span className="plugin-menu-loading">
                                      {moreSubmenu.note || '暂时没有可选项'}
                                    </span>
                                  ) : (
                                    moreSubmenu.items.map((item, index) => (
                                      <MenuItem
                                        key={`${item.action}:${item.key || ''}:${index}`}
                                        className="mica-picker-row"
                                        disabled={item.disabled === true}
                                        danger={item.tone === 'danger'}
                                        icon={item.selected ? <IconCheck size={14} /> : undefined}
                                        onClick={() => {
                                          if (moreSubmenu.kind === 'role') {
                                            if (shareView || item.disabled === true) return
                                            closeMoreSubmenu()
                                            closeMore()
                                            chooseRole(item.key)
                                            return
                                          }
                                          const panel = pluginPanels.find(
                                            (entry) => entry.id === moreSubmenu.panelId
                                          )
                                          if (panel) void runMoreSubmenuItem(panel, item)
                                        }}
                                      >
                                        <span className="mica-picker-label chat-composer-submenu-label">
                                          {item.label}
                                        </span>
                                        {item.hint && (
                                          <span className="chat-composer-submenu-hint">{item.hint}</span>
                                        )}
                                      </MenuItem>
                                    ))
                                  )}
                                </MenuList>
                              </FloatingMenu>
                            </div>,
                            document.body
                          )
                        : null}
                    </div>
                    {!isMobile && (activeRole !== 'default' || picker?.kind === 'role') && (
                      <ComposerRolePicker
                        value={activeRole}
                        open={picker?.kind === 'role'}
                        catalog={picker?.kind === 'role' ? picker : null}
                        disabled={running}
                        locked={roleLocked}
                        onClear={roleClearable ? clearRole : undefined}
                        onVisibleChange={(visible) =>
                          visible ? openPicker('role') : closePicker()
                        }
                        onSelect={(value) => selectPickerOption({ value })}
                        onEscape={() => closePicker({ key: 'Escape' })}
                      />
                    )}
                    {!isMobile && contextTags}
                  </div>
                  <div className="composer-execute-tools">
                    {/* 模型与推理强度是两个独立选项，各自一枚选择器，用量是它右边那行 `79.5K (cached 99%, ctx 8%)`。 */}
                    <ComposerModelPicker
                      isMobile={isMobile}
                      value={activeModel}
                      open={picker?.kind === 'model'}
                      // 两列目录常驻（`modelCatalog`），只有加载态与报错跟着浮层走：
                      // 收起浮层时把目录一起清掉，收起动画里就会闪一下「没有可用模型」。
                      catalog={{
                        options: modelCatalog.options,
                        loading: picker?.kind === 'model' && Boolean(picker.loading),
                        error: picker?.kind === 'model' ? picker.error : ''
                      }}
                      // 推理强度并进同一个面板的右栏：一次展开就能把模型和档位都定了，
                      // 不用再点旁边那枚按钮；旁边的按钮仍然保留为直接改档位的入口。
                      efforts={activeEffortLevels}
                      effort={activeEffortLabel}
                      onSelectEffort={applyEffort}
                      disabled={running}
                      onVisibleChange={(visible) => (visible ? openPicker('model') : closePicker())}
                      onSelect={selectPickerOption}
                      onEscape={() => closePicker({ key: 'Escape' })}
                    />
                    <ChatContextUsage
                      key={nodeId}
                      isMobile={isMobile}
                      sessionId={node?.sessionId || sessionIdRef.current}
                      estimated={meta?.contextUsage?.estimated}
                      revision={meta?.revision}
                      usedTokens={contextTokens}
                      windowSize={windowSize}
                      cachedPct={cachedPct}
                      tokenClass={tokenClass}
                      ctxClass={ctxClass}
                      onOpenDetail={sessionIdRef.current ? () => setContextDetail(true) : undefined}
                    />
                    {displayRunning ? (
                      <>
                        {queueReady && (
                          <ArcoAction
                            type="button"
                            iconOnly
                            className="composer-submit chat-composer-queue-send"
                            title="加入发送队列（Enter）"
                            aria-label="加入发送队列"
                            onClick={() => send(null, { queueMode: 'after_iteration' })}
                          >
                            <IconArrowUp size={isMobile ? 21 : 17} stroke={2} />
                          </ArcoAction>
                        )}
                        <ArcoAction
                          type="button"
                          iconOnly
                          className="chat-composer-stop"
                          title={waitingForTurnStart ? '正在建立会话' : '停止生成'}
                          aria-label="停止生成"
                          disabled={!running || waitingForTurnStart || stopping}
                          onClick={stop}
                        >
                          {stopping ? (
                            <IconLoader2 size={13} className="animate-spin" />
                          ) : (
                            <IconSquareFilled size={12} />
                          )}
                        </ArcoAction>
                      </>
                    ) : (
                      <ArcoAction
                        type="button"
                        iconOnly
                        className="composer-submit"
                        title={remoteRunning ? '该会话正在另一个进程里运行' : isMobile ? '发送' : '发送（Enter）'}
                        aria-label="发送"
                        disabled={!input.trim() || remoteRunning || Boolean(readonlyReason)}
                        onClick={send}
                      >
                        <IconArrowUp size={isMobile ? 18 : 17} stroke={2} />
                      </ArcoAction>
                    )}
                  </div>
                </div>
              </div>
              {imagePreview && (
                <ImagePreviewModal
                  source={imagePreview.source}
                  alt={imagePreview.alt}
                  onClose={() => setImagePreview(null)}
                  onReveal={pathActions.reveal}
                  /* 图片预览已经是弹窗了，这里的「在编辑器中打开」要落到完整编辑器
                     （FilesView 里的图片页签也是快速预览），不要再叠一层预览弹窗。 */
                  onOpenFile={(path) => onOpenFileRef.current?.(path, {})}
                />
              )}
              {statusLine}
            </div>
          </div>
        </div>
        {/* 补全浮层放在 `.chat-conversation-layout` 之外：那层是容器查询的容器（布局
            containment），`position: fixed` 的孩子会以它为坐标系，量出来的按钮位置就不对了。
            它贴着工具栏上被点的那个按钮向上展开，和「项目」「Git 分支」同一个选择器外壳。 */}
        {completion && !picker && (
          <ComposerCompletionPalette
            title={
              completion.kind === 'skill'
                ? completionPluginOpen
                  ? '插件能力'
                  : '扩展能力'
                : '引用文件'
            }
            options={visibleCompletionItems}
            activeIndex={Math.min(completionIndex, Math.max(0, visibleCompletionItems.length - 1))}
            onActiveIndex={setCompletionIndex}
            onSelect={selectCompletion}
            filter={completionFilter}
            onFilter={
              completion.kind === 'skill'
                ? (kind) => {
                    setCompletionFilter(kind)
                    setCompletionIndex(0)
                  }
                : undefined
            }
            emptyText={completionEmptyText(completion.kind, completionLoading, completionFailed)}
            anchorRef={
              completion.kind === 'skill' && completion.fromButton ? capabilitiesButtonRef : null
            }
            fallbackRef={composerDockRef}
            // 点浮层与输入条之外的地方收起；输入条要留着，因为补全时还得继续打字。
            onDismiss={dismissCompletion}
            onBack={
              completion.kind === 'skill' && completionPluginOpen
                ? () => {
                    setCompletionPluginOpen(false)
                    setCompletionIndex(0)
                  }
                : null
            }
            ignoreRef={composerDockRef}
          />
        )}
        {contextDetail && (
          <Suspense fallback={<DialogLoading onClose={() => setContextDetail(false)} />}>
            <ContextDetailDialog
              sessionId={sessionIdRef.current}
              onClose={() => setContextDetail(false)}
            />
          </Suspense>
        )}
        {turnTimingOpen ? (
          <Suspense fallback={<DialogLoading onClose={() => setTurnTimingOpen(false)} />}>
            <TurnTimingDialog
              sessionId={sessionIdRef.current}
              liveRound={liveTimingRound}
              now={turnTimingNow}
              onClose={() => setTurnTimingOpen(false)}
            />
          </Suspense>
        ) : null}
        {sessionDetailOpen && sessionIdRef.current
          ? createPortal(
              <Suspense fallback={null}>
                <SessionDetailModal
                  sessionId={sessionIdRef.current}
                  onClose={() => setSessionDetailOpen(false)}
                />
              </Suspense>,
              document.body
            )
          : null}
        {taskDetail?.kind === 'subagent' && (
          <SubagentDetailModal
            runKey={runKey}
            task={taskDetail.task}
            onClose={closeTaskDetail}
            onStop={stopSubagent}
            onRestart={restartSubagent}
            onOpenInEditor={openToolDocument}
          />
        )}
        {taskDetail?.kind === 'background' && (
          <BackgroundTaskModal
            runKey={runKey}
            task={taskDetail.task}
            onClose={closeTaskDetail}
            onKill={killBackgroundTask}
            onOpenInEditor={openToolDocument}
          />
        )}
        {taskDetail?.kind === 'wait' && (
          <WaitTaskModal
            // 等待记录每秒重推一次：能查到就用最新的那份，查不到（刚结束/被回收）
            // 就用点开时的快照，弹窗不会突然空白。
            task={waitTasks.find((item) => item.id === taskDetail.task.id) || taskDetail.task}
            now={taskNow}
            onClose={closeTaskDetail}
          />
        )}
        {activityDetailMessage?.kind === 'tool' && (
          <ToolDetailDialog
            tool={activityDetailMessage.tool}
            onOpenInEditor={openToolDocument}
            onClose={() => setActivityDetailId(null)}
          />
        )}
        {contextMenu && (
          <ChatContextMenu
            menu={contextMenu}
            onAction={runContextMenuAction}
            onClose={closeContextMenu}
            commitRunning={commitRunning}
            pluginItems={sessionMenuPlugins}
          />
        )}
        {selectionBar && (
          <ChatSelectionBar
            bar={selectionBar}
            copied={selectionCopied}
            onQuote={() => {
              quoteMessage(selectionBar)
              window.getSelection?.()?.removeAllRanges?.()
              setSelectionBar(null)
            }}
            onCopy={() => {
              void copyText(selectionBar.text).then(setSelectionCopied)
            }}
          />
        )}
        {/* 插件声明的对话右侧面板（清单 `desktop.panel`）：抽屉挂在 `.chat-view` 直属
            子节点上（不是输入条里），入口是输入框上方那排快捷按钮。角色条件由插件
            在清单里声明，宿主只按当前会话角色过滤。 */}
        <PluginPanels
          nodeId={nodeId}
          sessionId={node?.sessionId || sessionIdRef.current || null}
          cwd={cwd}
          role={activeRole}
          visible={visible}
          openPlugin={pluginPanelOpen}
          focusSection={pluginPanelSection}
          onClose={closePluginPanel}
          onCompose={composeFromPlugin}
          onLaunchSession={requestPluginSession}
          onDialog={setPluginDialog}
          // 打开文件之后面板要收起来：文件落在主区，面板再盖着就成了「点完没反应」。
          onOpenPath={(path, line, options) => {
            closePluginPanel()
            onOpenFileRef.current?.(path, line ? { line } : {}, options)
          }}
          onOpenReview={(review) => {
            closePluginPanel()
            onOpenReviewRef.current?.(review)
          }}
          onOpenPage={(pluginId, search) => {
            closePluginPanel()
            onOpenPageRef.current?.(pluginId, search)
          }}
        />
        {pluginTask && (
          <PluginTaskDialog
            task={pluginTask}
            onChange={changePluginTaskPrompt}
            onConfirm={confirmPluginTask}
            onClose={closePluginTask}
          />
        )}
        {pluginDialog && (
          <PluginTableDialog
            dialog={pluginDialog}
            onClose={closePluginDialog}
            onOpenPluginSettings={onOpenPluginSettings}
            onOpenPluginPanel={(pluginId) => {
              setPluginPanelOpen(pluginId)
              setPluginPanelSection('')
            }}
            onAction={(action) =>
              void runPanelEntryAction(
                { id: pluginDialog.pluginId, label: pluginDialog.title },
                action.id,
                action.key,
                { closeDialog: true }
              )
            }
          />
        )}
      </div>
    </ChatPathContext.Provider>
  )
}

/**
 * 状态行显示哪个档位：只显示「这一轮真正会发出去」的那一档。
 *
 * - 拿不到模型档位（模型列表还没加载/模型不在列表里）：照原样显示，不猜；
 * - 模型声明了没有任何档位：发不出推理参数，显示 `—`；
 * - 当前档位不属于这个模型：host 每轮会收敛到模型自己的默认档位，这里提前显示同一结果。
 */
export function resolveDisplayedEffort(effort, levels, defaultEffort) {
  if (!Array.isArray(levels)) return effort || '—'
  if (levels.length === 0) return '—'
  if (levels.includes(effort)) return effort
  return defaultEffort && levels.includes(defaultEffort) ? defaultEffort : '—'
}
