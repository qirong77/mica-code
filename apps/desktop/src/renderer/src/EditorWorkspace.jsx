import { forwardRef, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { IconGitBranch } from '@tabler/icons-react'
import { StatusBarAction } from './StatusBarAction'
import { FilesView } from './FilesView'
import { BranchPicker } from './BranchPicker'
import { CwdPicker } from './CwdPicker'
import { EditorTerminal } from './EditorTerminal'
import { normalizeCwd, withRecentCwd } from './cwd-recents'
import { setUiState, uiStateKeys } from './ui-state'
import { useIsMobile, useLatest } from './hooks'
import { useGitWorkspace } from './useGitWorkspace'
import { useGitComparePins } from './useGitComparePins'

/** A page owns its browsing directory. Changing it never writes a chat/session directory. */
export const EditorWorkspace = forwardRef(function EditorWorkspace(
  {
    root = null,
    contextKey = null,
    visible = true,
    askText,
    recentCwds = [],
    // 「提交对提交」：给了 `head` 就只读提交，Git 面板变成 base...head 的对比。
    // 插件点一条 `项目 · 分支` 时由宿主传进来（`App.jsx` 的 `reviewTarget`）。
    compare = null,
    onCompareBaseChange,
    onCompareHeadChange,
    onCornerResizeStart,
    // 编辑器窗口（`EditorWindow`）用这两个：底栏右下角显示**当前文件路径**而不是
    // 可点的目录，外面要知道这一刻文件是什么。
    showFilePath = false,
    onActivePathChange,
    onGitChanged
  },
  ref
) {
  const [selection, setSelection] = useState(null)
  // 评审一条 PR 时页面目录由这次评审决定（`root` 就是那个仓库），用户在这个会话里之前
  // 选过的目录不能把它顶掉，否则评审会落在别的仓库上。
  const cwd = !compare?.head && selection?.contextKey === contextKey ? selection.path : root
  const current = useLatest({ contextKey, cwd, visible })
  const filesRef = useRef(null)
  const terminalRef = useRef(null)
  const branchAnchorRef = useRef(null)
  const cwdAnchorRef = useRef(null)
  const selectionRequest = useRef(0)
  const [picker, setPicker] = useState(null)
  const [pathError, setPathError] = useState('')
  const [pathBusy, setPathBusy] = useState(false)
  const [activePath, setActivePath] = useState(null)
  const mobile = useIsMobile()
  const {
    git,
    compareBase,
    compareHead,
    refresh,
    setCompareBase,
    setCompareHead,
    applyComparison
  } = useGitWorkspace(cwd, {
    enabled: visible,
    compare
  })
  // 收藏的 Git 比较：清单在宿主那一份文件里，页面只管读、写与「有人改了」的重读。
  const { pins, put: putPin, remove: removePin } = useGitComparePins()

  const setFilesRef = useCallback(
    (node) => {
      filesRef.current = node
      if (typeof ref === 'function') ref(node)
      else if (ref) ref.current = node
    },
    [ref]
  )

  const selectDirectory = useCallback(
    (path) => {
      const next = normalizeCwd(path)
      if (!next) return
      // 评审模式下页面目录由那次评审决定，所以「选同一个目录」也是一次有意义的操作：
      // 点了收藏里属于当前仓库的那一份，要先回到这一页自己选的目录，那份比较才留得住。
      if (next === current.current.cwd && !compare?.head) return
      // 评审中的页面目录由那次评审决定：换目录等于离开这份对比，否则选完什么都不会变。
      if (compare?.head) onCompareHeadChange?.(null)
      setSelection({ contextKey: current.current.contextKey, path: next })
      // 与对话里的目录切换共用同一份「最近路径」：编辑器里刚打开的目录也排到最前面
      setUiState('recentCwds', withRecentCwd(uiStateKeys().recentCwds, next))
    },
    [compare?.head, current, onCompareHeadChange]
  )

  /**
   * 点一份收藏：把这份比较（仓库 + 两侧 ref）装进这一页。属于别的仓库就先把页面换过去——
   * 收藏的意义就是「一键切回那份 PR」，不该逼人先自己把目录选对。
   */
  const applyPin = useCallback(
    (pin) => {
      if (!pin?.repository) return
      applyComparison(pin.repository, { head: pin.head, base: pin.base })
      selectDirectory(pin.repository)
    },
    [applyComparison, selectDirectory]
  )

  useEffect(() => {
    selectionRequest.current += 1
    setPicker(null)
    setPathError('')
    setPathBusy(false)
  }, [contextKey, cwd, visible])

  const recent = useMemo(() => {
    const paths = new Map()
    for (const path of [cwd, root]) {
      if (path) paths.set(path, { path })
    }
    for (const entry of recentCwds) {
      if (!paths.has(entry.path)) paths.set(entry.path, entry)
    }
    return [...paths.values()]
  }, [cwd, root, recentCwds])

  const closePicker = useCallback(() => {
    selectionRequest.current += 1
    setPicker(null)
    setPathBusy(false)
    setPathError('')
  }, [])

  const applyDirectory = useCallback(
    async (path) => {
      const next = normalizeCwd(path)
      if (!next) return
      const request = ++selectionRequest.current
      const source = current.current
      const isCurrent = () =>
        request === selectionRequest.current &&
        current.current.visible &&
        current.current.contextKey === source.contextKey &&
        current.current.cwd === source.cwd
      setPathBusy(true)
      setPathError('')
      try {
        const info = await window.mica.files.stat(next)
        if (!isCurrent()) return
        if (!info?.ok || info.kind !== 'directory') {
          throw new Error(info?.error || '请选择一个存在的文件夹')
        }
        selectDirectory(info.path || next)
        closePicker()
      } catch (error) {
        if (isCurrent()) setPathError(error?.message || String(error))
      } finally {
        if (request === selectionRequest.current) setPathBusy(false)
      }
    },
    [closePicker, current, selectDirectory]
  )

  const afterGitChange = useCallback(async () => {
    const target = current.current.cwd
    await filesRef.current?.reloadAfterGitChange(target)
    await refresh({ cwd: target, quiet: true })
    await onGitChanged?.()
  }, [current, onGitChanged, refresh])

  // 右键「在终端中打开」：面板归 EditorTerminal 自己管，这里只把目录递过去。
  const openTerminalAt = useCallback((path) => {
    terminalRef.current?.openAt(path || null)
  }, [])

  const branch = git.status?.branch
  const branchLabel = branch || (git.status?.root ? 'detached' : null)
  const reportActivePath = useCallback(
    (path) => {
      // 主窗口不关心活动文件（底栏显示的是页面目录），别为了这条回调让它多渲染一次。
      if (!showFilePath && !onActivePathChange) return
      setActivePath(path || null)
      onActivePathChange?.(path || null)
    },
    [onActivePathChange, showFilePath]
  )
  // 换项目目录：先给「最近路径」快选（一键切回刚用过的项目），要选具体路径时
  // 在面板里点「选择文件夹…」才开系统原生面板（见 CwdPicker）。
  const openPathPicker = () => {
    setPathError('')
    setPicker('cwd')
  }

  return (
    <div className={`min-h-0 flex-1 flex-col overflow-hidden ${visible ? 'flex' : 'hidden'}`}>
      <FilesView
        ref={setFilesRef}
        root={cwd || null}
        visible={visible}
        askText={askText}
        onRootChange={selectDirectory}
        onCornerResizeStart={onCornerResizeStart}
        gitCwd={git.cwd || cwd}
        gitRepository={git.repository}
        gitBranchChanges={git.branch}
        gitLoading={git.loading}
        gitBranch={branch || null}
        gitCompareBase={compareBase}
        gitCompareError={git.compareError}
        gitCompareHead={compareHead}
        onGitCompareBaseChange={compare?.head ? onCompareBaseChange : setCompareBase}
        onGitCompareHeadChange={compare?.head ? onCompareHeadChange : setCompareHead}
        pins={pins}
        onPinPut={putPin}
        onPinRemove={removePin}
        onApplyPin={applyPin}
        onRefreshGit={() => refresh({ quiet: true, refresh: true })}
        onOpenTerminal={openTerminalAt}
        onActivePathChange={reportActivePath}
      />
      {/* 编辑器终端：Ctrl+` 呼出，右键文件树也能直接落到某个目录。手机上没它的位置。 */}
      <EditorTerminal ref={terminalRef} cwd={cwd} hidden={!visible || mobile} />
      <footer className="safe-bottom no-drag flex h-7 shrink-0 items-center justify-between gap-4 border-t border-line-soft bg-shade px-3 text-xs text-fg-soft">
        {branchLabel && (
          <StatusBarAction
            ref={branchAnchorRef}
            type="button"
            className={`-ml-1.5 flex items-center gap-1.5 mica-arco-row text-left ${
              cwd ? 'max-w-[45%] shrink-0' : 'min-w-0'
            }`}
            style={{ height: '100%', paddingInline: 6, fontSize: 12 }}
            title="切换分支…"
            aria-label="切换编辑器分支"
            aria-haspopup="dialog"
            aria-expanded={picker === 'branch'}
            onClick={() => setPicker('branch')}
          >
            <IconGitBranch size={13} className="shrink-0" />
            <span className="truncate">{branchLabel}</span>
          </StatusBarAction>
        )}
        {showFilePath ? (
          // 编辑器窗口：右下角就是「这个窗口在看哪个文件」，不再是切换目录的入口
          // （这一页的目录由窗口自己的目标决定，换掉目录等于换一个窗口该干的事）。
          <span
            className="ml-auto min-w-0 truncate text-right"
            style={{ paddingInline: 6, fontSize: 12 }}
            title={activePath || cwd || ''}
          >
            {activePath || cwd || '未打开文件'}
          </span>
        ) : (
          <StatusBarAction
            ref={cwdAnchorRef}
            type="button"
            className="ml-auto min-w-0 truncate text-right"
            style={{ height: 24, paddingInline: 6, fontSize: 12 }}
            title={cwd ? `${cwd}\n切换目录…` : '选择编辑器目录…'}
            aria-label="切换编辑器目录"
            aria-haspopup="dialog"
            aria-expanded={picker === 'cwd'}
            onClick={openPathPicker}
          >
            {cwd || '选择目录…'}
          </StatusBarAction>
        )}
      </footer>
      {visible && picker === 'branch' && cwd && (
        <BranchPicker
          cwd={cwd}
          askText={askText}
          anchorRef={mobile ? null : branchAnchorRef}
          canOperate={() =>
            filesRef.current?.hasDirty() ? '有未保存的文件，先保存或关闭后再切换分支。' : ''
          }
          onChanged={afterGitChange}
          onClose={closePicker}
        />
      )}
      {visible && !showFilePath && picker === 'cwd' && (
        <CwdPicker
          cwd={cwd || ''}
          recent={recent}
          anchorRef={mobile ? null : cwdAnchorRef}
          ariaLabel="切换编辑器目录"
          error={pathError}
          busy={pathBusy}
          onApply={applyDirectory}
          onClose={closePicker}
        />
      )}
    </div>
  )
})
