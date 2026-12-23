import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  PROMPT_TICK_HEIGHT as STEP,
  promptRailWindow,
  promptReplyExcerpt
} from './chat-conversation-nav'

// 参考 Percho 的 MessageRail：命中区域不随横线伸缩；阅读、悬停和拖动是三件事。
// 流式回复只更新浮卡，不重绘刻度，更不重新开始计时。
const Ticks = memo(function Ticks({ prompts, titles, activeIndex, hot, start, end }) {
  return (
    <div style={{ height: prompts.length * STEP, paddingTop: start * STEP }}>
      {prompts.slice(start, end).map((prompt, slot) => {
        const index = start + slot
        const distance = hot < 0 ? Infinity : Math.abs(index - hot)
        return (
          <button
            type="button"
            key={prompt.id}
            className="chat-prompt-step"
            tabIndex={-1}
            aria-label={titles[index]}
            aria-current={index === activeIndex ? 'location' : undefined}
            data-index={index}
            data-near={distance <= 3 ? distance : undefined}
          />
        )
      })}
    </div>
  )
})

export function ChatPromptTrack({
  prompts,
  titles,
  times,
  transcript,
  paneHeight,
  activeIndex,
  listOpen,
  onSelect,
  onOpenList
}) {
  const track = useRef(null)
  const press = useRef(null)
  const pointerY = useRef(null)
  const timer = useRef(0)
  const [offset, setOffset] = useState(0)
  const [hot, setHot] = useState(-1)
  const [show, setShow] = useState(false)
  const count = prompts.length
  const { start, end, height, fadeTop, fadeBottom } = promptRailWindow(count, paneHeight, offset)

  // 仅在当前刻度越界时跟随正文。鼠标在轨道上时冻结，避免目标在指针下滑走。
  useLayoutEffect(() => {
    const el = track.current
    if (!el || hot >= 0 || activeIndex < 0) return
    const top = activeIndex * STEP
    const inset = Math.min(2 * STEP, (height - STEP) / 2)
    if (top < el.scrollTop + inset || top + STEP > el.scrollTop + height - inset) {
      el.scrollTop = top - (height - STEP) / 2
    }
    setOffset(el.scrollTop)
  }, [activeIndex, count, height, hot])

  useEffect(() => () => clearTimeout(timer.current), [])

  const dismiss = () => {
    clearTimeout(timer.current)
    pointerY.current = null
    setShow(false)
    setHot(-1)
  }
  useEffect(() => {
    if (listOpen) dismiss()
    if (!show) return
    const escape = (event) => {
      if (event.key === 'Escape' && !event.isComposing) {
        event.stopPropagation()
        dismiss()
      }
    }
    document.addEventListener('keydown', escape, true)
    window.addEventListener('blur', dismiss)
    return () => {
      document.removeEventListener('keydown', escape, true)
      window.removeEventListener('blur', dismiss)
    }
  }, [listOpen, show])

  const pointAt = (el, y) => {
    pointerY.current = y
    const local = Math.max(0, Math.min(height - 1, y - el.getBoundingClientRect().top))
    const index = Math.max(0, Math.min(count - 1, Math.floor((el.scrollTop + local) / STEP)))
    setHot(index)
    const drag = press.current
    if (drag && drag.index !== index) {
      drag.index = index
      drag.moved = true
      setShow(true)
      onSelect(prompts[index].id, false)
    }
    return index
  }
  const enter = (event) => {
    if (listOpen || event.pointerType !== 'mouse' || event.buttons) return
    clearTimeout(timer.current)
    pointAt(event.currentTarget, event.clientY)
    if (!show) timer.current = setTimeout(() => setShow(true), 140)
  }
  const leave = () => {
    if (press.current) return
    clearTimeout(timer.current)
    pointerY.current = null
    if (show) timer.current = setTimeout(dismiss, 180)
    else setHot(-1)
  }
  const begin = (event) => {
    if (event.button !== 0 || !event.isPrimary || event.pointerType !== 'mouse') return
    const el = event.currentTarget
    el.setPointerCapture(event.pointerId)
    press.current = { id: event.pointerId, index: pointAt(el, event.clientY), moved: false }
  }
  const endPress = (event) => {
    const drag = press.current
    if (!drag || drag.id !== event.pointerId) return
    press.current = null
    if (event.type !== 'pointerup') return dismiss()
    // 拖动过程中已经逐格定位，松开时不能触发起点的 click 再跳回去。
    if (!event.currentTarget.matches(':hover')) return leave()
    if (!drag.moved && prompts[drag.index]) onSelect(prompts[drag.index].id)
  }

  if (!count) return null
  const preview = show && !listOpen && prompts[hot]
  const reply = preview && promptReplyExcerpt(transcript, preview)
  // 保留浮卡节点，只平移锚点；短视口上下各留半张卡，不侵入输入框。
  const reach = Math.max(0, (paneHeight - 116) / 2)
  const anchor = (hot + 0.5) * STEP - offset - height / 2
  return (
    <>
      <div
        ref={track}
        className="chat-prompt-track"
        style={{ height, '--prompt-step': `${STEP}px` }}
        data-fade-top={fadeTop || undefined}
        data-fade-bottom={fadeBottom || undefined}
        onScroll={(event) => {
          setOffset(event.currentTarget.scrollTop)
          if (pointerY.current !== null) pointAt(event.currentTarget, pointerY.current)
        }}
        onPointerEnter={enter}
        onPointerLeave={leave}
        onPointerMove={(event) => {
          if (pointerY.current !== null) pointAt(event.currentTarget, event.clientY)
          else if (!listOpen) enter(event)
        }}
        onMouseDown={(event) => event.preventDefault()}
        onPointerDown={begin}
        onPointerUp={endPress}
        onPointerCancel={endPress}
        onLostPointerCapture={endPress}
        onClick={(event) => {
          if (event.nativeEvent.pointerType === 'touch' || event.nativeEvent.pointerType === 'pen')
            onOpenList()
          else if (!event.detail && event.target.dataset.index)
            onSelect(prompts[event.target.dataset.index].id)
        }}
      >
        <Ticks
          prompts={prompts}
          titles={titles}
          activeIndex={activeIndex}
          hot={hot}
          start={start}
          end={end}
        />
      </div>
      {preview && (
        <div
          className="chat-prompt-anchor"
          style={{ transform: `translateY(${Math.max(-reach, Math.min(reach, anchor))}px)` }}
        >
          <div
            className="chat-prompt-preview mica-picker-surface"
            role="tooltip"
            style={{ maxHeight: paneHeight - 8 }}
          >
            <div className="chat-prompt-caption">
              <strong className="mica-picker-label">{titles[hot]}</strong>
              {times[hot] && (
                <span className="chat-prompt-time mica-picker-meta">{times[hot].label}</span>
              )}
            </div>
            {reply && <p>{reply}</p>}
          </div>
        </div>
      )}
    </>
  )
}
