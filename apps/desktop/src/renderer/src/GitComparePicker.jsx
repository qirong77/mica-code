import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArcoAction, Input } from '@mica-config-ui/web'
import {
  IconCheck,
  IconFileDiff,
  IconGitBranch,
  IconGitCompare,
  IconSearch,
  IconTag,
  IconX
} from '@tabler/icons-react'
import { comparePickerItems } from './git-compare-model'

/**
 * A read-only quick pick for one side of the comparison. The panel owns comparison mode; choosing a
 * ref preserves it. `mode: 'head'` picks the source side (the branch being reviewed), so it offers
 * the working tree on top.
 */
export function GitComparePicker({ cwd, current, mode = 'base', onPick, onClose }) {
  const target = mode === 'head'
  const [refs, setRefs] = useState(null)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [resolving, setResolving] = useState(false)
  const [retry, setRetry] = useState(0)
  const dialogRef = useRef(null)
  const inputRef = useRef(null)
  const requestRef = useRef(0)
  const pickedRef = useRef(false)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const id = useId()
  const items = useMemo(
    () => comparePickerItems(refs, current, query, { mode }),
    [refs, current, query, mode]
  )
  const commitQuery = query.trim()
  const optionCount = items.length + Number(Boolean(commitQuery))
  const activeIndex = Math.min(active, Math.max(0, optionCount - 1))

  useEffect(() => {
    const previous = document.activeElement
    inputRef.current?.focus()
    return () => {
      requestRef.current += 1
      // 选完收起时不再把焦点还给打开它的按钮：那次选择若是键盘提交（回车解析引用），
      // 脚本聚焦会被 :focus-visible 判成键盘焦点，按钮上挂一圈蓝框；取消才还回去。
      if (!pickedRef.current && previous?.isConnected) previous.focus()
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError('')
    setRefs(null)
    Promise.resolve()
      .then(() => window.mica.git.refs(cwd))
      .then((response) => {
        if (cancelled) return
        if (response?.error) throw new Error(response.error)
        setRefs(response?.refs || response || { branches: [], tags: [] })
      })
      .catch((failure) => {
        if (!cancelled) setError(failure?.message || String(failure))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [cwd, retry])

  useEffect(() => {
    dialogRef.current
      ?.querySelector(`[data-option-index="${activeIndex}"]`)
      ?.scrollIntoView?.({ block: 'nearest' })
  }, [activeIndex, query, refs])

  useEffect(() => {
    const closeOnEscape = (event) => {
      if (event.key !== 'Escape' || event.isComposing) return
      event.preventDefault()
      event.stopPropagation()
      onCloseRef.current()
    }
    document.addEventListener('keydown', closeOnEscape, true)
    return () => document.removeEventListener('keydown', closeOnEscape, true)
  }, [])

  async function choose(index) {
    if (resolving) return
    if (items[index]) {
      const { kind, ref, name } = items[index]
      pickedRef.current = true
      onPick({ kind, ref, name })
      return
    }
    if (!commitQuery) return
    const request = ++requestRef.current
    setResolving(true)
    setError('')
    try {
      const result = await window.mica.git.resolveRef(cwd, commitQuery)
      if (request !== requestRef.current) return
      if (result?.error || !result?.ref?.hash)
        throw new Error(result?.error || '无法解析这个 Git 引用')
      pickedRef.current = true
      onPick({
        kind: 'commit',
        ref: result.ref.hash,
        name: result.ref.name || commitQuery
      })
    } catch (failure) {
      if (request === requestRef.current) setError(failure?.message || String(failure))
    } finally {
      if (request === requestRef.current) setResolving(false)
    }
  }

  function handleKey(event) {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Tab') {
      const controls = [
        ...dialogRef.current.querySelectorAll('input:not(:disabled), button:not(:disabled)')
      ]
      const first = controls[0]
      const last = controls.at(-1)
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last?.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first?.focus()
      }
      return
    }
    if (event.target !== inputRef.current) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      setActive(
        (activeIndex + (event.key === 'ArrowDown' ? 1 : -1) + optionCount) %
          Math.max(1, optionCount)
      )
    } else if (event.key === 'Enter') {
      event.preventDefault()
      void choose(activeIndex)
    }
  }

  const title = target ? '选择比较分支' : '选择目标分支'
  return createPortal(
    <div
      className="picker-backdrop fixed inset-0 z-[11000] bg-black/25"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${id}-title`}
        className="picker-dialog-enter absolute left-1/2 top-[max(48px,8vh)] flex max-h-[min(560px,80vh)] w-[min(560px,calc(100vw-24px))] -translate-x-1/2 flex-col overflow-hidden rounded-md border border-line bg-panel text-fg-strong shadow-2xl"
        onKeyDown={handleKey}
      >
        <div className="flex h-9 shrink-0 items-center gap-2 px-3">
          {target ? (
            <IconFileDiff size={16} className="text-fg-soft" />
          ) : (
            <IconGitCompare size={16} className="text-fg-soft" />
          )}
          <span id={`${id}-title`} className="flex-1 text-[12px] font-semibold">
            {title}
          </span>
          <ArcoAction
            iconOnly
            type="button"
            title="关闭"
            aria-label={target ? '关闭比较分支选择器' : '关闭目标分支选择器'}
            onClick={onClose}
            style={{ width: 24, height: 24, padding: 0 }}
          >
            <IconX size={15} />
          </ArcoAction>
        </div>
        <div className="mx-2 mb-2 flex h-8 shrink-0 items-center gap-2">
          <Input
            ref={(instance) => { inputRef.current = instance?.dom ?? null }}
            role="combobox"
            aria-label="搜索分支、标签或输入提交"
            aria-autocomplete="list"
            aria-expanded="true"
            aria-controls={`${id}-options`}
            aria-activedescendant={optionCount ? `${id}-option-${activeIndex}` : undefined}
            placeholder="搜索分支、标签，或输入提交 / Git 引用…"
            autoComplete="off"
            spellCheck={false}
            value={query}
            disabled={resolving}
            className="min-w-0 flex-1"
            height={32}
            style={{ fontSize: 13 }}
            prefix={<IconSearch size={15} />}
            onChange={(value) => {
              setQuery(value)
              setActive(0)
              setError('')
            }}
          />
          {resolving && (
            <span role="status" className="shrink-0 text-[11px] text-fg-muted">
              验证中…
            </span>
          )}
        </div>
        {error && (
          <div role="alert" className="mx-3 mb-2 text-[12px] text-danger-soft">
            {error}
            {!refs && !loading && (
              <ArcoAction
                type="button"
                onClick={() => setRetry((value) => value + 1)}
                className="ml-2"
              >
                重新读取
              </ArcoAction>
            )}
          </div>
        )}
        {loading && (
          <div role="status" className="px-3 pb-2 text-[12px] text-fg-muted">
            正在读取分支与标签…
          </div>
        )}
        <div
          id={`${id}-options`}
          role="listbox"
          aria-label={title}
          className="min-h-0 overflow-y-auto px-1 pb-1"
        >
          {items.map((item, index) => {
            const Icon =
              item.kind === 'tag'
                ? IconTag
                : item.kind === 'auto'
                  ? IconGitCompare
                  : item.kind === 'worktree'
                    ? IconFileDiff
                    : IconGitBranch
            return (
              <div key={item.id} role="presentation">
                {item.group !== items[index - 1]?.group && (
                  <div className="px-2 pb-1 pt-2 text-[11px] text-fg-muted">{item.group}</div>
                )}
                <div
                  id={`${id}-option-${index}`}
                  role="option"
                  aria-selected={activeIndex === index}
                  aria-disabled={resolving}
                  data-option-index={index}
                  className={`flex h-9 cursor-default items-center gap-2 rounded-sm px-2 ${activeIndex === index ? 'bg-accent/20 text-fg-max' : 'hover:bg-list-hover'}`}
                  onPointerMove={() => setActive(index)}
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={() => void choose(index)}
                >
                  <Icon size={16} className="shrink-0 text-fg-soft" />
                  <span
                    className="min-w-0 flex-1 truncate text-[13px]"
                    title={item.ref || item.hint}
                  >
                    {item.name}
                  </span>
                  <span className="max-w-[45%] truncate text-[11px] text-fg-muted">
                    {item.hint}
                  </span>
                  {item.current && <IconCheck size={15} className="shrink-0 text-info-soft" />}
                </div>
              </div>
            )
          })}
          {commitQuery && (
            <div
              id={`${id}-option-${items.length}`}
              role="option"
              aria-selected={activeIndex === items.length}
              aria-disabled={resolving}
              data-option-index={items.length}
              className={`mt-1 flex min-h-9 cursor-default items-center gap-2 rounded-sm border-t border-line-soft px-2 text-[13px] ${activeIndex === items.length ? 'bg-accent/20 text-fg-max' : 'hover:bg-list-hover'}`}
              onPointerMove={() => setActive(items.length)}
              onPointerDown={(event) => event.preventDefault()}
              onClick={() => void choose(items.length)}
            >
              <IconGitCompare size={16} className="shrink-0 text-fg-soft" />
              <span className="min-w-0 flex-1 truncate">使用引用「{commitQuery}」</span>
              <span className="shrink-0 text-[11px] text-fg-muted">验证提交</span>
            </div>
          )}
        </div>
        <div className="shrink-0 border-t border-line-soft px-3 py-2 text-[11px] text-fg-muted">
          ↑ ↓ 选择 · Enter 确认 · Esc 关闭
        </div>
      </div>
    </div>,
    document.body
  )
}
