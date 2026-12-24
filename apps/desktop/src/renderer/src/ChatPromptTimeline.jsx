import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { IconChevronUp, IconSearch } from '@tabler/icons-react'
import { clickCameFromTextSelection, Input } from '@mica-config-ui/web'
import { conversationAnchorIndex, timelineDotIndices } from './chat-conversation-nav'
import { ChatPromptTrack } from './ChatPromptTrack'
import { splitUserMessageImages } from './chat-paths'
import { promptTimeLabel } from './chat-message-time'

function promptTitle(message) {
  const { images, text } = splitUserMessageImages(message.text)
  const firstLine = text.trimStart().split('\n', 1)[0].trim()
  const label = images[0]?.alt
  const imageTitle = label && label !== 'Image' ? label : '图片'
  return firstLine || (images.length ? imageTitle : '用户消息')
}

/**
 * 右侧完整提问列表：鼠标悬停刻度稍停（不抢焦点）、触屏点手柄、右键刻度、
 * 键盘展开都能打开；打开时定位到当前/悬停的那条，可滚轮浏览全部、搜索筛选、
 * 点击切换。主动打开（focus 模式）顺带把更早的历史全部加载进来，列表里就是
 * 整个会话的提问，不止当前已加载的一页；悬停打开只看已加载的，滚到顶部再加载。
 */
export const ChatPromptTimeline = memo(function ChatPromptTimeline({
  prompts, listRef, onJump, hasOlder, loadingOlder, historyError, onLoadOlder
}) {
  const panelId = useId()
  const root = useRef(null)
  const handle = useRef(null)
  const panel = useRef(null)
  const rows = useRef([])
  const selected = useRef(null)
  const [open, setOpen] = useState(false)
  // focus：主动打开（手柄/触屏/右键/键盘），焦点落到定位行并加载全部更早历史；
  // hover：鼠标悬停打开，不抢焦点，指针离开轨道与列表区域后自动收起。
  const [openMode, setOpenMode] = useState(null)
  const [activeId, setActiveId] = useState('')
  const [focusId, setFocusId] = useState('')
  const [query, setQuery] = useState('')
  const [height, setHeight] = useState(0)
  const focusOnOpen = useRef(false)
  const centerOnOpen = useRef(false)
  const leaveTimer = useRef(0)
  const titles = useMemo(() => prompts.map(promptTitle), [prompts])
  // 每条的本地时刻只算一次：列表可能几十条，别在渲染里重复解析。
  const times = useMemo(() => prompts.map((prompt) => promptTimeLabel(prompt.sentAt)), [prompts])
  const activeIndex = useMemo(() => prompts.findIndex((prompt) => prompt.id === activeId), [prompts, activeId])
  const dots = useMemo(() => timelineDotIndices(prompts.length, height, activeIndex), [prompts.length, height, activeIndex])
  const needle = query.trim().toLowerCase()
  const entries = useMemo(
    () => prompts.map((prompt, index) => ({ prompt, index })),
    [prompts]
  )
  const visible = useMemo(
    () => (needle ? entries.filter(({ index }) => titles[index].toLowerCase().includes(needle)) : entries),
    [entries, needle, titles]
  )

  useLayoutEffect(() => {
    const list = listRef.current
    if (!list) return
    rows.current = Array.from(list.querySelectorAll('[data-chat-user-message]'))
    let frame = 0
    const measure = () => {
      frame = 0
      if (!list.clientHeight) return
      setHeight(list.clientHeight)
      const choice = selected.current
      if (choice && Math.abs(list.scrollTop - choice.top) < 1 && list.contains(choice.row)) {
        setActiveId(choice.id)
        return
      }
      selected.current = null
      const atBottom = list.scrollHeight - list.clientHeight - list.scrollTop <= 2
      const index = atBottom ? rows.current.length - 1 : Math.max(0, conversationAnchorIndex(
        rows.current, list.getBoundingClientRect().top, undefined, (row) => row.getBoundingClientRect().top
      ))
      setActiveId(rows.current[index]?.dataset.messageId || '')
    }
    const schedule = () => { if (!frame) frame = requestAnimationFrame(measure) }
    const observer = new ResizeObserver(schedule)
    observer.observe(list)
    if (list.firstElementChild) observer.observe(list.firstElementChild)
    list.addEventListener('scroll', schedule, { passive: true })
    measure()
    return () => {
      observer.disconnect()
      list.removeEventListener('scroll', schedule)
      cancelAnimationFrame(frame)
    }
  }, [prompts, listRef])

  const close = useCallback((restoreFocus = false) => {
    focusOnOpen.current = false
    centerOnOpen.current = false
    setOpen(false)
    setOpenMode(null)
    setQuery('')
    if (restoreFocus) handle.current?.focus({ preventScroll: true })
  }, [])

  useEffect(() => () => clearTimeout(leaveTimer.current), [])

  useEffect(() => {
    if (!open) return
    const outside = (event) => { if (!root.current?.contains(event.target)) close() }
    const escape = (event) => {
      if (event.key !== 'Escape' || event.isComposing) return
      event.preventDefault()
      event.stopPropagation()
      close(root.current?.contains(document.activeElement))
    }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('keydown', escape, true)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('keydown', escape, true)
    }
  }, [open, close])

  // 主动打开就把全部更早历史一次加载进来（all=true）：列表里要能看到整个会话的
  // 每一条提问，而不是当前这一页。失败时 historyError 非空，下面的 effect 不再
  // 重试，靠「加载更早的提问」行手动重试；成功后 hasOlder 转假自然停下。
  useEffect(() => {
    if (!open || openMode !== 'focus' || !hasOlder || loadingOlder || historyError) return
    void onLoadOlder?.(true)
  }, [open, openMode, hasOlder, loadingOlder, historyError, onLoadOlder])

  // A null focusId belongs to the paging button. When the last page arrives,
  // move its focus to the first newly available prompt before handling more keys.
  const pinnedFocus = focusId === null ? prompts[0]?.id : focusId || activeId || prompts[0]?.id
  const visiblePinned = visible.some(({ prompt }) => prompt.id === pinnedFocus)
    ? pinnedFocus
    : visible[0]?.prompt.id
  const leavingPager = open && !needle && focusId === null && !hasOlder && prompts.length > 0
  useLayoutEffect(() => {
    const list = panel.current
    if (!open || !list) return
    // Focusing the paging button must keep it under the pointer through mouseup.
    if (hasOlder && document.activeElement === list.querySelector('.chat-prompt-older')) {
      list.scrollTop = 0
      return
    }
    const row = visiblePinned ? list.querySelector(`[data-prompt-id="${CSS.escape(visiblePinned)}"]`) : list.querySelector('button')
    if (!row) return
    // scrollIntoView would also scroll ancestors when the user is only previewing a prompt.
    const top = row.offsetTop
    if (centerOnOpen.current) {
      centerOnOpen.current = false
      const max = Math.max(0, list.scrollHeight - list.clientHeight)
      list.scrollTop = Math.max(0, Math.min(max, top - (list.clientHeight - row.offsetHeight) / 2))
    } else if (top < list.scrollTop) list.scrollTop = top
    else if (top + row.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = top + row.offsetHeight - list.clientHeight
    if (focusOnOpen.current || leavingPager) {
      focusOnOpen.current = false
      row.focus({ preventScroll: true })
    }
  }, [open, visiblePinned, leavingPager, hasOlder])

  const pin = (mode = 'focus', id) => {
    if (mode === 'hover') {
      if (open) {
        if (id) setFocusId(id)
        return
      }
      centerOnOpen.current = true
      setOpenMode('hover')
      setFocusId(id || activeId || prompts[0]?.id || '')
      setOpen(true)
      return
    }
    if (open) return close(true)
    focusOnOpen.current = true
    setOpenMode('focus')
    setFocusId(activeId || prompts[0]?.id || '')
    setOpen(true)
  }
  const jump = useCallback((id, smooth = true, fromPanel = false) => {
    const list = listRef.current
    const row = rows.current.find((item) => item.dataset.messageId === id)
    if (!row || !list?.contains(row)) return
    const delta = row.getBoundingClientRect().top - list.getBoundingClientRect().top
    onJump({ delta, smooth }, (top) => { selected.current = { id, row, top } })
    setActiveId(id)
    // 从列表里点选才收起面板（焦点在面板内才把焦点还给手柄）；刻度拖动/单击跳转
    // 时面板留着，指针离开再由 hover 收尾关闭，不抢焦点。
    if (open && fromPanel) close(panel.current?.contains(document.activeElement))
  }, [listRef, onJump, open, close])
  const onListKey = (event) => {
    if (!['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'].includes(event.key) || event.nativeEvent.isComposing) return
    const buttons = Array.from(panel.current.querySelectorAll('button:not(:disabled)'))
    const index = buttons.indexOf(document.activeElement)
    let next = index + (event.key === 'ArrowDown' ? 1 : -1)
    if (index < 0 && event.key === 'ArrowUp') next = buttons.length - 1
    if (event.key === 'PageUp' || event.key === 'PageDown') {
      const step = Math.max(1, Math.floor(panel.current.clientHeight / (buttons[index]?.offsetHeight || 1)))
      next = index + (event.key === 'PageDown' ? step : -step)
    }
    if (event.key === 'Home') next = 0
    if (event.key === 'End') next = buttons.length - 1
    event.preventDefault()
    event.stopPropagation()
    buttons[Math.max(0, Math.min(next, buttons.length - 1))]?.focus({ preventScroll: true })
  }
  const updateQuery = (value) => {
    setQuery(value)
    if (panel.current) panel.current.scrollTop = 0
  }
  const onSearchKey = (event) => {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
    event.preventDefault()
    const first = visible[0]
    if (first) jump(first.prompt.id, true, true)
  }
  const onListScroll = (event) => {
    if (event.currentTarget.scrollTop > 2 || !hasOlder || loadingOlder || historyError) return
    void onLoadOlder?.(true)
  }
  // 悬停打开的面板跟着指针走：还停在轨道或列表上就留着，离开整个区域 220ms 后收起
  // （从轨道移向列表的几像素空隙、以及回头的指针都在这段时间里兜住）。
  const cancelLeaveClose = () => {
    if (leaveTimer.current) {
      clearTimeout(leaveTimer.current)
      leaveTimer.current = 0
    }
  }
  const leaveRail = (event) => {
    if (event.currentTarget.contains(event.relatedTarget) || openMode !== 'hover') return
    cancelLeaveClose()
    leaveTimer.current = setTimeout(() => close(false), 220)
  }

  return (
    <nav ref={root} className="chat-prompt-rail" aria-label="本次对话的提问"
      onPointerEnter={cancelLeaveClose} onPointerLeave={leaveRail}
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) close() }}>
      <div className="chat-prompt-gutter" onContextMenu={(event) => {
        event.preventDefault()
        event.stopPropagation()
        if (!open) pin()
      }}>
        <button type="button" ref={handle} className="chat-prompt-handle" aria-label="查看本次对话的提问"
          aria-controls={panelId} aria-expanded={open} onClick={() => pin()}
          onKeyDown={(event) => { if (event.key === 'ArrowDown') { event.preventDefault(); pin() } }}>
          {dots.map((index) => <span key={index} aria-hidden="true" className="chat-prompt-tick"
            data-active={index === activeIndex || undefined} />)}
          {!prompts.length && <span aria-hidden="true" className="chat-prompt-tick" />}
        </button>
        <ChatPromptTrack prompts={prompts} titles={titles}
          activeIndex={activeIndex} paneHeight={height} onSelect={jump} listOpen={open} onOpenList={pin} />
      </div>
      <div id={panelId} className="chat-prompt-panel mica-picker-surface" hidden={!open}>
        <div className="chat-prompt-head">
          <Input className="chat-prompt-search pointer-coarse:[&_input]:text-[16px]"
            height={28}
            prefix={<IconSearch size={14} aria-hidden="true" />}
            placeholder="筛选提问…"
            aria-label="筛选本次对话的提问"
            autoComplete="off" spellCheck={false}
            value={query} onChange={updateQuery} onKeyDown={onSearchKey} />
          <span className="chat-prompt-count mica-picker-meta">
            {needle ? `${visible.length} / ${prompts.length}` : `${prompts.length} 条`}
          </span>
        </div>
        <div ref={panel} className="chat-prompt-list" onKeyDown={onListKey} onScroll={onListScroll}>
          {(hasOlder || leavingPager) && !needle && <button className="chat-prompt-older mica-picker-row" type="button" aria-disabled={loadingOlder || !hasOlder}
            onFocus={() => setFocusId(null)}
            onClick={(event) => {
              if (clickCameFromTextSelection(event)) return
              event.currentTarget.focus({ preventScroll: true })
              if (hasOlder && !loadingOlder) void onLoadOlder?.(true)
            }}>
            <IconChevronUp size={13} aria-hidden="true" /><span className="mica-picker-meta">{loadingOlder ? '正在加载…' : '加载更早的提问'}</span>
          </button>}
          {historyError && <span className="chat-prompt-error" role="status">{historyError}</span>}
          {open && visible.map(({ prompt, index }) => <button key={prompt.id} type="button"
            className="chat-prompt-row mica-picker-row" data-prompt-id={prompt.id}
            aria-current={prompt.id === activeId ? 'location' : undefined} tabIndex={prompt.id === visiblePinned ? 0 : -1}
            title={titles[index]} onFocus={() => setFocusId(prompt.id)} onClick={(event) => {
              // 提问标题可拖选复制，松手不跳转。
              if (clickCameFromTextSelection(event)) return
              jump(prompt.id, true, true)
            }}>
            <span className="mica-picker-label">{titles[index]}</span>
            {/* 提问列表也是时间线：一屏里往往横跨好几天，只靠顺序分不出哪句是刚才问的。
                时刻固定在最右一列（`当前` 让到它左边），扫描时是一条竖着的时刻栏；
                没有记录时刻的老提问（历史里根本没有时间）就不占这一列。 */}
            {prompt.id === activeId && <span className="mica-picker-meta" aria-hidden="true">当前</span>}
            {times[index] && (
              <span className="chat-prompt-time mica-picker-meta" title={times[index].full}>
                {times[index].label}
              </span>
            )}
          </button>)}
          {open && needle && !visible.length && (
            <span className="chat-prompt-empty mica-picker-meta" role="status">没有匹配「{query.trim()}」的提问</span>
          )}
        </div>
      </div>
    </nav>
  )
})
