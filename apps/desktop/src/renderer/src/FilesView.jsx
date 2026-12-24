import {
  ArcoAction,
  ArcoPopover,
  MenuItem as ArcoMenuItem,
  MenuList,
  MenuSeparator as ArcoMenuSeparator
} from '@mica-config-ui/web'
import { flushSync } from 'react-dom'
import { confirmAction } from './desktop-dialog'
import { lazyView } from './lazy-view'
import {
  Suspense,
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState
} from 'react'
import {
  IconArrowBackUp,
  IconArrowForwardUp,
  IconArrowLeft,
  IconArrowUp,
  IconClipboard,
  IconCopy,
  IconDots,
  IconExternalLink,
  IconFilePlus,
  IconFiles,
  IconFolderOpen,
  IconFolderPlus,
  IconGitBranch,
  IconPencil,
  IconRefresh,
  IconSearch,
  IconSquareMinus,
  IconTerminal2,
  IconTrash,
  IconX
} from '@tabler/icons-react'
import { FileIcon } from './FileIcon'
import { FileExplorerTree } from './FileExplorerTree'
import { creationDirectory, entryNameError } from './files-explorer'
import { droppedFilePaths } from './composer-drop'
import {
  emptyFileHistory,
  fileHistoryStep,
  fileHistoryVerb,
  isUndoableEntry,
  peekFileHistory,
  recordFileHistory,
  stepFileHistory
} from './file-history'
import { filePreviewKind, showsFilePreview } from './file-preview'
import { ImageFilePreview } from './FilePreviewView'
import { GitPanel, SearchPanel, sourceControlNavigation } from './FileSidePanels'
import { GitComparePanel } from './GitComparePanel'
import { GitCompareWelcome, GitReviewTabs } from './GitReviewTabs'
import { compareTitle } from './git-compare-model'
import { isFileReviewed, reviewCompareBase } from './git-review'
import { useGitReview } from './useGitReview'
import { planActivityBarClick } from './editor-activity-bar'
import { FloatingMenu, MenuItem, MenuSeparator } from './FloatingMenu'
import { buildGitDecorations } from './git-decorations'
import { createCurrentLineBlameController, savedFilePath } from './git-blame-line'
import './git-blame-line.css'
import { useIsMobile, usePaneWidth } from './hooks'
import { editorOptions, fileName, languageFor, loadMonaco } from './monaco'
import {
  createDocumentTaskQueue,
  editorOptionsForTab,
  isDocumentKey,
  planDocumentOpen,
  readFileWithEditor,
  saveDocumentTab,
  uniqueDocumentTitle
} from './files-document'
import {
  collapseNodes,
  createTreeRequests,
  findTreeNode,
  mergeDirectoryListing,
  parentDirectory as dirOf,
  refreshDirectoryPaths,
  updateTree
} from './files-tree'
// 品牌标志全仓库只有一份（apps/desktop/resources/icon.svg），空编辑器水印直接引用它。
import brandMark from '../../../resources/icon.svg?url&no-inline'
// 活动栏两枚图标取自对应的 VS Code 扩展，原图不改动：
// - git-tree-compare-logo.png：letmaik/vscode-git-tree-compare 的 resources/logo.png
//   （改编自 Twitter twemoji 的 🎄，CC-BY 4.0，复用需保留署名）
// - git-graph-icon.svg：mhutchie/vscode-git-graph 的 resources/webview-icon.svg
//   （仓库自定义许可，不是 MIT；来源与条款见 resources/THIRD-PARTY-ICONS.md）
import gitTreeCompareLogo from '../../../resources/git-tree-compare-logo.png?url&no-inline'
import gitGraphIcon from '../../../resources/git-graph-icon.svg?url&no-inline'

// diff 视图静态依赖 monaco 本体，拆成独立模块后只在挑选 diff 时才下载。
const GitDiffEditor = lazyView(() => import('./GitDiffEditor'), 'GitDiffEditor')
// 图谱页自带提交详情与内嵌 diff（同样依赖 monaco），同样按需下载。
const GitGraphView = lazyView(() => import('./GitGraphView'), 'GitGraphView')

/**
 * 第三方图片图标按字形渲染：图片的 alpha 当蒙版、颜色取 currentColor，
 * 跟 Tabler 图标一样是单色（默认灰、悬停/选中随文字色变亮），原图的彩色不会露出来。
 * glyph 是字形在 24 盒子里的边长：Tabler 描边图标的内容约 20px，原图铺满整格的要内缩对齐。
 */
function ActivityBarGlyphIcon({ src, glyph = 24, size = 24, className = '' }) {
  return (
    <span
      aria-hidden="true"
      className={`block shrink-0 ${className}`}
      style={{
        width: size,
        height: size,
        backgroundColor: 'currentColor',
        WebkitMaskImage: `url("${src}")`,
        maskImage: `url("${src}")`,
        WebkitMaskRepeat: 'no-repeat',
        maskRepeat: 'no-repeat',
        WebkitMaskPosition: 'center',
        maskPosition: 'center',
        WebkitMaskSize: `${glyph}px ${glyph}px`,
        maskSize: `${glyph}px ${glyph}px`
      }}
    />
  )
}

// 圣诞树原图 256px 铺满，字形高度略收一点，和旁边 Tabler 图标的分量对齐。
function GitTreeCompareIcon(props) {
  return <ActivityBarGlyphIcon src={gitTreeCompareLogo} glyph={22} {...props} />
}

// Git Graph 原图内容铺满 0..24（比 Tabler 字形约 20px 显大），收到 20px 与其余按钮一致。
function GitGraphIcon(props) {
  return <ActivityBarGlyphIcon src={gitGraphIcon} glyph={20} {...props} />
}

function relativeParts(rootPath, filePath) {
  const root = String(rootPath || '')
    .replaceAll('\\', '/')
    .replace(/\/$/, '')
  const target = String(filePath || '').replaceAll('\\', '/')
  const caseRoot = window.mica.platform === 'win32' ? root.toLowerCase() : root
  const caseTarget = window.mica.platform === 'win32' ? target.toLowerCase() : target
  const relative = caseTarget.startsWith(`${caseRoot}/`) ? target.slice(root.length + 1) : target
  return relative.split('/').filter(Boolean)
}

function parentName(path) {
  // 虚拟文档（工具输出预览）不在任何目录里，没有「父文件夹」可言
  if (isDocumentKey(path)) return ''
  const parts = String(path || '')
    .replaceAll('\\', '/')
    .split('/')
    .filter(Boolean)
  return parts.at(-2) || ''
}

const isSameOrChildPath = (candidate, parent) => {
  const normalize = (value) =>
    String(value || '')
      .replaceAll('\\', '/')
      .replace(/\/$/, '')
  const left = normalize(candidate)
  const right = normalize(parent)
  const caseLeft = window.mica.platform === 'win32' ? left.toLowerCase() : left
  const caseRight = window.mica.platform === 'win32' ? right.toLowerCase() : right
  return caseLeft === caseRight || caseLeft.startsWith(`${caseRight}/`)
}

/**
 * 这一次拖放是不是从 Finder / 资源管理器拖来的**文件**（而不是树内自己的一行）。
 * 树内拖动只带 `text/plain`；外部文件带 `Files`，两种都要各自处理：
 * 外部的交给整块编辑器视图去打开，不能让它落到「移动文件」那条路上。
 */
function hasExternalFiles(event) {
  return Array.from(event.dataTransfer?.types || []).includes('Files')
}

function findDirChildren(nodes, dirPath) {
  for (const node of nodes) {
    if (node.path === dirPath) return node.children
    if (node.children?.length) {
      const found = findDirChildren(node.children, dirPath)
      if (found) return found
    }
  }
  return null
}

function updateDirChildren(nodes, dirPath, update) {
  return updateTree(nodes, dirPath, (node) => {
    const children = update(node.children)
    return children === node.children ? node : { ...node, children }
  })
}

// 空编辑器水印：对齐 VS Code 的 editor placeholder（品牌标记 + 常用快捷键）。
// 没有打开文件时用它填住编辑器分栏，而不是让目录树撑满整个文件视图——这样目录树的
// 宽度与「有没有打开文件」无关，和 VS Code 一样。
function EmptyEditorWatermark() {
  const mac = window.mica.platform === 'darwin'
  const shortcuts = [
    ['快速打开文件', mac ? '⌘ P' : 'Ctrl P'],
    ['在文件中搜索', mac ? '⇧ ⌘ F' : 'Ctrl ⇧ F'],
    ['关闭当前编辑器', mac ? '⌘ W' : 'Ctrl W'],
    // 终端开关两端都只认 Ctrl+`（macOS 的 ⌘` 是系统保留键），不要写成 ⌘。
    ['显示/隐藏终端', 'Ctrl `'],
    // 拖放不是按键，但它是这张空页面上唯一能做的事之一，写在这里才有人试
    ['把文件拖进来打开', '拖放']
  ]
  return (
    <div className="pointer-events-none absolute inset-0 grid place-items-center">
      <div className="flex w-60 -translate-y-10 flex-col items-center">
        <img src={brandMark} alt="" aria-hidden="true" className="w-28 opacity-[.13] grayscale" />
        <dl className="mt-10 w-full space-y-0.5 text-[12px]">
          {shortcuts.map(([label, keys]) => (
            <div key={label} className="flex items-baseline justify-between gap-4">
              <dt className="truncate text-fg-muted">{label}</dt>
              <dd className="shrink-0 font-mono text-[11px] text-fg-dim">{keys}</dd>
            </div>
          ))}
        </dl>
      </div>
    </div>
  )
}

function FileContextMenu({ menu, onAction, onClose, gitRoot, canOpenWindow = false }) {
  const directory = menu.node.type === 'directory'
  // 只有一个仓库时才有「回退到已提交状态」这件事可说。这里不按路径前缀判断「这个目录在
  // 仓库里」：仓库根是 host 给的 realpath（macOS 上是 `/private/tmp/...`），而树里的路径
  // 是用户输入的目录（`/tmp/...`），前缀比较会把整项静默吞掉；目录到底属于哪个仓库由
  // `git:discard-dir` 自己往上找，仓库外点了会如实报「不是 Git 仓库」。
  const insideRepo = !!gitRoot
  const items = [
    ...(directory
      ? [
          { id: 'new-file', label: '新建文件', icon: IconFilePlus },
          { id: 'new-directory', label: '新建文件夹', icon: IconFolderPlus },
          ...(insideRepo
            ? [
                { separator: true },
                { id: 'git-revert-folder', label: 'Git：回退此文件夹的更改', icon: IconArrowBackUp }
              ]
            : []),
          { separator: true }
        ]
      : []),
    ...(!menu.isRoot
      ? [
          { id: 'rename', label: '重命名', icon: IconPencil, hint: 'F2' },
          { id: 'duplicate', label: '创建副本', icon: IconCopy },
          { separator: true }
        ]
      : []),
    { id: 'copy-path', label: '复制路径', icon: IconClipboard },
    ...(!menu.isRoot
      ? [{ id: 'copy-relative-path', label: '复制相对路径', icon: IconClipboard }]
      : []),
    { id: 'reveal', label: '在文件管理器中显示', icon: IconFolderOpen },
    // 只有桌面外壳开得了窗口：浏览器（手机、分享链接）里这一项不出现。
    ...(canOpenWindow
      ? [{ id: 'open-in-window', label: '在新窗口打开', icon: IconExternalLink }]
      : []),
    {
      id: 'open-terminal',
      label: directory ? '在终端中打开' : '在终端中打开所在文件夹',
      icon: IconTerminal2
    },
    ...(!menu.isRoot
      ? [
          { separator: true },
          {
            id: 'delete',
            label: '移到回收站',
            icon: IconTrash,
            danger: true,
            hint: window.mica.platform === 'darwin' ? '⌘⌫' : 'Delete'
          }
        ]
      : [])
  ]
  return (
    <FloatingMenu x={menu.x} y={menu.y} minWidth={220} onClose={onClose}>
      {items.map((item, index) =>
        item.separator ? (
          <MenuSeparator key={`separator-${index}`} />
        ) : (
          <MenuItem
            key={item.id}
            icon={item.icon}
            label={item.label}
            danger={item.danger}
            hint={item.hint}
            onClick={() => onAction(item.id, menu.node)}
          />
        )
      )}
    </FloatingMenu>
  )
}

// 资源管理器标题栏的「更多操作」：VS Code 把刷新、折叠、返回上级都收在这里
function ExplorerMenu({ tree, onAction, undoLabel, redoLabel }) {
  const [open, setOpen] = useState(false)
  const triggerRef = useRef(null)
  const mod = window.mica.platform === 'darwin' ? '⌘' : 'Ctrl+'
  const items = [
    {
      id: 'undo',
      label: undoLabel ? `撤销${undoLabel}` : '撤销',
      icon: IconArrowBackUp,
      hint: `${mod}Z`,
      disabled: !undoLabel
    },
    {
      id: 'redo',
      label: redoLabel ? `重做${redoLabel}` : '重做',
      icon: IconArrowForwardUp,
      hint: `${window.mica.platform === 'darwin' ? '⇧⌘' : 'Ctrl+Shift+'}Z`,
      disabled: !redoLabel
    },
    { separator: true },
    { id: 'new-file', label: '新建文件', icon: IconFilePlus, disabled: !tree.root },
    { id: 'new-directory', label: '新建文件夹', icon: IconFolderPlus, disabled: !tree.root },
    { id: 'refresh', label: '刷新', icon: IconRefresh, disabled: !tree.root },
    { id: 'collapse-all', label: '折叠所有文件夹', icon: IconSquareMinus, disabled: !tree.root },
    { separator: true },
    { id: 'open-parent', label: '返回上级目录', icon: IconArrowUp, disabled: !tree.parent },
    { id: 'open-terminal', label: '在终端中打开', icon: IconTerminal2, disabled: !tree.root },
    { id: 'reveal', label: '在文件管理器中显示', icon: IconFolderOpen, disabled: !tree.root },
    { id: 'copy-path', label: '复制路径', icon: IconClipboard, disabled: !tree.root }
  ]
  return (
    <ArcoPopover
      className="mica-menu-popover"
      popupVisible={open}
      onVisibleChange={setOpen}
      trigger="click"
      position="br"
      escToClose
      triggerProps={{ showArrow: false, popupAlign: { top: 4, bottom: 4 } }}
      getPopupContainer={() => document.body}
      style={{ zIndex: 10000 }}
      content={
        <MenuList
          aria-label="资源管理器操作"
          autoFocus
          onClose={() => {
            setOpen(false)
            triggerRef.current?.focus({ preventScroll: true })
          }}
        >
          {items.map((item, index) =>
            item.separator ? (
              <ArcoMenuSeparator key={`separator-${index}`} />
            ) : (
              <ArcoMenuItem
                key={item.id}
                icon={<item.icon />}
                disabled={item.disabled}
                onClick={() => {
                  setOpen(false)
                  onAction(item.id)
                }}
              >
                <span className="mica-menu-label">{item.label}</span>
                {item.hint && <span className="shortcut">{item.hint}</span>}
              </ArcoMenuItem>
            )
          )}
        </MenuList>
      }
    >
      <ArcoAction
        ref={triggerRef}
        iconOnly
        type="button"
        title="更多操作"
        aria-label="更多操作"
        aria-haspopup="menu"
        aria-expanded={open}
        className="grid size-6 shrink-0 place-items-center"
      >
        <IconDots size={16} />
      </ArcoAction>
    </ArcoPopover>
  )
}

/** 标签条底部的 1px 分隔线：VS Code 只在非活动标签下画线，活动标签与编辑器连成一片，
    所以线画成内阴影而不是容器边框（边框没法被活动标签盖掉）。 */
const TAB_UNDERLINE = 'shadow-[inset_0_-1px_0_0_var(--color-line)]'

export const FilesView = forwardRef(function FilesView(
  {
    root,
    visible,
    onRootChange,
    onCornerResizeStart,
    gitCwd,
    gitRepository,
    gitBranchChanges,
    gitCompareError,
    gitCompareBase,
    gitCompareHead,
    onGitCompareBaseChange,
    onGitCompareHeadChange,
    gitLoading,
    gitBranch,
    pins,
    onPinPut,
    onPinRemove,
    onApplyPin,
    onRefreshGit,
    onOpenTerminal,
    onActivePathChange
  },
  ref
) {
  const viewRef = useRef(null)
  const editorHostRef = useRef(null)
  const editorRef = useRef(null)
  const blameControllerRef = useRef(null)
  /** ensureEditor() 的单调 promise：monaco 装载 + 编辑器创建只做一次 */
  const editorReadyRef = useRef(null)
  const tabListRef = useRef(null)
  const [treeRequests] = useState(createTreeRequests)
  const rootTargetRef = useRef(undefined)
  const rootSelectionRef = useRef(undefined)
  const reloadRef = useRef(0)
  const lifecycleRef = useRef(0)
  const openRequestRef = useRef(0)
  const messageTimer = useRef(null)
  const saveActionRef = useRef(null)
  const [documentTasks] = useState(createDocumentTaskQueue)
  // 布局分叉在下面好几处都要用（侧栏/编辑器互相占满、活动栏收起），读到最前面来。
  const isMobile = useIsMobile()
  const [tree, setTreeState] = useState({
    root: null,
    parent: null,
    children: [],
    status: '选择一个终端会话以查看文件',
    refreshing: false
  })
  // 文件树平时的根是会话 cwd（`root` 由 App 传进来）。从对话里点开一个目录时根要临时
  // 切到那个目录，所以记一个覆盖值。带上它所属的 cwd：换会话时 `root` 一变就对不上，
  // 覆盖自动作废，不需要额外的清理 effect（那会先按旧覆盖读一次盘）。
  const [rootOverride, setRootOverride] = useState(null)
  // 只开编辑器：活动栏、文件树、Git 面板全部收起，整块宽度给编辑器。插件面板里点
  // 「编辑」走这条（见 openPath 的 focus），标签条最左给一个「显示文件目录」把侧栏放回来。
  const [focusMode, setFocusMode] = useState(false)
  // 活动栏再点一次当前项＝把整块侧栏收起来（VS Code 的活动栏语义），再点一次放回来。
  // 手机上侧栏与编辑器互相占满，收起会留下没有任何入口的空白页，所以那里不收起
  // （判定在 `planActivityBarClick`，这里只记用户的选择）。
  const [panelCollapsed, setPanelCollapsed] = useState(false)
  const collapseSidebar = panelCollapsed && !isMobile
  const overrideRoot = rootOverride && rootOverride.base === root ? rootOverride.path : null
  const treeRef = useRef(tree)
  // 与页签一样同步更新 ref，让同一帧内的请求和用户操作始终合并到最新树上。
  const setTree = useCallback((updater) => {
    const current = treeRef.current
    const next = typeof updater === 'function' ? updater(current) : updater
    if (next === current) return
    treeRef.current = next
    setTreeState(next)
  }, [])
  const [tabs, setTabsState] = useState([])
  const tabsRef = useRef([])
  const [activePath, setActivePathState] = useState(null)
  const activeRef = useRef(null)
  const [contextMenu, setContextMenu] = useState(null)
  const [selectedTreePath, setSelectedTreePath] = useState(null)
  const [entryEdit, setEntryEditState] = useState(null)
  const entryEditRef = useRef(null)
  const setEntryEdit = useCallback((edit) => {
    entryEditRef.current = edit
    setEntryEditState(edit)
  }, [])
  const [dragPath, setDragPath] = useState(null)
  const [dropPath, setDropPath] = useState(null)
  const [siblingDrop, setSiblingDrop] = useState(null) // { path, position: 'before'|'after' }
  // 从访达拖文件进来时整块视图的「可以放下」提示
  const [externalDrop, setExternalDrop] = useState(false)
  const [orderMap, setOrderMap] = useState({})
  const orderMapRef = useRef({})
  // 资源管理器的撤销 / 重做栈（重命名、新建、移动、排序），纯逻辑在 file-history.js
  const [fileHistory, setFileHistoryState] = useState(emptyFileHistory)
  const fileHistoryRef = useRef(fileHistory)
  const setFileHistory = useCallback((next) => {
    fileHistoryRef.current = next
    setFileHistoryState(next)
  }, [])
  const [message, setMessage] = useState(null)
  const [activePanel, setActivePanel] = useState('explorer')
  const [gitSelectedFile, setGitSelectedFile] = useState(null)
  const [gitPreview, setGitPreview] = useState(true)
  const [diffOpened, setDiffOpened] = useState(false)

  // 目录树上的 Git 装饰：改动文件染成对应状态色并带状态字母，其所有上级文件夹继承最主要的状态
  const gitDecorations = useMemo(() => buildGitDecorations(gitRepository), [gitRepository])
  const gitRoot = gitRepository?.root || null
  const review = useGitReview({
    cwd: gitRepository?.root || gitCwd,
    repository: gitBranchChanges,
    compareBase: gitCompareBase
  })

  // 当前分支不是工作区时，这一页就是一份「提交对提交」的对比：切到 Git 比较面板，并把第一个
  // 改动文件摊开——否则用户看到的是一棵文件树，还得自己找面板、找文件。当前分支来自页面地址
  // 的 `?head=`，或面板上方那个选择框（按仓库记住）。
  const compareHeadKey = gitCompareHead?.ref || gitCompareHead?.name || ''
  const autoCompareRef = useRef('')
  // 面板只在进入这份对比时切一次。`review` 每次渲染都是新对象，把它放进依赖里会让
  // 这个 effect 每渲染都跑一遍，用户点活动栏切走又立刻被改回 Git 面板。
  const reviewOpenRef = useRef(review.open)
  reviewOpenRef.current = review.open
  const reviewPanelRef = useRef('')
  useEffect(() => {
    if (!compareHeadKey) return
    if (reviewPanelRef.current !== compareHeadKey) {
      reviewPanelRef.current = compareHeadKey
      setActivePanel('git-tree')
      // 进一份对比要把面板本身露出来：用户可能刚把侧栏收起来了。
      setPanelCollapsed(false)
      setGitPreview(true)
    }
    if (autoCompareRef.current === compareHeadKey) return
    const first = gitBranchChanges?.files?.[0]
    if (!first) return
    autoCompareRef.current = compareHeadKey
    reviewOpenRef.current(first)
    setDiffOpened(true)
  }, [compareHeadKey, gitBranchChanges])

  const setTabs = useCallback((updater) => {
    const next = typeof updater === 'function' ? updater(tabsRef.current) : updater
    tabsRef.current = next
    setTabsState(next)
  }, [])
  const setActivePath = useCallback((path) => {
    activeRef.current = path
    setActivePathState(path)
  }, [])
  const showMessage = useCallback((text, transient = false, error = false) => {
    clearTimeout(messageTimer.current)
    setMessage(text ? { text, transient, error } : null)
    if (transient) {
      messageTimer.current = window.setTimeout(() => setMessage(null), error ? 4000 : 1800)
    }
  }, [])

  // 切换、关闭、保存共享同一队列：flush 未完成前不能换 documentId 或卸载 iframe。
  const runDocumentTask = useCallback(
    (operation, failure = '无法切换文件') => {
      const generation = lifecycleRef.current
      return documentTasks(async () => {
        if (generation !== lifecycleRef.current) return false
        try {
          return await operation()
        } catch (error) {
          if (generation === lifecycleRef.current)
            showMessage(`${failure}：${error?.message || error}`, true, true)
          return false
        }
      })
    },
    [documentTasks, showMessage]
  )
  const findDocumentTab = useCallback(
    (tab) => tabsRef.current.find((item) => item.path === tab.path && item.model === tab.model),
    []
  )
  const updateDocumentTab = useCallback(
    (tab, patch) =>
      setTabs((items) =>
        items.map((item) =>
          item.path === tab.path && item.model === tab.model ? { ...item, ...patch } : item
        )
      ),
    [setTabs]
  )
  const selectGitFile = useCallback(
    (file, section = 'changes') => {
      if (!file?.path) return
      openRequestRef.current += 1
      setGitSelectedFile({
        ...file,
        cwd: gitCwd,
        section,
        base: { mode: section === 'staged' ? 'staged' : 'worktree' }
      })
      setDiffOpened(true)
      setGitPreview(true)
    },
    [gitCwd]
  )

  const closeGitDiff = useCallback(() => setGitSelectedFile(null), [])

  /**
   * Git 面板的行内操作（对应 VS Code 的同名按钮）。单文件（行内悬浮按钮）和一组文件
   * （分组表头、比较树里的目录行）走同一条路径：放弃更改不可逆——未跟踪文件会被删掉、
   * 已跟踪文件会被恢复——所以先确认，且确认框里点名到具体文件。做完统一刷新 Git 数据，
   * 让「暂存的更改 / 更改」与比较树立刻跟着变。
   */
  const gitFileAction = useCallback(
    async (kind, target) => {
      const list = (Array.isArray(target) ? target : [target]).filter((file) => file?.path)
      if (!gitCwd || !list.length) return
      if (kind === 'discard') {
        const names = list.slice(0, 6).map((file) => file.path)
        const rest = list.length - names.length
        const question =
          list.length === 1
            ? `确定放弃“${names[0]}”的更改吗？`
            : `确定放弃这 ${list.length} 个文件的更改吗？\n${names.join('\n')}${
                rest > 0 ? `\n…以及其他 ${rest} 个文件` : ''
              }`
        const undo = list.some((file) => file.status === 'added' || file.untracked)
          ? '未跟踪的文件会被删除，已跟踪的文件会恢复成上次保存的版本'
          : '文件会恢复成上次保存的版本'
        const ok = await confirmAction(`${question}\n${undo}，且无法撤销。`)
        if (!ok) return
      }
      let failure = null
      for (const file of list) {
        const result = await window.mica.git[kind](gitRepository?.root || gitCwd, file.path)
        if (result?.error) {
          failure = result.error
          break
        }
      }
      if (failure) {
        // 走短暂提示（跟其它操作失败一致）：非 transient 的消息会整块盖住编辑器分栏
        // 且一直留着，看起来像「文件页面不能用了」。
        showMessage(`Git 操作失败：${failure}`, true, true)
        return
      }
      if (kind === 'discard' && list.some((file) => file.path === gitSelectedFile?.path))
        setGitSelectedFile(null)
      await onRefreshGit?.()
    },
    [gitRepository, gitCwd, gitSelectedFile, onRefreshGit, showMessage]
  )

  const switchPanel = useCallback(
    (panel) => {
      openRequestRef.current += 1
      setGitPreview(true)
      const next = planActivityBarClick({
        panel,
        activePanel,
        collapsed: collapseSidebar,
        mobile: isMobile
      })
      setActivePanel(next.panel)
      setPanelCollapsed(next.collapsed)
    },
    [activePanel, collapseSidebar, isMobile]
  )

  useEffect(() => {
    openRequestRef.current += 1
  }, [root])

  useEffect(() => {
    return () => {
      lifecycleRef.current += 1
      openRequestRef.current += 1
      reloadRef.current += 1
      treeRequests.reset()
      clearTimeout(messageTimer.current)
      blameControllerRef.current?.dispose()
      blameControllerRef.current = null
      const currentTabs = tabsRef.current
      tabsRef.current = []
      activeRef.current = null
      for (const tab of currentTabs) {
        tab.subscription?.dispose()
        tab.model?.dispose()
      }
      editorRef.current?.dispose()
      editorRef.current = null
      editorReadyRef.current = null
    }
  }, [treeRequests])

  /**
   * 首次真正需要编辑器时才加载 monaco 并建实例（启动路径完全不碰它）。
   * 返回 monaco 本体，供 createModel / Uri 使用；已建好时立即 resolve。
   */
  const ensureEditor = useCallback((runtime) => {
    if (!editorReadyRef.current) {
      const generation = lifecycleRef.current
      editorReadyRef.current = (async () => {
        const monaco = await (runtime ?? loadMonaco())
        // 等待期间卸载/重挂过就不要往旧 host 上建
        if (generation !== lifecycleRef.current || !editorHostRef.current) return monaco
        const editor = monaco.editor.create(editorHostRef.current, {
          ...editorOptions,
          model: null
        })
        editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () =>
          saveActionRef.current?.()
        )
        editorRef.current = editor
        blameControllerRef.current = createCurrentLineBlameController({
          editor,
          cursorStops: monaco.editor.InjectedTextCursorStops.None,
          // A tab can come from outside the tree (or from a nested repository).
          read: (path, options) => window.mica.git.blame(dirOf(path), path, options),
          getPath: (model) => {
            const tab = tabsRef.current.find((item) => item.model === model)
            return savedFilePath(tab, model)
          }
        })
        return monaco
      })()
    }
    return editorReadyRef.current
  }, [])

  const revealPosition = useCallback((position) => {
    if (!position || !editorRef.current?.getModel()) return
    const lineNumber = Math.max(1, Number(position.line) || 1)
    const column = Math.max(1, Number(position.column) || 1)
    editorRef.current.setPosition({ lineNumber, column })
    editorRef.current.revealPositionInCenter({ lineNumber, column })
    editorRef.current.focus()
  }, [])

  const focusEditor = useCallback(() => {
    editorRef.current?.focus()
  }, [])

  const displayFile = useCallback(
    (path, focus = true) => {
      const tab = tabsRef.current.find((item) => item.path === path)
      if (!tab) return
      const previewing = showsFilePreview(tab)
      const previous = tabsRef.current.find((item) => item.path === activeRef.current)
      if (
        previous?.model &&
        editorRef.current?.getModel() === previous.model &&
        (previous.path !== path || previewing)
      ) {
        previous.viewState = editorRef.current?.saveViewState()
      }
      if (activeRef.current === path) {
        if (previewing) {
          editorRef.current?.setModel(null)
          showMessage('')
          return
        }
        if (tab.model && editorRef.current?.getModel() === tab.model) {
          editorRef.current?.updateOptions(editorOptionsForTab(tab))
          showMessage('')
          if (focus) focusEditor()
          return
        }
        if (!tab.model) {
          editorRef.current?.setModel(null)
          if (tab.previewKind !== 'svg') showMessage(`正在打开 ${tab.name}…`)
          else showMessage('正在加载源码…')
          return
        }
        editorRef.current?.setModel(tab.model)
        editorRef.current?.updateOptions(editorOptionsForTab(tab))
        if (tab.viewState) editorRef.current?.restoreViewState(tab.viewState)
        showMessage('')
        requestAnimationFrame(() => {
          if (activeRef.current !== path || editorRef.current?.getModel() !== tab.model) return
          editorRef.current?.layout()
          if (focus) focusEditor()
          const current = tabsRef.current.find((item) => item.path === path)
          if (current?.pendingPosition) {
            revealPosition(current.pendingPosition)
            current.pendingPosition = null
          }
        })
        return
      }
      flushSync(() => {
        setActivePath(path)
      })
      // 图片 / SVG 预览不需要 Monaco：先把共享 editor 的 model 摘掉，页签自己画预览。
      if (previewing) {
        editorRef.current?.setModel(null)
        showMessage('')
        return
      }
      if (!tab.model) {
        editorRef.current?.setModel(null)
        showMessage(tab.previewKind === 'svg' ? '正在加载源码…' : `正在打开 ${tab.name}…`)
        return
      }
      editorRef.current?.setModel(tab.model)
      // editor 是唯一实例，只读状态跟着页签走：虚拟文档（工具输出预览）不可编辑。
      editorRef.current?.updateOptions(editorOptionsForTab(tab))
      if (tab.viewState) editorRef.current?.restoreViewState(tab.viewState)
      showMessage('')
      requestAnimationFrame(() => {
        if (activeRef.current !== path || editorRef.current?.getModel() !== tab.model) return
        editorRef.current?.layout()
        if (focus) focusEditor()
        const current = tabsRef.current.find((item) => item.path === path)
        if (current?.pendingPosition) {
          revealPosition(current.pendingPosition)
          current.pendingPosition = null
        }
      })
    },
    [focusEditor, revealPosition, setActivePath, showMessage]
  )

  const activateFile = useCallback(
    (path, focus = true) => {
      const request = ++openRequestRef.current
      return runDocumentTask(async () => {
        if (request !== openRequestRef.current) return false
        displayFile(path, focus)
        return true
      })
    },
    [displayFile, runDocumentTask]
  )

  /**
   * 打开一段内存文本（工具调用详情里的参数/输出）。
   *
   * 复用同一个 editor 实例而不是另建一个：monaco 的 model 是按 URI 注册的全局资源，
   * 每个弹窗各建一个 editor 既贵又会撞 URI。这里走「一个 editor + 多个 model」——
   * 与打开磁盘文件完全同一条路径，只是 model 内容来自内存、页签标记为只读。
   *
   * `id` 是记忆点：同一个工具调用再点一次会复用原页签并刷新内容（模型 URI 不能重复）。
   */
  const openDocument = useCallback(
    ({ id, title, content, language = 'plaintext' }) => {
      const request = ++openRequestRef.current
      const generation = lifecycleRef.current
      return runDocumentTask(async () => {
        if (request !== openRequestRef.current) return false
        const monaco = await ensureEditor()
        if (generation !== lifecycleRef.current || request !== openRequestRef.current) return false
        const { key, reuse } = planDocumentOpen(tabsRef.current, id || title)
        setGitPreview(false)
        // eslint-disable-next-line no-use-before-define -- 回调执行时 setter 早已定义
        setMobileTreeVisible(false)
        if (reuse) {
          if (reuse.model.getValue() !== content) reuse.model.setValue(content ?? '')
        } else {
          const model = monaco.editor.createModel(content ?? '', language, monaco.Uri.parse(key))
          setTabs((items) => [
            ...items,
            {
              path: key,
              name: uniqueDocumentTitle(items, title, key),
              model,
              subscription: null,
              viewState: null,
              savedVersion: model.getAlternativeVersionId(),
              diskVersion: null,
              dirty: false,
              loading: false,
              saving: false,
              readOnly: true,
              virtual: true
            }
          ])
        }
        displayFile(key)
        return true
      })
    },
    [displayFile, ensureEditor, runDocumentTask, setTabs]
  )

  /**
   * 文本页签的正文与 Monaco model：打开普通文件、SVG 第一次切到源码都用这一条。
   * 图片预览页签不经过这里（`files:read` 拒绝二进制），SVG 预览模式也不读文件。
   */
  const loadTabText = useCallback(
    async (tab) => {
      const path = tab.path
      const generation = lifecycleRef.current
      try {
        const { result, runtime } = await readFileWithEditor(
          () => window.mica.files.read(path),
          loadMonaco
        )
        if (generation !== lifecycleRef.current || !tabsRef.current.includes(tab)) return false
        const monaco = await ensureEditor(runtime)
        if (generation !== lifecycleRef.current || !tabsRef.current.includes(tab)) return false
        if (tab.model) return true
        const model = monaco.editor.createModel(
          result.content,
          languageFor(path),
          monaco.Uri.file(path)
        )
        tab.model = model
        tab.diskPath = result.path
        tab.diskVersion = result.version
        tab.loading = false
        tab.savedVersion = model.getAlternativeVersionId()
        tab.subscription = model.onDidChangeContent(() => {
          const current = tabsRef.current.find((item) => item.path === path)
          if (!current?.model) return
          const dirty = current.model.getAlternativeVersionId() !== current.savedVersion
          if (dirty !== current.dirty)
            setTabs((items) => items.map((item) => (item === current ? { ...item, dirty } : item)))
        })
        flushSync(() => {
          setTabs((items) => items.map((item) => (item === tab ? { ...tab } : item)))
        })
        if (activeRef.current === path && !showsFilePreview(tab)) {
          editorRef.current?.setModel(model)
          editorRef.current?.updateOptions(editorOptionsForTab(tab))
          showMessage('')
          requestAnimationFrame(() => {
            if (activeRef.current !== path || editorRef.current?.getModel() !== model) return
            editorRef.current?.layout()
            focusEditor()
            const current = tabsRef.current.find((item) => item.path === path)
            if (current?.pendingPosition) {
              revealPosition(current.pendingPosition)
              current.pendingPosition = null
            }
          })
        }
        return true
      } catch (error) {
        if (!tabsRef.current.includes(tab)) return false
        const text = `无法打开文件：${error?.message || error}`
        // SVG 只是切源码失败：页签留着回到渲染预览，不要把用户正在看的那张图关掉。
        if (tab.previewKind === 'svg') {
          tab.loading = false
          tab.previewMode = true
          flushSync(() => {
            setTabs((items) => items.map((item) => (item === tab ? { ...tab } : item)))
          })
          if (activeRef.current === path) displayFile(path)
          showMessage(text, true, true)
          return false
        }
        setTabs((items) => items.filter((item) => item !== tab))
        if (activeRef.current === path) {
          const fallback = tabsRef.current.at(-1)
          if (fallback) {
            displayFile(fallback.path, false)
            showMessage(text, true, true)
          } else {
            flushSync(() => setActivePath(null))
            editorRef.current?.setModel(null)
            showMessage(text)
          }
        } else {
          const activeTab = tabsRef.current.find((item) => item.path === activeRef.current)
          if (activeTab?.model) showMessage(text, true, true)
          else if (activeTab?.loading) showMessage(`正在打开 ${activeTab.name}…`)
        }
        return false
      }
    },
    [displayFile, ensureEditor, focusEditor, revealPosition, setActivePath, setTabs, showMessage]
  )

  const openFile = useCallback(
    async (path, position = null) => {
      if (!path) return
      const request = ++openRequestRef.current
      return runDocumentTask(async () => {
        if (request !== openRequestRef.current) return false
        setGitPreview(false)
        // eslint-disable-next-line no-use-before-define -- 回调打开文件时才执行，setter 早已定义
        setMobileTreeVisible(false)
        const existing = tabsRef.current.find((tab) => tab.path === path)
        if (existing) {
          existing.pendingPosition = position
          displayFile(path)
          requestAnimationFrame(() => {
            const current = tabsRef.current.find((tab) => tab.path === path)
            if (
              current?.model &&
              activeRef.current === path &&
              editorRef.current?.getModel() === current.model
            ) {
              revealPosition(current.pendingPosition)
              current.pendingPosition = null
            }
          })
          return
        }
        const kind = filePreviewKind(path)
        const previewKind = kind === 'text' ? null : kind
        const tab = {
          path,
          name: fileName(path),
          model: null,
          subscription: null,
          viewState: null,
          savedVersion: null,
          diskVersion: null,
          dirty: false,
          pendingPosition: position,
          // 图片与 SVG 先给渲染预览，不读正文、不下载 Monaco；SVG 切源码时才 loadTabText。
          loading: kind === 'text',
          saving: false,
          ...(previewKind
            ? {
                previewKind,
                previewMode: previewKind === 'svg',
                readOnly: previewKind === 'image'
              }
            : {})
        }
        setTabs((items) => [...items, tab])
        displayFile(path)
        if (previewKind) return
        await loadTabText(tab)
      })
    },
    [displayFile, loadTabText, revealPosition, runDocumentTask, setTabs]
  )

  /**
   * 对话里点路径的「在 Mica 中打开」：文件开编辑器、目录把文件树切过去。
   * 目标是文件还是目录只能问运行时——`/a/b` 从文本上看不出来。stat 失败（不存在、
   * 无权限）仍交给 openFile，让它那套「无法打开文件」的提示统一报出来。
   */
  const openPath = useCallback(
    async (path, position = null, options = {}) => {
      if (!path) return
      const request = ++openRequestRef.current
      // 「只开编辑器」是每次打开时定的：插件从面板里点「编辑」是要改这一份文件，
      // 不是来逛工作区的，进来就把活动栏、文件树、Git 面板收起来。任何一次不带
      // focus 的打开（对话里的路径链接、搜索、目录）都回到常规形态。
      setFocusMode(options?.focus === true)
      let info = null
      try {
        info = await window.mica.files.stat(path)
      } catch {
        info = null
      }
      if (request !== openRequestRef.current) return
      if (info?.ok && info.kind === 'directory') {
        // 目录没有「只开编辑器」这回事：切完文件树要回到常规形态，否则侧栏收起、
        // 编辑器区空着，看起来就像什么都没打开。
        setFocusMode(false)
        // eslint-disable-next-line no-use-before-define -- 回调执行时 setter 早已定义
        setMobileTreeVisible(true)
        // 设完覆盖值就会触发下面那个 loadRoot effect（它自己接管「正在读取…」状态）
        setRootOverride({ base: root, path: info.path })
        return
      }
      await openFile(info?.ok ? info.path : path, position)
    },
    [openFile, root]
  )

  /**
   * 从访达拖进来的东西：文件逐个开成页签（图片走预览页签，文本进 Monaco），文件夹把
   * 资源管理器的目录切过去——与路径链接里点目录是同一个语义。
   *
   * 路径只有外壳的隔离桥拿得到（`File.path` 从 Electron 32 起已删除），拿不到时按
   * `composer-drop.js` 的规则退到 `text/uri-list`；一条都对不上就不猜，由调用方提示。
   */
  const openDroppedPaths = useCallback(
    async (paths) => {
      let directory = null
      let opened = 0
      for (const path of paths) {
        let info = null
        try {
          info = await window.mica.files.stat(path)
        } catch {
          info = null
        }
        if (info?.ok && info.kind === 'directory') {
          if (!directory) directory = info.path || path
          continue
        }
        await openFile(info?.ok ? info.path : path)
        opened += 1
      }
      if (directory) await openPath(directory)
      if (!opened && !directory) showMessage('拖进来的文件无法打开', true, true)
    },
    [openFile, openPath, showMessage]
  )

  const saveActive = useCallback(
    (path = activeRef.current) => {
      // 保存绑定到按键发起时的文档；等待队列时用户可能已经请求切换。
      const tab = tabsRef.current.find((item) => item.path === path)
      if (!tab?.model || tab.readOnly || tab.loading || tab.saving) return
      return runDocumentTask(
        async () => {
          const result = await saveDocumentTab({
            tab,
            findTab: findDocumentTab,
            updateTab: updateDocumentTab,
            write: (target, content, version) => window.mica.files.write(target, content, version)
          })
          if (result) {
            showMessage(result.dirty ? '已保存，文件仍有新的更改' : '已保存', true)
            blameControllerRef.current?.refresh()
            void onRefreshGit?.()
          }
          return result
        },
        '保存失败'
      )
    },
    [findDocumentTab, onRefreshGit, runDocumentTask, showMessage, updateDocumentTab]
  )
  saveActionRef.current = saveActive

  /**
   * SVG 页签在渲染预览与 Monaco 源码之间切换。
   *
   * 源码改动过就先保存再回预览（预览读的是磁盘上的图，不保存会看到旧内容）；
   * 第一次切到源码才读正文 / 加载 Monaco，单纯的图片预览不背编辑器成本。
   */
  const toggleSvgPreview = useCallback(
    async (path) => {
      let tab = tabsRef.current.find((item) => item.path === path)
      if (!tab || tab.previewKind !== 'svg' || tab.loading) return
      if (tab.previewMode) {
        const needsLoad = !tab.model
        tab.previewMode = false
        tab.loading = needsLoad
        flushSync(() => {
          setTabs((items) => items.map((item) => (item === tab ? { ...tab } : item)))
        })
        displayFile(path)
        if (needsLoad) {
          const current = tabsRef.current.find((item) => item.path === path)
          if (current) await loadTabText(current)
        }
        return
      }
      if (tab.dirty) {
        const saved = await saveActive(path)
        if (!saved) return
        tab = tabsRef.current.find((item) => item.path === path)
        if (!tab) return
      }
      tab.previewMode = true
      tab.previewVersion = Date.now()
      flushSync(() => {
        setTabs((items) => items.map((item) => (item === tab ? { ...tab } : item)))
      })
      displayFile(path)
    },
    [displayFile, loadTabText, saveActive, setTabs]
  )

  const closeFile = useCallback(
    (path) => {
      const target = tabsRef.current.find((item) => item.path === path)
      if (activeRef.current === path) openRequestRef.current += 1
      return runDocumentTask(
        async () => {
          let tab = target && findDocumentTab(target)
          if (!tab) return false
          if (tab.saving) {
            showMessage('文件正在保存，请稍后再关闭', true, true)
            return false
          }
          if (
            tab.dirty &&
            !(await confirmAction(`“${tab.name}” 的更改尚未保存。是否放弃更改并关闭？`))
          )
            return false
          tab = findDocumentTab(tab)
          if (!tab) return false
          const paths = tabsRef.current.map((item) => item.path)
          const index = paths.indexOf(path)
          const wasActive = activeRef.current === path
          tab.subscription?.dispose()
          if (editorRef.current?.getModel() === tab.model) editorRef.current.setModel(null)
          tab.model?.dispose()
          const remaining = tabsRef.current.filter((item) => item !== tab)
          setTabs(remaining)
          if (wasActive) {
            const next = remaining[Math.min(index, remaining.length - 1)]
            if (next) displayFile(next.path, false)
            else {
              flushSync(() => setActivePath(null))
              showMessage('')
            }
          }
          return true
        },
        '无法关闭文件'
      )
    },
    [displayFile, findDocumentTab, runDocumentTask, setActivePath, setTabs, showMessage]
  )

  useEffect(() => {
    const keydown = (event) => {
      if (
        !visible ||
        !(event.metaKey || event.ctrlKey) ||
        event.altKey ||
        event.key.toLowerCase() !== 's'
      )
        return
      event.preventDefault()
      saveActionRef.current?.()
    }
    const unload = (event) => {
      if (!tabsRef.current.some((tab) => tab.dirty || tab.saving)) return
      event.preventDefault()
      event.returnValue = ''
    }
    document.addEventListener('keydown', keydown)
    window.addEventListener('beforeunload', unload)
    return () => {
      document.removeEventListener('keydown', keydown)
      window.removeEventListener('beforeunload', unload)
    }
  }, [visible])

  const readDirectory = useCallback(
    async (directory, { expand = false } = {}) => {
      const current = treeRef.current
      const rootPath = current.root
      if (
        !rootPath ||
        (directory !== rootPath && findTreeNode(current.children, directory)?.type !== 'directory')
      )
        return
      const token = treeRequests.start(directory)
      const isCurrent = () =>
        treeRef.current.root === rootPath && treeRequests.isCurrent(directory, token)
      setTree((value) =>
        directory === rootPath
          ? {
              ...value,
              refreshing: true,
              status: value.children.length ? '' : '正在读取…'
            }
          : {
              ...value,
              children: updateTree(value.children, directory, (node) => ({
                ...node,
                expanded: expand || node.expanded,
                loading: true,
                error: ''
              }))
            }
      )
      try {
        const result = await window.mica.files.list(directory)
        if (!isCurrent()) return
        setTree((value) => mergeDirectoryListing(value, rootPath, directory, result))
        // A removed directory must also invalidate any pending read of its old subtree.
        treeRequests.prune(treeRef.current)
      } catch (error) {
        if (!isCurrent()) return
        const text = error?.message || String(error)
        if (directory === rootPath) {
          setTree((value) => ({
            ...value,
            refreshing: false,
            status: `无法读取文件夹：${text}`
          }))
        } else {
          setTree((value) => ({
            ...value,
            children: updateTree(value.children, directory, (node) => ({
              ...node,
              loading: false,
              error: node.loaded ? '' : text
            }))
          }))
          showMessage(`无法读取文件夹：${text}`, true, true)
        }
      } finally {
        treeRequests.finish(directory, token)
      }
    },
    [setTree, showMessage, treeRequests]
  )

  const refresh = useCallback(async () => {
    const current = treeRef.current
    if (!current.root) return
    await Promise.all(
      [current.root, ...refreshDirectoryPaths(current.children)].map((directory) =>
        readDirectory(directory)
      )
    )
  }, [readDirectory])

  const loadRoot = useCallback(
    async (path) => {
      const target = typeof path === 'string' && path.trim() ? path : ''
      if (target && (treeRef.current.root === target || rootTargetRef.current === target))
        return refresh()
      openRequestRef.current += 1
      rootTargetRef.current = target
      if (target) onRootChange?.(target)
      treeRequests.reset()
      setEntryEdit(null)
      setSelectedTreePath(null)
      setTree({
        root: target || null,
        parent: null,
        children: [],
        refreshing: false,
        status: target ? '正在读取…' : '选择一个终端会话以查看文件'
      })
      if (target) await readDirectory(target)
    },
    [onRootChange, readDirectory, refresh, setEntryEdit, setTree, treeRequests]
  )

  useEffect(() => {
    if (!visible) return
    const target = overrideRoot || root || ''
    if (rootSelectionRef.current !== target) {
      rootSelectionRef.current = target
      void loadRoot(target)
    } else {
      void refresh()
    }
  }, [loadRoot, overrideRoot, refresh, root, visible])

  useEffect(() => {
    if (!visible) return undefined
    let cancelled = false
    window.mica.files
      .orderGet()
      .then((order) => {
        if (cancelled) return
        orderMapRef.current = order || {}
        setOrderMap(orderMapRef.current)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [visible])

  const collapseAll = useCallback(() => {
    if (entryEditRef.current?.busy) return
    setEntryEdit(null)
    setSelectedTreePath(null)
    treeRequests.collapse(treeRef.current.root)
    setTree((value) => ({ ...value, children: collapseNodes(value.children) }))
  }, [setEntryEdit, setTree, treeRequests])

  const refreshAfterFileChange = useCallback(
    async (directories, expand = null) => {
      await Promise.all([
        ...[...new Set(directories)].map((directory) =>
          readDirectory(directory, { expand: directory === expand })
        ),
        onRefreshGit?.()
      ])
    },
    [onRefreshGit, readDirectory]
  )

  /** 记一条可撤销的文件操作（重命名 / 新建 / 移动 / 排序）。 */
  const recordFileChange = useCallback(
    (entry) => setFileHistory(recordFileHistory(fileHistoryRef.current, entry)),
    [setFileHistory]
  )

  /**
   * 兄弟排序的落点：先按名字清单重排树、写进页面上的顺序表，再交给宿主持久化。
   * `names` 为空表示这个目录没有手动顺序（撤销到「没排过」就是这种状态）。
   */
  const applyDirectoryOrder = useCallback(
    async (directory, names) => {
      const next = names.filter(Boolean)
      const order = { ...orderMapRef.current }
      if (next.length) order[directory] = next
      else delete order[directory]
      orderMapRef.current = order
      setOrderMap(order)
      if (next.length) {
        const byName = (list) =>
          next.map((name) => list.find((node) => node.name === name)).filter(Boolean)
        setTree((value) => ({
          ...value,
          children:
            directory === value.root
              ? byName(value.children)
              : updateDirChildren(value.children, directory, byName)
        }))
      } else {
        // 撤销到「没排过」：清单里没有名字可用，重读一次目录取回默认顺序
        await readDirectory(directory)
      }
      await window.mica.files.orderSet(directory, next)
    },
    [readDirectory, setTree]
  )

  /**
   * 文件夹级回退。
   *
   * 与单文件 discard 的分工：单文件只处理面板上那一行，文件夹回退让 git 自己枚举目录里的
   * 条目，所以被筛选隐藏的改动、以及还没出现在列表里的未跟踪文件也会被一起处理——「回退
   * 这个文件夹」就该是这个语义。恢复来源是索引（与单文件版一致），要连暂存区一起回退，
   * 先取消暂存再点它。
   */
  const revertGitFolder = useCallback(
    async (folder) => {
      const root = gitRepository?.root || gitCwd
      const target = typeof folder === 'string' ? folder : folder?.path
      if (!root || !target) return
      const relative = target.startsWith(root) ? target.slice(root.length) || '.' : target
      const ok = await confirmAction(
        `确定回退“${relative}”吗？\n文件夹里已跟踪的文件会恢复成已暂存（或上次提交）的版本，未跟踪的文件会被删除，且无法撤销。`
      )
      if (!ok) return
      const result = await window.mica.git.discardDir(root, target)
      if (result?.error) {
        showMessage(`Git 操作失败：${result.error}`, true, true)
        return
      }
      // 选中项与刚打开的 diff 可能指向被回退掉的内容，先收起来再刷新列表。
      setGitSelectedFile(null)
      setGitPreview(false)
      await onRefreshGit?.()
      const removed = result?.result?.removed || 0
      showMessage(
        removed ? `已回退 ${relative}，删除了 ${removed} 个未跟踪文件` : `已回退 ${relative}`,
        true
      )
    },
    [gitCwd, gitRepository, onRefreshGit, showMessage]
  )

  const closeTabsUnder = useCallback(
    async (path) => {
      const affected = tabsRef.current.filter((tab) => isSameOrChildPath(tab.path, path))
      if (affected.some((tab) => tab.dirty || tab.saving)) {
        showMessage('请先保存或关闭此项目中已修改的文件', true, true)
        return false
      }
      for (const tab of affected) {
        if (!(await closeFile(tab.path))) return false
      }
      return true
    },
    [closeFile, showMessage]
  )

  const focusTreePath = useCallback((path) => {
    requestAnimationFrame(() => {
      const items = viewRef.current?.querySelectorAll('[data-tree-path]') || []
      const element = [...items].find((item) => item.dataset.treePath === path)
      element?.focus()
      element?.scrollIntoView({ block: 'nearest' })
    })
  }, [])

  /**
   * 把一条记录反向 / 正向执行一遍：同一目录内改名走 `files:rename`，跨目录走
   * `files:move`（它按源文件名落点，必要时再补一次改名）。
   */
  const relocateEntry = useCallback(async (from, to) => {
    if (!from || !to || from === to) return
    if (dirOf(from) === dirOf(to)) {
      await window.mica.files.rename(from, fileName(to))
      return
    }
    const moved = await window.mica.files.move(from, dirOf(to))
    if ((moved?.path || '') !== to) await window.mica.files.rename(moved.path, fileName(to))
  }, [])

  /**
   * 资源管理器的一次撤销 / 重做。失败的记录留在栈上（用户可以再试一次），成功的才
   * 挪到另一侧；打开着的页签按「这个路径下面」处理，与正向操作同一套规则：有未保存
   * 的改动就先拦下来，不替用户丢掉正文。
   */
  const runFileHistoryStep = useCallback(
    async (direction) => {
      const entry = peekFileHistory(fileHistoryRef.current, direction)
      if (!entry) return false
      const step = fileHistoryStep(entry, direction)
      if (!step) return false
      const verb = direction === 'undo' ? '撤销' : '重做'
      // 移到回收站 / 创建副本没有反操作：停下来说明原因，别让 ⌘Z 越过它去改更早的文件
      if (step.kind === 'blocked') {
        const hint =
          entry.action === 'delete'
            ? '文件在系统回收站里，需要时可以手动恢复'
            : '需要时把那份副本删掉即可'
        showMessage(`无法${verb}“${fileHistoryVerb(entry)}”：${hint}`, true, true)
        return false
      }
      try {
        if (step.kind === 'order') {
          await applyDirectoryOrder(step.directory, step.names)
        } else if (step.kind === 'create') {
          const directory = dirOf(step.path)
          if (!(await closeTabsUnder(step.path))) return false
          if (step.remove) await window.mica.files.delete(step.path)
          else await window.mica.files.create(directory, fileName(step.path), step.type)
          await refreshAfterFileChange([directory], directory)
        } else if (step.kind === 'rename' || step.kind === 'move') {
          if (!step.from || !step.to) return false
          const fromDirectory = dirOf(step.from)
          const toDirectory = dirOf(step.to)
          if (!(await closeTabsUnder(step.from))) return false
          await relocateEntry(step.from, step.to)
          await refreshAfterFileChange([fromDirectory, toDirectory], toDirectory)
          setSelectedTreePath(step.to)
          focusTreePath(step.to)
        } else return false
      } catch (error) {
        showMessage(`${verb}失败：${error?.message || error}`, true, true)
        return false
      }
      setFileHistory(stepFileHistory(fileHistoryRef.current, direction))
      showMessage(`已${verb}${fileHistoryVerb(entry)}`, true)
      return true
    },
    [
      applyDirectoryOrder,
      closeTabsUnder,
      focusTreePath,
      refreshAfterFileChange,
      relocateEntry,
      setFileHistory,
      showMessage
    ]
  )

  const cancelEntryEdit = useCallback(
    (restoreFocus = true) => {
      const edit = entryEditRef.current
      if (!edit || edit.busy) return
      setEntryEdit(null)
      if (restoreFocus) focusTreePath(edit.path || edit.directory)
    },
    [focusTreePath, setEntryEdit]
  )

  const beginEntryEdit = useCallback(
    (action, node) => {
      if (!treeRef.current.root || entryEditRef.current?.busy) return
      setActivePanel('explorer')
      const rename = action === 'rename'
      const directory = rename
        ? dirOf(node.path)
        : node.type === 'directory'
          ? node.path
          : dirOf(node.path)
      setEntryEdit({
        id: {},
        action,
        directory,
        path: rename ? node.path : null,
        type: rename ? node.type : action === 'new-file' ? 'file' : 'directory',
        value: rename ? node.name : '',
        error: '',
        busy: false
      })
      if (directory !== treeRef.current.root) {
        setTree((value) => ({
          ...value,
          children: updateTree(value.children, directory, (item) => ({ ...item, expanded: true }))
        }))
        void readDirectory(directory, { expand: true })
      }
    },
    [readDirectory, setEntryEdit, setTree]
  )

  const changeEntryName = useCallback(
    (value) => {
      const edit = entryEditRef.current
      if (edit && !edit.busy) setEntryEdit({ ...edit, value, error: '' })
    },
    [setEntryEdit]
  )

  const submitEntryEdit = useCallback(
    async (blur = false) => {
      const edit = entryEditRef.current
      if (!edit || edit.busy) return
      const name = edit.value.trim()
      if (!name && blur) return cancelEntryEdit(false)
      const rename = edit.action === 'rename'
      const error = entryNameError(name, rename)
      if (error) {
        setEntryEdit({ ...edit, error, focusError: !blur })
        return
      }
      if (rename && name === fileName(edit.path)) return cancelEntryEdit(!blur)
      const rootPath = treeRef.current.root
      const openRequest = openRequestRef.current
      const current = () =>
        entryEditRef.current?.id === edit.id && treeRef.current.root === rootPath
      setEntryEdit({ ...edit, busy: true, error: '' })
      try {
        if (rename && !(await closeTabsUnder(edit.path)))
          throw new Error('请先保存或关闭此项目中已修改的文件')
        const result = rename
          ? await window.mica.files.rename(edit.path, name)
          : await window.mica.files.create(edit.directory, name, edit.type)
        if (!current()) return
        recordFileChange(
          rename
            ? { kind: 'rename', from: edit.path, to: result.path }
            : { kind: 'create', path: result.path, type: edit.type }
        )
        await refreshAfterFileChange([edit.directory], edit.directory)
        if (!current()) return
        if (!rename) {
          const parents = []
          let directory = dirOf(result.path)
          while (directory !== edit.directory && isSameOrChildPath(directory, edit.directory)) {
            parents.unshift(directory)
            const parent = dirOf(directory)
            if (parent === directory) break
            directory = parent
          }
          for (const parent of parents) {
            if (!current()) return
            await readDirectory(parent, { expand: true })
          }
        }
        if (!current()) return
        setEntryEdit(null)
        if (blur || openRequestRef.current !== openRequest) return
        setSelectedTreePath(result.path)
        if (!rename && edit.type === 'file') void openFile(result.path)
        else focusTreePath(result.path)
      } catch (error) {
        if (current())
          setEntryEdit({
            ...edit,
            error: error?.message || String(error),
            busy: false,
            focusError: !blur && openRequestRef.current === openRequest
          })
      }
    },
    [
      cancelEntryEdit,
      closeTabsUnder,
      focusTreePath,
      openFile,
      readDirectory,
      recordFileChange,
      refreshAfterFileChange,
      setEntryEdit
    ]
  )

  const newEntryInSelection = useCallback(
    (action) => {
      const directory = creationDirectory(treeRef.current, selectedTreePath)
      if (directory) beginEntryEdit(action, { path: directory, type: 'directory' })
    },
    [beginEntryEdit, selectedTreePath]
  )

  const runFileAction = useCallback(
    async (action, node) => {
      setContextMenu(null)
      try {
        if (action === 'git-revert-folder') {
          await revertGitFolder(node)
          await refreshAfterFileChange([node.path], node.path)
          return
        }
        if (action === 'copy-path') {
          await window.mica.files.copyPath(node.path)
          showMessage('路径已复制', true)
          return
        }
        if (action === 'copy-relative-path') {
          await window.mica.files.copyRelativePath(treeRef.current.root, node.path)
          showMessage('相对路径已复制', true)
          return
        }
        if (action === 'reveal') {
          await window.mica.files.reveal(node.path)
          return
        }
        // 新窗口由桌面外壳开（页面只递路径）：当前窗口保持不动，适合把一份文件摆到旁边看。
        if (action === 'open-in-window') {
          await window.micaClient.openEditorWindow(node.path)
          return
        }
        // 在编辑器底部终端里开一个 shell：目录直接进去，文件落到它所在的文件夹。
        if (action === 'open-terminal') {
          onOpenTerminal?.(node.type === 'directory' ? node.path : dirOf(node.path))
          return
        }
        if (['new-file', 'new-directory', 'rename'].includes(action)) {
          beginEntryEdit(action, node)
          return
        }
        if (action === 'duplicate') {
          await window.mica.files.duplicate(node.path)
          recordFileChange({ kind: 'blocked', action: 'duplicate' })
          await refreshAfterFileChange([dirOf(node.path)])
          showMessage('副本已创建', true)
          return
        }
        if (action === 'delete') {
          if (!(await confirmAction(`确定要将“${node.name}”移到回收站吗？`))) return
          if (!(await closeTabsUnder(node.path))) return
          await window.mica.files.delete(node.path)
          recordFileChange({ kind: 'blocked', action: 'delete' })
          await refreshAfterFileChange([dirOf(node.path)])
          showMessage('已删除', true)
        }
      } catch (error) {
        showMessage(`操作失败：${error?.message || error}`, true, true)
      }
    },
    [
      beginEntryEdit,
      closeTabsUnder,
      onOpenTerminal,
      recordFileChange,
      refreshAfterFileChange,
      revertGitFolder,
      showMessage,
      treeRef
    ]
  )

  const openContextMenu = useCallback((event, node) => {
    event.preventDefault()
    event.stopPropagation()
    setSelectedTreePath(node.path)
    setContextMenu({
      node,
      x: event.clientX,
      y: event.clientY
    })
  }, [])

  const openBlankContextMenu = useCallback((event) => {
    event.preventDefault()
    if (!treeRef.current.root) return
    setSelectedTreePath(null)
    setContextMenu({
      x: event.clientX,
      y: event.clientY,
      isRoot: true,
      node: { path: treeRef.current.root, type: 'directory', name: fileName(treeRef.current.root) }
    })
  }, [])

  /** 变更列表/变更树里的文件 → 资源管理器那套动作（打开、在系统里显示、复制路径）。 */
  const gitFileNode = useCallback(
    (file) => {
      const root = String(gitRepository?.root || gitCwd || '').replace(/\/+$/, '')
      return {
        path: `${root}/${file.path}`,
        name: String(file.path).split('/').at(-1),
        type: 'file'
      }
    },
    [gitCwd, gitRepository]
  )

  /**
   * 提交对提交的比较（分支 / 收藏的对比）：修改后一侧是某个提交里的内容，工作区里那个
   * 路径可能根本不存在（当前检出的不是这条分支）。所以不读工作区，直接把修改后那个
   * 提交里的版本打开成只读页签，而不是去 stat 工作区路径报 ENOENT。
   */
  const openGitRefFile = useCallback(
    async (file, base) => {
      const cwd = gitRepository?.root || gitCwd
      if (!cwd || !base?.head) return false
      const request = ++openRequestRef.current
      let content
      try {
        content = await window.mica.git.file(cwd, file.path, base)
      } catch (error) {
        if (request === openRequestRef.current)
          showMessage(`无法打开文件：${error?.message || error}`, true, true)
        return false
      }
      if (request !== openRequestRef.current) return false
      if (!content || content.error) {
        showMessage(`无法打开文件：${content?.error || '没有这个文件的内容'}`, true, true)
        return false
      }
      if (content.binary) return openFile(gitFileNode(file).path)
      const label = content.modifiedLabel || base.headLabel || base.head
      return openDocument({
        id: `git-refs:${cwd}:${base.ref || ''}:${base.head}:${file.path}`,
        title: `${fileName(file.path)} · ${label}`,
        content: content.modified ?? '',
        language: languageFor(file.path)
      })
    },
    [gitCwd, gitFileNode, gitRepository, openDocument, openFile, showMessage]
  )

  const openGitFile = useCallback(
    (file, compareBase = null) => {
      if (!file?.path) return
      setGitPreview(false)
      // eslint-disable-next-line no-use-before-define -- 同上：调用时 setter 已在作用域内
      setMobileTreeVisible(false)
      const base = file.base && typeof file.base === 'object' ? file.base : compareBase
      if (base?.mode === 'refs') return openGitRefFile(file, base)
      return openFile(gitFileNode(file).path)
    },
    [gitFileNode, openFile, openGitRefFile]
  )

  // 比较面板里的行操作拿到的只是文件本身（不带这次比较的口径），打开时按当前比较补上。
  const openGitCompareFile = useCallback(
    (file) => openGitFile(file, reviewCompareBase(gitBranchChanges)),
    [gitBranchChanges, openGitFile]
  )

  const revealGitFile = useCallback(
    async (file) => {
      try {
        await window.mica.files.reveal(gitFileNode(file).path)
      } catch (error) {
        showMessage(`操作失败：${error?.message || error}`, true, true)
      }
    },
    [gitFileNode, showMessage]
  )

  // 相对路径的基准是仓库根，不是资源管理器当前打开的目录，所以这里不走 runFileAction。
  const copyGitPath = useCallback(
    async (file, relative = false) => {
      const node = gitFileNode(file)
      try {
        if (relative)
          await window.mica.files.copyRelativePath(gitRepository?.root || gitCwd, node.path)
        else await window.mica.files.copyPath(node.path)
        showMessage(relative ? '相对路径已复制' : '路径已复制', true)
      } catch (error) {
        showMessage(`操作失败：${error?.message || error}`, true, true)
      }
    },
    [gitCwd, gitFileNode, gitRepository, showMessage]
  )

  const runExplorerAction = useCallback(
    (action) => {
      const { root, parent } = treeRef.current
      if (action === 'undo' || action === 'redo') return runFileHistoryStep(action)
      if (action === 'refresh') return refresh()
      if (action === 'collapse-all') return collapseAll()
      if (action === 'open-parent') return loadRoot(parent)
      if (action === 'new-file' || action === 'new-directory') return newEntryInSelection(action)
      // 根目录当普通目录节点复用文件操作（新建、显示、复制路径）
      if (!root) return
      return runFileAction(action, {
        path: root,
        type: 'directory',
        name: fileName(root)
      })
    },
    [collapseAll, loadRoot, newEntryInSelection, refresh, runFileAction, runFileHistoryStep]
  )

  const startFileDrag = useCallback((event, node) => {
    setContextMenu(null)
    setDragPath(node.path)
    setDropPath(null)
    setSiblingDrop(null)
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', node.path)
  }, [])

  const finishFileDrag = useCallback(() => {
    setDragPath(null)
    setDropPath(null)
    setSiblingDrop(null)
  }, [])

  const handleSiblingHover = useCallback((path, position) => {
    setDropPath(null)
    setSiblingDrop({ path, position })
  }, [])

  const handleSiblingDrop = useCallback(
    async (targetPath, position) => {
      if (!dragPath || dragPath === targetPath) return
      const directory = dirOf(targetPath)
      const current = treeRef.current
      const children =
        directory === current.root ? current.children : findDirChildren(current.children, directory)
      if (!children?.length) return
      const names = children.map((node) => node.name)
      const dragName = children.find((node) => node.path === dragPath)?.name
      const targetName = children.find((node) => node.path === targetPath)?.name
      const from = names.indexOf(dragName)
      const to = names.indexOf(targetName)
      if (from < 0 || to < 0) {
        setDragPath(null)
        setSiblingDrop(null)
        return
      }
      names.splice(from, 1)
      const at = names.indexOf(targetName)
      names.splice(position === 'before' ? at : at + 1, 0, dragName)
      // 撤销要回到「上一次存下来的顺序」，没有存过就是空清单 = 目录默认排序
      const previous = orderMapRef.current[directory] || []
      setDragPath(null)
      setDropPath(null)
      setSiblingDrop(null)
      try {
        await applyDirectoryOrder(directory, names)
        recordFileChange({ kind: 'order', directory, before: previous, after: [...names] })
      } catch (error) {
        showMessage(`排序保存失败：${error?.message || error}`, true, true)
      }
    },
    [applyDirectoryOrder, dragPath, recordFileChange, showMessage, treeRef]
  )

  const handleFileDrop = useCallback(
    async (event, directory, commit) => {
      // 从 Finder 拖进来的文件不是树内的一行：交给整块视图的拖放口去打开，别在这里
      // 当成「移动文件」或把事件吃掉。
      if (hasExternalFiles(event) && !dragPath) return
      event.preventDefault()
      event.stopPropagation()
      if (!dragPath || dragPath === directory.path || isSameOrChildPath(directory.path, dragPath))
        return
      if (!commit) {
        setDropPath(directory.path)
        return
      }
      setDropPath(null)
      setDragPath(null)
      if (!(await closeTabsUnder(dragPath))) return
      try {
        const moved = await window.mica.files.move(dragPath, directory.path)
        if (moved?.path && moved.path !== dragPath)
          recordFileChange({ kind: 'move', from: dragPath, to: moved.path })
        await refreshAfterFileChange([dirOf(dragPath), directory.path], directory.path)
        showMessage(`已移动到 ${directory.name}`, true)
      } catch (error) {
        showMessage(`移动失败：${error?.message || error}`, true, true)
      }
    },
    [closeTabsUnder, dragPath, recordFileChange, refreshAfterFileChange, showMessage]
  )

  const reloadAfterGitChange = useCallback(
    (nextRoot) => runDocumentTask(async () => {
      if (tabsRef.current.some((tab) => tab.dirty || tab.saving || tab.loading)) return false
      const generation = lifecycleRef.current
      const request = ++reloadRef.current
      const snapshot = [...tabsRef.current]
      const active = activeRef.current
      const activeTab = snapshot.find((tab) => tab.path === active)
      if (activeTab?.model && editorRef.current?.getModel() === activeTab.model)
        activeTab.viewState = editorRef.current.saveViewState()

      const treeTask = loadRoot(nextRoot)
      const results = await Promise.all(
        snapshot.map(async (tab) => {
          // 图片 / 尚未切到源码的 SVG 预览页签没有 Monaco model，也没有文本可读：
          // `files:read` 会拒绝二进制文件，不能拿它来判定「文件已删除」。
          if (tab.virtual || tab.previewKind === 'image' || !tab.model)
            return { path: tab.path, virtual: true }
          try {
            return { path: tab.path, value: await window.mica.files.read(tab.path) }
          } catch (error) {
            return { path: tab.path, error }
          }
        })
      )
      if (generation !== lifecycleRef.current || request !== reloadRef.current) return false
      // 磁盘读取期间也可能有新输入；不能用磁盘版本盖掉它。
      if (tabsRef.current.some((tab) => tab.dirty || tab.saving || tab.loading)) return false

      const responses = new Map(results.map((result) => [result.path, result]))
      const removed = []
      const nextTabs = []
      for (const tab of tabsRef.current) {
        const response = responses.get(tab.path)
        if (!response || response.virtual || tab.dirty || tab.saving) {
          // 分支 / 工作区回退后磁盘上的图可能已经变了：预览页签换个版本号重拉一次。
          nextTabs.push(
            tab.previewKind && !tab.model ? { ...tab, previewVersion: Date.now() } : tab
          )
          continue
        }
        if (response.error) {
          removed.push(tab)
          tab.subscription?.dispose()
          if (editorRef.current?.getModel() === tab.model) editorRef.current.setModel(null)
          tab.model?.dispose()
          continue
        }
        if (tab.model.getValue() !== response.value.content)
          tab.model.setValue(response.value.content)
        nextTabs.push({
          ...tab,
          diskVersion: response.value.version,
          savedVersion: tab.model.getAlternativeVersionId(),
          dirty: false,
          loading: false
        })
      }
      flushSync(() => {
        setTabs(nextTabs)
        const nextActive = nextTabs.find((tab) => tab.path === activeRef.current) || nextTabs.at(-1)
        if (nextActive) {
          setActivePath(nextActive.path)
          editorRef.current?.setModel(nextActive.model)
          editorRef.current?.updateOptions(editorOptionsForTab(nextActive))
          if (nextActive.viewState) editorRef.current?.restoreViewState(nextActive.viewState)
        } else {
          setActivePath(null)
          editorRef.current?.setModel(null)
        }
      })
      blameControllerRef.current?.refresh()
      await treeTask
      if (generation !== lifecycleRef.current || request !== reloadRef.current) return false
      showMessage(
        removed.length
          ? `已重新加载分支内容，${removed.length} 个不存在的文件已关闭`
          : '已重新加载分支内容',
        true,
        removed.length > 0
      )
      return true
    }, '无法重新加载文件'),
    [loadRoot, runDocumentTask, setActivePath, setTabs, showMessage]
  )

  const toggleDirectory = useCallback(
    (node) => {
      const current = findTreeNode(treeRef.current.children, node.path)
      if (current?.type !== 'directory') return
      if (current.expanded || current.loaded || current.loading) {
        setTree((value) => ({
          ...value,
          children: updateTree(value.children, node.path, (item) => ({
            ...item,
            expanded: !item.expanded
          }))
        }))
      } else {
        void readDirectory(node.path, { expand: true })
      }
    },
    [readDirectory, setTree]
  )

  const layout = useCallback(() => editorRef.current?.layout(), [])
  const { width, separatorProps } = usePaneWidth({
    storageKey: 'mica.filesTreeWidth',
    initial: 260,
    min: 180,
    minRight: 305,
    containerRef: viewRef,
    onLayout: layout
  })
  useEffect(() => {
    if (visible) requestAnimationFrame(layout)
  }, [layout, visible, width, tabs.length])

  useEffect(() => {
    if (!activePath) return
    requestAnimationFrame(() => {
      const activeTabElement = [...(tabListRef.current?.children || [])].find(
        (element) => element.dataset.path === activePath
      )
      activeTabElement?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    })
  }, [activePath, tabs.length])

  // 编辑器窗口的底栏要知道「现在看的是哪个文件」；主窗口不需要（它显示的是页面目录）。
  useEffect(() => {
    onActivePathChange?.(activePath || null)
  }, [activePath, onActivePathChange])

  const handleTabKeyDown = useCallback(
    (event, path) => {
      if (['Enter', ' '].includes(event.key)) {
        event.preventDefault()
        activateFile(path)
        return
      }
      const items = tabsRef.current
      const currentIndex = items.findIndex((tab) => tab.path === path)
      if (currentIndex < 0) return
      let nextIndex
      if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + items.length) % items.length
      else if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % items.length
      else if (event.key === 'Home') nextIndex = 0
      else if (event.key === 'End') nextIndex = items.length - 1
      else return
      event.preventDefault()
      activateFile(items[nextIndex].path, false)
      requestAnimationFrame(() => {
        tabListRef.current?.children[nextIndex]?.querySelector('[role="tab"]')?.focus()
      })
    },
    [activateFile]
  )

  const activeTab = tabs.find((tab) => tab.path === activePath)
  const dirtyPaths = useMemo(
    () => new Set(tabs.filter((tab) => tab.dirty && !tab.virtual).map((tab) => tab.path)),
    [tabs]
  )
  const activePreview = showsFilePreview(activeTab)
  // 虚拟文档（工具输出预览）不在工作区里，面包屑就是它自己的标题
  const breadcrumbs = !activeTab
    ? []
    : activeTab.virtual
      ? [activeTab.name]
      : relativeParts(tree.root, activeTab.path)
  const isGitPanel = activePanel === 'git' || activePanel === 'git-tree'
  const isGitTree = activePanel === 'git-tree'
  // 图谱是一整页：提交图要横向空间，挤在 260px 的侧栏里没有意义，所以它占满
  // 侧栏 + 编辑器两块，活动栏单独切换。
  const isGraph = activePanel === 'git-graph'
  const sourceControl = useMemo(() => {
    if (gitSelectedFile?.cwd !== gitCwd) return {}
    return sourceControlNavigation(gitRepository?.files, gitSelectedFile)
  }, [gitSelectedFile, gitCwd, gitRepository])
  const navigation = isGitTree ? review : sourceControl
  const selectedDiff = navigation.current
  const navigateFile = (file) => {
    if (!file) return
    if (isGitTree) review.open(file)
    else selectGitFile(file, selectedDiff.section)
  }
  const showDiff = isGitPanel && gitPreview && !!selectedDiff
  // 徽标与资源管理器装饰始终是「工作区还没提交的改动」（与 VS Code 一致），
  // GIT TREE 面板则额外能看到分支上已经提交的改动。
  const changeCount = gitRepository?.files?.length || 0
  // 没有打开文件（也没有 Git 差异预览）时，编辑器分栏里显示空编辑器水印；
  // 目录树的宽度因此与「有没有打开文件」无关（与 VS Code 一致）。
  const hasEditorContent =
    (isGitTree && gitPreview ? showDiff : tabs.length > 0 || showDiff) ||
    (!!message && !message.transient)
  // 手机上目录树与编辑器互相占满：打开文件后显示编辑器，点「返回文件列表」切回目录树
  const [mobileTreeVisible, setMobileTreeVisible] = useState(false)
  const editorOpen = isMobile ? hasEditorContent && !mobileTreeVisible : true
  // 侧栏让出位置的情形：只开编辑器、图谱整页、手机上打开了文件，以及用户在活动栏
  // 上把当前项又点了一次。
  const sidebarHidden = collapseSidebar || focusMode || isGraph || (isMobile && editorOpen)
  const tabNameCounts = tabs.reduce((counts, tab) => {
    counts.set(tab.name, (counts.get(tab.name) || 0) + 1)
    return counts
  }, new Map())
  // 活动栏徽标：有 Git 改动时在图标右下角显示改动条数（与 VS Code 源代码管理一致）
  const badges = changeCount ? { git: changeCount > 99 ? '99+' : String(changeCount) } : {}
  // 撤销 / 重做的菜单文案跟着栈顶那条记录走（「撤销重命名」「重做移动」）
  const undoEntry = peekFileHistory(fileHistory, 'undo')
  const redoEntry = peekFileHistory(fileHistory, 'redo')
  // `blocked`（删除、创建副本）只能挡路，不写成一个点了没反应的菜单项
  const undoLabel = isUndoableEntry(undoEntry) ? fileHistoryVerb(undoEntry) : ''
  const redoLabel = isUndoableEntry(redoEntry) ? fileHistoryVerb(redoEntry) : ''

  useImperativeHandle(
    ref,
    () => ({
      openPath,
      openPaths: openDroppedPaths,
      openFile,
      openDocument,
      getRoot() {
        return treeRef.current.root || root || null
      },
      closeActive() {
        if (showDiff) {
          if (isGitTree) review.close(selectedDiff.path)
          else closeGitDiff()
          return true
        }
        if (!activeRef.current) return false
        closeFile(activeRef.current)
        return true
      },
      hasDirty() {
        return tabsRef.current.some((tab) => tab.dirty || tab.saving || tab.loading)
      },
      reloadAfterGitChange,
      layout() {
        editorRef.current?.layout()
      }
    }),
    [
      closeFile,
      openPath,
      openDroppedPaths,
      openFile,
      openDocument,
      root,
      reloadAfterGitChange,
      showDiff,
      isGitTree,
      review,
      selectedDiff,
      closeGitDiff
    ]
  )

  return (
    <section
      ref={viewRef}
      className={`files-view relative min-h-0 flex-1 bg-canvas no-drag ${visible ? 'flex' : 'hidden'}`}
      // 从访达 / 资源管理器把文件拖进来就打开。树内拖动不带 `Files`，走各自的行内规则；
      // 外部文件到这里统一接住——不 preventDefault 的话 Electron 会把整个窗口导航到 file://。
      onDragOver={(event) => {
        if (!hasExternalFiles(event)) return
        event.preventDefault()
        event.dataTransfer.dropEffect = 'copy'
        if (!externalDrop) setExternalDrop(true)
      }}
      onDragLeave={(event) => {
        if (event.currentTarget.contains(event.relatedTarget)) return
        setExternalDrop(false)
      }}
      onDrop={(event) => {
        if (!hasExternalFiles(event)) return
        event.preventDefault()
        event.stopPropagation()
        setExternalDrop(false)
        const dropped = Array.from(event.dataTransfer.files || [])
        const paths = droppedFilePaths({
          files: dropped,
          uriList: event.dataTransfer.getData('text/uri-list'),
          resolve: window.micaClient?.filePath
        }).filter(Boolean)
        if (!paths.length) {
          showMessage('拿不到拖进来的文件路径，请改用「打开文件夹」', true, true)
          return
        }
        void openDroppedPaths(paths)
      }}
    >
      <nav
        className={`w-12 shrink-0 flex-col items-center border-r border-line bg-panel py-1 ${
          focusMode || (isMobile && editorOpen) ? 'hidden' : 'flex'
        }`}
        aria-label="活动栏"
      >
        {[
          ['explorer', IconFiles, '资源管理器'],
          ['search', IconSearch, '搜索'],
          ['git', IconGitBranch, '源代码管理'],
          ['git-tree', GitTreeCompareIcon, 'Git 比较'],
          ['git-graph', GitGraphIcon, 'Git 图谱']
        ].map(([id, Icon, label]) => {
          // 「选中」＝面板是它且侧栏确实画着：收起后图标回到未选中态，再点一次才放回来。
          const active = activePanel === id && !collapseSidebar
          return (
            <button
              key={id}
              type="button"
              title={active ? `${label}（再点一次收起）` : label}
              aria-label={badges?.[id] ? `${label}，${changeCount} 处改动` : label}
              aria-pressed={active}
              className="group relative grid size-12 shrink-0 place-items-center"
              onClick={() => switchPanel(id)}
            >
              {/* VS Code 的选中标记：贴左边的一条短竖线，收起时一起消失 */}
              {active && (
                <span
                  aria-hidden="true"
                  className="absolute left-0 top-1/2 h-6 w-0.5 -translate-y-1/2 rounded-r-full bg-accent"
                />
              )}
              {/* VS Code 的活动栏是 48px 的项目里放 32px 的圆角高亮块 + 24px 图标 */}
              <span
                className={`grid size-8 place-items-center rounded-md transition-colors ${
                  active
                    ? 'bg-overlay-strong text-fg-max'
                    : 'text-fg-muted group-hover:bg-overlay group-hover:text-fg-max'
                }`}
              >
                <Icon size={24} className="shrink-0" />
              </span>
              {badges[id] && (
                <span
                  aria-hidden="true"
                  className="absolute right-1 bottom-2 grid h-4 min-w-4 place-items-center rounded-full bg-accent px-1 text-[9px] font-semibold leading-none text-white"
                >
                  {badges[id]}
                </span>
              )}
            </button>
          )
        })}
      </nav>
      <aside
        className={`min-h-0 flex-col bg-panel ${
          sidebarHidden ? 'hidden' : `flex ${editorOpen ? 'shrink-0' : 'min-w-0 flex-1'}`
        }`}
        style={!sidebarHidden && editorOpen && !isMobile ? { width } : undefined}
        aria-label="侧边面板"
      >
        {activePanel === 'search' ? (
          <SearchPanel root={tree.root || root} onOpenFile={openFile} activePath={activePath} />
        ) : isGitTree ? (
          <GitComparePanel
            cwd={gitRepository?.root || gitCwd}
            repository={gitBranchChanges}
            loading={gitLoading}
            error={gitCompareError}
            branch={gitBranch}
            compareBase={gitCompareBase}
            compareHead={gitCompareHead}
            onCompareBaseChange={onGitCompareBaseChange}
            onCompareHeadChange={onGitCompareHeadChange}
            onRefresh={onRefreshGit}
            selectedPath={review.current?.path}
            onSelectFile={(file, pin = false) => {
              review.open(file, pin)
              setDiffOpened(true)
              setGitPreview(true)
              setMobileTreeVisible(false)
            }}
            onOpenAll={(files) => {
              review.open(files)
              setDiffOpened(true)
              setGitPreview(true)
              setMobileTreeVisible(false)
            }}
            reviewed={review.reviewed}
            onToggleReviewed={review.toggleReviewed}
            pins={pins}
            onPinPut={onPinPut}
            onPinRemove={onPinRemove}
            onApplyPin={onApplyPin}
            onOpenFile={openGitCompareFile}
            onRevealFile={revealGitFile}
            onCopyPath={copyGitPath}
            onDiscard={(files) => gitFileAction('discard', files)}
            onDiscardFolder={revertGitFolder}
          />
        ) : activePanel === 'git' ? (
          <GitPanel
            cwd={gitCwd || null}
            repository={gitRepository}
            loading={gitLoading}
            onRefresh={onRefreshGit}
            selectedPath={selectedDiff && `${selectedDiff.section}:${selectedDiff.path}`}
            onSelectFile={(file, section) => {
              selectGitFile(file, section)
              setMobileTreeVisible(false)
            }}
            onOpenFile={openGitFile}
            onStage={(file) => gitFileAction('stage', file)}
            onUnstage={(file) => gitFileAction('unstage', file)}
            onDiscard={(file) => gitFileAction('discard', file)}
          />
        ) : (
          <>
            <header className="flex h-[35px] shrink-0 items-center gap-0.5 pl-4 pr-2">
              <div
                className="min-w-0 flex-1 truncate text-[13px] font-semibold text-fg-strong"
                title={tree.root || ''}
              >
                {tree.root ? fileName(tree.root) : '资源管理器'}
              </div>
              {overrideRoot ? (
                <ArcoAction
                  iconOnly
                  type="button"
                  title={root ? `返回工作区：${root}` : '返回工作区'}
                  aria-label="返回工作区"
                  className="grid size-6 shrink-0 place-items-center "
                  onClick={() => setRootOverride(null)}
                >
                  <IconArrowBackUp size={16} />
                </ArcoAction>
              ) : null}
              <ArcoAction
                iconOnly
                type="button"
                disabled={!tree.root}
                title="新建文件"
                aria-label="新建文件"
                className="grid size-6 shrink-0 place-items-center disabled:opacity-30"
                onClick={() => newEntryInSelection('new-file')}
              >
                <IconFilePlus size={16} />
              </ArcoAction>
              <ArcoAction
                iconOnly
                type="button"
                disabled={!tree.root}
                title="新建文件夹"
                aria-label="新建文件夹"
                className="grid size-6 shrink-0 place-items-center disabled:opacity-30"
                onClick={() => newEntryInSelection('new-directory')}
              >
                <IconFolderPlus size={16} />
              </ArcoAction>
              <ArcoAction
                iconOnly
                type="button"
                disabled={!tree.root}
                title="刷新"
                aria-label="刷新"
                className="grid size-6 shrink-0 place-items-center disabled:opacity-30"
                onClick={refresh}
              >
                <IconRefresh size={16} className={tree.refreshing ? 'animate-spin' : undefined} />
              </ArcoAction>
              <ArcoAction
                iconOnly
                type="button"
                disabled={!tree.root}
                title="折叠所有文件夹"
                aria-label="折叠所有文件夹"
                className="grid size-6 shrink-0 place-items-center disabled:opacity-30"
                onClick={collapseAll}
              >
                <IconSquareMinus size={16} />
              </ArcoAction>
              {visible && !sidebarHidden && (
                <ExplorerMenu
                  tree={tree}
                  onAction={runExplorerAction}
                  undoLabel={undoLabel}
                  redoLabel={redoLabel}
                />
              )}
            </header>
            <div className="relative min-h-0 flex-1">
              <FileExplorerTree
                tree={tree}
                dirtyPaths={dirtyPaths}
                selectedPath={selectedTreePath}
                activePath={activePath}
                edit={entryEdit}
                dragPath={dragPath}
                dropPath={dropPath}
                siblingDrop={siblingDrop}
                orderMap={orderMap}
                gitRoot={gitRoot}
                gitDecorations={gitDecorations}
                onSelect={setSelectedTreePath}
                onEditChange={changeEntryName}
                onEditSubmit={submitEntryEdit}
                onEditCancel={cancelEntryEdit}
                onAction={runFileAction}
                onToggle={toggleDirectory}
                onOpen={openFile}
                onContextMenu={openContextMenu}
                onBlankContextMenu={openBlankContextMenu}
                onDragStart={startFileDrag}
                onDragEnd={finishFileDrag}
                onDrop={handleFileDrop}
                onSiblingHover={handleSiblingHover}
                onSiblingDrop={handleSiblingDrop}
                onUndo={() => void runFileHistoryStep('undo')}
                onRedo={() => void runFileHistoryStep('redo')}
              />
              {tree.status && !entryEdit && (
                <div
                  role="status"
                  className={`absolute bg-panel px-4 text-center text-[11px] text-fg-dim ${
                    tree.children.length
                      ? 'pointer-events-none inset-x-0 bottom-0 py-2'
                      : 'pointer-events-none inset-0 grid place-items-center'
                  }`}
                >
                  {tree.status}
                </div>
              )}
            </div>
          </>
        )}
      </aside>
      {contextMenu && (
        <FileContextMenu
          menu={contextMenu}
          onAction={runFileAction}
          onClose={() => setContextMenu(null)}
          canOpenWindow={typeof window.micaClient?.openEditorWindow === 'function'}
          /* 回退只需要「这个目录属于哪个仓库」：仓库根优先，拿不到就用页面目录，
             `git:discard-dir` 自己会往上找到仓库（与比较面板的 `cwd` 同一口径）。 */
          gitRoot={gitRepository?.root || gitCwd || null}
        />
      )}
      <div
        {...separatorProps}
        className={`pane-resizer z-10 w-1.25 shrink-0 ${
          editorOpen && !isMobile && !sidebarHidden ? '' : 'hidden'
        }`}
        role="separator"
        aria-label="调整文件目录宽度"
        aria-orientation="vertical"
        aria-valuemin="180"
        aria-valuenow={width}
        tabIndex={0}
      />
      {onCornerResizeStart && !sidebarHidden && (
        <div
          className="pane-corner-resizer absolute z-30"
          style={{ left: width + 2.5, top: '100%' }}
          title="同时调整文件目录宽度和终端高度"
          aria-hidden="true"
          data-resizing={separatorProps['data-resizing']}
          onPointerDown={(event) => {
            separatorProps.onPointerDown(event)
            onCornerResizeStart(event)
          }}
          onPointerMove={separatorProps.onPointerMove}
          onPointerUp={separatorProps.onPointerUp}
          onPointerCancel={separatorProps.onPointerCancel}
        />
      )}
      <section
        id="file-editor-panel"
        role="tabpanel"
        className={`min-w-0 min-h-0 flex-1 flex-col ${isGraph ? 'hidden' : editorOpen ? 'flex' : 'hidden'}`}
        aria-label={activeTab ? `${activeTab.name} 编辑器` : '文件编辑器'}
      >
        {/* 首次打开后保留差异编辑器，切回普通文件或面板时只隐藏。 */}
        {diffOpened && (
          <div className={`min-h-0 flex-1 flex-col ${showDiff ? 'flex' : 'hidden'}`}>
            {isGitTree && (
              <GitReviewTabs
                tabs={review.tabs}
                activePath={review.current?.path}
                reviewed={review.reviewed}
                onActivate={review.activate}
                onPin={(path) =>
                  review.open(
                    review.tabs.find((tab) => tab.path === path),
                    true
                  )
                }
                onClose={review.close}
                mobile={isMobile}
                onBack={() => setMobileTreeVisible(true)}
              />
            )}
            {!isGitTree && isMobile && (
              <ArcoAction
                type="button"
                className="h-8 shrink-0 "
                onClick={() => setMobileTreeVisible(true)}
              >
                返回更改列表
              </ArcoAction>
            )}
            <Suspense
              fallback={
                <div className="grid flex-1 place-items-center text-[12px] text-fg-muted">
                  正在加载差异编辑器…
                </div>
              }
            >
              <GitDiffEditor
                cwd={gitCwd || null}
                file={showDiff ? selectedDiff : null}
                comparisonLabel={
                  isGitTree
                    ? compareTitle(gitBranchChanges, { branch: gitBranch })
                    : selectedDiff?.section === 'staged'
                      ? '暂存的更改'
                      : '工作区更改'
                }
                onClose={
                  isGitTree ? () => selectedDiff && review.close(selectedDiff.path) : closeGitDiff
                }
                onOpenFile={() => selectedDiff && openGitFile(selectedDiff)}
                previousFile={navigation.previous}
                nextFile={navigation.next}
                filePosition={navigation.position}
                onPreviousFile={() => navigateFile(navigation.previous)}
                onNextFile={() => navigateFile(navigation.next)}
                reviewed={
                  isGitTree && !!selectedDiff && isFileReviewed(selectedDiff, review.reviewed)
                }
                onToggleReviewed={
                  isGitTree && selectedDiff
                    ? () =>
                        review.toggleReviewed(
                          [selectedDiff],
                          !isFileReviewed(selectedDiff, review.reviewed)
                        )
                    : undefined
                }
              />
            </Suspense>
          </div>
        )}
        {isGitTree && gitPreview && !selectedDiff && (
          <GitCompareWelcome
            repository={gitBranchChanges}
            branch={gitBranch}
            reviewed={review.reviewed}
            loading={gitLoading}
            onOpen={(file) => {
              review.open(file)
              setDiffOpened(true)
              setMobileTreeVisible(false)
            }}
          />
        )}
        {/* Keep the regular editor host mounted while a comparison is visible. */}
        <div
          className={`min-h-0 flex-1 flex-col ${showDiff || (isGitTree && gitPreview) ? 'hidden' : 'flex'}`}
        >
          <div
            ref={tabListRef}
            // 标签条底色比编辑器还暗（VS Code 的 editorGroupHeader.tabsBackground），
            // 活动标签用 canvas 才显得「亮出来」；Darcula 没有顶部高亮线，不加。
            className={`h-8 shrink-0 overflow-x-auto overflow-y-hidden bg-tabstrip ${focusMode || tabs.length ? 'flex' : 'hidden'}`}
            role="tablist"
            aria-label="打开的文件"
          >
            {isMobile && (
              <ArcoAction
                iconOnly
                type="button"
                title="返回文件列表"
                aria-label="返回文件列表"
                className={`sticky left-0 z-10 grid h-8 w-9 shrink-0 place-items-center ${TAB_UNDERLINE}`}
                onClick={() => setMobileTreeVisible(true)}
              >
                <IconArrowLeft size={15} />
              </ArcoAction>
            )}
            {/* 只开编辑器时侧栏是收起的，这里是把它放回来的唯一入口（否则用户只能退回
                对话再从别处进文件视图）。 */}
            {focusMode && !isMobile && (
              <ArcoAction
                iconOnly
                type="button"
                title="显示文件目录与 Git"
                aria-label="显示文件目录与 Git"
                className={`grid h-8 w-9 shrink-0 place-items-center ${TAB_UNDERLINE}`}
                onClick={() => {
                  // 侧栏刚被收起过也要一起放回来，否则这个按钮按下去什么都不动。
                  setFocusMode(false)
                  setPanelCollapsed(false)
                }}
              >
                <IconArrowLeft size={15} />
              </ArcoAction>
            )}
            {tabs.map((tab) => (
              <div
                key={tab.path}
                data-path={tab.path}
                title={tab.dirty ? `${tab.path} (unsaved)` : tab.path}
                className={`group relative flex h-8 min-w-32 max-w-64 flex-[0_1_184px] items-center gap-2 border-r border-line px-2.5 text-[13px] ${
                  tab.path === activePath
                    ? 'bg-canvas text-fg-max'
                    : `text-fg-muted hover:bg-overlay-subtle hover:text-fg-strong ${TAB_UNDERLINE}`
                }`}
                onAuxClick={(event) => event.button === 1 && closeFile(tab.path)}
              >
                <button
                  type="button"
                  role="tab"
                  tabIndex={tab.path === activePath ? 0 : -1}
                  aria-selected={tab.path === activePath}
                  aria-controls="file-editor-panel"
                  aria-label={`${tab.name}${tabNameCounts.get(tab.name) > 1 ? `，${parentName(tab.path)} 文件夹` : ''}${tab.dirty ? '，未保存' : ''}${tab.loading ? '，正在打开' : ''}${tab.saving ? '，正在保存' : ''}`}
                  className="flex min-w-0 flex-1 items-center gap-2 self-stretch overflow-hidden rounded-sm text-left focus-visible:outline-accent"
                  onClick={() => activateFile(tab.path)}
                  onKeyDown={(event) => handleTabKeyDown(event, tab.path)}
                >
                  <FileIcon name={tab.name} className="size-4" />
                  <span className="flex min-w-0 flex-1 items-baseline gap-1.5 overflow-hidden">
                    <span className="min-w-0 truncate">{tab.name}</span>
                    {tab.dirty && (
                      <span aria-hidden="true" className="size-1.5 shrink-0 self-center rounded-full bg-accent" />
                    )}
                    {tabNameCounts.get(tab.name) > 1 && (
                      <span className="shrink truncate text-[9px] text-fg-dim">
                        {parentName(tab.path)}
                      </span>
                    )}
                  </span>
                </button>
                <span className="relative grid size-5 shrink-0 place-items-center">
                  {(tab.loading || tab.saving) && (
                    <span
                      className="size-2.5 animate-spin rounded-full border border-fg-ghost border-t-fg-strong"
                      aria-hidden="true"
                    />
                  )}
                  {!tab.loading && !tab.saving && (
                    <ArcoAction
                      iconOnly
                      type="button"
                      tabIndex={tab.path === activePath ? 0 : -1}
                      title={`Close ${tab.name}${tab.dirty ? ' (unsaved)' : ''}`}
                      aria-label={`关闭 ${tab.name}`}
                      className={`${
                        tab.path !== activePath
                          ? isMobile
                            ? 'opacity-70'
                            : 'pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-70'
                          : ''
                      } absolute inset-0 grid place-items-center `}
                      onClick={(event) => {
                        event.stopPropagation()
                        closeFile(tab.path)
                      }}
                    >
                      <IconX size={12} />
                    </ArcoAction>
                  )}
                </span>
              </div>
            ))}
            {/* 铺满剩余宽度的填充块，只为把底部那条线延伸到标签右侧的空白区 */}
            <div aria-hidden="true" className={`min-w-px flex-1 ${TAB_UNDERLINE}`} />
          </div>
          {activeTab && (
            <div className="flex h-[22px] shrink-0 items-center gap-1 overflow-hidden border-b border-line px-3 text-[11px] text-fg-muted">
              {breadcrumbs.map((part, index) => (
                <span key={`${part}-${index}`} className="contents">
                  {index > 0 && <span className="shrink-0 text-xs text-fg-faint">›</span>}
                  {/* 与 VS Code 一样，文件名前面带一个文件图标；中间的目录只有文字 */}
                  {index === breadcrumbs.length - 1 && (
                    <FileIcon name={activeTab.name} className="mr-0.5 size-3.5 shrink-0" />
                  )}
                  <span
                    className={`truncate ${index === breadcrumbs.length - 1 ? 'text-fg-soft' : ''}`}
                  >
                    {part}
                  </span>
                </span>
              ))}
              <span className="ml-auto flex shrink-0 items-center gap-2">
                {activeTab.previewKind === 'svg' ? (
                  <ArcoAction
                    type="button"
                    title={activeTab.previewMode ? '查看 SVG 源码' : '预览 SVG'}
                    className="flex h-5 shrink-0 items-center rounded px-1 text-[11px] text-fg-muted hover:bg-overlay hover:text-fg-strong"
                    onClick={() => void toggleSvgPreview(activeTab.path)}
                  >
                    {activeTab.previewMode ? '查看源码' : '预览'}
                  </ArcoAction>
                ) : null}
                <span>
                  {activeTab.saving
                    ? '正在保存…'
                    : activeTab.dirty
                      ? '未保存'
                      : activeTab.previewKind === 'image'
                        ? '图片预览'
                        : activeTab.previewKind === 'svg' && activeTab.previewMode
                          ? 'SVG 预览'
                          : activeTab.readOnly
                            ? '只读'
                            : ''}
                </span>
              </span>
            </div>
          )}
          <div className="relative min-h-0 flex-1">
            <div ref={editorHostRef} className={`size-full${activePreview ? ' hidden' : ''}`} />
            {activePreview && (
              <div className="absolute inset-0 overflow-auto bg-canvas">
                <ImageFilePreview
                  path={activeTab.path}
                  alt={activeTab.name}
                  version={activeTab.previewVersion || ''}
                />
              </div>
            )}
            {!tabs.length && !(message && !message.transient) && <EmptyEditorWatermark />}
            {message && !message.transient && (
              <div
                role="status"
                className="absolute inset-0 grid place-items-center bg-canvas p-6 text-center text-xs text-fg-dim"
              >
                {message.text}
              </div>
            )}
          </div>
        </div>
      </section>
      {isGraph && (
        <section
          className="flex min-h-0 min-w-0 flex-1 flex-col border-l border-line"
          aria-label="Git 图谱"
        >
          <Suspense
            fallback={
              <div className="grid flex-1 place-items-center text-[12px] text-fg-muted">
                正在加载 Git 图谱…
              </div>
            }
          >
            <GitGraphView
              cwd={gitCwd || null}
              mobile={isMobile}
              onClose={() => switchPanel('explorer')}
            />
          </Suspense>
        </section>
      )}
      {externalDrop && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-30 grid place-items-center bg-canvas/70 ring-2 ring-inset ring-accent/60"
        >
          <div className="rounded-md border border-accent/40 bg-panel px-4 py-2 text-[12px] text-fg-soft shadow-xl">
            松开即可在编辑器中打开
          </div>
        </div>
      )}
      {message?.transient && (
        <div
          role="status"
          className={`absolute bottom-3.5 right-4 z-20 max-w-[calc(100%-32px)] rounded-sm border bg-panel/96 px-2.5 py-1.5 text-xs shadow-xl ${message.error ? 'border-danger/40 text-danger-soft' : 'border-line text-fg-soft'}`}
        >
          {message.text}
        </div>
      )}
    </section>
  )
})
