import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { clickCameFromTextSelection, Input, refocusPickerInputOnKeyDown } from '@mica-config-ui/web'
import { IconCheck, IconGitBranch, IconPlus, IconSearch, IconTag } from '@tabler/icons-react'
import { formatTracking, relativeDateZh } from './git-refs'
import { QuickPickDialog } from './QuickPickDialog'

const createAction = { id: 'create', label: '创建新分支…', icon: IconPlus }

const searchable = (item) =>
  [item.name, item.subject, item.author, item.hash, item.upstream].filter(Boolean).join(' ')

const detailOf = (item) =>
  [item.name, [item.author, item.hash, item.subject].filter(Boolean).join(' · ') || item.ref]
    .filter(Boolean)
    .join('\n')

const kindLabel = (item) => {
  if (item.current) return '当前'
  if (item.kind === 'tag') return '标签'
  if (item.kind === 'remote') return '远程分支'
  return '分支'
}

function RefRowBody({ item }) {
  return (
    <>
      <span className="quick-pick-row-main">
        <span className="mica-picker-label">{item.name}</span>
        {item.current && <IconCheck size={13} className="shrink-0 text-info-soft" />}
        {item.tracking && <span className="mica-picker-meta">{formatTracking(item.tracking)}</span>}
        {item.date && <span className="mica-picker-meta">{relativeDateZh(item.date)}</span>}
        {item.subject && (
          <span className="quick-pick-summary mica-picker-meta">{item.subject}</span>
        )}
      </span>
      <span className="mica-picker-meta">{kindLabel(item)}</span>
    </>
  )
}

export function BranchPicker({
  cwd,
  askText,
  canOperate,
  onChanged,
  onClose,
  anchorRef = null,
  autoFocus = true
}) {
  const [refs, setRefs] = useState({ branches: [], tags: [] })
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState(0)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const inputRef = useRef(null)
  const listId = useId()
  const selectedRef = useRef(null)
  const requestRef = useRef(0)
  const listRef = useRef(null)
  // 行上拖选过之后焦点停在行按钮上：下一次键入时才还给搜索框（同 CwdPicker）。
  useEffect(() => {
    const onKey = (event) => {
      if (refocusPickerInputOnKeyDown(event, inputRef.current, listRef.current)) event.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const load = useCallback(async () => {
    const request = ++requestRef.current
    setLoading(true)
    setError('')
    setRefs({ branches: [], tags: [] })
    setSelected(0)
    try {
      const response = await window.mica.git.refs(cwd)
      if (request !== requestRef.current) return
      if (response?.error) throw new Error(response.error)
      const branches = response?.refs?.branches || []
      // 远端分支常常几十上百条：本地分支排在前面，免得常签的那几条被挤到列表底部。
      setRefs({
        branches: [
          ...branches.filter((item) => item.kind !== 'remote'),
          ...branches.filter((item) => item.kind === 'remote')
        ],
        tags: response?.refs?.tags || []
      })
    } catch (loadError) {
      if (request === requestRef.current) setError(loadError?.message || String(loadError))
    } finally {
      if (request === requestRef.current) setLoading(false)
    }
  }, [cwd])

  useEffect(() => {
    setQuery('')
    setSelected(0)
    load()
    return () => {
      requestRef.current += 1
    }
  }, [load])

  // 悬停预览打开时保持草稿焦点：面板还停在按钮旁边，用户点进来才接管键盘。
  // 点击会把 autoFocus 从 false 翻回 true，此时只补焦点，不重新拉一遍分支列表。
  useEffect(() => {
    if (autoFocus) inputRef.current?.focus()
  }, [autoFocus])

  const items = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase()
    const matches = (item) => !needle || searchable(item).toLocaleLowerCase().includes(needle)
    const actionItem =
      !needle || createAction.label.toLocaleLowerCase().includes(needle)
        ? [{ ...createAction, type: 'action' }]
        : []
    return [
      ...actionItem,
      ...[...refs.branches, ...refs.tags].filter(matches).map((item) => ({ ...item, type: 'ref' }))
    ]
  }, [query, refs])

  useEffect(() => setSelected(0), [query, refs])
  useEffect(() => {
    selectedRef.current?.scrollIntoView({ block: 'nearest', container: 'nearest' })
  }, [selected])

  const restoreFocus = () => requestAnimationFrame(() => inputRef.current?.focus())
  const operate = useCallback(
    async (operation) => {
      const blocked = canOperate?.()
      if (blocked) {
        setError(blocked)
        return
      }
      setBusy(true)
      setError('')
      let applied = false
      try {
        const response = await operation()
        if (response?.error) throw new Error(response.error)
        await onChanged(response?.status)
        applied = true
        // 选完收起时告诉调用方「不是取消」：别把焦点送回触发按钮，否则键盘那次提交
        // 会让分支按钮亮起一圈焦点描边（与项目目录选择器同一条规则）。
        onClose({ applied: true })
      } catch (operationError) {
        setError(operationError?.message || String(operationError))
      } finally {
        setBusy(false)
        if (!applied) restoreFocus()
      }
    },
    [canOperate, onChanged, onClose]
  )

  const create = useCallback(async () => {
    const blocked = canOperate?.()
    if (blocked) {
      setError(blocked)
      return
    }
    const name = await askText('创建新分支', '', '创建后将立即签出新分支。')
    if (name === null) {
      restoreFocus()
      return
    }
    await operate(() => window.mica.git.createBranch(cwd, name))
  }, [askText, canOperate, cwd, operate])

  const choose = useCallback(
    async (item) => {
      if (!item || busy || loading) return
      if (item.type === 'action') {
        await create()
        return
      }
      if (item.current) onClose({ applied: true })
      else await operate(() => window.mica.git.checkout(cwd, item.ref))
    },
    [busy, create, cwd, loading, onClose, operate]
  )

  const title = '选择要签出的分支或标记'

  return (
      <QuickPickDialog
        title="" icon={<IconSearch size={15} />} anchorRef={anchorRef}
        aria-label={title} onBackdrop={() => !busy && onClose()}
        headerExtra={
          <Input
            ref={(instance) => {
              inputRef.current = instance?.dom ?? null
            }}
            value={query}
            disabled={busy}
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={
              !loading && items[selected] ? `${listId}-${selected}` : undefined
            }
            aria-label={title}
            placeholder="搜索分支或标签"
            spellCheck={false}
            height={28}
            style={{ fontSize: 13 }}
            onChange={setQuery}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return
              if ((event.metaKey || event.ctrlKey) && event.key.toLocaleLowerCase() === 'w') {
                event.preventDefault()
                if (!busy) onClose()
                return
              }
              if (event.key === 'Tab') {
                event.preventDefault()
                return
              }
              if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault()
                const direction = event.key === 'ArrowDown' ? 1 : -1
                setSelected(
                  (value) => (value + direction + items.length) % Math.max(items.length, 1)
                )
              } else if (event.key === 'Enter') {
                event.preventDefault()
                choose(items[selected])
              } else if (event.key === 'Escape') {
                event.preventDefault()
                onClose()
              }
            }}
          />
        }
      >

        {error && <div className="quick-pick-notice">{error}</div>}

        <div
          ref={listRef}
          role="listbox"
          id={listId}
          aria-label={title}
          className="quick-pick-list"
        >
          {loading && <p className="quick-pick-empty">正在读取 Git 分支…</p>}
          {!loading && !items.length && <p className="quick-pick-empty">没有匹配的分支或标签</p>}
          {!loading &&
            items.map((item, index) => {
              const Icon = item.icon || (item.kind === 'tag' ? IconTag : IconGitBranch)
              const active = index === selected
              // 动作项与 ref 列表之间画一条分隔线（VS Code quick pick 的分组线）
              const separator =
                item.type === 'ref' && index > 0 && items[index - 1].type === 'action'
              return (
                <Fragment key={item.ref || item.id}>
                  {separator && <div className="quick-pick-separator" />}
                  <button
                    ref={active ? selectedRef : null}
                    id={`${listId}-${index}`}
                    type="button"
                    tabIndex={-1}
                    role="option"
                    aria-selected={active}
                    disabled={busy}
                    title={item.type === 'ref' ? detailOf(item) : undefined}
                    className={`quick-pick-option mica-picker-row${active ? ' is-highlighted' : ''}`}
                    // 行内分支名 / 说明可拖选，松手不切换分支；拖选中不跟高亮。
                    onMouseMove={(event) => {
                      if ((event.buttons & 1) === 0) setSelected(index)
                    }}
                    onClick={(event) => {
                      if (clickCameFromTextSelection(event)) return
                      choose(item)
                    }}
                  >
                    <Icon size={15} />
                    {item.type === 'action' ? (
                      <span className="mica-picker-label">{item.label}</span>
                    ) : (
                      <RefRowBody item={item} />
                    )}
                  </button>
                </Fragment>
              )
            })}
        </div>

        <footer className="quick-pick-status">
          <span title={refs.root || cwd}>{refs.root || cwd}</span>
          <span>{busy ? '正在执行 Git 操作…' : '↑↓ 选择 · Enter 确认 · Esc 关闭'}</span>
        </footer>
      </QuickPickDialog>
  )
}
