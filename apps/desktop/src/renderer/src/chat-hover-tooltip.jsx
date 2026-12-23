import { cloneElement, useEffect, useId, useRef, useState } from 'react'
import { ArcoTooltip } from '@mica-config-ui/web'
import { TOOLTIP_CLOSE_DELAY_MS, TOOLTIP_OPEN_DELAY_MS, shouldShowTooltip } from './chat-tooltip'

// Arco handles the portal, positioning, hover delays and staying open over the popup.
// Keep the chat-specific pointer guard so touch and text selection don't open it.
export function ChatTooltip({ children, text, label, enabled = true }) {
  const id = useId()
  const canHover = useRef(false)
  const [open, setOpen] = useState(false)
  const available = shouldShowTooltip({ enabled, text })
  const visible = available && open

  useEffect(() => {
    if (!available) {
      canHover.current = false
      setOpen(false)
    }
  }, [available])

  // The hover anchor need not have keyboard focus when Escape is pressed.
  useEffect(() => {
    if (!visible) return undefined
    const onKeyDown = (event) => {
      if (event.key === 'Escape') setOpen(false)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [visible])

  return (
    <ArcoTooltip
      className="chat-tooltip"
      content={
        <div id={id} className="chat-tooltip-text">
          {label ? <div className="chat-tooltip-label">{label}</div> : null}
          <div className="chat-tooltip-body">{text}</div>
        </div>
      }
      disabled={!available}
      popupVisible={visible}
      onVisibleChange={(next) => setOpen(next && available && canHover.current)}
      position="bl"
      getPopupContainer={() => document.body}
      style={{ maxWidth: 'min(560px, calc(100vw - 24px))', zIndex: 4000 }}
      triggerProps={{
        duration: 0,
        mouseEnterDelay: TOOLTIP_OPEN_DELAY_MS,
        mouseLeaveDelay: TOOLTIP_CLOSE_DELAY_MS,
        containerScrollToClose: true,
        onClickOutside: () => setOpen(false),
        boundaryDistance: { left: 12, top: 12 }
      }}
    >
      {cloneElement(children, {
        onPointerEnter: (event) => {
          canHover.current =
            !event.buttons &&
            shouldShowTooltip({ enabled: available, pointerType: event.pointerType, text })
        },
        onPointerDown: () => {
          canHover.current = false
          setOpen(false)
        },
        'aria-describedby': visible ? id : undefined
      })}
    </ArcoTooltip>
  )
}
