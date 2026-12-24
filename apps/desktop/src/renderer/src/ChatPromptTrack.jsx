import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  PROMPT_TICK_HEIGHT as STEP,
  promptRailWindow
} from './chat-conversation-nav'

// 参考 Percho 的 MessageRail：命中区域不随横线伸缩；阅读、悬停和拖动是三件事。
// 鼠标悬停稍停就打开右侧完整提问列表（由 Timeline 持有开合与焦点），拖动连续定位，单击跳转。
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

  // 列表一旦打开，待开计时与 hot 都交回列表：指针在轨道上移动只更新列表的定位行。
  useEffect(() => {
    if (listOpen) {
      clearTimeout(timer.current)
      setHot(-1)
    }
  }, [listOpen])

  // 稍停 140ms 才展开列表：快速划过轨道只伸展横线，不弹面板；停在哪一格就从哪一格打开。
  const scheduleHover = (index) => {
    clearTimeout(timer.current)
    timer.current = setTimeout(() => {
      timer.current = 0
      if (!press.current && prompts[index]) onOpenList('hover', prompts[index].id)
    }, 140)
  }

  const pointAt = (el, y) => {
    pointerY.current = y
    const local = Math.max(0, Math.min(height - 1, y - el.getBoundingClientRect().top))
    const index = Math.max(0, Math.min(count - 1, Math.floor((el.scrollTop + local) / STEP)))
    setHot(index)
    const drag = press.current
    if (drag && drag.index !== index) {
      drag.index = index
      drag.moved = true
      onSelect(prompts[index].id, false)
      if (listOpen) onOpenList('hover', prompts[index].id)
    } else if (!drag && listOpen) {
      onOpenList('hover', prompts[index].id)
    }
    return index
  }
  const enter = (event) => {
    if (event.pointerType !== 'mouse' || event.buttons) return
    clearTimeout(timer.current)
    const index = pointAt(event.currentTarget, event.clientY)
    if (!listOpen) scheduleHover(index)
  }
  const leave = () => {
    if (press.current) return
    clearTimeout(timer.current)
    pointerY.current = null
    setHot(-1)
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
    if (event.type !== 'pointerup') return leave()
    // 拖动过程中已经逐格定位，松开时不能触发起点的 click 再跳回去。
    if (!event.currentTarget.matches(':hover')) return leave()
    if (!drag.moved && prompts[drag.index]) onSelect(prompts[drag.index].id)
  }

  if (!count) return null
  return (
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
        if (event.pointerType !== 'mouse') return
        if (pointerY.current !== null) {
          const index = pointAt(event.currentTarget, event.clientY)
          if (!listOpen && !press.current) scheduleHover(index)
        } else enter(event)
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
  )
}
