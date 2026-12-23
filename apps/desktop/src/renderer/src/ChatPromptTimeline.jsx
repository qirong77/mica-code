import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { IconChevronUp } from '@tabler/icons-react'
import { conversationAnchorIndex, promptJumpPlan, timelineDotIndices } from './chat-conversation-nav'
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

/** 刻度直接跳转；完整列表留给触屏、键盘和加载更早的历史。 */
export const ChatPromptTimeline = memo(function ChatPromptTimeline({
  prompts, transcript, listRef, onJump, hasOlder, loadingOlder, historyError, onLoadOlder
}) {
  const panelId = useId()
  const root = useRef(null)
  const handle = useRef(null)
  const panel = useRef(null)
  const rows = useRef([])
  const selected = useRef(null)
  const jumpFrame = useRef(0)
  const [open, setOpen] = useState(false)
  const [activeId, setActiveId] = useState('')
  const [focusId, setFocusId] = useState('')
  const [height, setHeight] = useState(0)
  const focusOnOpen = useRef(false)
  const titles = useMemo(() => prompts.map(promptTitle), [prompts])
  // 每条的本地时刻只算一次：列表可能几十条，别在渲染里重复解析。
  const times = useMemo(() => prompts.map((prompt) => promptTimeLabel(prompt.sentAt)), [prompts])
  const activeIndex = useMemo(() => prompts.findIndex((prompt) => prompt.id === activeId), [prompts, activeId])
  const dots = useMemo(() => timelineDotIndices(prompts.length, height, activeIndex), [prompts.length, height, activeIndex])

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
      cancelAnimationFrame(jumpFrame.current)
    }
  }, [prompts, listRef])

  const close = useCallback((restoreFocus = false) => {
    focusOnOpen.current = false
    setOpen(false)
    if (restoreFocus) handle.current?.focus({ preventScroll: true })
  }, [])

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

  // A null focusId belongs to the paging button. When the last page arrives,
  // move its focus to the first newly available prompt before handling more keys.
  const pinnedFocus = focusId === null ? prompts[0]?.id : focusId || activeId || prompts[0]?.id
  const leavingPager = open && focusId === null && !hasOlder && prompts.length > 0
  useLayoutEffect(() => {
    const list = panel.current
    if (!open || !list) return
    // Focusing the paging button must keep it under the pointer through mouseup.
    if (hasOlder && document.activeElement === list.querySelector('.chat-prompt-older')) {
      list.scrollTop = 0
      return
    }
    const row = pinnedFocus ? list.querySelector(`[data-prompt-id="${CSS.escape(pinnedFocus)}"]`) : list.querySelector('button')
    if (!row) return
    // scrollIntoView would also scroll ancestors when the user is only previewing a prompt.
    const top = row.offsetTop
    if (top < list.scrollTop) list.scrollTop = top
    else if (top + row.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = top + row.offsetHeight - list.clientHeight
    if (focusOnOpen.current || leavingPager) {
      focusOnOpen.current = false
      row.focus({ preventScroll: true })
    }
  }, [open, pinnedFocus, leavingPager, hasOlder])

  const pin = () => {
    if (open) return close(true)
    focusOnOpen.current = true
    setFocusId(activeId || prompts[0]?.id || '')
    setOpen(true)
  }
  const jump = useCallback((id, smooth = true) => {
    const list = listRef.current
    const row = rows.current.find((item) => item.dataset.messageId === id)
    if (!row || !list?.contains(row)) return
    cancelAnimationFrame(jumpFrame.current)
    const delta = row.getBoundingClientRect().top - list.getBoundingClientRect().top
    const { start, top } = promptJumpPlan(list, delta, smooth && !window.matchMedia('(prefers-reduced-motion: reduce)').matches)
    const began = performance.now()
    // 写完记录真实偏移（缩放时会取整）。用户滚轮、触控、分页等改了位置就立刻让出控制权。
    const advance = (now) => {
      const t = Math.min(1, Math.max(0, (now - began) / 200))
      onJump(top + (start - top) * (1 - t) ** 3)
      selected.current = { id, row, top: list.scrollTop }
      if (t < 1 && Math.abs(list.scrollTop - top) >= 1) {
        jumpFrame.current = requestAnimationFrame((time) => {
          if (list.scrollTop === selected.current?.top) advance(time)
        })
      }
    }
    advance(began)
    setActiveId(id)
    if (open) close(true)
  }, [listRef, onJump, open, close])
  const onListKey = (event) => {
    if (!['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'].includes(event.key) || event.nativeEvent.isComposing) return
    const buttons = Array.from(panel.current.querySelectorAll('button:not(:disabled)'))
    const index = buttons.indexOf(document.activeElement)
    let next = index + (event.key === 'ArrowDown' ? 1 : -1)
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

  return (
    <nav ref={root} className="chat-prompt-rail" aria-label="本次对话的提问" data-no-chat-focus
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) close() }}>
      <div className="chat-prompt-gutter" onContextMenu={(event) => {
        event.preventDefault()
        event.stopPropagation()
        if (!open) pin()
      }}>
        <button type="button" ref={handle} className="chat-prompt-handle" aria-label="查看本次对话的提问"
          aria-controls={panelId} aria-expanded={open} onClick={pin}
          onKeyDown={(event) => { if (event.key === 'ArrowDown') { event.preventDefault(); pin() } }}>
          {dots.map((index) => <span key={index} aria-hidden="true" className="chat-prompt-tick"
            data-active={index === activeIndex || undefined} />)}
          {!prompts.length && <span aria-hidden="true" className="chat-prompt-tick" />}
        </button>
        <ChatPromptTrack prompts={prompts} titles={titles} times={times} transcript={transcript}
          activeIndex={activeIndex} paneHeight={height} onSelect={jump} listOpen={open} onOpenList={pin} />
      </div>
      <div ref={panel} id={panelId} className="chat-prompt-panel mica-picker-surface" hidden={!open} onKeyDown={onListKey}>
        {(hasOlder || leavingPager) && <button className="chat-prompt-older mica-picker-row" type="button" aria-disabled={loadingOlder || !hasOlder}
          onFocus={() => setFocusId(null)}
          onClick={(event) => {
            event.currentTarget.focus({ preventScroll: true })
            if (hasOlder && !loadingOlder) void onLoadOlder()
          }}>
          <IconChevronUp size={13} aria-hidden="true" /><span className="mica-picker-meta">{loadingOlder ? '正在加载…' : '加载更早的提问'}</span>
        </button>}
        {historyError && <span className="chat-prompt-error" role="status">{historyError}</span>}
        {open && prompts.map((prompt, index) => <button key={prompt.id} type="button"
          className="chat-prompt-row mica-picker-row" data-prompt-id={prompt.id}
          aria-current={prompt.id === activeId ? 'location' : undefined} tabIndex={prompt.id === pinnedFocus ? 0 : -1}
          title={titles[index]} onFocus={() => setFocusId(prompt.id)} onClick={() => jump(prompt.id)}>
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
      </div>
    </nav>
  )
})
