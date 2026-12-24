import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { ArcoAction, clickCameFromTextSelection, Input, refocusPickerInputOnKeyDown } from '@mica-config-ui/web'
import { IconSearch, IconX } from '@tabler/icons-react'
import { Highlighted } from './SessionTree'
import { relativeTimeShort } from './relative-time'
import { isSubagentSession, liveSessionRowState } from './session-state'
import { groupById } from './session-projects'
import { buildSessionQuickOpenItems } from './session-quick-open-rows'

/**
 * 会话运行状态位：与侧栏同一套颜色、同一个尺寸（绿=运行中、红=上一轮失败、蓝=有未读、
 * 青=等你做选择，常驻呼吸）。没有状态时也占位，否则各行的标题列会随状态多少左右跳。
 */
const stateDots = {
  running: { label: '对话正在运行', look: 'rounded-full bg-success chat-dot-running' },
  error: { label: '上一轮没有正常运行完成', look: 'rounded-sm bg-danger' },
  unread: { label: '有未读结果', look: 'rounded-full bg-info' },
  awaiting: {
    label: '正在等你做一个选择',
    look: 'rounded-full bg-ask chat-dot-ask'
  }
}

function StateDot({ state }) {
  const dot = stateDots[state]
  if (!dot) return <span aria-hidden="true" className="size-2 shrink-0" />
  return <span role="img" aria-label={dot.label} title={dot.label} className={`size-2 shrink-0 ${dot.look}`} />
}

/**
 * ⌘P 快速打开会话：主区顶部居中的一层（VS Code quick pick 的位置与交互）。
 *
 * 它盖在对话区上方而不是全窗口：红框就是它该出现的地方，左侧会话列表与顶栏仍然
 * 可读。点浮层外面或按 Esc 关闭，↑↓ 选择，Enter 打开；打开之后由调用方收起
 * （调用方还要负责切视图、复用页签）。
 *
 * 只按标题、目录与所在分组匹配，不搜对话正文——那要读会话快照，快速打开必须打字
 * 就有结果。正文搜索在侧栏（⌘K）。
 */
export function SessionQuickOpen({
  sessions,
  projects,
  openBySession,
  unread,
  onClose,
  onOpenSession
}) {
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const inputRef = useRef(null)
  const listRef = useRef(null)
  const opener = useRef(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const id = useId()

  // 行上拖选过之后焦点落在 body 上：下一次键入时才还给搜索框（拖选松手时 focus 会清掉选区）。
  useEffect(() => {
    const onKey = (event) => {
      if (refocusPickerInputOnKeyDown(event, inputRef.current, listRef.current)) event.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const groups = useMemo(() => groupById(projects), [projects])
  const { items, total } = useMemo(() => {
    const assignments = projects?.assignments || {}
    return buildSessionQuickOpenItems({
      sessions,
      query,
      groupNameOf: (sessionId) => groups.get(assignments[sessionId])?.name || ''
    })
  }, [sessions, query, groups, projects])
  const activeIndex = items.length ? Math.min(active, items.length - 1) : -1

  useEffect(() => {
    if (!opener.current) opener.current = document.activeElement
    const focus = () => {
      const input = inputRef.current
      if (!input) return
      input.focus({ preventScroll: true })
      input.select()
    }
    focus()
    // 挂载这一帧别处（终端、编辑器）可能刚把焦点拿回去：下一帧确认一次，
    // 否则浮层开着、字却打在对话输入框里。
    const frame = requestAnimationFrame(() => {
      if (document.activeElement !== inputRef.current) focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [])

  // 结果变了之后选中项可能已经不在列表里，收敛回最后一条。
  useEffect(() => {
    setActive((index) => (items.length ? Math.min(index, items.length - 1) : 0))
  }, [items])

  useEffect(() => {
    const closeOnEscape = (event) => {
      if (event.key !== 'Escape' || event.isComposing) return
      event.preventDefault()
      event.stopPropagation()
      onCloseRef.current()
      opener.current?.focus?.({ preventScroll: true })
    }
    document.addEventListener('keydown', closeOnEscape, true)
    return () => document.removeEventListener('keydown', closeOnEscape, true)
  }, [])

  // 浮层只盖住对话区，点侧栏或顶栏时窗口里别处仍然可点；那种点击先把它收起来，
  // 与 VS Code 的 quick open 一致（否则「点了会话、浮层还挂在那里」）。
  useEffect(() => {
    const closeOutside = (event) => {
      if (event.target instanceof Element && event.target.closest('[data-session-quick-open]'))
        return
      onCloseRef.current()
    }
    window.addEventListener('pointerdown', closeOutside, true)
    return () => window.removeEventListener('pointerdown', closeOutside, true)
  }, [])

  const choose = (item) => {
    if (item) onOpenSession(item.session)
  }

  const updateQuery = (value) => {
    setQuery(value)
    setActive(0)
    listRef.current.scrollTop = 0
  }
  const clearSearch = () => {
    updateQuery('')
    inputRef.current?.focus({ preventScroll: true })
  }
  const handleKey = (event) => {
    if (event.nativeEvent.isComposing || !['Enter', 'ArrowDown', 'ArrowUp', 'PageDown', 'PageUp'].includes(event.key)) return
    event.preventDefault()
    event.stopPropagation()
    if (event.key === 'Enter') return choose(items[activeIndex])
    if (!items.length) return
    const list = listRef.current
    const down = event.key === 'ArrowDown' || event.key === 'PageDown'
    let next = (activeIndex + (down ? 1 : -1) + items.length) % items.length
    if (event.key === 'PageDown' || event.key === 'PageUp') {
      const step = Math.max(1, Math.floor(list.clientHeight / (list.children[activeIndex].offsetHeight || 1)))
      next = Math.min(items.length - 1, Math.max(0, activeIndex + (down ? step : -step)))
    }
    const row = list.children[next]
    if (row.offsetTop < list.scrollTop) list.scrollTop = row.offsetTop
    else if (row.offsetTop + row.offsetHeight > list.scrollTop + list.clientHeight) {
      list.scrollTop = row.offsetTop + row.offsetHeight - list.clientHeight
    }
    setActive(next)
  }

  return (
    <div
      data-session-quick-open=""
      className="absolute inset-0 z-[60]"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        role="dialog"
        aria-label="快速打开会话"
        className="mica-picker-surface absolute left-1/2 top-2 flex max-h-[min(520px,calc(100%-16px))] w-[min(680px,calc(100%-24px))] -translate-x-1/2 flex-col overflow-hidden"
      >
        <div className="flex h-10 shrink-0 items-center gap-2 border-b border-line-soft px-3">
          <Input
            ref={(instance) => { inputRef.current = instance?.dom ?? null }}
            role="combobox"
            aria-label="按标题、路径或分组搜索会话"
            aria-autocomplete="list"
            aria-expanded="true"
            aria-controls={`${id}-options`}
            aria-activedescendant={activeIndex >= 0 ? `${id}-option-${activeIndex}` : undefined}
            placeholder="按标题、路径或分组搜索会话…"
            autoComplete="off"
            spellCheck={false}
            value={query}
            className="min-w-0 flex-1 [&_input]:text-[13px] pointer-coarse:[&_input]:text-[16px]"
            height={28}
            prefix={<IconSearch size={15} />}
            onChange={updateQuery}
            onKeyDown={handleKey}
          />
          {query && items.length > 0 && (
            <ArcoAction
              iconOnly
              type="button"
              title="清除搜索"
              aria-label="清除搜索"
              className="shrink-0"
              style={{ width: 32, height: 32, padding: 0 }}
              onClick={clearSearch}
            >
              <IconX size={14} />
            </ArcoAction>
          )}
        </div>

        <div
          ref={listRef}
          id={`${id}-options`}
          role="listbox"
          aria-label="会话"
          className="session-quick-options relative min-h-0 overflow-y-auto overscroll-contain p-1 empty:p-0"
        >
          {items.map((item, index) => {
            const state = liveSessionRowState({
              notificationState: unread?.[openBySession?.[item.session.id]],
              interrupted: item.session.interrupted,
              remoteRunning: item.session.remoteRunning,
              awaiting: item.session.awaiting,
              subagent: isSubagentSession(item.session)
            })
            // 目录命中时右列直接展示完整路径（能看到命中的那一段），否则只给「分组 · 目录名」。
            const pathLine = item.cwdRanges.length
              ? item.cwd
              : [item.groupName, item.cwdLabel].filter(Boolean).join(' · ')
            return (
              <div
                key={item.id}
                id={`${id}-option-${index}`}
                role="option"
                aria-selected={activeIndex === index}
                data-quick-index={index}
                className={`mica-picker-row${activeIndex === index ? ' is-highlighted' : ''}`}
                onPointerMove={(event) => {
                  if (event.pointerType !== 'touch' && (event.buttons & 1) === 0) setActive(index)
                }}
                onClick={(event) => {
                  if (clickCameFromTextSelection(event)) return
                  choose(item)
                }}
              >
                <StateDot state={state} />
                <span className="mica-picker-label flex-1" title={item.title}>
                  <Highlighted text={item.title} ranges={item.titleRanges} />
                </span>
                <span
                  className="mica-picker-meta"
                  title={[item.groupName, item.cwd].filter(Boolean).join(' · ')}
                >
                  {item.cwdRanges.length ? (
                    <Highlighted text={pathLine} ranges={item.cwdRanges} />
                  ) : (
                    pathLine
                  )}
                </span>
                <span className="mica-picker-meta text-right" title={item.updatedAtMs ? new Date(item.updatedAtMs).toLocaleString() : undefined}>
                  {relativeTimeShort(item.updatedAtMs)}
                </span>
              </div>
            )
          })}
        </div>
        {!items.length && (
          <div className="flex items-center justify-between gap-2 px-3 py-2 text-[12px] text-fg-muted">
            <span role="status">{sessions?.length ? '没有匹配的会话' : '还没有可打开的会话'}</span>
            {query && <ArcoAction onClick={clearSearch}>清除搜索</ArcoAction>}
          </div>
        )}

        <div className="flex shrink-0 items-center gap-2 border-t border-line-soft px-3 py-1.5 text-[11px] text-fg-muted">
          <span className="pointer-coarse:hidden">↑ ↓ 选择 · Enter 打开 · Esc 关闭</span>
          <span className="ml-auto tabular-nums" title={`${total} 个匹配的会话`}>
            {items.length === total ? `${total} 个会话` : `${items.length} / ${total}`}
          </span>
        </div>
      </div>
    </div>
  )
}
