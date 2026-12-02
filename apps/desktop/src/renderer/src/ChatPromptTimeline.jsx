import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { IconChevronUp } from '@tabler/icons-react'
import { conversationAnchorIndex, timelineDotIndices } from './chat-conversation-nav'
import { splitUserMessageImages } from './chat-paths'
import { promptTimeLabel } from './chat-message-time'

function promptTitle(message) {
  const { images, text } = splitUserMessageImages(message.text)
  const firstLine = text.trimStart().split('\n', 1)[0].trim()
  const label = images[0]?.alt
  const imageTitle = label && label !== 'Image' ? label : '图片'
  return firstLine || (images.length ? imageTitle : '用户消息')
}

/** The gutter and flyout share a hover surface. Only an explicit jump scrolls the transcript. */
export const ChatPromptTimeline = memo(function ChatPromptTimeline({
  prompts, listRef, onJump, hasOlder, loadingOlder, historyError, onLoadOlder
}) {
  const panelId = useId()
  const root = useRef(null)
  const handle = useRef(null)
  const panel = useRef(null)
  const rows = useRef([])
  const selected = useRef(null)
  const [mode, setMode] = useState('closed')
  const [activeId, setActiveId] = useState('')
  const [previewId, setPreviewId] = useState('')
  const [focusId, setFocusId] = useState('')
  const [height, setHeight] = useState(0)
  const focusOnOpen = useRef(false)
  const titles = useMemo(() => prompts.map(promptTitle), [prompts])
  // 每条的本地时刻只算一次：列表可能几十条，别在渲染里重复解析。
  const times = useMemo(() => prompts.map((prompt) => promptTimeLabel(prompt.sentAt)), [prompts])
  const activeIndex = prompts.findIndex((prompt) => prompt.id === activeId)
  const dots = useMemo(() => timelineDotIndices(prompts.length, height, activeIndex), [prompts.length, height, activeIndex])
  const open = mode !== 'closed'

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
      if (choice && Math.abs(list.scrollTop - choice.top) < 1 && rows.current.some((row) => row.dataset.messageId === choice.id)) {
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

  const close = (restoreFocus = false) => {
    focusOnOpen.current = false
    setMode('closed')
    setPreviewId('')
    if (restoreFocus) handle.current?.focus({ preventScroll: true })
  }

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
  }, [open])

  // A null focusId belongs to the paging button. When the last page arrives,
  // move its focus to the first newly available prompt before handling more keys.
  const pinnedFocus = focusId === null ? prompts[0]?.id : focusId || activeId || prompts[0]?.id
  const leavingPager = mode === 'pinned' && focusId === null && !hasOlder && prompts.length > 0
  useLayoutEffect(() => {
    const list = panel.current
    if (!open || !list) return
    // Focusing the paging button must keep it under the pointer through mouseup.
    if (hasOlder && document.activeElement === list.querySelector('.chat-prompt-older')) {
      list.scrollTop = 0
      return
    }
    const id = leavingPager ? pinnedFocus : previewId || (mode === 'pinned' ? pinnedFocus : activeId)
    const row = id ? list.querySelector(`[data-prompt-id="${CSS.escape(id)}"]`) : list.querySelector('button')
    if (!row) return
    // scrollIntoView would also scroll ancestors when the user is only previewing a prompt.
    const top = row.offsetTop
    if (top < list.scrollTop) list.scrollTop = top
    else if (top + row.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = top + row.offsetHeight - list.clientHeight
    if (focusOnOpen.current || leavingPager) {
      focusOnOpen.current = false
      row.focus({ preventScroll: true })
    }
  }, [open, mode, pinnedFocus, previewId, activeId, leavingPager, hasOlder])

  const pin = () => {
    if (mode === 'pinned') return close(true)
    focusOnOpen.current = true
    setFocusId(previewId || activeId || prompts[0]?.id || '')
    setMode('pinned')
  }
  const jump = (id) => {
    const row = rows.current.find((item) => item.dataset.messageId === id)
    if (!row) return
    onJump(row)
    selected.current = { id, top: listRef.current.scrollTop }
    setActiveId(id)
    close(true)
  }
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
    setPreviewId('')
    buttons[Math.max(0, Math.min(next, buttons.length - 1))]?.focus({ preventScroll: true })
  }

  return (
    <nav ref={root} className="chat-prompt-rail" aria-label="本次对话的提问" data-no-chat-focus
      onPointerEnter={(event) => { if (event.pointerType !== 'touch') setMode((value) => value === 'closed' ? 'hover' : value) }}
      onPointerLeave={() => { setPreviewId(''); setMode((value) => value === 'hover' ? 'closed' : value) }}
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) close() }}>
      <button type="button" ref={handle} className="chat-prompt-handle" aria-label="查看本次对话的提问"
        aria-controls={panelId} aria-expanded={open} onClick={pin}
        onKeyDown={(event) => { if (event.key === 'ArrowDown') { event.preventDefault(); pin() } }}>
        {dots.map((index) => <span key={index} aria-hidden="true" className="chat-prompt-tick"
          data-active={index === activeIndex || undefined} data-preview={prompts[index].id === previewId || undefined}
          onPointerEnter={(event) => { if (event.pointerType !== 'touch') setPreviewId(prompts[index].id) }} />)}
        {!prompts.length && <IconChevronUp size={12} aria-hidden="true" />}
      </button>
      <div ref={panel} id={panelId} className="chat-prompt-panel mica-picker-surface" hidden={!open} onKeyDown={onListKey}>
        {(hasOlder || leavingPager) && <button className="chat-prompt-older mica-picker-row" type="button" aria-disabled={loadingOlder || !hasOlder}
          onFocus={() => { setFocusId(null); setPreviewId(''); setMode('pinned') }}
          onClick={(event) => {
            event.currentTarget.focus({ preventScroll: true })
            if (hasOlder && !loadingOlder) void onLoadOlder()
          }}>
          <IconChevronUp size={13} aria-hidden="true" /><span className="mica-picker-meta">{loadingOlder ? '正在加载…' : '加载更早的提问'}</span>
        </button>}
        {historyError && <span className="chat-prompt-error" role="status">{historyError}</span>}
        {open && prompts.map((prompt, index) => <button key={prompt.id} type="button"
          className={`chat-prompt-row mica-picker-row${previewId === prompt.id ? ' is-highlighted' : ''}`} data-prompt-id={prompt.id}
          aria-current={prompt.id === activeId ? 'location' : undefined} tabIndex={prompt.id === pinnedFocus ? 0 : -1}
          title={titles[index]} onPointerEnter={(event) => { if (event.pointerType !== 'touch') setPreviewId(prompt.id) }}
          onFocus={() => { setFocusId(prompt.id); setMode('pinned') }} onClick={() => jump(prompt.id)}>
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
