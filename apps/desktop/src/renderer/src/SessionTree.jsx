import { lazyView } from './lazy-view'
import { memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { observeSessionEdges, SessionBlocks } from './SessionBlocks'
import { createPortal } from 'react-dom'
import { ArcoAction, Input, SelectionRail, resolvePluginIcon } from '@mica-config-ui/web'
import {
  IconActivity,
  IconArrowBackUp,
  IconCheck,
  IconCopy,
  IconFolderMinus,
  IconFolderPlus,
  IconGitFork,
  IconInfoCircle,
  IconMessagePlus,
  IconPinnedOff,
  IconPuzzle,
  IconShare,
  IconTrash,
  IconChevronRight,
  IconDots,
  IconFileText,
  IconFolder,
  IconFolderOpen,
  IconFolders,
  IconListTree,
  IconLoader2,
  IconPencil,
  IconPin,
  IconPlus,
  IconSearch,
  IconTerminal2,
  IconX
} from '@tabler/icons-react'
import {
  ConversationMenu,
  ConversationMenuRow,
  ConversationMenuSeparator,
  conversationMenuSurface,
  submenuPosition
} from './ConversationMenu'
import { activeTimeLabel, relativeTimeShort } from './relative-time'
import Collapse from './Collapse'
import {
  collectGroupStates,
  isSubagentSession,
  liveSessionRowState,
  mergeRowStates
} from './session-state'
import { sessionSourceAppearance } from './session-source'
import '../assets/session-tree.css'
import {
  byUpdatedDesc,
  groupRowDrop,
  orderSessions,
  resolveDrop,
  rowDropPosition,
  sessionRowDropPosition
} from './session-dnd'
import { groupRecentRows } from './recent-buckets'
import { useSessionLayout } from './use-session-layout'
import {
  cwdLabel,
  ACTIVITY_LABELS,
  sessionFocusView,
  filterSessionsByMachine,
  sessionFilterMode
} from './session-filter'
import { orderRecentDrafts } from './recent-drafts'
import { planSessionReveal } from './session-reveal'
import { SessionFilterPopover } from './SessionFilterPopover'
import { SessionTimeRange } from './SessionTimeRange'
import {
  nestSessions,
  paginateSessionTrees,
  sessionDescendants,
  sessionRoots
} from './session-nesting'
import {
  documentMenuItems,
  draftMenuItems,
  renameTargetOf,
  sessionDragText,
  sessionMenuItems,
  withExtraMenuItems
} from './session-menu'
import { copyText } from './transport'
import { parseSessionMenuAction } from './session-menu-plugins'
import {
  annotationBadges,
  annotationMenuItems,
  annotationOptionUsage,
  hiddenBadgeCount,
  parseAnnotationAction,
  planAddAnnotationOption,
  planRemoveAnnotationOption,
  toggleTarget,
  visibleBadges
} from './session-annotations'
import { confirmAction } from './desktop-dialog'
import {
  childGroups,
  collectGroupDigests,
  inheritedSessionSection,
  sessionSectionOf,
  sessionsByGroup
} from './session-projects'
import { longPressHandlers } from './hooks'
import { useSharedState } from './ui-state'
import {
  DEFAULT_SESSION_TREE_UI_STATE,
  SESSION_TREE_FILTER_PREVIEW_LIMIT,
  SESSION_TREE_UI_STATE_KEY,
  normalizeSessionTreeUiState,
  updateSessionTreeUiState
} from './session-tree-state'
import {
  SESSION_SEARCH_RESULT_LIMIT,
  SESSION_SEARCH_SCOPES,
  buildDraftSearchResults,
  buildSessionSearchResults,
  contentMatchMap,
  rankSearchItems,
  sessionSearchScope,
  sessionTimeSinceMs,
  tokenizeSearchQuery
} from './session-search'

const SessionDetailModal = lazyView(
  () => import('./stats/SessionDetailModal'),
  'SessionDetailModal',
  { overlay: true }
)

const rowClassBase =
  'session-tree-row relative flex min-h-6 cursor-pointer gap-1.5 pr-2 text-sm leading-5'

const rowClass = `${rowClassBase} items-center`

// 搜索结果里的会话多一行正文片段（内容命中的证据）。两行不能靠后写的 items-start 覆盖
// items-center：Tailwind 工具类的胜负由生成顺序决定，不认源码顺序，所以另起一个常量。
const rowClassTall = `${rowClassBase} items-start py-1`

const groupRowClass =
  'session-tree-row session-group-row relative flex min-h-6 cursor-pointer items-center gap-1.5 pr-2 text-[12.5px] font-medium leading-5 tracking-wide text-fg-strong'

/**
 * 落点提示不用描边：整行浅底表示「进到这里」（换分区 / 嵌套），行间一条圆角细条表示
 * 「插到这一行前后」。边框式的单边高亮会被读成「这一行被选中了」，说的是另一件事。
 *
 * 浅底带 `!`（important）：命中反馈优先于行本身的选中、悬停与定位闪烁。
 */
const dropIntoClass = 'bg-info/20! text-fg-max'

function DropBar({ position }) {
  if (position !== 'before' && position !== 'after') return null
  return (
    <span
      aria-hidden="true"
      className={`session-drop-bar pointer-events-none absolute inset-x-1 h-0.5 rounded-full bg-info ${
        position === 'before' ? 'top-0' : 'bottom-0'
      }`}
    />
  )
}

/** 这次落点是「进到这里」（换分区 / 嵌套），而不是插到某一行前后 */
const isIntoDrop = (over) => !!over && over.position !== 'before' && over.position !== 'after'

const RECENT_PAGE_SIZE = 10

// 快捷筛选生效时同样分页：最宽的 24 小时档在忙起来的一天里也能有几十条，一次性画完
// 既拖慢首次渲染又让「Show more」的规则和 Recent 分成两套。一次放 30 条根会话。
const FILTER_PAGE_SIZE = 30

/**
 * 筛选窗口是**滚动**的（最近 24 小时 / 3 天……），「现在」得自己往前走：`Date.now()` 写在
 * `useMemo` 里等于冻在列表上一次变化的那一刻。一分钟足够——最细的档位是 24 小时，这点偏差
 * 看不出来，而侧栏不该为了一个筛选项长期每秒醒来。
 */
const FILTER_NOW_TICK_MS = 60_000

/** 侧栏里「就是这一条」的闪烁时长：够看清位置，又不至于一直亮着抢注意力。 */
const REVEAL_FLASH_MS = 1600

/** 行上的定位键 → 选择器。会话 id / 草稿节点 id 都是 ASCII，保险起见仍过一遍转义。 */
function revealRowSelector(key) {
  const escaped =
    typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(key)
      : String(key).replace(/["\\]/g, '\\$&')
  return `[data-reveal-key="${escaped}"]`
}

/** 正文搜索的防抖：每次按键都往运行时发一趟请求太吵，慢响应还会互相覆盖。 */
const SESSION_SEARCH_DEBOUNCE_MS = 220

// 一列放状态或文件图标，折叠箭头跟在名称后。全部 / 时间窗 / 搜索切换时
// 标题起点不动。只有子分组和子会话再按深度缩进。
const ROW_PAD = 8
const TREE_STEP = 16 + 6 // w-4 + gap-1.5
const NAME_OFFSET = ROW_PAD + TREE_STEP

const rowIndent = (depth) => ROW_PAD + depth * TREE_STEP

// 子会话**只缩进半档**：整档（TREE_STEP）是「分组套分组」的语义，
// 两者用同一个缩进时，子会话看起来就是一个子分组——用户按分组去折叠它、按会话去点它，
// 都会点错。半档 + 左侧引导线把「派生关系」和「分组层级」分开画。
const NEST_STEP = 12

/** 同一层级只有一个固定的图标位。有无状态不改变标题宽度。 */
function Slot({ children }) {
  return <span className="session-row-icon relative grid w-4 shrink-0 place-items-center">{children}</span>
}

/**
 * 把命中片段渲染成高亮。区间由共享的匹配逻辑给出（已排序、已合并、互不重叠），
 * 组件只负责切分——自己去 indexOf 会与运行时的匹配规则分叉。
 */
/** 命中词的标记样式：侧栏搜索与 ⌘P 快速打开共用同一份，两处高亮否则会不一致。 */
export function Highlighted({ text, ranges }) {
  if (!ranges?.length) return text
  const parts = []
  let at = 0
  ranges.forEach(([start, end], index) => {
    if (start > at) parts.push(text.slice(at, start))
    if (end > start) {
      parts.push(
        <mark key={`hit-${index}`} className="rounded-[2px] bg-warn/25 text-fg-max">
          {text.slice(start, end)}
        </mark>
      )
    }
    at = Math.max(at, end)
  })
  if (at < text.length) parts.push(text.slice(at))
  return parts
}

/** 取路径最后一段作为文件夹名 */
function baseName(cwd) {
  const trimmed = String(cwd || '').replace(/\/+$/, '')
  const index = trimmed.lastIndexOf('/')
  return index >= 0 ? trimmed.slice(index + 1) : trimmed
}

/** 一组会话里最近的一次活动时间；空列表返回 0（relativeTimeShort 会给出空串）。 */
function latestUpdatedAt(sessions) {
  let latest = 0
  for (const session of sessions) latest = Math.max(latest, Number(session.updatedAtMs) || 0)
  return latest
}

function RenameInput({ value, onCommit, onCancel }) {
  const ref = useRef(null)
  useEffect(() => {
    ref.current?.focus()
    ref.current?.select()
  }, [])
  return (
    <Input
      ref={(instance) => {
        ref.current = instance?.dom ?? null
      }}
      defaultValue={value}
      spellCheck={false}
      className="min-w-0 flex-1"
      height={20}
      style={{ paddingInline: 6, fontSize: 13 }}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onBlur={(event) => onCommit(event.currentTarget.value)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') event.currentTarget.blur()
        if (event.key === 'Escape') {
          event.preventDefault()
          onCancel()
        }
      }}
    />
  )
}

// 行尾固定右对齐：插件给的会话标记（标签徽标）+ 可选的工作目录标签 + 相对时间。
// 工作目录放在行尾（而不是标题前）是为了让 Recent 的标题都在同一列——标签宽度随目录名变化
// 会把标题推得参差不齐。会话标记放在行尾、和 subagent 徽标同一枚小圆角底色（而不是塞在
// 标题后面或行首）：行首 w-4 的状态位是「运行中/未读」一类的即时状态，标题行只留标题。
function RowTail({ label, labelTitle, relativeTime, badge, badges = [] }) {
  if (!label && !relativeTime && !badge && !badges.length) return null
  const hidden = hiddenBadgeCount(badges)
  const badgesTitle = badges.map((badge) => badge.label).join(' / ')
  return (
    <span className="session-row-tail relative flex shrink-0 items-center justify-end gap-1.5">
      {badges.length > 0 && (
        <span
          className="flex min-w-0 items-center gap-1 overflow-hidden"
          title={badgesTitle}
        >
          {visibleBadges(badges).map((badge) => (
            <span
              key={badge.key}
              className={`flex min-w-0 max-w-[72px] items-center rounded px-1.5 text-[10px] text-fg-muted${badge.color ? '' : ' bg-overlay'}`}
              style={badge.color ? { backgroundColor: `${badge.color}33` } : undefined}
            >
              <span className="min-w-0 truncate">{badge.label}</span>
            </span>
          ))}
          {hidden > 0 && (
            <span className="shrink-0 text-[10px] leading-none text-fg-muted">+{hidden}</span>
          )}
        </span>
      )}
      {badge ? (
        <span className="shrink-0 rounded bg-overlay px-1.5 text-[10px] text-fg-muted">{badge}</span>
      ) : (
        label && (
          <span className="session-row-directory max-w-[88px] shrink-[3] truncate text-[11px] text-fg-dim" title={labelTitle}>
            {label}
          </span>
        )
      )}
      {!badge && relativeTime && (
        <span className="session-row-time block shrink-0 text-[11px] tabular-nums text-fg-dim">{relativeTime}</span>
      )}
    </span>
  )
}

// 行首状态位固定 w-4：终端前台进程在跑（如 npm run dev）时显示终端图标，输入框里还
// 有没发出去的文本时显示呼吸的铅笔（切走之后输入框看不见了，只能靠这里提示），Mica
// 对话运行中显示呼吸绿点，上一轮没跑完（中断/崩溃）显示常亮红点，否则显示未读圆点。
// 「等你做选择」（ask）用常驻呼吸的青点（chat-dot-ask），比未读那一下短闪更显眼；
// 尺寸与其它状态点一致（size-2），不加光晕 / 缩放。
// 主图标（终端 / 未发送文本）占状态位、turn 状态缩成右上角小圆点叠在它上面，绝不额外
// 占位——否则这一行整体右推，与相邻行的缩进对不齐。
function RowLeading({ state, unreadKey, terminal, draft }) {
  const awaiting = state === 'awaiting'
  const unread = state === 'unread'
  const running = state === 'running'
  const errored = state === 'error'
  const icon = terminal ? 'terminal' : draft ? 'draft' : null
  const corner = errored
    ? 'bg-danger'
    : unread
      ? 'bg-info chat-dot-unread'
      : awaiting
        ? 'bg-ask chat-dot-ask'
        : running
          ? 'bg-success chat-dot-running'
          : null
  const cornerTitle = errored
    ? '上一轮没有正常运行完成'
    : unread
      ? '有未读结果'
      : awaiting
        ? '正在等你做一个选择'
        : '对话正在运行'
  return (
    <Slot>
      {icon === 'terminal' ? (
        <span className="text-success chat-terminal-active" title="该会话有终端在运行">
          <IconTerminal2 size={13} stroke={2} />
        </span>
      ) : icon === 'draft' ? (
        <span className="text-warn chat-draft-pending" title="输入框里还有未发送的内容">
          <IconPencil size={13} stroke={2} />
        </span>
      ) : awaiting ? (
        <span
          className="size-2 shrink-0 rounded-full bg-ask chat-dot-ask"
          title="正在等你做一个选择"
        />
      ) : running ? (
        <span
          className="size-2 shrink-0 rounded-full bg-success chat-dot-running"
          title="对话正在运行"
        />
      ) : errored ? (
        <span className="size-2 shrink-0 rounded-full bg-danger" title="上一轮没有正常运行完成" />
      ) : unread ? (
        <span
          key={unreadKey}
          className="size-2 shrink-0 rounded-full bg-info chat-dot-unread"
          title="有未读结果"
        />
      ) : null}
      {icon && corner ? (
        <span
          key={errored ? 'error' : unread ? unreadKey : awaiting ? 'awaiting' : 'running'}
          className={`absolute -top-0.5 -right-0.5 size-1.5 rounded-full ${corner}`}
          title={cornerTitle}
        />
      ) : null}
    </Slot>
  )
}

// 折叠起来的容器（分组 / 分区 / Recent 的 Show more）自己看不见里面的会话，就替
// 它们显示状态：图标列已被文件夹/分区图标占着，所以圆点按角标叠在图标右上角——
// 和 RowLeading 里「终端图标 + 未读」同一种做法，绝不额外占位，否则这一行的名称
// 会错开一列。`scope` 是容器名，只用来把 tooltip 说清楚。异常中断的会话不上浮
// （见 session-state.js 的 mergeRowStates），所以这里只有 awaiting / running / unread 三种。
function RowBadge({ state, scope }) {
  if (!state) return null
  const className =
    state === 'awaiting'
      ? 'bg-ask chat-dot-ask'
      : state === 'running'
        ? 'bg-success chat-dot-running'
        : 'bg-info chat-dot-unread'
  const what =
    state === 'awaiting'
      ? '有会话在等你选择'
      : state === 'running'
        ? '有会话正在运行'
        : '有未读结果'
  return (
    <span
      // 状态从 running 变 unread 时要重放那一下短闪，和 RowLeading 同款
      key={state}
      className={`absolute -top-0.5 -right-0.5 size-2 rounded-full ${className}`}
      title={scope ? `${scope}里${what}` : what}
    />
  )
}

const sidebarMenuIcons = {
  pin: IconPin,
  unpin: IconPinnedOff,
  detail: IconInfoCircle,
  fork: IconGitFork,
  share: IconShare,
  'copy-id': IconCopy,
  rename: IconPencil,
  delete: IconTrash,
  unassign: IconFolderMinus,
  unnest: IconArrowBackUp,
  'new-session': IconMessagePlus,
  'new-subgroup': IconFolderPlus,
  'rename-group': IconPencil,
  'delete-group': IconTrash,
  'reveal-document': IconFolderOpen
}

/** 元组是常用的简写；插件给的标记项要带色点、对勾与二级菜单，所以也接受对象。 */
function normalizeMenuEntry(item) {
  if (Array.isArray(item)) {
    const [action, label, danger, dot, checked] = item
    return { action, label, danger, dot, checked }
  }
  return item || {}
}

function ContextMenuRow({ entry, trailing, onHover, onClick }) {
  const Icon = entry.icon
    ? resolvePluginIcon(entry.icon)
    : entry.add
      ? IconPlus
      : sidebarMenuIcons[entry.action] || IconPuzzle
  return (
    <ConversationMenuRow
      aria-label={entry.label}
      danger={entry.danger}
      leading={
        entry.dot ? (
          <span
            className="size-2.5 shrink-0 rounded-full ring-1 ring-line-strong"
            style={{ backgroundColor: entry.dot }}
          />
        ) : (
          <Icon size={14} className="shrink-0 opacity-75" />
        )
      }
      {...(onHover || {})}
      onClick={onClick}
    >
      <span className="flex-1">{entry.label}</span>
      {entry.checked ? (
        <IconCheck size={12} stroke={2.5} className="shrink-0 text-fg-soft" />
      ) : null}
      {trailing}
    </ConversationMenuRow>
  )
}

/**
 * 二级菜单面板：与根菜单同一份皮肤，贴着触发它的那一行展开。
 *
 * 必须挂在 document.body 上（见 ContextMenu 的 createPortal）：留在根菜单里会继承它的
 * 层叠上下文、滚动与可能的临时样式（例如 blur / transform 会新建包含块），二级菜单的
 * 视口坐标会被再叠加一次根菜单偏移、飞到窗口右下角。挂到 body 才真正以视口为参照。
 */
function SubmenuSurface({ anchor, onMouseEnter, onMouseLeave, children }) {
  const ref = useRef(null)
  const [pos, setPos] = useState(() => ({ x: anchor.right + 4, y: anchor.top }))
  useLayoutEffect(() => {
    const node = ref.current
    if (!node) return
    setPos(
      submenuPosition(
        anchor,
        node.offsetWidth,
        node.offsetHeight,
        window.innerWidth,
        window.innerHeight
      )
    )
  }, [anchor])
  return (
    <div
      ref={ref}
      role="menu"
      className={`${conversationMenuSurface} z-[10001] min-w-[190px]`}
      style={{ left: pos.x, top: pos.y }}
      onPointerDown={(event) => event.stopPropagation()}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      {children}
    </div>
  )
}

/** 二级菜单里「添加…」那一行的输入框：自动聚焦，回车提交、Esc 收起，中文输入法组字时不误提交。 */
function AnnotationAddInput({ label, value, onChange, onSubmit, onCancel }) {
  const ref = useRef(null)
  useEffect(() => {
    ref.current?.focus()
  }, [])
  return (
    <div className="flex h-7 items-center px-1">
      <Input
        ref={(instance) => {
          ref.current = instance?.dom ?? null
        }}
        value={value}
        placeholder={`${label}名称`}
        aria-label={`${label}名称`}
        spellCheck={false}
        className="min-w-0 flex-1"
        height={24}
        style={{ fontSize: 13 }}
        onChange={onChange}
        onKeyDown={(event) => {
          event.stopPropagation()
          if (event.nativeEvent?.isComposing || event.keyCode === 229) return
          if (event.key === 'Enter') {
            event.preventDefault()
            onSubmit()
          } else if (event.key === 'Escape') {
            event.preventDefault()
            onCancel()
          }
        }}
      />
    </div>
  )
}

function ContextMenu({ menu, items, onClose, onAction, onAddAnnotation, onRemoveAnnotation }) {
  // 二级菜单记住「哪一项展开着 + 它那一行的位置」；条目本身每次现取 `items` 里的最新版本，
  // 所以增删标签后菜单不用关掉重开就能看到新的一行。
  const [submenu, setSubmenu] = useState(null) // { key, anchor }
  const [addingKey, setAddingKey] = useState(null) // 正在输入新名字的那一层
  const [draft, setDraft] = useState('')
  const [addError, setAddError] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const closeTimerRef = useRef(0)

  const cancelClose = () => {
    if (!closeTimerRef.current) return
    window.clearTimeout(closeTimerRef.current)
    closeTimerRef.current = 0
  }
  const resetAdd = () => {
    setAddingKey(null)
    setDraft('')
    setAddError('')
    setSubmitting(false)
  }
  const closeSubmenu = () => {
    cancelClose()
    setSubmenu(null)
    resetAdd()
  }
  // 指针从父行挪进二级菜单要穿过两行之间的缝：等一小会儿再收，进了子菜单就取消。
  const scheduleCloseSubmenu = () => {
    if (addingKey) return
    cancelClose()
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = 0
      setSubmenu(null)
    }, 160)
  }
  const openSubmenu = (entry, element) => {
    cancelClose()
    if (submenu?.key === entry.action) return
    const rect = element.getBoundingClientRect()
    resetAdd()
    setSubmenu({
      key: entry.action,
      anchor: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom }
    })
  }

  // 右键换了一条会话 = 换了一份菜单：上一份展开的二级菜单与未提交的输入都不该留下。
  useEffect(() => {
    cancelClose()
    setSubmenu(null)
    resetAdd()
  }, [menu])
  useEffect(() => () => cancelClose(), [])

  const submitAdd = async (entry) => {
    if (submitting) return
    setSubmitting(true)
    setAddError('')
    const result = await onAddAnnotation?.(entry.pluginId, draft)
    setSubmitting(false)
    if (!result?.ok) {
      setAddError(result?.error || '没有保存成功')
      return
    }
    resetAdd()
  }

  const activeSubmenu = submenu
    ? items.find((item) => !Array.isArray(item) && item?.action === submenu.key) || null
    : null

  return (
    <ConversationMenu x={menu.x} y={menu.y} onClose={onClose}>
      {items.map((rawItem, index) => {
        if (rawItem === 'separator') return <ConversationMenuSeparator key={`sep-${index}`} />
        const entry = normalizeMenuEntry(rawItem)
        if (entry.submenu) {
          return (
            <ContextMenuRow
              key={entry.action}
              entry={entry}
              trailing={
                <IconChevronRight size={13} className="shrink-0 opacity-60" aria-hidden="true" />
              }
              onHover={{
                onMouseEnter: (event) => openSubmenu(entry, event.currentTarget),
                onMouseLeave: scheduleCloseSubmenu
              }}
              onClick={(event) => {
                // 点击只负责展开（触屏与键盘没有 hover）；再次点击不收起，免得
                // 鼠标悬停已经打开的菜单被顺手一点关掉。
                openSubmenu(entry, event.currentTarget)
              }}
            />
          )
        }
        return (
          <ContextMenuRow
            key={entry.action}
            entry={entry}
            onHover={{ onMouseEnter: closeSubmenu }}
            onClick={() => {
              onClose()
              onAction(entry.action, menu)
            }}
          />
        )
      })}
      {activeSubmenu &&
        submenu &&
        createPortal(
          <SubmenuSurface
            anchor={submenu.anchor}
            onMouseEnter={cancelClose}
            onMouseLeave={scheduleCloseSubmenu}
          >
            {activeSubmenu.submenu.map((rawRow, index) => {
              if (rawRow === 'separator') {
                return <ConversationMenuSeparator key={`sub-sep-${index}`} />
              }
              const row = normalizeMenuEntry(rawRow)
              if (row.add) {
                if (addingKey === activeSubmenu.action) {
                  return (
                    <div key={row.action} className="flex flex-col">
                      <AnnotationAddInput
                        label={activeSubmenu.label}
                        value={draft}
                        onChange={(value) => {
                          setDraft(value)
                          setAddError('')
                        }}
                        onSubmit={() => void submitAdd(row)}
                        onCancel={resetAdd}
                      />
                      {addError ? (
                        <span role="alert" className="px-2 pb-1 text-[12px] text-danger">
                          {addError}
                        </span>
                      ) : null}
                    </div>
                  )
                }
                return (
                  <ContextMenuRow
                    key={row.action}
                    entry={row}
                    onClick={() => {
                      setAddingKey(activeSubmenu.action)
                      setDraft('')
                      setAddError('')
                    }}
                  />
                )
              }
              return (
                <div key={row.action} className="annotation-menu-row flex items-center">
                  <div className="annotation-menu-option min-w-0 flex-1">
                    <ContextMenuRow
                      entry={row}
                      onClick={() => {
                        onClose()
                        onAction(row.action, menu)
                      }}
                    />
                  </div>
                  <ConversationMenuRow
                    iconOnly
                    aria-label={row.removeLabel}
                    title={row.removeLabel}
                    className="annotation-menu-remove"
                    leading={<IconTrash size={15} className="shrink-0" />}
                    onClick={() => {
                      onClose()
                      onRemoveAnnotation?.(row.pluginId, row.optionId)
                    }}
                  />
                </div>
              )
            })}
          </SubmenuSurface>,
          document.body
        )}
    </ConversationMenu>
  )
}

// 首次打开才挂载，之后保留滚动位置。关闭时暂停父组件触发的列表刷新，
// 重新打开时一次接收最新列表和回调。
export const SessionTree = memo(
  function SessionTree(props) {
    const [mounted, setMounted] = useState(!props.suspended)
    useEffect(() => {
      if (!props.suspended) setMounted(true)
    }, [props.suspended])
    if (!mounted && props.suspended) return null
    return <SessionTreeContent {...props} />
  },
  (previous, next) => previous.suspended && next.suspended
)

function SessionTreeContent({
  mobile = false,
  suspended = false,
  busy = false,
  sessions,
  machines = [],
  localMachineId = null,
  pins,
  sortOrder,
  projects,
  draftGroups,
  draftTabs,
  openBySession,
  activeSessionId,
  selectedId,
  unread,
  terminalSessions,
  draftNodes,
  annotations,
  sessionMenuPlugins,
  sidebarIntent,
  documents = [],
  activeDocumentId = null,
  onOpenSession,
  onSelectDraft,
  onTogglePin,
  onMoveSession,
  onSetSessionParent,
  onMoveDraft,
  onRenameSession,
  onRenameDraft,
  onDeleteSession,
  onDeleteDraft,
  onShareSession,
  onForkSession,
  onNewMachine,
  onReorderSessions,
  onCreateGroup,
  onRenameGroup,
  onMoveGroup,
  onDeleteGroup,
  onCreateSessionInGroup,
  onCreateDocument,
  onOpenDocument,
  onRenameDocument,
  onDeleteDocument,
  onReorderDocuments,
  onToggleAnnotation,
  onReplaceAnnotationOptions,
  onRefreshAnnotations,
  onRunSessionMenu
}) {
  const [menu, setMenu] = useState(null)
  const [activityFilter, setActivityFilter] = useState('')
  const [detailSessionId, setDetailSessionId] = useState(null)
  const [editing, setEditing] = useState(null) // { kind: 'session'|'draft'|'group', id }
  // 搜索框、时间档、筛选、匹配范围、项目和分页都属于用户正在浏览的侧栏状态：与折叠状态一样
  // 放进 ui-state，编辑器重启后恢复到同一份视图，而不是只恢复工作区和会话页签。
  const [storedTreeState, setStoredTreeState] = useSharedState(
    SESSION_TREE_UI_STATE_KEY,
    DEFAULT_SESSION_TREE_UI_STATE
  )
  const treeState = normalizeSessionTreeUiState(storedTreeState)
  const { query, filterMode, machineFilter, searchScope, cwdFilter, filterLimit, recentLimit } =
    treeState
  const updateTreeState = useCallback(
    (patch) => setStoredTreeState((current) => updateSessionTreeUiState(current, patch)),
    [setStoredTreeState]
  )
  const [contentMatches, setContentMatches] = useState(() => new Map())
  const [searchingContent, setSearchingContent] = useState(false)
  const [contentTruncated, setContentTruncated] = useState(false)
  const [searchFocus, setSearchFocus] = useState(0)
  const searchInputRef = useRef(null)
  const searchListRef = useRef(null)
  const [collapsedSections, setCollapsedSections] = useSharedState('sessionTreeCollapsedSections', {
    pinned: false,
    recent: false,
    project: false
  })
  const [collapsedGroups, setCollapsedGroups] = useSharedState('sessionTreeCollapsedGroups', {})
  // 子会话的折叠：只影响渲染，父子的存续关系由会话快照决定。
  const [collapsedChildIds, setCollapsedChildIds] = useSharedState(
    'sessionTreeCollapsedChildren',
    []
  )
  const collapsedChildren = useMemo(() => new Set(collapsedChildIds), [collapsedChildIds])
  // 「在侧栏里定位到这条会话」：⌘P 打开的会话可能在折叠的分区/分组里、被 Recent 的
  // 分页截掉，或者干脆滚出了视野。定位做三件事——展开、滚进视野、闪一下。
  const [reveal, setReveal] = useState(null) // { key, nonce }
  const pendingRevealRef = useRef(null)
  const [revealTick, setRevealTick] = useState(0)
  const treeScrollRef = useRef(null)
  const [drag, setDrag] = useState(null) // { kind: 'session'|'draft'|'group', id, section, groupId }
  const [over, setOver] = useState(null) // { section, id?, groupId?, position?, cross?, header? }
  const [showBusy, setShowBusy] = useState(false)
  useEffect(() => {
    if (!busy) {
      setShowBusy(false)
      return
    }
    // Most sidebar writes are a local IPC or one round-trip; painting a
    // tree-wide veil for those only makes a fast drag feel slow. Only waits a
    // person can actually feel dim the tree and show the spinner.
    const timer = window.setTimeout(() => setShowBusy(true), 800)
    return () => window.clearTimeout(timer)
  }, [busy])
  // Browser dragover fires much faster than React needs to paint. Keep the
  // latest semantic drop target in a ref and publish at most once per frame;
  // otherwise every pointer tick reconciles the whole session tree.
  const overRef = useRef(null)
  const overFrameRef = useRef(null)
  const sameDropTarget = (left, right) => {
    if (left === right) return true
    if (!left || !right) return false
    return (
      left.section === right.section &&
      left.id === right.id &&
      (left.groupId ?? null) === (right.groupId ?? null) &&
      left.position === right.position &&
      left.into === right.into &&
      left.cross === right.cross &&
      left.onGroup === right.onGroup &&
      left.header === right.header
    )
  }
  const publishDropTarget = (next) => {
    if (sameDropTarget(overRef.current, next)) return
    overRef.current = next
    if (overFrameRef.current != null) return
    overFrameRef.current = requestAnimationFrame(() => {
      overFrameRef.current = null
      setOver(overRef.current)
    })
  }
  const clearDropTarget = () => {
    overRef.current = null
    if (overFrameRef.current != null) {
      cancelAnimationFrame(overFrameRef.current)
      overFrameRef.current = null
    }
    setOver(null)
  }

  useEffect(
    () => () => {
      if (overFrameRef.current != null) cancelAnimationFrame(overFrameRef.current)
    },
    []
  )
  const tokens = useMemo(() => tokenizeSearchQuery(query), [query])
  const searching = tokens.length > 0
  // 搜索与侧栏浏览用同一档时间窗口：搜完回来档位不会变，也不必学两套档位。
  const [filterNow, setFilterNow] = useState(() => Date.now())
  const searchSinceMs = sessionTimeSinceMs(filterMode, filterNow)
  const scopeId = sessionSearchScope(searchScope).id
  // 范围 = 标题时不读会话正文：本地字段的匹配在打字那一刻就有了，不必再问运行时。
  const searchContent = scopeId !== 'title'
  // Short content searches scan a large amount of historical text; title/path
  // matching is still immediate, but do not send a sub-trigram full-text
  // query that can monopolize the session service for tens of seconds.
  const contentSearchReady = searchContent && tokens.join(' ').trim().length >= 3
  const sectionOf = useCallback(
    (sessionId) => sessionSectionOf(sessionId, { pins, projects }),
    [pins, projects]
  )

  // 机器和时间档是两条轴：时间档只问「最近多久」，机器只问「谁写下的」。
  const visibleSessions = useMemo(
    () => filterSessionsByMachine(sessions, machineFilter, localMachineId),
    [localMachineId, machineFilter, sessions]
  )
  const hiddenByMachineCount =
    machineFilter === 'all' ? 0 : sessions.length - visibleSessions.length
  const multipleProjects = useMemo(
    () => visibleSessions.some((row) => row.cwd !== visibleSessions[0]?.cwd),
    [visibleSessions]
  )

  // 侧栏看不见的会话——分组折叠、分区折叠、Recent 的 Show more 分页——由第一个可见的
  // 祖先代为显示状态。行的状态判定与 renderSessionRow/renderDraftRow 共用同一份回调，
  // 否则「代显的状态」和「真正被藏起来的行」会分叉。
  const rowStateOfSession = useCallback(
    (session) =>
      liveSessionRowState({
        notificationState: unread[openBySession[session.id]],
        interrupted: session.interrupted,
        remoteRunning: session.remoteRunning,
        awaiting: session.awaiting,
        // 子代理派生子会话跑完不亮未读，只保留运行中与报错（见 session-state.js）。
        subagent: isSubagentSession(session)
      }),
    [openBySession, unread]
  )
  const rowStateOfDraft = useCallback(
    (node) => liveSessionRowState({ notificationState: unread[node.id] }),
    [unread]
  )

  const currentFocus = useMemo(
    () => sessionFocusView({
      sessions: visibleSessions,
      drafts: draftTabs,
      cwd: cwdFilter,
      mode: filterMode,
      now: filterNow,
      sessionState: rowStateOfSession,
      draftState: rowStateOfDraft
    }),
    [visibleSessions, draftTabs, cwdFilter, filterMode, filterNow, rowStateOfSession, rowStateOfDraft]
  )
  const activityGroups = currentFocus.groups

  // 归属和拖放基于完整树；任务仅从展示列表中提到顶部，结束后仍在原来的分组。
  const roots = useMemo(() => sessionRoots(visibleSessions), [visibleSessions])
  const effectiveSectionOf = useCallback(
    (sessionId) => inheritedSessionSection(sessionId, roots, { pins, projects }),
    [roots, pins, projects]
  )
  // 置顶算两遍：眼睛看的是 `pinned`，拖拽重排仍按完整清单算（见 `sectionItems`）——
  // 否则被挡住的外机会话会从 session-sort.json 的 pinned 顺序里被悄悄抹掉。
  const pinnedAll = useMemo(
    () =>
      orderSessions(
        sessions.filter((session) => effectiveSectionOf(session.id).section === 'pinned'),
        sortOrder.pinned || [],
        (a, b) => (pins[b.id] || 0) - (pins[a.id] || 0)
      ),
    [sessions, effectiveSectionOf, pins, sortOrder.pinned]
  )
  const allGroupSessions = useMemo(() => {
    const map = new Map()
    for (const session of visibleSessions) {
      const { section, groupId } = effectiveSectionOf(session.id)
      if (section !== 'project') continue
      if (!map.has(groupId)) map.set(groupId, [])
      map.get(groupId).push(session)
    }
    for (const [groupId, items] of map) {
      map.set(groupId, orderSessions(items, sortOrder[`project:${groupId}`] || [], byUpdatedDesc))
    }
    return map
  }, [visibleSessions, effectiveSectionOf, sortOrder])

  // 锁住的是展示位置。状态统计、行内容和 drop 使用的完整清单仍取最新数据。
  const currentLayout = useMemo(
    () => ({ focus: currentFocus, sessions, pinned: pinnedAll, groups: allGroupSessions }),
    [currentFocus, sessions, pinnedAll, allGroupSessions]
  )
  const { layout, capture } = useSessionLayout(currentLayout, {
    busy: Boolean(drag || menu || editing),
    scope: JSON.stringify([machineFilter, cwdFilter, filterMode, activityFilter, query, suspended])
  })
  const { tasks, taskDrafts, taskIds, history, historyDrafts } = layout.focus
  const activeGroup = layout.focus.groups[activityFilter]
  const taskCount = tasks.length + taskDrafts.length
  const refreshedRows = useMemo(
    () => (layout.sessions === sessions ? null : new Map(sessions.map((row) => [row.id, row]))),
    [layout.sessions, sessions]
  )
  const pinned = useMemo(
    () => filterSessionsByMachine(layout.pinned, machineFilter, localMachineId).filter((row) => !taskIds.has(row.id)),
    [localMachineId, machineFilter, layout.pinned, taskIds]
  )
  const recentCandidates = useMemo(
    () =>
      history
        .filter((session) => effectiveSectionOf(session.id).section === 'recent')
        .sort(byUpdatedDesc),
    [history, effectiveSectionOf]
  )
  // 父会话提到「当前任务」后，留下的子会话仍需作为可见的根参与分页。
  const recentRoots = useMemo(() => sessionRoots(recentCandidates), [recentCandidates])
  const recentPage = useMemo(
    () => paginateSessionTrees(recentCandidates, recentRoots, recentLimit),
    [recentCandidates, recentRoots, recentLimit]
  )
  const recentList = recentPage.items
  const recentOverflow = recentPage.remainingRoots
  const recentPageSize = Math.min(RECENT_PAGE_SIZE, recentOverflow)

  const pinnedRows = useMemo(
    () => nestSessions(pinned, { collapsed: collapsedChildren }),
    [pinned, collapsedChildren]
  )
  const recentRows = useMemo(
    () => nestSessions(recentList, { collapsed: collapsedChildren }),
    [recentList, collapsedChildren]
  )
  // 时间分桶只影响 Recent 的呈现顺序：结构（父子）不变，桶标题插在根会话之前。
  const recentBlocks = useMemo(() => groupRecentRows(recentRows), [recentRows])

  /**
   * 排队一次「定位到这条会话」。搜索结果还在占着列表时不立刻做——那时树根本没渲染，
   * 展开什么都看不见；请求先挂着，等查询清掉再落地。
   */
  const queueReveal = useCallback((target) => {
    if (!target?.sessionId && !target?.nodeId) return
    pendingRevealRef.current = target
    setRevealTick((value) => value + 1)
  }, [])

  // 宿主发来的侧栏意图：⌘K 聚焦搜索框 / ⌘P 打开会话后定位到它在树里的位置。
  // 侧栏可能正处于收起（桌面）或抽屉关闭（手机）状态，所以聚焦放到下一帧：
  // 那一帧容器已经可见，`focus()` 才不会被 `visibility: hidden` 吃掉。
  useEffect(() => {
    if (!sidebarIntent?.nonce) return
    if (sidebarIntent.kind === 'reveal') {
      queueReveal({ sessionId: sidebarIntent.sessionId })
      return
    }
    const focusSearch = () => {
      const input = searchInputRef.current
      if (!input) return
      input.focus()
      input.select()
    }
    const frame = requestAnimationFrame(() => {
      focusSearch()
      // 侧栏刚展开时这一帧里容器可能还没完成布局，再补一次。
      requestAnimationFrame(() => {
        if (document.activeElement !== searchInputRef.current) focusSearch()
      })
    })
    return () => cancelAnimationFrame(frame)
  }, [queueReveal, sidebarIntent?.kind, sidebarIntent?.nonce, sidebarIntent?.sessionId])

  // 定位的落地：把挡住它的分区 / 分组 / 父会话 / Recent 分页依次展开。
  useEffect(() => {
    const request = pendingRevealRef.current
    if (!request) return
    if (searching) return
    setActivityFilter('')
    // 目标被机器筛选挡在外面时先放开它：否则展开的是别的分区，要找的那一行根本不在
    // 树里，用户等到的只是一次什么都没有的闪烁。请求留着，下一轮在完整的树上落地。
    if (
      machineFilter !== 'all' &&
      request.sessionId &&
      !visibleSessions.some((session) => session.id === request.sessionId)
    ) {
      updateTreeState({ machineFilter: 'all' })
      return
    }
    pendingRevealRef.current = null
    if (taskIds.has(request.sessionId) || taskDrafts.some((node) => node.id === request.nodeId)) {
      if (collapsedSections.tasks) setCollapsedSections((prev) => ({ ...prev, tasks: false }))
      const key = request.sessionId ? `s:${request.sessionId}` : `d:${request.nodeId}`
      setReveal({ key, nonce: revealTick })
      return
    }
    const plan = planSessionReveal({
      sessionId: request.sessionId || null,
      nodeId: request.nodeId || null,
      draftGroupId: request.nodeId ? draftGroups?.[request.nodeId] || null : null,
      sessions: visibleSessions,
      pins,
      projects,
      collapsedSections,
      collapsedGroups,
      collapsedChildren: collapsedChildIds,
      recentCandidates,
      recentRoots,
      recentLimit
    })
    if (!plan) return
    if (plan.expandSection) {
      setCollapsedSections((prev) =>
        prev[plan.section] ? { ...prev, [plan.section]: false } : prev
      )
    }
    if (plan.expandGroups.length) {
      setCollapsedGroups((prev) => {
        if (!plan.expandGroups.some((id) => prev[id])) return prev
        const next = { ...prev }
        for (const id of plan.expandGroups) next[id] = false
        return next
      })
    }
    if (plan.expandParents.length) {
      setCollapsedChildIds((prev) => {
        if (!plan.expandParents.some((id) => prev.includes(id))) return prev
        return prev.filter((id) => !plan.expandParents.includes(id))
      })
    }
    if (plan.recentLimit) {
      updateTreeState((current) => ({
        recentLimit: Math.max(current.recentLimit, plan.recentLimit)
      }))
    }
    setReveal({ key: plan.key, nonce: revealTick })
  }, [
    collapsedChildIds,
    collapsedGroups,
    collapsedSections,
    draftGroups,
    machineFilter,
    pins,
    projects,
    recentCandidates,
    recentRoots,
    recentLimit,
    taskIds,
    taskDrafts,
    revealTick,
    searching,
    sessions,
    setCollapsedChildIds,
    setCollapsedGroups,
    setCollapsedSections,
    updateTreeState,
    visibleSessions
  ])

  // 展开是异步的（要等这一轮渲染把行画出来），所以滚进视野放在下一帧再找；
  // 展开链路多时一帧不够，给几帧余量，行始终没出现就放弃（数据变了，别死缠）。
  useEffect(() => {
    if (!reveal?.key) return undefined
    let cancelled = false
    let frame = 0
    let attempts = 0
    const tick = () => {
      if (cancelled) return
      const row = treeScrollRef.current?.querySelector(revealRowSelector(reveal.key))
      if (row instanceof HTMLElement) {
        row.scrollIntoView({ block: 'nearest' })
        return
      }
      attempts += 1
      if (attempts <= 20) frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => {
      cancelled = true
      cancelAnimationFrame(frame)
    }
  }, [reveal])

  // 闪烁只亮一下：给一条「它在这儿」的线索，之后恢复常态。
  useEffect(() => {
    if (!reveal?.key) return undefined
    const timer = setTimeout(() => setReveal(null), REVEAL_FLASH_MS)
    return () => clearTimeout(timer)
  }, [reveal])

  const groupSessions = useMemo(() => {
    if (!taskIds.size) return layout.groups
    const visible = new Map()
    for (const [id, rows] of layout.groups) {
      visible.set(id, rows.filter((row) => !taskIds.has(row.id)))
    }
    return visible
  }, [layout.groups, taskIds])

  /** 分组里的渲染顺序（带派生嵌套）。归属与折叠状态仍来自上面那份平铺列表。 */
  const groupRows = useMemo(() => {
    const map = new Map()
    for (const [groupId, items] of groupSessions) {
      map.set(groupId, nestSessions(items, { collapsed: collapsedChildren }))
    }
    return map
  }, [collapsedChildren, groupSessions])

  const groupIds = useMemo(
    () => new Set((projects?.groups || []).map((group) => group.id)),
    [projects]
  )
  const { rootDrafts, draftsByGroup } = useMemo(() => {
    const root = []
    const byGroup = new Map()
    for (const node of historyDrafts) {
      const groupId = draftGroups?.[node.id]
      if (groupId && groupIds.has(groupId)) {
        if (!byGroup.has(groupId)) byGroup.set(groupId, [])
        byGroup.get(groupId).push(node)
      } else {
        root.push(node)
      }
    }
    return { rootDrafts: root, draftsByGroup: byGroup }
  }, [draftGroups, historyDrafts, groupIds])

  // 每个分组子树的摘要（条数 / 最近活动时间）。收起的分组只剩那一行，靠它说清
  // 「里面有多少条、最近什么时候动过」，不必展开才知道。
  const groupDigests = useMemo(
    () => collectGroupDigests({ projects, sessionsByGroup: groupSessions, draftsByGroup }),
    [draftsByGroup, groupSessions, projects]
  )

  // 分区标题右侧的「条数 · 最近活动」：分区收起时那是唯一的信息，展开时也回答
  // 「这一堆里最新的是什么时候」。
  const sectionMeta = useMemo(() => {
    let projectCount = 0
    let projectLatest = 0
    for (const group of childGroups(projects, null)) {
      const digest = groupDigests.get(group.id)
      if (!digest) continue
      projectCount += digest.count
      projectLatest = Math.max(projectLatest, digest.latestAt)
    }
    return {
      pinned: { count: pinned.length, latestAt: latestUpdatedAt(pinned) },
      project: { count: projectCount, latestAt: projectLatest },
      recent: {
        count: recentCandidates.length + rootDrafts.length,
        latestAt: latestUpdatedAt(recentCandidates)
      }
    }
  }, [groupDigests, pinned, projects, recentCandidates, rootDrafts])

  // 草稿一律排在 Recent 顶部（新建但还没落盘的会话沉到 updatedAt 排出来的列表末尾
  // 等同于「新对话丢了」），彼此之间的顺序固定为页签创建顺序：点哪一条都不重排。
  const recentDrafts = useMemo(() => orderRecentDrafts(rootDrafts), [rootDrafts])

  const sectionOpen = (name) => !collapsedSections[name]
  const toggleSection = (name) => setCollapsedSections((prev) => ({ ...prev, [name]: !prev[name] }))
  const toggleGroupOpen = (groupId) =>
    setCollapsedGroups((prev) => ({ ...prev, [groupId]: !prev[groupId] }))

  /** 分组子树（含后代分组）的合并状态；展开的分组不代显，子行自己会显示。 */
  const hiddenGroupStates = useMemo(
    () =>
      collectGroupStates({
        projects,
        sessionsByGroup: groupSessions,
        draftsByGroup,
        stateOfSession: rowStateOfSession,
        stateOfDraft: rowStateOfDraft
      }),
    [draftsByGroup, groupSessions, projects, rowStateOfDraft, rowStateOfSession]
  )

  /**
   * 折叠起来的容器要代显的状态。每个被藏起来的行只有一个代显者：分区折叠由标题
   * 代显，分组折叠由分组图标代显，Recent 的分页由「Show N more」那一行代显。
   */
  const hiddenStates = useMemo(() => {
    const hidden = (name) => !!collapsedSections[name]
    const overflow = recentPage.overflow
    return {
      pinned: hidden('pinned') ? mergeRowStates(pinned.map(rowStateOfSession)) : null,
      project: hidden('project')
        ? mergeRowStates(
            childGroups(projects, null).map((group) => hiddenGroupStates.get(group.id))
          )
        : null,
      // 折叠时整个分区都看不见（根草稿也在里面），展开时只剩被 Show more 截掉的那些
      recent: hidden('recent')
        ? mergeRowStates([
            ...recentCandidates.map(rowStateOfSession),
            ...rootDrafts.map(rowStateOfDraft)
          ])
        : null,
      recentOverflow: mergeRowStates(overflow.map(rowStateOfSession))
    }
  }, [
    collapsedSections,
    hiddenGroupStates,
    pinned,
    projects,
    recentCandidates,
    recentPage,
    rootDrafts,
    rowStateOfDraft,
    rowStateOfSession
  ])

  /**
   * 快捷筛选：几档时间窗口互斥，生效时整份列表平铺（按 updatedAt 倒序、沿用 Recent 的
   * 今天 / 昨天 / 近七天分桶）。分区与分组不再参与——这一档问的是「最近在动的都有
   * 哪些」，不是「它们各自归在哪儿」；置顶会话照样会出现，只是行首多一枚图钉说明身份。
   * 机器筛选不参与这次平铺：它只从结果里收窄来源，档位仍是「全部」时侧栏
   * 照旧是 Pinned / Projects / Recent。
   */
  const selectedMachine = machines.find((machine) => machine.id === machineFilter)
  // 默认展示整个账号；选择具体机器也算一次筛选。漏斗按钮据此高亮，
  // 摘要写进它的 title：面板收起来之后也得看得出「列表为什么只有这几条」。
  const filterActive = filterMode !== 'all' || machineFilter !== 'all' || !!cwdFilter || !!activityFilter
  const filterSummary = [
    ACTIVITY_LABELS[activityFilter],
    sessionFilterMode(filterMode).hours ? sessionFilterMode(filterMode).label : '',
    cwdFilter ? cwdLabel(cwdFilter) : '',
    selectedMachine
      ? selectedMachine.id === localMachineId
        ? `${selectedMachine.name || '本机'}（本机）`
        : selectedMachine.name || '指定机器'
      : ''
  ]
    .filter(Boolean)
    .join(' · ')
  const clearFilters = () => {
    setActivityFilter('')
    updateTreeState({
      filterMode: 'all',
      machineFilter: DEFAULT_SESSION_TREE_UI_STATE.machineFilter,
      cwdFilter: '',
      filterLimit: SESSION_TREE_FILTER_PREVIEW_LIMIT
    })
  }
  // 时间档或项目任一在筛就把侧栏切到平铺：分区树回答的是「会话各自归在哪」，
  // 而筛选问的是「符合条件的都有哪些」。筛选是**设置**而不是「面板开着才生效」——
  // 关掉弹出层不该把列表悄悄换回全量。
  const filtering = filterMode !== 'all' || !!cwdFilter || !!activityFilter
  useLayoutEffect(() => {
    if (!suspended) return observeSessionEdges(treeScrollRef.current)
  }, [suspended, searching, filtering])
  // 只有真的在筛才挂这个计时器，筛选项清空即停。
  useEffect(() => {
    if (filterMode === 'all') return undefined
    // 打开漏斗、换档位都立刻对齐一次，不必等第一个一分钟。
    setFilterNow(Date.now())
    const timer = setInterval(() => setFilterNow(Date.now()), FILTER_NOW_TICK_MS)
    return () => clearInterval(timer)
  }, [filterMode])
  const filterCandidates = useMemo(
    () => filtering ? [...(activeGroup?.sessions ?? history)].sort(byUpdatedDesc) : [],
    [activeGroup, filtering, history]
  )
  const filterDraftRows = useMemo(
    () => orderRecentDrafts(activeGroup?.drafts ?? historyDrafts),
    [activeGroup, historyDrafts]
  )
  const filterRoots = useMemo(() => sessionRoots(filterCandidates), [filterCandidates])
  const filterPage = useMemo(
    () => paginateSessionTrees(filterCandidates, filterRoots, filterLimit),
    [filterCandidates, filterRoots, filterLimit]
  )
  const filterRows = useMemo(
    () => nestSessions(filterPage.items, { collapsed: collapsedChildren }),
    [filterPage.items, collapsedChildren]
  )
  // 分桶只影响呈现顺序：父子结构不变，桶标题插在根会话之前（与 Recent 同一份实现）。
  const filterBlocks = useMemo(() => groupRecentRows(filterRows), [filterRows])
  const filterOverflow = filterPage.remainingRoots
  const filterPageSize = Math.min(FILTER_PAGE_SIZE, filterOverflow)
  const filterOverflowState = useMemo(
    () => mergeRowStates(filterPage.overflow.map(rowStateOfSession)),
    [filterPage.overflow, rowStateOfSession]
  )

  const chooseFilter = (id) => {
    setActivityFilter('')
    treeScrollRef.current?.scrollTo({ top: 0 })
    updateTreeState({
      filterMode: sessionFilterMode(id).id,
      filterLimit: SESSION_TREE_FILTER_PREVIEW_LIMIT
    })
  }
  // 项目候选：侧栏筛选用不着全部目录，只要最近在用的那些（按最近更新时间取前 12 个）。
  const cwdChoices = useMemo(() => {
    const seen = new Map()
    for (const session of sessions) {
      const cwd = session?.cwd
      if (!cwd) continue
      const updatedAtMs = Number(session.updatedAtMs) || 0
      const current = seen.get(cwd)
      if (!current || updatedAtMs > current.updatedAtMs) seen.set(cwd, { cwd, updatedAtMs })
    }
    return [...seen.values()].sort((a, b) => b.updatedAtMs - a.updatedAtMs).slice(0, 12)
  }, [sessions])
  // 会话 → 所在分组名。搜索结果行的行尾用它说明「这条原来在哪儿」，用户不必回去翻分区。
  const groupNamesBySession = useMemo(() => {
    const names = new Map()
    const byId = new Map((projects?.groups || []).map((group) => [group.id, group.name]))
    for (const [groupId, ids] of sessionsByGroup(projects)) {
      const name = byId.get(groupId)
      if (!name) continue
      for (const id of ids) names.set(id, name)
    }
    return names
  }, [projects])

  const resultLabelOf = useCallback(
    (sessionId, group) => {
      const section = sectionOf(sessionId).section
      if (section === 'pinned') return '置顶'
      if (section === 'project') return group || '项目'
      return ''
    },
    [sectionOf]
  )

  /**
   * 对话正文只有运行时知道（见 host/stats.js 的 searchSessions），标题/目录/分组名这些
   * 渲染层本来就有，先在本地匹配、再把命中并进来——打字时的即时反馈来自本地那一半。
   */
  useEffect(() => {
    if (suspended) return
    if (!tokens.length || !contentSearchReady) {
      setContentMatches((prev) => (prev.size ? new Map() : prev))
      setSearchingContent(false)
      setContentTruncated(false)
      return
    }
    const term = tokens.join(' ')
    let cancelled = false
    setSearchingContent(true)
    const timer = setTimeout(() => {
      window.mica.stats
        .searchSessions(term, searchSinceMs)
        .then((result) => {
          if (cancelled) return
          setContentMatches(contentMatchMap(result?.results))
          setContentTruncated(!!result?.truncated)
        })
        .catch((error) => {
          if (cancelled) return
          console.error('search sessions failed', error)
          setContentMatches(new Map())
        })
        .finally(() => {
          if (!cancelled) setSearchingContent(false)
        })
    }, SESSION_SEARCH_DEBOUNCE_MS)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [contentSearchReady, searchSinceMs, suspended, tokens])

  // 搜索态是**一张按相关度排的平铺列表**，不再钻回四个分区里去找：命中的会话可能原本在
  // 置顶、某个分组或 Recent，按分区渲染就等于让最相关的那条排在第 5 屏。
  // 它原来属于哪里，由行尾的标签说明。
  const searchResults = useMemo(() => {
    if (!tokens.length) return { items: [], overflow: 0 }
    return rankSearchItems([
      ...buildSessionSearchResults({
        // 搜索沿用列表上的机器筛选：选了「只看某台电脑」之后，搜索不该把别的机器
        // 的会话又拉回来。时间档通过 `sinceMs` 走同一条判定。
        sessions: visibleSessions,
        tokens,
        sinceMs: searchSinceMs,
        contentMatches,
        groupOf: (id) => groupNamesBySession.get(id) || null,
        sectionLabelOf: resultLabelOf,
        scope: scopeId,
        cwd: cwdFilter
      }),
      ...buildDraftSearchResults({ drafts: draftTabs, tokens, scope: scopeId, cwd: cwdFilter })
    ])
  }, [
    contentMatches,
    cwdFilter,
    draftTabs,
    groupNamesBySession,
    resultLabelOf,
    scopeId,
    searchSinceMs,
    tokens,
    visibleSessions
  ])
  const searchItems = searchResults.items
  // 计数放在搜索框那一行：结果多的时候列表底部一行早就滚出屏幕了，那里说什么都看不见。
  const searchCountLabel = searchingContent ? '搜索中…' : `${searchItems.length} 个`
  const searchCountTitle = searchingContent
    ? '正在搜索会话内容…'
    : [
        `找到 ${searchItems.length} 个会话`,
        sessionFilterMode(filterMode).hours
          ? `仅搜索最近 ${sessionFilterMode(filterMode).label}内更新过的会话`
          : '',
        searchResults.overflow > 0 ? `只显示前 ${SESSION_SEARCH_RESULT_LIMIT} 条` : '',
        contentTruncated ? '内容搜索只覆盖了最近的会话' : ''
      ]
        .filter(Boolean)
        .join('；')

  useEffect(() => {
    setSearchFocus(0)
  }, [tokens])

  // 键盘移动时把高亮那一行滚进视野；鼠标悬浮的那一行与它共用同一格。
  useEffect(() => {
    const node = searchListRef.current?.querySelector(`[data-search-index="${searchFocus}"]`)
    node?.scrollIntoView({ block: 'nearest' })
  }, [searchFocus, searchItems])

  // 全局不靠 Tab 遍历。空搜索框按 ↓ 进入列表，↑/↓ 移动焦点而不打开会话；
  // ←/→ 到同一行的按钮。只看已挂载的行，跳过 Collapse 正在收起的子树。
  const onTreeKeyDown = (event) => {
    const { key, target, currentTarget } = event
    if (
      event.defaultPrevented ||
      event.nativeEvent.isComposing ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      event.shiftKey ||
      editing ||
      drag
    ) {
      return
    }
    const fromSearch = target === searchInputRef.current && !searching && key === 'ArrowDown'
    const row = target.closest('.session-tree-row, .session-tree-section')
    if (!row && !fromSearch) return
    if (target === row && row.matches('[role="treeitem"]') && (key === 'Enter' || key === ' ')) {
      event.preventDefault()
      if (!event.repeat) row.click()
      return
    }
    let next
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      const rows = Array.from(
        currentTarget.querySelectorAll(
          ':is(.session-tree-row, .session-tree-section):not([aria-hidden="true"] *)'
        )
      )
      const index = rows.indexOf(row) + (key === 'ArrowDown' ? 1 : -1)
      next = index < 0 ? searchInputRef.current : rows[index]
      if (next?.matches('.session-tree-section')) next = next.querySelector('.session-section-toggle')
    } else if (key === 'ArrowLeft' || key === 'ArrowRight') {
      const controls = Array.from(row.querySelectorAll('button'))
      if (row.matches('[role="treeitem"]')) controls.unshift(row)
      next = controls[controls.indexOf(target) + (key === 'ArrowRight' ? 1 : -1)]
    } else return
    event.preventDefault()
    next?.focus({ preventScroll: true })
    if (next !== searchInputRef.current) next?.scrollIntoView({ block: 'nearest' })
  }

  const openSearchItem = useCallback(
    (item) => {
      if (!item) return
      if (item.kind === 'draft') {
        if (item.draft) onSelectDraft?.(item.draft)
        if (item.draft) queueReveal({ nodeId: item.draft.id })
        return
      }
      // 只有「正文里真的命中」才带关键词去定位：草稿的词在输入框里，纯标题命中（snippet 为空）
      // 的会话正文里没有这串文字，两种情况带过去都只会得到一个 0 命中的查找条。
      const find = tokens.length && item.snippet ? { find: tokens } : undefined
      if (item.session) {
        // 侧栏搜索自己在本组件里 queueReveal，不再让 openSession 重复发一次定位。
        onOpenSession?.(item.session, { ...(find || {}), reveal: false })
        // 搜索把列表换成了结果行，定位要等查询清掉（那时树才画出来），见 queueReveal。
        queueReveal({ sessionId: item.session.id })
      }
    },
    [onOpenSession, onSelectDraft, queueReveal, tokens]
  )

  const openMenu = (event, payload) => {
    event.preventDefault()
    event.stopPropagation()
    // 会话菜单里的标记（内置标签 / 插件来源）来自宿主写出的文件：打开菜单时顺手重读一次，
    // 不必等到下一轮轮询（菜单条目是现算的，读回来就会补上）。
    if (payload.session) onRefreshAnnotations?.()
    setMenu({
      ...payload,
      x: event.clientX,
      y: event.clientY
    })
  }
  const openMenuAtElement = (event, payload) => {
    event.preventDefault()
    event.stopPropagation()
    if (payload.session) onRefreshAnnotations?.()
    const rect = event.currentTarget.getBoundingClientRect()
    setMenu({ ...payload, x: rect.right, y: rect.bottom + 2 })
  }

  const runAction = (action, menuPayload) => {
    if (
      (menuPayload.session?.parentSessionId || menuPayload.session?.nestedParentSessionId) &&
      ['pin', 'unpin', 'unassign'].includes(action)
    )
      return
    const annotation = parseAnnotationAction(action)
    const pluginMenu = parseSessionMenuAction(action)
    if (pluginMenu) {
      // 插件动作在会话的常驻 host 里跑（插件就在那个进程），页面只负责把结果写进剪贴板。
      onRunSessionMenu?.(
        { sessionId: menuPayload.session.id, cwd: menuPayload.session.cwd },
        pluginMenu
      )
    } else if (annotation) {
      const target = toggleTarget(annotations, menuPayload.session.id, annotation)
      onToggleAnnotation?.(menuPayload.session.id, target)
    } else if (action === 'pin' || action === 'unpin') onTogglePin(menuPayload.session.id)
    else if (action === 'unassign') onMoveSession(menuPayload.session.id, { section: 'recent' })
    else if (action === 'unnest') onSetSessionParent?.(menuPayload.session.id, null)
    else if (action === 'detail') setDetailSessionId(menuPayload.session.id)
    else if (action === 'fork') onForkSession?.(menuPayload.session.id)
    else if (action === 'share') onShareSession?.(menuPayload.session.id)
    else if (action === 'copy-id') void copyText(menuPayload.session.id)
    // 会话行带 session，草稿行（新对话）只有 draft：两者都要认，否则草稿的重命名抛错、
    // 编辑态进不去，表现成「点了没反应」。
    else if (action === 'rename') {
      const target = renameTargetOf(menuPayload)
      if (target) setEditing(target)
    } else if (action === 'reveal-document' && menuPayload.document) {
      void window.mica.files.reveal(menuPayload.document.path)
    } else if (action === 'delete')
      menuPayload.document
        ? onDeleteDocument?.(menuPayload.document.id)
        : menuPayload.session
          ? onDeleteSession(menuPayload.session.id)
          : onDeleteDraft(menuPayload.draft.id)
    else if (action === 'rename-group') setEditing({ kind: 'group', id: menuPayload.group.id })
    else if (action === 'new-subgroup') onCreateGroup(menuPayload.group.id)
    else if (action === 'new-session') onCreateSessionInGroup(menuPayload.group.id)
    else if (action === 'delete-group') onDeleteGroup(menuPayload.group.id)
  }

  /** 插件标记项插在删除项之前：删除永远排最后，误点就找不回来了。 */
  const menuItemsFor = (session) => {
    const items = sessionMenuItems({
      pinned: !!pins[session.id],
      inProject: effectiveSectionOf(session.id).section === 'project',
      // 普通嵌套（布局里的手动层级）可以「移出父会话」；subagent 的派生关系固定不变，不给这项。
      isChild: !!session.nestedParentSessionId,
      isSubagent: !!session.parentSessionId
    })
    // 插件贡献的两类项都插在删除之前：会话标记（数据，画点/勾）与插件动作（跑一段
    // 插件代码，例如把会话导出成 markdown 放进剪贴板）。
    return withExtraMenuItems(items, [
      ...annotationMenuItems(annotations, session.id),
      ...(Array.isArray(sessionMenuPlugins) ? sessionMenuPlugins : [])
    ])
  }

  const groupMenuItems = () => [
    ['new-session', '在此新建会话'],
    ['new-subgroup', '新建子分组'],
    ['rename-group', '重命名分组'],
    'separator',
    ['delete-group', '删除分组', true]
  ]

  /**
   * 标记二级菜单里的「添加…」：把新选项整份写回该来源的色板，再把它挂到当前会话上。
   * 校验在 session-annotations 的纯函数里做（空名、重名、上限），宿主还会再归一化一遍。
   */
  const addAnnotationOption = useCallback(
    async (pluginId, rawLabel) => {
      const provider = (annotations || []).find((item) => item.pluginId === pluginId)
      if (!provider) return { error: '这个标记来源已经不存在了' }
      const plan = planAddAnnotationOption(provider, rawLabel)
      if (plan.error) return { error: plan.error }
      const saved = await onReplaceAnnotationOptions?.(pluginId, plan.options)
      if (!saved?.ok) return { error: saved?.error || '没有保存成功' }
      const sessionId = menu?.session?.id
      // 新标签默认就打在当前右键的这条会话上；不想留着就在二级菜单里再点一下去掉。
      if (sessionId) {
        onToggleAnnotation?.(sessionId, { pluginId, optionId: plan.id, on: true })
      }
      return { ok: true }
    },
    [annotations, menu, onReplaceAnnotationOptions, onToggleAnnotation]
  )

  /** 标记二级菜单里的删除：从所有会话上摘掉这一项（先确认，告诉用户会摘掉几个会话）。 */
  const removeAnnotationOption = useCallback(
    async (pluginId, optionId) => {
      const provider = (annotations || []).find((item) => item.pluginId === pluginId)
      if (!provider) return
      const option = (provider.options || []).find((item) => item.id === optionId)
      const name = provider.name || pluginId
      const label = option?.label || optionId
      const used = annotationOptionUsage(provider, optionId)
      const confirmed = await confirmAction(
        used > 0
          ? `删除${name}「${label}」？它会从 ${used} 个会话上移除。`
          : `删除${name}「${label}」？`
      )
      if (!confirmed) return
      await onReplaceAnnotationOptions?.(
        pluginId,
        planRemoveAnnotationOption(provider, optionId).options
      )
    },
    [annotations, onReplaceAnnotationOptions]
  )

  // 拖拽重排用完整的置顶清单：眼睛看不到的外机会话也留在 session-sort.json 里。
  const sectionItems = { pinned: pinnedAll }
  const sectionOrderKey = (section, groupId) =>
    section === 'project' ? `project:${groupId}` : section

  const startDrag = (
    event,
    kind,
    section,
    id,
    groupId = null,
    parentSessionId = null,
    nestedParentSessionId = null
  ) => {
    setDrag({ kind, section, id, groupId, parentSessionId, nestedParentSessionId })
    event.dataTransfer.effectAllowed = 'move'
    // Firefox 不设置 data 就不会真的开始拖拽
    event.dataTransfer.setData('text/plain', id)
    if (kind === 'session') {
      const session = sessions.find((item) => item.id === id)
      event.dataTransfer.setData('application/x-mica-session', sessionDragText(session))
    }
  }
  const clearDrag = () => {
    setDrag(null)
    clearDropTarget()
  }
  const moveDragged = (source, target) => {
    if (source.kind === 'draft') onMoveDraft?.(source.id, target)
    else onMoveSession?.(source.id, target)
  }

  /** 被拖动会话自己的子树：拖进子树会把父子关系弄成环，那种落点不亮也不生效。 */
  const dragSubtree = useMemo(
    () => (drag?.kind === 'session' ? sessionDescendants(sessions, drag.id) : new Set()),
    [drag, sessions]
  )

  /**
   * 文本文件行之间的重排。
   *
   * 文件不是会话：它们不分区、不分组、也不按时间排，只在 Recent 顶部这一小段里按
   * 用户自己的顺序站着。所以这里不做「拖到会话行上」那一整套判定（跨分区、嵌套、
   * 成环都不存在），只认「插到另一份文件的前后」。
   */
  const documentOrder = useMemo(() => (documents || []).map((doc) => doc.id), [documents])

  const documentDropTarget = (event) => {
    const rect = event.currentTarget.getBoundingClientRect()
    return rowDropPosition({
      ratio: rect.height > 0 ? (event.clientY - rect.top) / rect.height : 0.5,
      canNest: false
    })
  }

  const hoverDocument = (id) => (event) => {
    if (drag?.kind !== 'document' || drag.id === id) return
    event.preventDefault()
    event.stopPropagation()
    publishDropTarget({ section: 'document', id, position: documentDropTarget(event) })
  }

  const dropDocument = (id) => (event) => {
    if (drag?.kind !== 'document') return
    event.preventDefault()
    event.stopPropagation()
    const source = drag
    const position = documentDropTarget(event)
    clearDrag()
    if (source.id === id) return
    const ids = [...documentOrder]
    const from = ids.indexOf(source.id)
    if (from < 0) return
    ids.splice(from, 1)
    const at = ids.indexOf(id)
    if (at < 0) return
    ids.splice(position === 'before' ? at : at + 1, 0, source.id)
    onReorderDocuments?.(ids)
  }

  const rowPosition = (event, source, id, canNestInto = true) => {
    const rect = event.currentTarget.getBoundingClientRect()
    return sessionRowDropPosition({
      ratio: rect.height > 0 ? (event.clientY - rect.top) / rect.height : 0.5,
      drag: source,
      targetId: id,
      descendantIds: dragSubtree,
      canNestInto
    })
  }

  const groupDropPosition = (event, groupId) => {
    const rect = event.currentTarget.getBoundingClientRect()
    const ratio = rect.height > 0 ? (event.clientY - rect.top) / rect.height : 0.5
    // 中间一半 = 变成这个分组的子分组；嵌套不成立时（兄弟分组、自己的子树…）
    // 退回上下两半分档，整行都能落，不然拖到兄弟分组中间毫无反应。
    return groupRowDrop({ ratio, drag, groupId, groups: projects?.groups || [] })
  }

  // 一次 drop 的统一出口：分组落到分组行/Projects 标题 = 换父级，会话照旧搬分区或重排。
  const applyDrop = (
    source,
    { section, targetId = null, groupId = null, items, order, position }
  ) => {
    const plan = resolveDrop({
      drag: source,
      section,
      targetId,
      groupId,
      groups: projects?.groups || [],
      items,
      order,
      position,
      descendantIds: source?.kind === 'session' ? sessionDescendants(sessions, source.id) : null
    })
    if (!plan) return
    if (plan.kind === 'nest') onSetSessionParent?.(source.id, plan.parentId)
    else if (plan.kind === 'move') moveDragged(source, plan.target)
    else if (plan.kind === 'move-group') onMoveGroup?.(plan.groupId, plan.parentId, plan.placement)
    else onReorderSessions(sectionOrderKey(section, groupId), plan.ids)
  }

  const hoverRow =
    (section, id, groupId = null, canNestInto = true) =>
    (event) => {
      if (!drag || drag.id === id) return
      // 文本文件只在文件行之间重排（见 hoverDocument）：会话行对它不是落点，
      // 也不能被当成「跨分区移动」，否则会拿着文件名去挪一条不存在的会话。
      if (drag.kind === 'document') return
      // 拖的是分组：落到某个分组里的会话行 = 挪进这个会话所在的分组（和落到分组行同义）。
      // Pinned / Recent 里的会话不属于任何分组，分组没地方可去，那里不做反应。
      if (drag.kind === 'group') {
        if (section !== 'project' || !groupId) return
        const plan = resolveDrop({
          drag,
          section,
          groupId,
          groups: projects?.groups,
          position: 'into'
        })
        if (!plan) return
        event.preventDefault()
        event.stopPropagation()
        publishDropTarget({ section, groupId, onGroup: true, position: 'into' })
        return
      }
      // 拖到会话行中间那条带子 = 成为它的子会话，上下两头 = 换分区 / 手动重排。
      // 草稿还没落盘、拖进自己的子树会成环，两种都不算嵌套。
      const position = rowPosition(event, drag, id, canNestInto)
      if (position === 'into') {
        event.preventDefault()
        event.stopPropagation()
        publishDropTarget({ section, id, groupId, into: true })
        return
      }
      event.preventDefault()
      event.stopPropagation()
      const sameTarget = (drag.groupId ?? null) === (groupId ?? null)
      if (drag.section !== section || !sameTarget) {
        publishDropTarget({ section, id, groupId, cross: true })
        return
      }
      // Recent 按时间排，没有手动顺序；普通嵌套子行的位置由父会话决定，也不参与手动排序：
      // 同分区的草稿也不在手动顺序里。无效区域要撤掉上一处落点，不限于当前行。
      if (section === 'recent' || drag.nestedParentSessionId || !canNestInto) {
        publishDropTarget(null)
        return
      }
      publishDropTarget({ section, id, groupId, position })
    }

  const dropRow =
    (section, targetId, groupId = null, canNestInto = true) =>
    (event) => {
      event.preventDefault()
      event.stopPropagation()
      const source = drag
      const position = rowPosition(event, source, targetId, canNestInto)
      clearDrag()
      if (source?.kind === 'document') return
      // 分组落到分组内的会话行 = 挪进那个分组；这一下落到别处就当没发生
      if (source?.kind === 'group') {
        if (section === 'project' && groupId)
          applyDrop(source, { section, groupId, position: 'into' })
        return
      }
      const items =
        (section === 'project' ? allGroupSessions.get(groupId) : sectionItems[section]) || []
      applyDrop(source, {
        section,
        targetId,
        groupId,
        items,
        order: sortOrder[sectionOrderKey(section, groupId)] || [],
        position
      })
    }

  const rowOverState = (section, id, groupId = null) =>
    over?.id === id && over?.section === section && (over?.groupId ?? null) === (groupId ?? null)

  /**
   * 一行会话。`nesting` 来自 `nestSessions`：子会话（subagent 派生或普通嵌套）多缩进一层；
   * 父会话在名称后显示折叠箭头，收起后状态由父行代显（与分组同一套规则）。
   */
  const renderSessionRow = (
    positionedRow,
    indent,
    section,
    groupId = null,
    nesting = null,
    filtered = false,
    inTasks = false
  ) => {
    const session = refreshedRows ? refreshedRows.get(positionedRow.id) : positionedRow
    if (!session) return null
    const nodeId = openBySession[session.id]
    // 右侧笔记覆盖会话但不卸载它。选中态只应指向当前可见内容。
    const active = !activeDocumentId && !!nodeId && activeSessionId === session.id
    const ownState = rowStateOfSession(session)
    const state = nesting?.collapsed
      ? mergeRowStates([ownState, ...nesting.hidden.map(rowStateOfSession)])
      : ownState
    const childDepth = nesting?.depth ?? 0
    const canCollapse = (nesting?.childCount ?? 0) > 0
    const childCollapsed = !!nesting?.collapsed
    const unreadState = unread[nodeId]
    const editingThis = editing?.kind === 'session' && editing.id === session.id
    const isOver = rowOverState(section, session.id, groupId)
    const draggingThis = drag?.id === session.id && drag?.kind === 'session'
    // 行尾是「最近结束时间」。Recent 里每行都给（时间就是这一列的语义）；Pinned / Projects
    // 是长期归档，只给 24 小时内活跃过的行，否则整列都是 15d / 4d 的噪声。
    // 会话快照里带固定 parentSessionId 的是派生子会话：subagent 只读，fork 可以继续对话；
    // 普通嵌套只存在于侧栏布局的 `nestedParentSessionId` 上。
    const isDerived = Boolean(session.parentSessionId)
    const derivedBadge = isDerived ? (session.forkedFromSessionId ? 'fork' : 'subagent') : null
    const relativeTime = isDerived
      ? ''
      : section === 'recent'
        ? relativeTimeShort(session.updatedAtMs)
        : activeTimeLabel(session.updatedAtMs)
    // Recent 行尾显示工作目录名，方便区分同名会话。筛选结果的平铺行不给：那一列已经是
    // 时间，再挤一个目录名就把标题截得只剩两三个字。
    const cwdLabel =
      derivedBadge
        ? derivedBadge
        : !filtered && section === 'recent' && multipleProjects
          ? baseName(session.cwd)
          : ''
    const flashing = reveal?.key === `s:${session.id}`
    const source = sessionSourceAppearance(session.remoteSource)
    const longPress = longPressHandlers((event) =>
      openMenu(event, { session, items: menuItemsFor(session) })
    )
    return (
      <li key={session.id} role="presentation">
        <div
          role="treeitem"
          tabIndex={active ? 0 : -1}
          aria-selected={active}
          aria-expanded={canCollapse ? !childCollapsed : undefined}
          data-reveal-key={`s:${session.id}`}
          data-session-status={ownState || undefined}
          className={`${rowClass} ${
            isOver && isIntoDrop(over)
              ? dropIntoClass
              : active
                ? 'bg-active text-fg-max'
                : 'text-nav-fg'
          } ${draggingThis ? 'opacity-40' : ''} ${flashing ? 'session-row-flash' : ''}`}
          data-session-source={source ? 'origin' : undefined}
          style={{ paddingLeft: rowIndent(indent) + childDepth * NEST_STEP, ...source?.style }}
          title={[session.title || session.id, session.cwd, source?.label]
            .filter(Boolean)
            .join(' — ')}
          // subagent 的派生关系固定不变：整行不能拖，也不能移出父会话。
          // 普通嵌套（nestedParentSessionId）可以拖：拖到另一条会话行中间 = 重新挂父级，
          // 拖到别的分区/分组 = 解除嵌套并移动；要拆开也可以走右键菜单的「移出父会话」。
          draggable={!editingThis && !filtered && !session.parentSessionId}
          {...longPress}
          onDragStart={
            filtered
              ? undefined
              : (event) => {
                  longPress.onDragStart?.(event)
                  startDrag(
                    event,
                    'session',
                    section,
                    session.id,
                    groupId,
                    session.parentSessionId ?? null,
                    session.nestedParentSessionId ?? null
                  )
                }
          }
          onDragEnd={filtered ? undefined : clearDrag}
          onDragOver={filtered || inTasks ? undefined : hoverRow(section, session.id, groupId)}
          onDrop={filtered || inTasks ? undefined : dropRow(section, session.id, groupId)}
          // 用户已经点中这一行，不需要再触发一次「露出来」的滚动 / 闪烁。
          onClick={() => onOpenSession(session, { reveal: false })}
          onDoubleClick={() => setEditing({ kind: 'session', id: session.id })}
          onContextMenu={(event) =>
            openMenu(event, {
              session,
              items: menuItemsFor(session)
            })
          }
        >
          {isOver && <DropBar position={over.position} />}
          {childDepth > 0 && (
            // 派生关系的引导线：从父行缩进处垂下来，把「这是谁的子会话」画在缩进之外，
            // 缩进档位因此可以留给分组层级。
            <span
              aria-hidden="true"
              className="pointer-events-none absolute inset-y-0 w-px bg-line"
              style={{ left: rowIndent(indent) + (childDepth - 1) * NEST_STEP + NEST_STEP / 2 }}
            />
          )}
          <RowLeading
            state={state}
            unreadKey={unreadState?.lastEventAt ?? 'running'}
            terminal={!!session.id && !!terminalSessions?.has(session.id)}
            draft={!!nodeId && !!draftNodes?.has(nodeId)}
          />
          {editingThis ? (
            <RenameInput
              value={session.title || session.id}
              onCommit={(value) => {
                const text = value.trim()
                if (text) onRenameSession(session.id, text)
                setEditing(null)
              }}
              onCancel={() => setEditing(null)}
            />
          ) : (
            <span className="flex min-w-0 flex-1 items-center gap-1.5">
              <span className="min-w-0 truncate">{session.title || session.id}</span>
              {(filtered || inTasks) && !!pins[session.id] && (
                <span className="shrink-0 text-fg-dim" title="已置顶">
                  <IconPin size={12} stroke={2} />
                </span>
              )}
              {canCollapse && (
                <button
                  type="button"
                  className="grid size-5 shrink-0 place-items-center rounded text-fg-muted hover:bg-overlay-strong hover:text-fg-strong"
                  aria-expanded={!childCollapsed}
                  onDoubleClick={(event) => event.stopPropagation()}
                  title={
                    childCollapsed
                      ? `展开 ${nesting.childCount} 个子会话`
                      : `收起 ${nesting.childCount} 个子会话`
                  }
                  onClick={(event) => {
                    // 折叠不能顺带打开或重命名会话。
                    event.stopPropagation()
                    setCollapsedChildIds((prev) => {
                      const next = new Set(prev)
                      if (next.has(session.id)) next.delete(session.id)
                      else next.add(session.id)
                      return [...next]
                    })
                  }}
                >
                  <IconChevronRight
                    size={12}
                    stroke={2}
                    className={`transition-transform ${childCollapsed ? '' : 'rotate-90'}`}
                  />
                </button>
              )}
            </span>
          )}
          <RowTail
            badge={derivedBadge}
            label={cwdLabel}
            labelTitle={session.cwd}
            relativeTime={ownState === 'awaiting' ? '待回复' : relativeTime}
            badges={annotationBadges(annotations, session.id)}
          />
        </div>
      </li>
    )
  }

  /** 草稿行：还没绑定真实会话的新对话，只有名称与状态位。 */
  const renderDraftRow = (node, indent = 0, groupId = null, filtered = false) => {
    const active = !activeDocumentId && (node.id === activeSessionId || node.id === selectedId)
    const state = rowStateOfDraft(node)
    const editingThis = editing?.kind === 'draft' && editing.id === node.id
    const dropSection = groupId ? 'project' : 'recent'
    const isOver = rowOverState(dropSection, node.id, groupId)
    const items = draftMenuItems()
    const flashing = reveal?.key === `d:${node.id}`
    const longPress = longPressHandlers((event) => openMenu(event, { draft: node, items }))
    return (
      <li key={node.id} role="presentation">
        <div
          role="treeitem"
          tabIndex={active ? 0 : -1}
          aria-selected={active}
          data-reveal-key={`d:${node.id}`}
          className={`${rowClass} ${
            isOver && isIntoDrop(over)
              ? dropIntoClass
              : active
                ? 'bg-active text-fg-max'
                : 'text-nav-fg'
          } ${drag?.kind === 'draft' && drag.id === node.id ? 'opacity-40' : ''} ${flashing ? 'session-row-flash' : ''}`}
          style={{ paddingLeft: rowIndent(indent) }}
          title="尚未关联真实会话的新对话"
          draggable={!editingThis && !filtered}
          {...longPress}
          onDragStart={(event) => {
            longPress.onDragStart?.(event)
            startDrag(event, 'draft', 'draft', node.id, groupId)
          }}
          onDragEnd={clearDrag}
          onDragOver={hoverRow(dropSection, node.id, groupId, false)}
          onDrop={dropRow(dropSection, node.id, groupId, false)}
          onClick={() => onSelectDraft(node)}
          onDoubleClick={() => setEditing({ kind: 'draft', id: node.id })}
          onContextMenu={(event) => openMenu(event, { draft: node, items })}
        >
          {isOver && <DropBar position={over.position} />}
          <RowLeading
            state={state}
            unreadKey={unread[node.id]?.lastEventAt ?? 'running'}
            draft={!!draftNodes?.has(node.id)}
          />
          {editingThis ? (
            <RenameInput
              value={node.text}
              onCommit={(value) => {
                const text = value.trim()
                if (text) onRenameDraft(node.id, text)
                setEditing(null)
              }}
              onCancel={() => setEditing(null)}
            />
          ) : (
            <span className="flex min-w-0 flex-1 items-center gap-1.5">
              <span className="min-w-0 truncate">{node.text}</span>
            </span>
          )}
        </div>
      </li>
    )
  }

  /**
   * 文本文件行：`$MICA_HOME/documents/` 里的一份真实文件，点击在右侧编辑器里打开。
   *
   * 文件图标复用会话的状态位，文件名和修改时间与会话标题、时间对齐。
   */
  const renderDocumentRow = (doc, indent = 0) => {
    const editingThis = editing?.kind === 'document' && editing.id === doc.id
    const opened = activeDocumentId === doc.id
    const isOver = over?.section === 'document' && over?.id === doc.id
    const draggingThis = drag?.kind === 'document' && drag.id === doc.id
    const items = documentMenuItems()
    const longPress = longPressHandlers((event) => openMenu(event, { document: doc, items }))
    return (
      <li key={`document:${doc.id}`} role="presentation">
        <div
          role="treeitem"
          tabIndex={opened ? 0 : -1}
          aria-selected={opened}
          className={`${rowClass} ${
            isOver && isIntoDrop(over)
              ? dropIntoClass
              : opened
                ? 'bg-active text-fg-max'
                : 'text-nav-fg'
          } ${draggingThis ? 'opacity-40' : ''}`}
          style={{ paddingLeft: rowIndent(indent) }}
          title={doc.path}
          draggable={!editingThis}
          {...longPress}
          onDragStart={(event) => {
            longPress.onDragStart?.(event)
            startDrag(event, 'document', 'document', doc.id)
            // 拖进输入框 = 填入它的绝对路径（与粘贴、从访达拖文件同一条规则）
            event.dataTransfer.setData('application/x-mica-session', doc.path)
          }}
          onDragEnd={clearDrag}
          onDragOver={hoverDocument(doc.id)}
          onDrop={dropDocument(doc.id)}
          onClick={() => onOpenDocument?.(doc)}
          onDoubleClick={() => setEditing({ kind: 'document', id: doc.id })}
          onContextMenu={(event) => openMenu(event, { document: doc, items })}
        >
          {isOver && <DropBar position={over.position} />}
          <Slot>
            <IconFileText size={14} stroke={1.75} className="shrink-0 text-fg-muted" />
          </Slot>
          {editingThis ? (
            <RenameInput
              value={doc.name}
              onCommit={(value) => {
                const text = value.trim()
                if (text) onRenameDocument?.(doc.id, text)
                setEditing(null)
              }}
              onCancel={() => setEditing(null)}
            />
          ) : (
            <span className="min-w-0 flex-1 truncate">{doc.name}</span>
          )}
          <RowTail label="" labelTitle="" relativeTime={relativeTimeShort(doc.updatedAt)} />
        </div>
      </li>
    )
  }

  /**
   * 搜索结果行：`[状态位][名称 / 命中片段][来源标签 + 时间]`。
   *
   * 与分区里的会话行共用同一套列栅格（Slot + rowIndent + NAME_OFFSET），所以搜索态和
   * 浏览态的缩进、状态位位置完全一致。差别有两点，都是刻意的：
   * - 不参与拖拽：搜索态没渲染任何分区标题，拖过去也无处可放；
   * - 名称下面多一行「为什么命中」——正文片段（内容命中）或高亮的目录（目录命中）。
   */
  const renderSearchRow = (item, index) => {
    const session = item.session
    const source = sessionSourceAppearance(session?.remoteSource)
    const editingThis =
      editing?.kind === (session ? 'session' : 'draft') &&
      editing.id === (session?.id || item.draft.id)
    const tabId = session ? openBySession[session.id] : item.id
    const active = !activeDocumentId && (session ? !!tabId && activeSessionId === session.id : item.id === activeSessionId)
    const state = session ? rowStateOfSession(session) : rowStateOfDraft(item.draft)
    const snippet = item.snippet
    const cwdLine = !snippet && item.cwdRanges.length ? item.cwd : null
    const label = item.label || baseName(item.cwd)
    const openMenuHere = (event) =>
      session
        ? openMenu(event, { session, items: menuItemsFor(session) })
        : openMenu(event, { draft: item.draft, items: draftMenuItems() })
    return (
      <li key={item.id} role="presentation">
        <div
          role="treeitem"
          tabIndex={-1}
          aria-selected={active}
          data-search-index={index}
          data-search-focused={searchFocus === index || undefined}
          className={`${snippet || cwdLine ? rowClassTall : rowClass} ${
            active
              ? 'bg-active text-fg-max'
              : searchFocus === index
                ? 'bg-overlay text-fg-max'
                : 'text-nav-fg'
          }`}
          data-session-source={source ? 'origin' : undefined}
          style={{ paddingLeft: rowIndent(0), ...source?.style }}
          title={[item.title, snippet?.text, item.cwd, source?.label].filter(Boolean).join('\n')}
          onMouseMove={() => {
            if (searchFocus !== index) setSearchFocus(index)
          }}
          onFocus={() => setSearchFocus(index)}
          onClick={() => openSearchItem(item)}
          onDoubleClick={() =>
            setEditing({ kind: session ? 'session' : 'draft', id: session?.id || item.draft.id })
          }
          onContextMenu={openMenuHere}
          {...longPressHandlers(openMenuHere)}
        >
          <RowLeading
            state={state}
            unreadKey={unread[tabId]?.lastEventAt ?? 'running'}
            terminal={!!session?.id && !!terminalSessions?.has(session.id)}
            draft={!!tabId && !!draftNodes?.has(tabId)}
          />
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="flex min-w-0 items-center gap-1.5">
              {editingThis ? (
                <RenameInput
                  value={session ? session.title || session.id : item.draft.text}
                  onCommit={(value) => {
                    const text = value.trim()
                    if (text) {
                      if (session) onRenameSession(session.id, text)
                      else onRenameDraft(item.draft.id, text)
                    }
                    setEditing(null)
                  }}
                  onCancel={() => setEditing(null)}
                />
              ) : (
                <span className="min-w-0 truncate">
                  <Highlighted text={item.title} ranges={item.titleRanges} />
                </span>
              )}
            </span>
            {snippet && (
              <span className="min-w-0 truncate text-[11px] leading-4 text-fg-muted">
                <Highlighted text={snippet.text} ranges={snippet.ranges} />
              </span>
            )}
            {cwdLine && (
              <span className="min-w-0 truncate text-[11px] leading-4 text-fg-muted">
                <Highlighted text={cwdLine} ranges={item.cwdRanges} />
              </span>
            )}
          </span>
          <RowTail
            label={label}
            labelTitle={session?.cwd || ''}
            relativeTime={session ? relativeTimeShort(session.updatedAtMs) : ''}
          />
        </div>
      </li>
    )
  }

  const renderGroup = (group, depth = 0) => {
    const nesting = childGroups(projects, group.id)
    const groupId = group.id
    const sessionsHere = groupRows.get(groupId) || []
    const draftsHere = draftsByGroup.get(groupId) || []
    const collapsed = !!collapsedGroups[groupId]
    const open = !collapsed
    const digest = groupDigests.get(groupId)
    // 折叠时才在行尾给一句「多久之前动过」：展开时下面的子行各自带着时间，
    // 分组行再重复一遍就是噪声。条数不画，完整事实都留在 tooltip 里
    const digestTime = collapsed ? activeTimeLabel(digest?.latestAt) : ''
    const editingThis = editing?.kind === 'group' && editing.id === groupId
    const isOver = over?.section === 'project' && over?.groupId === groupId && over?.onGroup
    // 只有子分组右移一层；分组里的会话/草稿与分组名同列（和 Recent 的会话对齐）。
    const childRows = [
      ...nesting.map((child) => renderGroup(child, depth + 1)).filter(Boolean),
      ...draftsHere.map((node) => renderDraftRow(node, depth, groupId)),
      ...sessionsHere.map((row) => renderSessionRow(row.session, depth, 'project', groupId, row))
    ]
    const toggleOpen = () => toggleGroupOpen(groupId)
    const longPress = longPressHandlers((event) =>
      openMenu(event, { group, items: groupMenuItems() })
    )
    return (
      <li key={groupId} role="presentation">
        <div
          role="treeitem"
          tabIndex={-1}
          aria-expanded={open}
          aria-label={group.name}
          data-editing={editingThis || undefined}
          className={`${groupRowClass} ${isOver && isIntoDrop(over) ? dropIntoClass : ''} ${
            drag?.kind === 'group' && drag.id === groupId ? 'opacity-40' : ''
          }`}
          style={{ paddingLeft: rowIndent(depth) }}
          title={
            digest?.latestAt
              ? `${group.name} · ${digest.count} 条 · 最近 ${relativeTimeShort(digest.latestAt)}`
              : group.name
          }
          draggable={!editingThis}
          {...longPress}
          onDragStart={(event) => {
            longPress.onDragStart?.(event)
            startDrag(event, 'group', 'project', groupId, group.parentId ?? null)
          }}
          onDragEnd={clearDrag}
          onClick={toggleOpen}
          onContextMenu={(event) => openMenu(event, { group, items: groupMenuItems() })}
          onDragOver={(event) => {
            if (!drag || drag.kind === 'document') return
            const position = drag.kind === 'group' ? groupDropPosition(event, groupId) : null
            const allowed =
              drag.kind === 'group'
                ? position !== null
                : !!resolveDrop({
                    drag,
                    section: 'project',
                    groupId,
                    groups: projects?.groups || [],
                    position
                  })
            if (!allowed) {
              publishDropTarget(null)
              return
            }
            event.preventDefault()
            event.stopPropagation()
            // 同一格里每次 dragover 都新建对象会让整棵树跟着重渲染，拖动时肉眼可见地卡
            publishDropTarget({ section: 'project', groupId, onGroup: true, position })
          }}
          onDrop={(event) => {
            event.preventDefault()
            event.stopPropagation()
            const source = drag
            const position = source?.kind === 'group' ? groupDropPosition(event, groupId) : null
            clearDrag()
            // 分组落到不合法的位置（自己、自己的子树、已经在那个父级下）不做任何变更
            if (source?.kind === 'group' && position === null) return
            // 落到分组行本身就是「移入这个分组」/「挂到这个分组下」；
            // 已经在里面的会在决策里被判为无操作
            applyDrop(source, {
              section: 'project',
              groupId,
              position
            })
          }}
        >
          {isOver && <DropBar position={over.position} />}
          <Slot>
            <span className="text-fg-muted" title="分组">
              {open ? <IconFolderOpen size={14} /> : <IconFolder size={14} />}
            </span>
            <RowBadge state={open ? null : hiddenGroupStates.get(groupId)} scope={group.name} />
          </Slot>
          {editingThis ? (
            <RenameInput
              value={group.name}
              onCommit={(value) => {
                const text = value.trim()
                if (text) onRenameGroup(groupId, text)
                setEditing(null)
              }}
              onCancel={() => setEditing(null)}
            />
          ) : (
            <span className="flex min-w-0 flex-1 items-center gap-1.5">
              <span className="truncate">{group.name}</span>
              <button
                type="button"
                aria-label={open ? `折叠 ${group.name}` : `展开 ${group.name}`}
                aria-expanded={open}
                className="grid size-5 shrink-0 place-items-center rounded text-fg-dim hover:text-fg-max"
                // 冒泡到分组行会再触发一次 toggleOpen，两次抵消等于点了没反应
                onClick={(event) => {
                  event.stopPropagation()
                  toggleOpen()
                }}
              >
                <IconChevronRight
                  size={13}
                  className={`transition-transform ${open ? 'rotate-90' : ''}`}
                />
              </button>
            </span>
          )}
          {/* 分组操作浮在行尾：它要是占位，右侧的时间就会被挤得比下面
              会话行的时间靠左；悬浮时让摘要淡出、按钮出现在同一块地方。 */}
          <span className="session-group-actions flex shrink-0 items-center gap-0.5 px-0.5">
            <ArcoAction
              type="button"
              iconOnly
              title="在此分组新建会话"
              aria-label={`在 ${group.name} 中新建会话`}
              className="shrink-0"
              style={{ width: 20, height: 20, padding: 0 }}
              onClick={(event) => {
                event.stopPropagation()
                onCreateSessionInGroup(groupId)
              }}
            >
              <IconPlus size={13} />
            </ArcoAction>
            <ArcoAction
              type="button"
              iconOnly
              title="分组操作"
              aria-label={`${group.name} 分组操作`}
              className="shrink-0"
              style={{ width: 20, height: 20, padding: 0 }}
              onClick={(event) => openMenuAtElement(event, { group, items: groupMenuItems() })}
            >
              <IconDots size={13} />
            </ArcoAction>
          </span>
          {digestTime ? (
            <span className="session-group-time shrink-0 text-[11px] tabular-nums text-fg-dim">
              {digestTime}
            </span>
          ) : null}
        </div>
        {childRows.length > 0 && (
          <Collapse open={open}>
            <ul role="group" className="flex flex-col gap-px">{childRows}</ul>
          </Collapse>
        )}
      </li>
    )
  }

  // 会话菜单的条目每次现算：标记（标签）在菜单开着的时候也能被增删，靠这一层把新的选项
  // 送进已经展开的二级菜单里，而不是重开菜单才看得到。其它菜单（草稿 / 文件 / 分组）
  // 打开后不依赖会变的数据，沿用打开时的那份条目。
  const menuNode = menu
  const menuItems = menu?.session ? menuItemsFor(menu.session) : menu?.items
  const renderSectionHeader = (name, label, Icon, options = {}) => {
    const { onAdd, addTitle, dropSection, accepts, hiddenState, meta } = options
    const isOverHeader = !!dropSection && over?.header === dropSection
    // 分区标题右端不画条数和时间（一列 15d / 4d 只是噪声），事实收进标题的 tooltip
    const metaTitle = meta?.count
      ? meta.latestAt
        ? `${label} 共 ${meta.count} 条，最近 ${relativeTimeShort(meta.latestAt)}`
        : `${label} 共 ${meta.count} 条`
      : undefined
    // 默认只接会话/草稿：分组换父级是 Projects 标题与分组行的事，落到别处不做任何反应
    const acceptsDrag = (source) =>
      !!source && (accepts ? accepts(source) : source.kind !== 'group')
    return (
      <div
        className={`session-tree-section relative mt-1 flex h-6 items-center gap-1 pr-1 ${
          isOverHeader ? dropIntoClass : ''
        }`}
        style={{ paddingLeft: rowIndent(0) }}
        onDragOver={
          dropSection
            ? (event) => {
                if (!acceptsDrag(drag) || drag.kind === 'document') return
                if (!resolveDrop({ drag, section: dropSection, groups: projects?.groups })) return
                event.preventDefault()
                event.stopPropagation()
                publishDropTarget({ header: dropSection })
              }
            : undefined
        }
        onDrop={
          dropSection
            ? (event) => {
                if (!acceptsDrag(drag)) return
                event.preventDefault()
                const source = drag
                clearDrag()
                applyDrop(source, { section: dropSection })
              }
            : undefined
        }
      >
        <button
          type="button"
          className="session-section-toggle flex h-full min-w-0 flex-1 items-center gap-1.5 text-left text-[13px] font-medium text-fg-dim"
          // sectionOpen 返回的是查询串或布尔值，aria 只接受 "true"/"false"
          aria-expanded={!!sectionOpen(name)}
          onClick={() => toggleSection(name)}
        >
          <Slot>
            <Icon size={14} />
            <RowBadge state={hiddenState} scope={label} />
          </Slot>
          <span className="truncate" title={metaTitle}>
            {label}
          </span>
          <IconChevronRight
            size={12}
            className={`shrink-0 transition-transform ${sectionOpen(name) ? 'rotate-90' : ''}`}
          />
        </button>
        {onAdd && (
          <ArcoAction
            type="button"
            iconOnly
            title={addTitle}
            aria-label={addTitle}
            // 与分区图标、标题同一个灰阶：加号是「这个分区里加一样东西」的入口，
            // 不是一条更重要的动作，默认不该比左边那串文字更黑、更抢眼。
            className="session-section-action shrink-0 text-fg-dim hover:text-fg-strong"
            // 位置由 flex 给：行高 24px、两侧各 4px 的按钮，图标因此与左侧箭头、文件夹
            // 落在同一条水平中线上（绝对定位时它会贴着行的上沿浮起来）。
            style={{ width: 20, height: 20, padding: 0 }}
            onClick={onAdd}
          >
            <IconPlus size={14} stroke={1.75} />
          </ArcoAction>
        )}
      </div>
    )
  }

  // 时间栏上下文不改变任务区的挂载位置。搜索、单状态筛选有自己的结果列表。
  const taskSection = !searching && !activeGroup && taskCount > 0 && (
    <section className="session-focus-tasks" aria-label="当前任务">
      {renderSectionHeader('tasks', '当前任务', IconActivity, {
        meta: { count: taskCount },
        hiddenState: sectionOpen('tasks') ? null : mergeRowStates([
          ...tasks.map(rowStateOfSession), ...taskDrafts.map(rowStateOfDraft)
        ])
      })}
      <Collapse open={sectionOpen('tasks')}>
        <ul role="tree" aria-label="等待与运行中的会话，不限时间" className="flex flex-col gap-px">
          {tasks.map((session) => {
            const { section, groupId } = effectiveSectionOf(session.id)
            return renderSessionRow(session, 0, section, groupId, null, filtering, true)
          })}
          {taskDrafts.map((node) => renderDraftRow(node, 0, draftGroups?.[node.id], filtering))}
        </ul>
      </Collapse>
    </section>
  )

  const blockProps = {
    mobile,
    scrollRef: treeScrollRef,
    retain: [editing?.id, menu?.session?.id, drag?.id, reveal?.key?.slice(2)]
  }
  const renderBlock = (block, filtered) =>
    block.kind === 'label' ? (
      <li
        key={`bucket-${block.bucket}`}
        className="session-tree-bucket mt-1 flex h-5 items-center text-[11px] font-medium tracking-wide text-fg-dim"
        style={{ paddingLeft: NAME_OFFSET }}
      >
        {block.label}
      </li>
    ) : (
      renderSessionRow(block.row.session, 0, 'recent', null, block.row, filtered)
    )

  return (
    <>
      <div className="session-tree-frame relative flex min-h-0 flex-1 flex-col">
        <div
          ref={treeScrollRef}
          className="session-tree-scroll min-h-0 flex-1 overflow-auto px-2 pb-2 no-drag"
          data-mobile={mobile || undefined}
          data-dragging={drag ? true : undefined}
          aria-busy={busy || undefined}
          onKeyDown={onTreeKeyDown}
          onPointerDownCapture={capture}
          onKeyDownCapture={capture}
          // 有效落点会 stopPropagation；行间空白、源行和不可接收的区域都清掉旧提示。
          onDragOver={drag ? () => publishDropTarget(null) : undefined}
          onDragLeave={(event) => {
            if (drag && !event.currentTarget.contains(event.relatedTarget)) publishDropTarget(null)
          }}
        >
          {/* 搜索框钉在滚动容器顶部：会话一多就要往下滚，搜索框跟着滚出去的话，想搜索
            还得先滚回顶部。`-mx-2 px-2` 让底色铺满整条，滚过去的内容不会从两侧透出来。 */}
          <div className="session-tree-toolbar sticky top-0 z-10 -mx-2 bg-panel px-2 pt-0.5 pb-1">
            <div className="session-search-bar">
              <Input
                ref={(instance) => {
                  searchInputRef.current = instance?.dom ?? null
                }}
                value={query}
                placeholder="搜索会话"
                aria-label="搜索会话"
                spellCheck={false}
                className="min-w-0 flex-1"
                height={28}
                prefix={<IconSearch size={14} />}
                suffix={!query && !mobile ? (
                  <kbd className="session-search-shortcut">{globalThis.window?.mica?.platform === 'darwin' ? '⌘K' : 'Ctrl K'}</kbd>
                ) : null}
                onChange={(value) => {
                  if (value.trim()) setActivityFilter('')
                  updateTreeState({ query: value })
                }}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return
                  if (event.key === 'ArrowDown' && searching) {
                    event.preventDefault()
                    setSearchFocus((index) =>
                      Math.min(index + 1, Math.max(0, searchItems.length - 1))
                    )
                  } else if (event.key === 'ArrowUp') {
                    event.preventDefault()
                    setSearchFocus((index) => Math.max(0, index - 1))
                  } else if (event.key === 'Enter') {
                    if (!searchItems.length) return
                    event.preventDefault()
                    openSearchItem(searchItems[Math.min(searchFocus, searchItems.length - 1)])
                  } else if (event.key === 'Escape' && query) {
                    event.preventDefault()
                    updateTreeState({ query: '' })
                  }
                }}
              />
              {query && (
                <ArcoAction
                  type="button"
                  iconOnly
                  title="清除搜索"
                  aria-label="清除搜索"
                  className="shrink-0"
                  style={{ width: 28, height: 28 }}
                  onClick={() => updateTreeState({ query: '' })}
                >
                  <IconX size={14} />
                </ArcoAction>
              )}
              {/* 贴着侧栏右边展开，卡片自己承接表面与滚动。 */}
              <SessionFilterPopover
                machines={machines}
                localMachineId={localMachineId}
                machineId={machineFilter}
                cwdFilter={cwdFilter}
                cwdChoices={cwdChoices}
                filterActive={filterActive}
                filterSummary={filterSummary}
                onCwdFilterChange={(cwd) =>
                  updateTreeState({
                    cwdFilter: cwd,
                    filterLimit: SESSION_TREE_FILTER_PREVIEW_LIMIT
                  })
                }
                onMachineChange={(machineId) =>
                  updateTreeState({
                    machineFilter: machineId || DEFAULT_SESSION_TREE_UI_STATE.machineFilter
                  })
                }
                onNewMachine={onNewMachine}
                onReset={clearFilters}
              />
            </div>
            {(cwdFilter || machineFilter !== 'all') && (
              <div className="session-scope-summary">
                {machineFilter !== 'all' && (
                  <button type="button" title="清除机器筛选" onClick={() => updateTreeState({ machineFilter: 'all' })}>
                    <span className="truncate">{selectedMachine?.name || '指定机器'}</span><IconX size={12} />
                  </button>
                )}
                {cwdFilter && (
                  <button type="button" title={`清除项目筛选：${cwdFilter}`} onClick={() => updateTreeState({ cwdFilter: '' })}>
                    <span className="truncate">{cwdLabel(cwdFilter)}</span><IconX size={12} />
                  </button>
                )}
              </div>
            )}
            {!searching && (
              <div className="session-activity-filters" role="group" aria-label="按状态筛选会话" data-tab-default="allow">
                {Object.entries(activityGroups).map(([key, group]) => {
                  const count = group.sessions.length + group.drafts.length
                  const selected = key === activityFilter
                  if (!count && !selected) return null
                  return (
                    <button
                      key={key}
                      type="button"
                      aria-pressed={selected}
                      data-status={key}
                      title={selected ? '取消状态筛选' : `只看${ACTIVITY_LABELS[key]}的会话${key === 'awaiting' || key === 'running' ? '（不限时间）' : ''}`}
                      onClick={() => {
                        setActivityFilter(selected ? '' : key)
                        treeScrollRef.current?.scrollTo({ top: 0 })
                      }}
                    >
                      {ACTIVITY_LABELS[key]} <span>{count}</span>
                    </button>
                  )
                })}
              </div>
            )}
            <SessionTimeRange value={filterMode} onChange={chooseFilter} />
            {searching && (
              <div role="group" aria-label="搜索匹配范围" className="session-search-scope">
                <div className="session-search-scope-track">
                  {SESSION_SEARCH_SCOPES.map((scope) => (
                    <button
                      key={scope.id}
                      type="button"
                      aria-pressed={scopeId === scope.id}
                      title={scope.hint}
                      className="session-search-scope-option"
                      onClick={() => updateTreeState({ searchScope: scope.id })}
                    >
                      {scope.label}
                    </button>
                  ))}
                  <SelectionRail value={scopeId} inset={6} />
                </div>
                <span className="session-search-scope-count" title={searchCountTitle}>
                  {searchCountLabel}
                </span>
              </div>
            )}
            {/* 提示不能挤动源行或挡住落点，否则短距离起拖会又落回源行。 */}
            {drag && !searching && (
              <p className="pointer-events-none absolute inset-x-2 bottom-0 z-10 rounded-md bg-panel px-2 py-1 text-[11px] leading-4 text-fg-dim shadow-sm">
                {drag.kind === 'group'
                  ? '拖到上下边缘调整顺序；拖到分组中间可成为它的子分组'
                  : drag.kind === 'document'
                    ? '拖到其他文本文件的上下边缘调整顺序'
                    : '拖到上下边缘换分区或调整顺序；拖到会话中间可成为它的子会话'}
              </p>
            )}
          </div>

          {searching ? (
            <div ref={searchListRef} className="flex flex-col gap-px">
              {searchItems.length ? (
                <ul role="tree" className="flex flex-col gap-px">
                  {searchItems.map((item, index) => renderSearchRow(item, index))}
                </ul>
              ) : (
                <p className="py-1 pr-2 text-xs text-fg-dim" style={{ paddingLeft: NAME_OFFSET }}>
                  {searchingContent ? '正在搜索会话内容…' : '没有匹配的会话。'}
                  {!searchingContent && filterMode !== 'all' && (
                    <button
                      type="button"
                      className="ml-1 text-fg-soft underline-offset-2 hover:text-fg-max hover:underline"
                      onClick={() => updateTreeState({ filterMode: 'all' })}
                    >
                      搜索全部时间
                    </button>
                  )}
                  {!searchingContent && cwdFilter && (
                    <button
                      type="button"
                      className="ml-1 text-fg-soft underline-offset-2 hover:text-fg-max hover:underline"
                      onClick={() => updateTreeState({ cwdFilter: '' })}
                    >
                      清除项目筛选
                    </button>
                  )}
                </p>
              )}
            </div>
          ) : filtering ? (
            <div className="flex flex-col gap-px">
              {taskSection}
              <ul role="tree" aria-label={ACTIVITY_LABELS[activityFilter] || '最近会话'} className="flex flex-col gap-px">
                {/* 新对话（草稿）排在最前，和 Recent 里同一套规则：它们没有时间戳，
                  但「刚刚开的」本来就该在每个窗口里都算一条。 */}
                {filterDraftRows.map((node) => renderDraftRow(node, 0, null, true))}
                {filterBlocks.length ? (
                  <SessionBlocks {...blockProps} blocks={filterBlocks}>
                    {(block) => renderBlock(block, true)}
                  </SessionBlocks>
                ) : filterDraftRows.length ? null : (
                  <li>
                    <p
                      className="py-1 pr-2 text-xs text-fg-dim"
                      style={{ paddingLeft: NAME_OFFSET }}
                    >
                      {!activeGroup && taskCount ? '这个时间段暂无其他会话。' : '没有符合条件的会话。'}
                      <button
                        type="button"
                        className="ml-1 text-fg-soft underline-offset-2 hover:text-fg-max hover:underline"
                        onClick={clearFilters}
                      >
                        看全部
                      </button>
                    </p>
                  </li>
                )}
              </ul>
              {filterOverflow > 0 && (
                <button
                  type="button"
                  className={`${rowClass} w-full text-fg-muted hover:text-fg-strong`}
                  style={{ paddingLeft: rowIndent(0) }}
                  onClick={() =>
                    updateTreeState((current) => ({
                      filterLimit: current.filterLimit + FILTER_PAGE_SIZE
                    }))
                  }
                >
                  <Slot>
                    <IconDots size={14} />
                    <RowBadge state={filterOverflowState} scope="筛选结果" />
                  </Slot>
                  <span className="min-w-0 flex-1 truncate text-left text-[13px]">
                    再显示 {filterPageSize} 条
                  </span>
                </button>
              )}
            </div>
          ) : (
            <div className="flex flex-col gap-px">
              {taskSection}
              <section>
                {renderSectionHeader('pinned', 'Pinned', IconPin, {
                  dropSection: 'pinned',
                  hiddenState: hiddenStates.pinned,
                  meta: sectionMeta.pinned
                })}
                <Collapse open={sectionOpen('pinned')}>
                  {() => pinned.length ? (
                    <ul role="tree" className="flex flex-col gap-px">
                      {pinnedRows.map((row) =>
                        renderSessionRow(row.session, 0, 'pinned', null, row)
                      )}
                    </ul>
                  ) : (
                    <p
                      className="py-1 pr-2 text-xs text-fg-dim"
                      style={{ paddingLeft: NAME_OFFSET }}
                    >
                      {tasks.some((row) => pins[row.id]) ? '置顶会话已在当前任务中显示。' : '暂无置顶会话。'}
                    </p>
                  )}
                </Collapse>
              </section>

              <section>
                {renderSectionHeader('project', 'Projects', IconFolders, {
                  onAdd: () => onCreateGroup(null),
                  addTitle: '新建分组',
                  // 会话没有「Projects 根」这一级（取消归属是拖到 Recent），这里只接分组
                  dropSection: 'project',
                  accepts: (source) => source.kind === 'group',
                  hiddenState: hiddenStates.project,
                  meta: sectionMeta.project
                })}
                <Collapse open={sectionOpen('project')}>
                  {() => projects?.groups?.length ? (
                    <ul role="tree" className="flex flex-col gap-px">
                      {childGroups(projects, null).map((group) => renderGroup(group))}
                    </ul>
                  ) : (
                    <p
                      className="py-1 pr-2 text-xs text-fg-dim"
                      style={{ paddingLeft: NAME_OFFSET }}
                    >
                      暂无项目分组，先新建一个分组。
                    </p>
                  )}
                </Collapse>
              </section>

              <section>
                {renderSectionHeader('recent', 'Recent', IconListTree, {
                  // 新建完直接把这一行放进重命名态：`未命名.md` 只是占位，名字当场就该能改
                  onAdd: () => {
                    const created = onCreateDocument?.()
                    void created?.then?.((doc) => {
                      if (doc?.id) setEditing({ kind: 'document', id: doc.id })
                    })
                  },
                  addTitle: '新建文本文件',
                  dropSection: 'recent',
                  hiddenState: hiddenStates.recent,
                  meta: sectionMeta.recent
                })}
                <Collapse open={sectionOpen('recent')}>
                  {() => recentList.length || rootDrafts.length || documents.length > 0 ? (
                    <>
                      <ul role="tree" className="flex flex-col gap-px">
                        {/* 文本文件排在最近会话之前：它们是用户自己摆在这里的参照物（笔记、
                          清单），不随时间漂移，也不参与 Recent 的按时间排序。 */}
                        {documents.map((doc) => renderDocumentRow(doc))}
                        {/* 草稿全部排在最近会话之前（正在用的那条最前）：新建会话还没落盘时
                          它只存在于这里，排在列表末尾等于让用户找不到刚开的对话。 */}
                        {recentDrafts.map((node) => renderDraftRow(node, 0, null))}
                        <SessionBlocks {...blockProps} blocks={recentBlocks}>
                          {(block) => renderBlock(block, false)}
                        </SessionBlocks>
                      </ul>
                      {recentOverflow > 0 && (
                        <button
                          type="button"
                          className={`${rowClass} w-full text-fg-muted hover:text-fg-strong`}
                          style={{ paddingLeft: rowIndent(0) }}
                          onClick={() =>
                            updateTreeState((current) => ({
                              recentLimit: current.recentLimit + RECENT_PAGE_SIZE
                            }))
                          }
                        >
                          <Slot>
                            <IconDots size={14} />
                            <RowBadge state={hiddenStates.recentOverflow} scope="Recent" />
                          </Slot>
                          <span className="min-w-0 flex-1 truncate text-left text-[13px]">
                            再显示 {recentPageSize} 条
                          </span>
                        </button>
                      )}
                    </>
                  ) : (
                    <p
                      className="py-1 pr-2 text-xs text-fg-dim"
                      style={{ paddingLeft: NAME_OFFSET }}
                    >
                      {hiddenByMachineCount > 0
                        ? `这台机器暂无最近会话；另有 ${hiddenByMachineCount} 条属于其他机器。`
                        : '暂无最近会话。'}
                    </p>
                  )}
                </Collapse>
              </section>
            </div>
          )}
        </div>
        {showBusy && (
          <div className="session-tree-busy" role="status" aria-live="polite">
            <span className="session-tree-busy-pill">
              <IconLoader2 size={13} className="animate-spin" aria-hidden="true" />
              <span>正在更新…</span>
            </span>
          </div>
        )}
      </div>
      {menuNode && (
        <ContextMenu
          menu={menuNode}
          items={menuItems}
          onClose={() => setMenu(null)}
          onAction={runAction}
          onAddAnnotation={addAnnotationOption}
          onRemoveAnnotation={removeAnnotationOption}
        />
      )}
      {detailSessionId &&
        createPortal(
          <Suspense fallback={null}>
            <SessionDetailModal
              sessionId={detailSessionId}
              onClose={() => setDetailSessionId(null)}
            />
          </Suspense>,
          document.body
        )}
    </>
  )
}
