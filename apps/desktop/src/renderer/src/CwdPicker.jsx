import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { ArcoAction, Input } from '@mica-config-ui/web'
import {
  IconArrowUp,
  IconCornerDownLeft,
  IconFolder,
  IconFolderOpen,
  IconFolders,
  IconPencil,
  IconPlus
} from '@tabler/icons-react'
import { normalizeCwd, rankCwdMatches, splitCwd } from './cwd-recents'
import {
  findActiveWorkspace,
  rankWorkspaceMatches,
  workspaceMeta,
  workspacePathsSummary
} from './workspace-model'
import { QuickPickDialog } from './QuickPickDialog'
import { WorkspaceEditor } from './WorkspaceEditor'

/**
 * 项目 / 工作区选择器。
 *
 * 两类入口共用一张列表：
 * - **工作区**：一组目录 + 一段默认 prompt（`$MICA_HOME/workspaces.json`）。选它等于把会话
 *   切到它的主目录，并按需要把默认 prompt 插进输入框；行尾两颗按钮分别是「插入默认 prompt」
 *   与「编辑工作区」。
 * - **最近目录**：单个项目，行为与以前一样（会话 cwd 换成这个目录）。
 *
 * 两类条目在同一个键盘序列里：↑/↓ 跨分组移动，回车应用当前高亮那条。
 */
export function CwdPicker({
  cwd,
  invalid,
  recent = [],
  workspaces = [],
  onClose,
  onApply,
  onApplyWorkspace = null,
  onInsertPrompt = null,
  onSaveWorkspace = null,
  anchorRef = null,
  anchorAlign = 'end',
  error = '',
  busy = false,
  ariaLabel = '切换项目目录',
  autoFocus = true
}) {
  const [value, setValue] = useState(cwd || '')
  const [query, setQuery] = useState('')
  const [highlight, setHighlight] = useState(0)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [editing, setEditing] = useState(null)
  // 一次切换只等宿主落盘（云端的 cwd 是元数据 PATCH，不搬正文）。
  // 放在选择器内部，避免为「校验中」让整个 App 重渲染一遍。
  const [pending, setPending] = useState(false)
  const disabled = busy || pending
  const inputRef = useRef(null)
  const selectedRef = useRef(null)
  const listId = useId()
  useEffect(() => {
    const onKey = (event) => {
      if (
        !pickerOpen &&
        !editing &&
        event.key === 'Escape' &&
        !event.isComposing &&
        event.keyCode !== 229
      )
        onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [editing, onClose, pickerOpen])
  useEffect(() => {
    if (autoFocus && !pickerOpen && !editing) inputRef.current?.focus()
  }, [autoFocus, editing, pickerOpen])
  // 没有任何会话记录时至少把当前目录列出来，面板不至于空着
  const entries = useMemo(() => {
    if (recent.length > 0) return recent
    const current = normalizeCwd(cwd)
    return current ? [{ path: current, usedAtMs: 0, sessionCount: 0 }] : []
  }, [recent, cwd])
  const workspaceMatches = useMemo(
    () => rankWorkspaceMatches(workspaces, query),
    [workspaces, query]
  )
  const matches = useMemo(() => rankCwdMatches(entries, query), [entries, query])
  // 一段键盘序列：工作区在前、最近目录在后，和画出来的顺序一致
  const items = useMemo(
    () => [
      ...workspaceMatches.map((workspace) => ({ kind: 'workspace', workspace })),
      ...matches.map((entry) => ({ kind: 'dir', entry }))
    ],
    [matches, workspaceMatches]
  )
  useEffect(() => setHighlight(0), [query])
  const activeIndex = Math.min(highlight, Math.max(0, items.length - 1))
  const activeItem = items[activeIndex] || null
  const activeKey =
    activeItem?.kind === 'workspace'
      ? `workspace:${activeItem.workspace.id}`
      : activeItem
        ? `dir:${activeItem.entry.path}`
        : ''
  useEffect(() => {
    selectedRef.current?.scrollIntoView({ block: 'nearest', container: 'nearest' })
  }, [activeIndex, activeKey])
  const currentDir = normalizeCwd(cwd)
  const currentWorkspace = findActiveWorkspace(workspaces, cwd)
  const apply = async (path) => {
    if (disabled) return
    setPending(true)
    try {
      const ok = await onApply(path)
      // 成功才关；失败时把面板留在原地，错误就在下面。
      if (ok !== false) onClose()
    } finally {
      setPending(false)
    }
  }
  const applyWorkspace = async (workspace) => {
    if (disabled || !onApplyWorkspace) return
    // 目录切换成功才关面板；失败时留在原地看错误（与手输路径同一条规则）
    setPending(true)
    try {
      const ok = await onApplyWorkspace(workspace)
      if (ok !== false) onClose()
    } finally {
      setPending(false)
    }
  }
  const submit = () => {
    const next = value.trim()
    if (next) apply(next)
  }
  const moveHighlight = (step) => {
    if (items.length === 0) return
    setHighlight((index) => Math.min(Math.max(index + step, 0), items.length - 1))
  }
  const chooseFolder = () => {
    if (disabled) return
    // 浏览器里没有原生目录选择器，改用应用内浏览（浏览的是服务端目录）
    if (window.mica?.isWeb) {
      setPickerOpen(true)
      return
    }
    void window.mica.workspace
      .selectDirectory({ title: '选择工作目录', defaultPath: cwd })
      .then((result) => {
        if (result && !result.canceled && result.path) apply(result.path)
      })
  }
  const activateActive = () => {
    if (!activeItem) return
    if (activeItem.kind === 'workspace') applyWorkspace(activeItem.workspace)
    else apply(activeItem.entry.path)
  }
  const workspaceIndex = (workspace) =>
    workspaceMatches.findIndex((item) => item.id === workspace.id)

  return (
    <>
      {/* 编辑弹窗浮在整页之上时把选择器收起来（状态留着，关掉弹窗后原样回来）：
          两层同时在场时选择器带着 11000 的层级会盖住弹窗，谁也点不到谁。 */}
      {editing ? null : (
        <QuickPickDialog
          title="项目与工作区"
          icon={<IconFolders size={15} />}
          anchorRef={anchorRef}
          align={anchorAlign}
          aria-label={ariaLabel}
          aria-busy={disabled}
          inert={pickerOpen}
          onBackdrop={onClose}
          zIndex={11000}
          headerExtra={
            <Input
              ref={(instance) => {
                inputRef.current = instance?.dom ?? null
              }}
              value={query}
              spellCheck={false}
              role="combobox"
              aria-expanded="true"
              aria-controls={listId}
              aria-activedescendant={activeKey ? `${listId}-${activeIndex}` : undefined}
              aria-label="搜索项目或工作区"
              placeholder="搜索项目、工作区或路径"
              height={28}
              style={{ fontSize: 13 }}
              onChange={setQuery}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return
                if (event.key === 'ArrowDown') {
                  event.preventDefault()
                  moveHighlight(1)
                } else if (event.key === 'ArrowUp') {
                  event.preventDefault()
                  moveHighlight(-1)
                } else if (event.key === 'Enter' && activeItem) {
                  event.preventDefault()
                  activateActive()
                }
              }}
            />
          }
        >
          {invalid && (
            <div className="quick-pick-notice">
              当前目录不存在或已被移动，请选择正确的项目目录。
            </div>
          )}
          {error && (
            <div role="alert" className="quick-pick-notice text-danger">
              {error}
            </div>
          )}
          <div className="quick-pick-list" role="listbox" aria-label="项目与工作区" id={listId}>
            <div className="quick-pick-section">
              <span className="quick-pick-section-title">工作区</span>
              {onSaveWorkspace && (
                <button
                  type="button"
                  className="quick-pick-section-action"
                  disabled={disabled}
                  onClick={() => setEditing({ workspace: null })}
                >
                  <IconPlus size={12} />
                  新建
                </button>
              )}
            </div>
            {workspaceMatches.length === 0 ? (
              <p className="quick-pick-empty is-inline">
                {query ? '没有匹配的工作区' : '把常一起改的几个目录存成一个工作区'}
              </p>
            ) : (
              workspaceMatches.map((workspace) => {
                const index = workspaceIndex(workspace)
                const active = index === activeIndex
                const isCurrent = currentWorkspace?.id === workspace.id
                const hasPrompt = Boolean(workspace.prompt?.trim())
                return (
                  <div
                    key={workspace.id}
                    id={`${listId}-${index}`}
                    role="option"
                    aria-selected={active}
                    tabIndex={-1}
                    ref={active ? selectedRef : null}
                    title={workspace.paths.join('\n')}
                    className={`quick-pick-option mica-picker-row is-workspace${active ? ' is-highlighted' : ''}`}
                    onMouseDown={(event) => event.preventDefault()}
                    onMouseMove={() => setHighlight(index)}
                    onClick={() => applyWorkspace(workspace)}
                  >
                    <IconFolders size={15} />
                    <span className="quick-pick-row-main">
                      <span className="mica-picker-label">{workspace.name}</span>
                      {workspaceMeta(workspace) ? (
                        <span className="mica-picker-meta quick-pick-workspace-meta">
                          {workspaceMeta(workspace)}
                        </span>
                      ) : null}
                    </span>
                    <span className="quick-pick-workspace-actions">
                      {isCurrent ? <span className="quick-pick-current">当前</span> : null}
                      {hasPrompt && onInsertPrompt ? (
                        <button
                          type="button"
                          className="quick-pick-row-action"
                          title="把默认 prompt 插入输入框（不发送）"
                          aria-label="插入默认 prompt"
                          disabled={disabled}
                          onClick={(event) => {
                            event.stopPropagation()
                            onInsertPrompt(workspace)
                          }}
                        >
                          <IconCornerDownLeft size={13} />
                        </button>
                      ) : null}
                      {onSaveWorkspace ? (
                        <button
                          type="button"
                          className="quick-pick-row-action"
                          title="编辑工作区"
                          aria-label="编辑工作区"
                          disabled={disabled}
                          onClick={(event) => {
                            event.stopPropagation()
                            setEditing({ workspace })
                          }}
                        >
                          <IconPencil size={13} />
                        </button>
                      ) : null}
                    </span>
                    {/* 目录摘要在第二行：工作区之间最要紧的区别就是「包含哪些目录」，
                        跟名字挤在同一行时只会被截成半截。 */}
                    <span className="quick-pick-row-detail" title={workspace.paths.join('\n')}>
                      {workspacePathsSummary(workspace)}
                    </span>
                  </div>
                )
              })
            )}
            <div className="quick-pick-separator" />
            <div className="quick-pick-section">
              <span className="quick-pick-section-title">最近目录</span>
            </div>
            <button
              type="button"
              className="quick-pick-option mica-picker-row"
              disabled={disabled}
              onClick={chooseFolder}
            >
              <IconFolderOpen size={15} />
              <span className="mica-picker-label">选择文件夹…</span>
            </button>
            {matches.map((entry, index) => {
              const itemIndex = workspaceMatches.length + index
              const { head, tail } = splitCwd(entry.path)
              const name = tail || head || '/'
              const active = itemIndex === activeIndex
              const isCurrent = normalizeCwd(entry.path) === currentDir
              return (
                <button
                  key={entry.path}
                  id={`${listId}-${itemIndex}`}
                  role="option"
                  aria-selected={active}
                  tabIndex={-1}
                  ref={active ? selectedRef : null}
                  type="button"
                  title={entry.path}
                  disabled={disabled}
                  className={`quick-pick-option mica-picker-row${active ? ' is-highlighted' : ''}`}
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseMove={() => setHighlight(itemIndex)}
                  onClick={() => apply(entry.path)}
                >
                  <IconFolder size={15} />
                  <span className="quick-pick-row-main">
                    <span className="mica-picker-label">{name}</span>
                    {tail && head && (
                      <span className="quick-pick-summary mica-picker-meta">{head}</span>
                    )}
                  </span>
                  <span className="mica-picker-meta">
                    {isCurrent ? '当前' : entry.sessionCount ? `${entry.sessionCount} 个会话` : ''}
                  </span>
                </button>
              )
            })}
            {items.length === 0 && <p className="quick-pick-empty">没有匹配的目录</p>}
          </div>
          <footer className="quick-pick-foot">
            <Input
              value={value}
              spellCheck={false}
              aria-label="工作目录完整路径"
              placeholder="输入完整路径，如 /Users/name/project"
              className="min-w-0 flex-1"
              height={24}
              style={{ fontSize: 12 }}
              onChange={setValue}
              onKeyDown={(event) => {
                if (
                  event.key === 'Enter' &&
                  !event.nativeEvent.isComposing &&
                  event.keyCode !== 229
                ) {
                  event.preventDefault()
                  submit()
                }
              }}
            />
            <ArcoAction
              type="button"
              disabled={disabled || !value.trim()}
              className="shrink-0"
              style={{ height: 24, paddingInline: 8, fontSize: 11 }}
              onClick={submit}
            >
              {disabled ? '切换中…' : '应用'}
            </ArcoAction>
          </footer>
        </QuickPickDialog>
      )}
      {pickerOpen && (
        <DirectoryPicker
          initialPath={value.trim() || cwd}
          onClose={() => setPickerOpen(false)}
          onPick={(dir) => {
            setPickerOpen(false)
            apply(dir)
          }}
        />
      )}
      {editing && onSaveWorkspace ? (
        <WorkspaceEditor
          workspace={editing.workspace}
          fallbackPath={cwd}
          onClose={() => setEditing(null)}
          onSave={onSaveWorkspace}
        />
      ) : null}
    </>
  )
}

/** 浏览器端的工作目录选择器：在服务端目录树里逐级浏览，替代 Electron 的原生选择器 */
export function DirectoryPicker({ initialPath, onClose, onPick }) {
  const [current, setCurrent] = useState('')
  const [parent, setParent] = useState(null)
  const [entries, setEntries] = useState([])
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [depth, setDepth] = useState(0)

  const load = useCallback(async (target, nextDepth = 0) => {
    setLoading(true)
    setError('')
    try {
      const result = await window.mica.files.list(target || window.mica.homeDir)
      setCurrent(result?.path || target)
      setDepth(nextDepth)
      setParent(result?.parentPath || null)
      setEntries((result?.entries || []).filter((entry) => entry.type === 'directory'))
    } catch (err) {
      setError(err?.message || String(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load(initialPath)
  }, [initialPath, load])
  useEffect(() => {
    const onKey = (event) => {
      if (event.key === 'Escape' && !event.isComposing && event.keyCode !== 229) {
        event.stopPropagation()
        event.preventDefault()
        if (depth && parent) {
          if (!loading) void load(parent, depth - 1)
        } else onClose()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [depth, parent, loading, load, onClose])

  return (
    <div
      className="fixed inset-0 z-[12000] grid place-items-center bg-black/55 no-drag"
      onClick={(event) => event.target === event.currentTarget && onClose()}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-label="选择文件夹"
        className="mica-picker-surface flex h-[min(520px,80vh)] w-[min(520px,calc(100vw-24px))] flex-col overflow-hidden"
      >
        <h2 className="shrink-0 border-b border-line px-3.5 py-2.5 text-sm font-semibold text-fg-max">
          选择文件夹
        </h2>
        <div className="flex min-w-0 shrink-0 items-center gap-2 border-b border-line px-3.5 py-2">
          <ArcoAction
            iconOnly
            type="button"
            title="上级目录"
            aria-label="上级目录"
            disabled={!parent || loading}
            className="shrink-0"
            style={{ width: 24, height: 24, padding: 0 }}
            onClick={() => void load(parent, Math.max(0, depth - 1))}
          >
            <IconArrowUp size={14} />
          </ArcoAction>
          <span className="min-w-0 flex-1 truncate text-xs text-fg-soft" title={current}>
            {current || '…'}
          </span>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1.5">
          {error ? (
            <p className="px-2 py-1.5 text-xs leading-5 text-danger">{error}</p>
          ) : loading ? (
            <p className="px-2 py-1.5 text-xs text-fg-muted">读取中…</p>
          ) : entries.length === 0 ? (
            <p className="px-2 py-1.5 text-xs text-fg-dim">没有子目录</p>
          ) : (
            entries.map((entry) => (
              <button
                key={entry.path}
                type="button"
                title={entry.path}
                className="quick-pick-option mica-picker-row"
                onClick={() => void load(entry.path, depth + 1)}
              >
                <IconFolder size={14} className="shrink-0 opacity-70" />
                <span className="mica-picker-label">{entry.name}</span>
              </button>
            ))
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2 border-t border-line px-3.5 py-2.5">
          <ArcoAction
            type="button"
            disabled={!current || loading || !!error}
            className="flex-1"
            style={{ height: 36, paddingInline: 14, fontSize: 12 }}
            onClick={() => current && onPick(current)}
          >
            选择此文件夹
          </ArcoAction>
          <ArcoAction
            type="button"
            autoFocus
            style={{ height: 36, paddingInline: 14, fontSize: 12 }}
            onClick={onClose}
          >
            取消
          </ArcoAction>
        </div>
      </section>
    </div>
  )
}
