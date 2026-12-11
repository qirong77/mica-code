import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  IconArrowBackUp,
  IconArrowUpRight,
  IconCheck,
  IconChevronRight,
  IconClipboard,
  IconDots,
  IconFileDiff,
  IconFolderOpen,
  IconGitBranch,
  IconGitCompare,
  IconList,
  IconRefresh,
  IconSearch,
  IconSquareMinus,
  IconSquarePlus,
  IconStar,
  IconStarFilled,
  IconX
} from '@tabler/icons-react'
import { FileSystemIcon } from './FileIcon'
import { ArcoAction, ArcoPopover, Checkbox, Input } from '@mica-config-ui/web'
import {
  findGitComparePin,
  gitComparePinSubtitle,
  gitComparePinTitle
} from '@packages/mica-common/gitComparePins.js'
import Collapse from './Collapse'
import { FloatingMenu, MenuItem, MenuSeparator } from './FloatingMenu'
import { GitComparePicker } from './GitComparePicker'
import { statusColor, statusLabel } from './git-decorations'
import { longPressHandlers } from './hooks'
import { setUiStateEntries, useUiStateValue } from './ui-state'
import {
  buildCompareRows,
  comparePreferences,
  compareTreeKey,
  filterCompareFiles,
  reconcileCompareFocus,
  revealComparePath,
  reviewSummary,
  visibleCompareRows
} from './git-compare-model'

const EMPTY_FILES = []
const EMPTY_REVIEWED = {}
const EMPTY_PINS = []
const ACTION =
  'grid size-6 shrink-0 place-items-center rounded-sm text-fg-muted hover:bg-overlay-strong hover:text-fg-max focus-visible:outline focus-visible:outline-1 focus-visible:outline-accent disabled:opacity-30'

function ReviewCheckbox({ row, onToggle }) {
  return (
    // 勾选框只有共享那一份（配置页的清单与这里同一套外观）；样式挂在 `.mica-config-ui`
    // 作用域下，所以就地包一层内嵌容器。
    <span
      className="mica-config-ui is-embed mx-1 flex shrink-0 items-center"
      onClick={(event) => {
        event.stopPropagation()
        event.currentTarget.closest('[role="treeitem"]')?.focus()
      }}
    >
      <Checkbox
        checked={row.checked}
        mixed={row.mixed}
        size="compact"
        disabled={!onToggle}
        label={`${row.checked ? '标记为未审阅' : '标记为已审阅'}：${row.path}`}
        title={row.mixed ? '部分文件已审阅' : row.checked ? '已审阅 · 点击取消' : '标记为已审阅'}
        onChange={(next) => onToggle?.(row.files, next)}
      />
    </span>
  )
}

function CompareRow({
  row,
  selected,
  focused,
  closed,
  preferences,
  onFocus,
  onActivate,
  onPin,
  onKeyDown,
  onContextMenu,
  onToggleReviewed,
  onOpenFile,
  onDiscard,
  onDiscardFolder,
  elementRef
}) {
  const directory = row.type === 'directory'
  const code = row.untracked
    ? 'U'
    : { added: 'A', deleted: 'D', modified: 'M', renamed: 'R' }[row.status] || 'M'
  const badgeColor = row.untracked
    ? 'bg-fg-ghost'
    : row.status === 'added'
      ? 'bg-success-soft'
      : row.status === 'deleted'
        ? 'bg-git-deleted'
        : 'bg-info'
  return (
    <div
      ref={elementRef}
      role="treeitem"
      aria-level={row.depth + 1}
      aria-expanded={directory ? !closed : undefined}
      aria-selected={selected}
      aria-checked={preferences.showCheckboxes ? (row.mixed ? 'mixed' : row.checked) : undefined}
      aria-label={`${row.path}, ${directory ? `${row.total} 个更改` : statusLabel(row.status)}`}
      tabIndex={focused ? 0 : -1}
      title={`${row.path}${row.uncommitted ? '\n包含未提交更改' : ''}${row.binary ? '\n二进制文件' : ''}`}
      className={`group relative flex h-[22px] shrink-0 cursor-default items-center pr-1 text-[13px] outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-accent ${selected ? 'bg-accent/15 text-fg-max' : 'text-fg-strong hover:bg-list-hover'}`}
      style={{ paddingLeft: 5 + row.depth * 8 }}
      onFocus={onFocus}
      onClick={onActivate}
      onDoubleClick={directory ? undefined : onPin}
      onKeyDown={onKeyDown}
      onContextMenu={onContextMenu}
      {...longPressHandlers(onContextMenu)}
    >
      {Array.from({ length: row.depth }, (_, index) => (
        <span
          key={index}
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 border-l border-line-soft"
          style={{ left: 12 + index * 8 }}
        />
      ))}
      <span className="grid size-4 shrink-0 place-items-center text-fg-muted">
        {directory && (
          <IconChevronRight
            size={14}
            className={`transition-transform ${closed ? '' : 'rotate-90'}`}
          />
        )}
      </span>
      {preferences.showCheckboxes && <ReviewCheckbox row={row} onToggle={onToggleReviewed} />}
      {directory || preferences.iconStyle === 'file' ? (
        <FileSystemIcon name={row.path} type={row.type} expanded={!closed} className="size-4" />
      ) : (
        <span
          aria-hidden="true"
          className={`grid size-4 shrink-0 place-items-center rounded-[5px] font-mono text-[11px] leading-none text-fg-max ${badgeColor}`}
        >
          {code}
        </span>
      )}
      <span className={`ml-[5px] min-w-0 truncate ${row.checked ? 'opacity-55' : ''}`}>
        {row.name}
      </span>
      {preferences.viewMode === 'list' && row.directory && (
        <span className="ml-1.5 min-w-0 flex-1 truncate text-[11px] text-fg-dim">
          {row.directory}
        </span>
      )}
      <span className="min-w-0 flex-1" />
      {/* 悬浮/聚焦才出现的行内操作（与 VS Code 的源代码管理一致）：先撤回再打开。
          撤回只对「工作区里还有未提交改动」的文件给出，撤的是工作区那份改动。 */}
      {!directory && (onDiscard || onOpenFile) && (
        <span className="ml-1 hidden shrink-0 items-center group-focus-within:flex group-hover:flex">
          {onDiscard && row.uncommitted && (
            <ArcoAction
              iconOnly
              type="button"
              tabIndex={-1}
              title="放弃更改"
              aria-label={`放弃更改：${row.path}`}
              className="grid size-[18px] shrink-0 place-items-center "
              onClick={(event) => {
                event.stopPropagation()
                onDiscard(row.files)
              }}
              onKeyDown={(event) => event.stopPropagation()}
            >
              <IconArrowBackUp size={13} />
            </ArcoAction>
          )}
          {onOpenFile && row.status !== 'deleted' && (
            <ArcoAction
              iconOnly
              type="button"
              tabIndex={-1}
              title="打开文件"
              aria-label={`打开文件：${row.path}`}
              className="grid size-[18px] shrink-0 place-items-center "
              onClick={(event) => {
                event.stopPropagation()
                onOpenFile(row.files[0])
              }}
              onKeyDown={(event) => event.stopPropagation()}
            >
              <IconArrowUpRight size={13} />
            </ArcoAction>
          )}
        </span>
      )}
      {/* 目录行也给一个「回退整个文件夹」的入口：右键菜单里已经有，但面板上最常见的
          动作不该只藏在右键里。 */}
      {directory && onDiscardFolder && (
        <span className="ml-1 hidden shrink-0 items-center group-focus-within:flex group-hover:flex">
          <ArcoAction
            iconOnly
            type="button"
            tabIndex={-1}
            title="回退此文件夹的更改"
            aria-label={`回退此文件夹的更改：${row.path}`}
            className="grid size-[18px] shrink-0 place-items-center "
            onClick={(event) => {
              event.stopPropagation()
              onDiscardFolder(row.path, row.files)
            }}
            onKeyDown={(event) => event.stopPropagation()}
          >
            <IconArrowBackUp size={13} />
          </ArcoAction>
        </span>
      )}
      {preferences.showStats && !row.binary && Boolean(row.additions || row.deletions) && (
        <span
          className="ml-1.5 flex shrink-0 gap-1 font-mono text-[10px] tabular-nums"
          aria-label={`新增 ${row.additions} 行，删除 ${row.deletions} 行`}
        >
          {row.additions > 0 && <span className="text-success-soft">+{row.additions}</span>}
          {row.deletions > 0 && <span className="text-danger-soft">−{row.deletions}</span>}
        </span>
      )}
      {row.uncommitted && (
        <span
          aria-label="包含未提交更改"
          title="包含未提交更改"
          className="ml-1.5 size-1 shrink-0 rounded-full bg-fg-muted"
        />
      )}
      {directory ? (
        <span className="ml-1.5 min-w-3 shrink-0 text-right text-[10px] tabular-nums text-fg-dim">
          {row.total}
        </span>
      ) : preferences.iconStyle === 'file' ? (
        <span
          className="ml-1.5 w-3 shrink-0 text-center text-[11px]"
          style={{ color: statusColor(row.status) }}
          aria-hidden="true"
        >
          {code}
        </span>
      ) : null}
    </div>
  )
}

/**
 * 星星上悬停弹出来的收藏列表：点一条把这一页切到那份比较，行尾 × 取消收藏。
 *
 * 不做成常驻的「收藏条」：在仓库里它要吃掉面板一整块高度，而真正需要它的时刻只有
 * 「我要切到另一个 PR」这一下。列表是整份的（含别的仓库），所以它也是跨仓库的入口。
 */
function PinsMenu({ pins, currentPin, onApply, onRemove }) {
  if (!pins.length) {
    return (
      <p className="w-[220px] rounded-md border border-line bg-panel px-2.5 py-2 text-[11px] leading-relaxed text-fg-muted shadow-xl">
        还没有收藏的比较。点上面那颗星，把现在这一份存下来。
      </p>
    )
  }
  return (
    // 浮层自己给表面：这套 Popover 只做定位，`.mica-menu` 那类列表才自带背景。
    <div
      role="menu"
      aria-label="收藏的比较"
      className="w-[320px] overflow-hidden rounded-md border border-line bg-panel py-1 shadow-xl"
    >
      <div className="px-2.5 pb-0.5 pt-1 text-[10px] text-fg-muted">收藏的比较 · {pins.length}</div>
      <ul className="max-h-[min(360px,60vh)] overflow-y-auto pb-1">
        {pins.map((pin) => {
          const active = currentPin?.id === pin.id
          const subtitle = pin.label ? gitComparePinSubtitle(pin) : ''
          return (
            <li
              key={pin.id}
              className={`group/pin flex items-center gap-1 pr-1 ${active ? 'bg-accent/15' : ''}`}
            >
              <button
                type="button"
                role="menuitem"
                className="flex min-w-0 flex-1 flex-col justify-center px-2.5 py-1 text-left hover:bg-list-hover focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-accent disabled:opacity-40"
                title={`${gitComparePinTitle(pin)}\n${gitComparePinSubtitle(pin)}\n${pin.repository}`}
                aria-current={active ? 'true' : undefined}
                disabled={!onApply}
                onClick={() => onApply?.(pin)}
              >
                <span
                  className={`block w-full truncate text-[12px] leading-4 ${active ? 'text-fg-max' : 'text-fg-strong'}`}
                >
                  {gitComparePinTitle(pin)}
                </span>
                {subtitle && (
                  <span className="block w-full truncate text-[10px] leading-3.5 text-fg-dim">
                    {subtitle}
                  </span>
                )}
              </button>
              <ArcoAction
                iconOnly
                type="button"
                tabIndex={-1}
                title={`取消收藏：${gitComparePinTitle(pin)}`}
                aria-label={`取消收藏：${gitComparePinTitle(pin)}`}
                /* 行尾的 × 只在悬停/聚焦这一行时出现：常显会让每条收藏看起来都像「要删掉」。
                   用 opacity 而不是 hidden——Arco 按钮自身的 display 规则比 Tailwind 的
                   `.hidden` 更靠后，藏不住。 */
                className="size-[18px] shrink-0 place-items-center opacity-0 transition-opacity pointer-events-none group-focus-within/pin:pointer-events-auto group-focus-within/pin:opacity-100 group-hover/pin:pointer-events-auto group-hover/pin:opacity-100"
                onClick={() => onRemove?.(pin)}
              >
                <IconX size={11} />
              </ArcoAction>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

/** Dedicated read-only Git Tree Compare surface. Reviewed fingerprints are owned by the parent. */
export function GitComparePanel({
  cwd,
  repository,
  loading,
  error,
  branch,
  compareBase,
  // 当前分支（我在开发的一侧）：给了它就是「提交对提交」的评审，没给就是当前工作区。
  // 它来自页面地址的 `?head=`，或面板上方第二个选择框（按仓库记住，不碰会话）。
  compareHead = null,
  onCompareBaseChange,
  onCompareHeadChange,
  onRefresh,
  selectedPath,
  onSelectFile,
  onOpenFile,
  onDiscard,
  onDiscardFolder,
  onRevealFile,
  onCopyPath,
  onOpenAll,
  // 收藏的 Git 比较：`pins` 是整份清单（含别的仓库），点了就切到那一条上。
  pins = EMPTY_PINS,
  onPinPut,
  onPinRemove,
  onApplyPin,
  reviewed = EMPTY_REVIEWED,
  onToggleReviewed
}) {
  const root = repository?.root || cwd || ''
  const preferencesByRoot = useUiStateValue('gitComparePreferences', EMPTY_REVIEWED)
  const preferences = useMemo(
    () => comparePreferences(preferencesByRoot?.[root]),
    [preferencesByRoot, root]
  )
  const [collapsed, setCollapsed] = useState(() => new Set())
  const [rootCollapsed, setRootCollapsed] = useState(false)
  const [query, setQuery] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  // `null` | 'base'（目标分支）| 'head'（当前分支）
  const [pickerOpen, setPickerOpen] = useState(null)
  // 悬停打开的收藏列表：自己控制开合，点一条之后立刻收起（否则它盖在刚打开的那份 diff 上）。
  const [pinsOpen, setPinsOpen] = useState(false)
  const [menu, setMenu] = useState(null)
  const [focusedId, setFocusedId] = useState(null)
  const treeRef = useRef(null)
  const rowRefs = useRef(new Map())
  const previousRowsRef = useRef([])
  const treeFocusedRef = useRef(false)
  const searchRef = useRef(null)
  const revealedRef = useRef('')
  const menuReturnRef = useRef(null)
  const menuScopeRef = useRef(null)
  const suppressClickUntilRef = useRef(0)
  const files = repository?.files || EMPTY_FILES
  const visibleFiles = useMemo(
    () => filterCompareFiles(files, query, preferences.unreviewedOnly, reviewed),
    [files, query, preferences.unreviewedOnly, reviewed]
  )
  const allRows = useMemo(
    () => buildCompareRows(visibleFiles, { ...preferences, reviewed }),
    [visibleFiles, preferences, reviewed]
  )
  const rows = useMemo(() => visibleCompareRows(allRows, collapsed), [allRows, collapsed])
  const progress = useMemo(() => reviewSummary(files, reviewed), [files, reviewed])
  const visibleProgress = useMemo(
    () => reviewSummary(visibleFiles, reviewed),
    [visibleFiles, reviewed]
  )
  const effectiveFocus = focusedId
    ? reconcileCompareFocus(rows, focusedId, previousRowsRef.current)
    : rows.find((row) => row.path === selectedPath)?.id || rows[0]?.id
  const repoName = root.split(/[\\/]/).filter(Boolean).at(-1) || '仓库'
  const branchName =
    (typeof branch === 'string' ? branch : branch?.name) || repository?.branch || 'HEAD'
  const baseName =
    compareBase?.kind === 'head'
      ? 'HEAD'
      : compareBase?.kind && compareBase.kind !== 'auto'
        ? compareBase.name || compareBase.ref || repository?.baseLabel || '选择基线'
        : repository?.baseLabel || '自动基线'
  // 标题用宿主算好的短名（去掉 `origin/`，与右侧编辑器、欢迎页同一口径）；
  // `baseName` 留给选择框，那里要显示用户点的是哪一个 ref。
  const baseLabel = repository?.baseLabel || baseName
  const failure = error || repository?.error
  // 评审模式：当前分支不是当前工作区，所以「工作区」那套文案不适用。
  const reviewMode = Boolean(compareHead)
  const headComparison =
    !reviewMode && (compareBase?.kind === 'head' || repository?.base === 'HEAD')
  const headName = reviewMode
    ? repository?.headLabel || compareHead?.name || compareHead?.ref || '选择分支'
    : '工作区'
  const targetName = reviewMode ? headName : branchName
  // 要比的那一侧已经合入基线：diff 为空是事实，得说出原因，否则像漏算了差异。
  const merged = Boolean(repository?.merged)
  const canSwitchToWorktree = Boolean(!loading && merged && reviewMode && onCompareHeadChange)
  const filtered = Boolean(query.trim() || preferences.unreviewedOnly)
  const unavailable = !cwd || !repository || Boolean(failure)
  // 现在这份比较的身份：收藏就是把它整个存下来。`head` 为空＝比工作区，`base` 为空＝自动基线，
  // 与 `useGitWorkspace` 写进界面的那两个键同一套含义，所以收藏点回来就是原样。
  const pinRepository = repository?.root || ''
  const pinHead = compareHead?.ref || null
  const pinBase = compareBase && compareBase.kind !== 'auto' ? compareBase.ref || null : null
  const currentPin = findGitComparePin(pins, {
    repository: pinRepository,
    head: pinHead,
    base: pinBase
  })
  const canPin = Boolean(pinRepository && onPinPut)

  function togglePin() {
    if (!pinRepository) return
    if (currentPin) {
      onPinRemove?.(currentPin)
      return
    }
    // 标签留空：面板自己按「仓库 · 两侧 ref」拼主标题，第三方（`job pin` 之类）才带自己的名字。
    onPinPut?.({ repository: pinRepository, head: pinHead, base: pinBase, source: 'user' })
  }

  const closeMenu = useCallback(() => {
    setMenu(null)
    if (menuReturnRef.current?.isConnected) menuReturnRef.current.focus()
  }, [])

  function setPreference(key, value) {
    if (root)
      setUiStateEntries('gitComparePreferences', { [root]: { ...preferences, [key]: value } })
  }

  useEffect(() => {
    setCollapsed(new Set())
    setRootCollapsed(false)
    setQuery('')
    setMenu(null)
    setPickerOpen(null)
    setFocusedId(null)
    revealedRef.current = ''
  }, [root])

  useEffect(() => {
    if (!selectedPath) return
    const key = `${root}:${preferences.viewMode}:${preferences.compactFolders}:${selectedPath}`
    if (
      revealedRef.current === key ||
      !allRows.some((row) => row.type === 'file' && row.path === selectedPath)
    )
      return
    revealedRef.current = key
    setCollapsed((current) => revealComparePath(allRows, selectedPath, current))
    setRootCollapsed(false)
    setFocusedId(`file:${selectedPath}`)
    requestAnimationFrame(() =>
      rowRefs.current.get(`file:${selectedPath}`)?.scrollIntoView?.({ block: 'nearest' })
    )
  }, [selectedPath, root, preferences.viewMode, preferences.compactFolders, allRows])

  useEffect(() => {
    if (searchOpen) searchRef.current?.focus()
  }, [searchOpen])

  useEffect(() => {
    previousRowsRef.current = rows
  }, [rows])

  useEffect(() => {
    if (focusedId && effectiveFocus && focusedId !== effectiveFocus) setFocusedId(effectiveFocus)
  }, [effectiveFocus, focusedId])

  useEffect(() => {
    if (treeFocusedRef.current && document.activeElement === document.body && !rootCollapsed)
      rowRefs.current.get(effectiveFocus)?.focus()
  }, [rows, effectiveFocus, rootCollapsed])

  useEffect(() => {
    if (!menu) return undefined
    const controls = () => [
      ...(menuScopeRef.current?.querySelectorAll('[role="menuitem"]:not(:disabled)') || [])
    ]
    controls()[0]?.focus()
    const navigate = (event) => {
      if (!menuScopeRef.current?.contains(event.target)) return
      const buttons = controls()
      const index = buttons.indexOf(document.activeElement)
      const next =
        event.key === 'ArrowDown'
          ? (index + 1) % buttons.length
          : event.key === 'ArrowUp'
            ? (index - 1 + buttons.length) % buttons.length
            : event.key === 'Home'
              ? 0
              : event.key === 'End'
                ? buttons.length - 1
                : null
      if (next != null) {
        event.preventDefault()
        buttons[next]?.focus()
      }
      if (event.key === 'Tab') closeMenu()
    }
    window.addEventListener('keydown', navigate)
    return () => window.removeEventListener('keydown', navigate)
  }, [menu, closeMenu])

  function toggleFolder(id) {
    setCollapsed((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function activate(row) {
    if (Date.now() < suppressClickUntilRef.current) return
    setFocusedId(row.id)
    rowRefs.current.get(row.id)?.focus()
    if (row.type === 'directory') toggleFolder(row.id)
    else onSelectFile?.(row.files[0])
  }

  function openMenu(event, row = null) {
    event.preventDefault()
    event.stopPropagation()
    if (event.pointerType && event.pointerType !== 'mouse') {
      suppressClickUntilRef.current = Date.now() + 800
    }
    if (row) {
      setFocusedId(row.id)
      rowRefs.current.get(row.id)?.focus()
    }
    menuReturnRef.current = document.activeElement
    setMenu({ x: event.clientX, y: event.clientY, row })
  }

  function onTreeKey(event, row) {
    if (event.target !== event.currentTarget || event.nativeEvent.isComposing) return
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      const rect = event.currentTarget.getBoundingClientRect()
      openMenu(
        {
          preventDefault: () => event.preventDefault(),
          stopPropagation: () => event.stopPropagation(),
          clientX: rect.left + 30,
          clientY: rect.bottom
        },
        row
      )
      return
    }
    const action = compareTreeKey(rows, row.id, event.key, collapsed)
    if (!Object.keys(action).length) return
    event.preventDefault()
    if (action.focusId) {
      setFocusedId(action.focusId)
      rowRefs.current.get(action.focusId)?.focus()
      rowRefs.current.get(action.focusId)?.scrollIntoView?.({ block: 'nearest' })
    }
    if (action.toggleId) toggleFolder(action.toggleId)
    if (action.activateId) onSelectFile?.(row.files[0])
    if (action.reviewId && preferences.showCheckboxes) onToggleReviewed?.(row.files, !row.checked)
  }

  function menuAction(run) {
    closeMenu()
    run()
  }
  const context = menu?.row
  const menuFiles = context?.files || visibleFiles
  const menuProgress = context || visibleProgress
  // 撤回只对「工作区里还有未提交改动」的文件有意义：比基线多出来的已提交改动撤不掉。
  const discardable = menuFiles.filter((file) => file.uncommitted)

  return (
    <section
      className="flex h-full min-h-0 flex-col text-fg-strong"
      aria-label="Git 比较"
      aria-busy={Boolean(loading)}
    >
      <header className="flex h-[35px] shrink-0 items-center gap-0.5 pl-4 pr-2">
        <span
          className="min-w-0 flex-1 truncate text-[13px] font-semibold"
          title={root ? `Git 比较 · ${root}` : 'Git 比较'}
        >
          {repoName || 'Git 比较'}
        </span>
        {/* 收藏这份比较：一次存下仓库 + 要比的一侧 + 目标分支，之后在「收藏的比较」里一键切回。 */}
        {/* 星＝收藏 / 取消收藏这份比较；**鼠标悬停**在上面弹出收藏列表，点一条切过去。
            这里不做「收藏条」常驻：仓库目录里它占掉一整块，而真正需要它的是切 PR 的那一刻。
            目录不是仓库时星也照样能悬（点它没有意义，所以只做淡出，不用 disabled——
            禁用的按钮在部分浏览器里连 mouseenter 都不发，列表就永远打不开）。 */}
        <ArcoPopover
          className="mica-menu-popover"
          popupVisible={pinsOpen}
          onVisibleChange={setPinsOpen}
          trigger="hover"
          position="br"
          escToClose
          triggerProps={{ showArrow: false, popupAlign: { top: 6 } }}
          getPopupContainer={() => document.body}
          style={{ zIndex: 10000 }}
          content={
            <PinsMenu
              pins={pins}
              currentPin={currentPin}
              onApply={(pin) => {
                // 先收起再切：切过去之后这个浮层正好压在刚打开的 diff 上。
                setPinsOpen(false)
                onApplyPin?.(pin)
              }}
              onRemove={onPinRemove}
            />
          }
        >
          <ArcoAction
            iconOnly
            type="button"
            className={`${ACTION} ${canPin ? '' : 'opacity-40'}`}
            title={
              canPin
                ? `${currentPin ? '取消收藏这份比较' : '收藏这份比较'} · 悬停查看收藏列表`
                : '收藏的比较 · 悬停查看'
            }
            aria-label={currentPin ? '取消收藏这份比较' : '收藏这份比较'}
            aria-pressed={Boolean(currentPin)}
            aria-haspopup="menu"
            aria-expanded={pinsOpen}
            aria-disabled={!canPin}
            onClick={() => {
              if (canPin) togglePin()
            }}
          >
            {currentPin ? (
              <IconStarFilled size={15} className="text-warn-soft" />
            ) : (
              <IconStar size={15} />
            )}
          </ArcoAction>
        </ArcoPopover>
        <ArcoAction
          iconOnly
          type="button"
          className={ACTION}
          title="筛选更改"
          aria-label="筛选更改"
          aria-pressed={searchOpen}
          onClick={() => {
            setSearchOpen((value) => !value)
            if (searchOpen) setQuery('')
          }}
        >
          <IconSearch size={15} />
        </ArcoAction>
        <ArcoAction
          iconOnly
          type="button"
          className={ACTION}
          title="刷新比较"
          aria-label="刷新比较"
          disabled={!cwd || loading}
          onClick={onRefresh}
        >
          <IconRefresh size={15} className={loading ? 'animate-spin' : ''} />
        </ArcoAction>
        <ArcoAction
          iconOnly
          type="button"
          className={ACTION}
          title="折叠所有文件夹"
          aria-label="折叠所有文件夹"
          disabled={!allRows.length}
          onClick={() => {
            setCollapsed(
              new Set(allRows.filter((row) => row.type === 'directory').map((row) => row.id))
            )
            setRootCollapsed(false)
          }}
        >
          <IconSquareMinus size={15} />
        </ArcoAction>
        <ArcoAction
          iconOnly
          type="button"
          className={ACTION}
          title="更多比较操作"
          aria-label="更多比较操作"
          data-git-compare-menu="true"
          aria-haspopup="menu"
          aria-expanded={Boolean(menu && !menu.row)}
          onClick={(event) => {
            if (menu && !menu.row) {
              closeMenu()
              return
            }
            const rect = event.currentTarget.getBoundingClientRect()
            openMenu({
              preventDefault() {},
              stopPropagation() {},
              clientX: rect.left,
              clientY: rect.bottom
            })
          }}
        >
          <IconDots size={16} />
        </ArcoAction>
      </header>

      {/* 比较的两头各一格：上「比较分支」（我在开发的一侧，缺省工作区），下「目标分支」
          （合入的去处，通常是默认分支）。两格随时可换，改的只是这一页的对比，不碰会话。
          上面那格不能叫「当前分支」：它是按仓库记住的选择，checkout 到别的分支后仍停在
          上一条分支上（评审别人的需求就是这种用法），叫当前分支会让人以为在比工作区。
          不是仓库时这两格没有意义（选什么都没得比），收起来，只留收藏与那句说明。 */}
      {repository && (
        <div className="mx-2 mb-1 shrink-0 overflow-hidden rounded-sm border border-line-soft bg-overlay-subtle">
        <ArcoAction
          type="button"
          className="flex h-8 w-full min-w-0 items-center gap-2 px-2 mica-arco-row text-left focus-visible:outline focus-visible:outline-1 focus-visible:outline-accent disabled:opacity-40"
          disabled={!cwd || !onCompareHeadChange}
          title={`比较分支：${headName} · 点击选择分支、标签或提交`}
          aria-label={`比较分支：${headName}`}
          aria-haspopup="dialog"
          aria-expanded={pickerOpen === 'head'}
          onClick={() => setPickerOpen('head')}
        >
          <IconFileDiff size={15} className="shrink-0 text-fg-soft" />
          <span className="shrink-0 select-text text-[11px] text-fg-muted">比较分支</span>
          <span className="min-w-0 flex-1 select-text truncate text-[12px] text-fg-strong">
            {headName}
          </span>
          <IconChevronRight size={12} className="shrink-0 rotate-90 text-fg-muted" />
        </ArcoAction>
        <div className="h-px bg-line-soft" />
        <ArcoAction
          type="button"
          className="flex h-8 w-full min-w-0 items-center gap-2 px-2 mica-arco-row text-left focus-visible:outline focus-visible:outline-1 focus-visible:outline-accent disabled:opacity-40"
          disabled={!cwd || !onCompareBaseChange}
          title={`目标分支：${baseName} · 点击选择分支、标签或提交`}
          aria-label={`目标分支：${baseName}`}
          aria-haspopup="dialog"
          aria-expanded={pickerOpen === 'base'}
          onClick={() => setPickerOpen('base')}
        >
          <IconGitCompare size={15} className="shrink-0 text-info-soft" />
          <span className="shrink-0 select-text text-[11px] text-fg-muted">目标分支</span>
          <span className="min-w-0 flex-1 select-text truncate text-[12px] text-fg-strong">
            {baseName}
          </span>
          <IconChevronRight size={12} className="shrink-0 rotate-90 text-fg-muted" />
        </ArcoAction>
        </div>
      )}

      {searchOpen && (
        <div className="mx-2 mb-1 flex h-[26px] shrink-0 items-center gap-1 rounded-sm border border-line bg-overlay-subtle px-2 focus-within:border-accent/70">
          <IconSearch size={13} className="shrink-0 text-fg-muted" />
          <Input
            ref={(instance) => { searchRef.current = instance?.dom ?? null }}
            aria-label="按路径筛选更改"
            placeholder="筛选文件或路径"
            value={query}
            className="min-w-0 flex-1"
            onChange={setQuery}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                setQuery('')
                setSearchOpen(false)
                rowRefs.current.get(effectiveFocus)?.focus()
              }
              if (event.key === 'ArrowDown') {
                event.preventDefault()
                rowRefs.current.get(effectiveFocus)?.focus()
              }
            }}
          />
          <ArcoAction
            iconOnly
            type="button"
            className=" "
            title="关闭筛选"
            aria-label="关闭筛选"
            onClick={() => {
              setQuery('')
              setSearchOpen(false)
            }}
          >
            <IconX size={13} />
          </ArcoAction>
        </div>
      )}
      {preferences.unreviewedOnly && (
        <div className="mx-2 mb-1 flex shrink-0 items-center gap-1 text-[11px] text-info-soft">
          <IconCheck size={12} />
          <span className="flex-1">仅显示未审阅</span>
          <ArcoAction
            iconOnly
            type="button"
            title="显示全部更改"
            aria-label="显示全部更改"
            onClick={() => setPreference('unreviewedOnly', false)}
          >
            <IconX size={13} />
          </ArcoAction>
        </div>
      )}

      {!unavailable && (
        <button
          type="button"
          title={reviewMode ? `${root}\n比较 ${targetName}` : `${root}\n当前分支：${branchName}`}
          aria-expanded={!rootCollapsed}
          className="flex h-[22px] shrink-0 items-center gap-1 px-[5px] text-left hover:bg-list-hover"
          onClick={() => setRootCollapsed((value) => !value)}
        >
          <IconChevronRight
            size={14}
            className={`shrink-0 text-fg-muted transition-transform ${rootCollapsed ? '' : 'rotate-90'}`}
          />
          <IconGitBranch size={12} className="shrink-0 text-fg-dim" />
          <span className="min-w-0 flex-1 truncate text-[11px] text-fg-soft">
            {reviewMode ? `${targetName} · 相对 ${baseLabel}` : `${branchName} · 工作区`}
          </span>
          <span className="mr-1 text-[10px] tabular-nums text-fg-muted">
            {filtered ? `${visibleFiles.length}/` : ''}
            {files.length}
          </span>
        </button>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden pb-2">
        {repository?.warning && (
          <div role="status" className="px-3 py-2 text-[11px] text-warn-soft">
            {repository.warning}
          </div>
        )}
        {failure ? (
          <div role="alert" className="px-4 py-4 text-[12px] leading-relaxed">
            <p className="mb-2 text-danger-soft">
              {typeof failure === 'string' ? failure : failure.message || '无法读取 Git 比较'}
            </p>
            <ArcoAction
              type="button"
              className=" hover:underline"
              disabled={loading}
              onClick={onRefresh}
            >
              重新比较
            </ArcoAction>
          </div>
        ) : !cwd ? (
          <p className="px-4 py-4 text-[12px] leading-relaxed text-fg-muted">
            选择一个项目或终端会话以比较 Git 更改。
          </p>
        ) : !repository ? (
          <div role="status" className="px-4 py-4 text-[12px] leading-relaxed text-fg-muted">
            <p>{loading ? '正在读取仓库…' : '当前目录不属于 Git 仓库。'}</p>
            {!loading && pins.length > 0 && (
              <p className="mt-1">鼠标移到上方的星星上，可以切到收藏的 PR（共 {pins.length} 份）。</p>
            )}
          </div>
        ) : !files.length ? (
          <div role="status" className="px-4 py-5 text-[12px] leading-relaxed text-fg-muted">
            <IconCheck size={22} className="mb-2 text-fg-faint" />
            <p>
              {loading
                ? '正在比较…'
                : merged
                  ? `${targetName} 已经合入 ${baseLabel}，没有自己的提交。`
                  : headComparison
                    ? '工作区没有未提交的更改。'
                    : `相对 ${baseLabel} 没有更改。`}
            </p>
            {/* 这里最常见的一种「空」不是漏算，而是选中的那一侧早就合进了基线：给一条
                回到工作区的路，比让人去猜选择框为什么还停在上一条分支上要好。 */}
            {canSwitchToWorktree && (
              <ArcoAction
                type="button"
                className="mt-2 hover:underline"
                onClick={() =>
                  onCompareHeadChange({ kind: 'worktree', ref: null, name: '工作区' })
                }
              >
                切回工作区比较
              </ArcoAction>
            )}
            <ArcoAction
              type="button"
              className={canSwitchToWorktree ? 'mt-1 hover:underline' : 'mt-2 hover:underline'}
              onClick={() => setPickerOpen('base')}
            >
              选择其他目标分支
            </ArcoAction>
          </div>
        ) : !visibleFiles.length ? (
          <div role="status" className="px-4 py-5 text-[12px] leading-relaxed text-fg-muted">
            <p>
              {preferences.unreviewedOnly && progress.checked
                ? '全部更改已审阅。'
                : '没有符合筛选条件的更改。'}
            </p>
            <ArcoAction
              type="button"
              className="mt-2 hover:underline"
              onClick={() => {
                setQuery('')
                setPreference('unreviewedOnly', false)
              }}
            >
              显示全部更改
            </ArcoAction>
          </div>
        ) : (
          <Collapse open={!rootCollapsed}>
            <div
              ref={treeRef}
              role="tree"
              aria-label="比较中的更改"
              onFocusCapture={() => {
                treeFocusedRef.current = true
              }}
              onBlurCapture={(event) => {
                if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget))
                  treeFocusedRef.current = false
              }}
            >
              {rows.map((row) => (
                <CompareRow
                  key={row.id}
                  row={row}
                  selected={row.type === 'file' && selectedPath === row.path}
                  focused={effectiveFocus === row.id}
                  closed={collapsed.has(row.id)}
                  preferences={preferences}
                  elementRef={(element) => {
                    if (element) rowRefs.current.set(row.id, element)
                    else rowRefs.current.delete(row.id)
                  }}
                  onFocus={() => setFocusedId(row.id)}
                  onActivate={() => activate(row)}
                  onPin={() => onSelectFile?.(row.files[0], true)}
                  onKeyDown={(event) => onTreeKey(event, row)}
                  onContextMenu={(event) => openMenu(event, row)}
                  onToggleReviewed={onToggleReviewed}
                  onOpenFile={onOpenFile}
                  onDiscard={onDiscard}
                  onDiscardFolder={onDiscardFolder}
                />
              ))}
            </div>
          </Collapse>
        )}
      </div>
      <footer
        className="flex h-6 shrink-0 items-center gap-2 border-t border-line-soft px-3 text-[10px] tabular-nums text-fg-muted"
        aria-live="polite"
      >
        <span className="min-w-0 flex-1 truncate">
          {loading
            ? '正在比较…'
            : `${visibleFiles.length}${filtered ? ` / ${files.length}` : ''} 个更改`}
        </span>
        <span title="文件修改后会自动恢复为未审阅">
          已审阅 {progress.count}/{progress.total}
        </span>
        {progress.total > 0 && (
          <span
            role="progressbar"
            aria-label="审阅进度"
            aria-valuemin={0}
            aria-valuemax={progress.total}
            aria-valuenow={progress.count}
            className="h-1 w-9 overflow-hidden rounded bg-overlay-strong"
          >
            <span
              className="block h-full bg-success-soft/70"
              style={{ width: `${(progress.count / progress.total) * 100}%` }}
            />
          </span>
        )}
      </footer>

      {pickerOpen === 'base' && (
        <GitComparePicker
          key={root}
          cwd={cwd}
          current={compareBase}
          onClose={() => setPickerOpen(null)}
          onPick={(value) => {
            setPickerOpen(null)
            onCompareBaseChange?.(value)
          }}
        />
      )}
      {pickerOpen === 'head' && (
        <GitComparePicker
          key={`${root}:head`}
          cwd={cwd}
          current={compareHead || { kind: 'worktree', ref: null }}
          mode="head"
          onClose={() => setPickerOpen(null)}
          onPick={(value) => {
            setPickerOpen(null)
            onCompareHeadChange?.(value)
          }}
        />
      )}
      {menu && (
        <div ref={menuScopeRef}>
          <FloatingMenu
            x={menu.x}
            y={menu.y}
            minWidth={224}
            onClose={closeMenu}
            ignoreSelector="[data-git-compare-menu]"
          >
            {context ? (
              <>
                {context.type === 'file' ? (
                  <>
                    <MenuItem
                      icon={IconFileDiff}
                      label="打开更改"
                      onClick={() => menuAction(() => onSelectFile?.(context.files[0]))}
                    />
                    <MenuItem
                      icon={IconArrowUpRight}
                      label="打开文件"
                      disabled={!onOpenFile || context.status === 'deleted'}
                      onClick={() => menuAction(() => onOpenFile?.(context.files[0]))}
                    />
                  </>
                ) : (
                  <MenuItem
                    icon={IconFileDiff}
                    label={`打开目录中的全部更改 (${menuFiles.length})`}
                    disabled={!onOpenAll}
                    onClick={() => menuAction(() => onOpenAll?.(menuFiles))}
                  />
                )}
                <MenuItem
                  icon={IconArrowBackUp}
                  label={
                    context.type === 'file'
                      ? '放弃更改'
                      : `回退此文件夹的更改 (${discardable.length})`
                  }
                  hint={context.type === 'file' && !context.uncommitted ? '无未提交改动' : ''}
                  disabled={
                    context.type === 'file' ? !onDiscard || !context.uncommitted : !onDiscardFolder
                  }
                  onClick={() =>
                    menuAction(() => {
                      if (context.type === 'file') onDiscard?.(context.files)
                      else onDiscardFolder?.(context.path, discardable)
                    })
                  }
                />
                <MenuItem
                  icon={IconCheck}
                  label={menuProgress.checked ? '标记为未审阅' : '标记为已审阅'}
                  disabled={!onToggleReviewed}
                  onClick={() =>
                    menuAction(() => onToggleReviewed?.(menuFiles, !menuProgress.checked))
                  }
                />
                <MenuSeparator />
                <MenuItem
                  icon={IconFolderOpen}
                  label="在文件管理器中显示"
                  disabled={!onRevealFile}
                  onClick={() =>
                    menuAction(() =>
                      onRevealFile?.(
                        context.type === 'file'
                          ? context.files[0]
                          : { path: context.path, type: 'directory' }
                      )
                    )
                  }
                />
                <MenuItem
                  icon={IconClipboard}
                  label="复制路径"
                  disabled={!onCopyPath}
                  onClick={() => menuAction(() => onCopyPath?.({ path: context.path }, false))}
                />
                <MenuItem
                  icon={IconClipboard}
                  label="复制相对路径"
                  disabled={!onCopyPath}
                  onClick={() => menuAction(() => onCopyPath?.({ path: context.path }, true))}
                />
              </>
            ) : (
              <>
                <MenuItem
                  icon={IconGitCompare}
                  label="选择目标分支…"
                  disabled={!cwd || !onCompareBaseChange}
                  onClick={() => menuAction(() => setPickerOpen(true))}
                />
                <MenuItem
                  icon={IconStar}
                  label={currentPin ? '取消收藏这份比较' : '收藏这份比较'}
                  disabled={!canPin}
                  onClick={() => menuAction(togglePin)}
                />
                <MenuItem
                  icon={IconFileDiff}
                  label={`打开全部更改 (${visibleFiles.length})`}
                  disabled={!visibleFiles.length || !onOpenAll}
                  onClick={() => menuAction(() => onOpenAll?.(visibleFiles))}
                />
                <MenuItem
                  icon={IconArrowBackUp}
                  label={`放弃全部未提交的更改 (${discardable.length})`}
                  disabled={!onDiscard || !discardable.length}
                  onClick={() => menuAction(() => onDiscard?.(discardable))}
                />
                <MenuSeparator />
                <MenuItem
                  icon={IconList}
                  label={preferences.viewMode === 'tree' ? '切换为列表视图' : '切换为树视图'}
                  onClick={() =>
                    menuAction(() =>
                      setPreference('viewMode', preferences.viewMode === 'tree' ? 'list' : 'tree')
                    )
                  }
                />
                <MenuItem
                  icon={IconCheck}
                  label="使用文件类型图标"
                  hint={preferences.iconStyle === 'file' ? '✓' : ''}
                  onClick={() =>
                    menuAction(() =>
                      setPreference(
                        'iconStyle',
                        preferences.iconStyle === 'file' ? 'status' : 'file'
                      )
                    )
                  }
                />
                <MenuItem
                  icon={IconCheck}
                  label="紧凑文件夹"
                  hint={preferences.compactFolders ? '✓' : ''}
                  disabled={preferences.viewMode === 'list'}
                  onClick={() =>
                    menuAction(() => setPreference('compactFolders', !preferences.compactFolders))
                  }
                />
                <MenuItem
                  icon={IconCheck}
                  label="显示增删行数"
                  hint={preferences.showStats ? '✓' : ''}
                  onClick={() =>
                    menuAction(() => setPreference('showStats', !preferences.showStats))
                  }
                />
                <MenuItem
                  icon={IconCheck}
                  label="显示审阅复选框"
                  hint={preferences.showCheckboxes ? '✓' : ''}
                  onClick={() =>
                    menuAction(() => setPreference('showCheckboxes', !preferences.showCheckboxes))
                  }
                />
                <MenuItem
                  icon={IconCheck}
                  label="仅显示未审阅"
                  hint={preferences.unreviewedOnly ? '✓' : ''}
                  onClick={() =>
                    menuAction(() => setPreference('unreviewedOnly', !preferences.unreviewedOnly))
                  }
                />
                <MenuSeparator />
                <MenuItem
                  icon={IconSquarePlus}
                  label="展开所有文件夹"
                  disabled={!files.length}
                  onClick={() =>
                    menuAction(() => {
                      setCollapsed(new Set())
                      setRootCollapsed(false)
                    })
                  }
                />
                <MenuItem
                  icon={IconSquareMinus}
                  label="折叠所有文件夹"
                  disabled={!files.length}
                  onClick={() =>
                    menuAction(() => {
                      setCollapsed(
                        new Set(
                          allRows.filter((row) => row.type === 'directory').map((row) => row.id)
                        )
                      )
                      setRootCollapsed(false)
                    })
                  }
                />
                <MenuSeparator />
                <MenuItem
                  icon={IconCheck}
                  label="将显示的更改全部标为已审阅"
                  disabled={!menuFiles.length || !onToggleReviewed || menuProgress.checked}
                  onClick={() => menuAction(() => onToggleReviewed?.(menuFiles, true))}
                />
                <MenuItem
                  icon={IconX}
                  label="将显示的更改全部标为未审阅"
                  disabled={!menuProgress.count || !onToggleReviewed}
                  onClick={() => menuAction(() => onToggleReviewed?.(menuFiles, false))}
                />
              </>
            )}
          </FloatingMenu>
        </div>
      )}
    </section>
  )
}
