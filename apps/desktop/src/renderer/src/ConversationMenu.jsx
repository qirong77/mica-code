import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArcoAction } from '@mica-config-ui/web'

/** 贴着指针开，越界时退回窗口内；留给边缘 4px。 */
export function conversationMenuPosition(x, y, w, h, viewportWidth, viewportHeight) {
  let px = x
  let py = y
  if (px + w > viewportWidth - 4) px = Math.max(4, viewportWidth - w - 4)
  if (py + h > viewportHeight - 4) py = Math.max(4, viewportHeight - h - 4)
  return { x: px, y: py }
}

/**
 * 右键动作菜单的表面 —— 主会话正文的右键菜单就是它，会话侧栏 / 列表只能复用它，
 * 不要另写一套皮肤。定位、点外关闭与 Esc 关闭都收在这里，调用方只管给锚点和行。
 *
 * 表面是纵向 flex，宽度由最宽的一行内容决定：`w-full` 的行负责铺满，不会被撑成
 * 「一行内联按钮」的宽度、也不会跨到旁边的区域。调用处不要再补 width / padding。
 */
export function ConversationMenu({ x, y, onClose, children }) {
  const ref = useRef(null)
  const [pos, setPos] = useState({ x, y })
  useEffect(() => {
    const close = () => onClose()
    const keydown = (event) => event.key === 'Escape' && onClose()
    window.addEventListener('pointerdown', close)
    window.addEventListener('blur', close)
    window.addEventListener('keydown', keydown)
    return () => {
      window.removeEventListener('pointerdown', close)
      window.removeEventListener('blur', close)
      window.removeEventListener('keydown', keydown)
    }
  }, [onClose])
  useLayoutEffect(() => {
    if (!ref.current) return
    setPos(
      conversationMenuPosition(
        x,
        y,
        ref.current.offsetWidth,
        ref.current.offsetHeight,
        window.innerWidth,
        window.innerHeight
      )
    )
  }, [x, y])
  return (
    <div
      ref={ref}
      className="fixed z-[10000] flex min-w-[220px] flex-col rounded-md border border-line bg-panel/98 p-1 shadow-2xl backdrop-blur"
      style={{ left: pos.x, top: pos.y }}
      role="menu"
      data-no-chat-focus
      onPointerDown={(event) => event.stopPropagation()}
    >
      {children}
    </div>
  )
}

/** 一行动作：图标位固定 16px，标签吃掉剩余宽度，禁用与危险态沿用同一组类。 */
export function ConversationMenuRow({ icon: Icon, leading, label, danger, children, ...props }) {
  return (
    <ArcoAction
      type="button"
      role="menuitem"
      className={`flex h-7 w-full items-center gap-2 px-2 mica-arco-row text-left text-[13px] disabled:opacity-35 ${danger ? '' : ' '}`}
      {...props}
    >
      <span className="grid w-4 shrink-0 place-items-center">
        {leading ?? (Icon ? <Icon size={14} className="shrink-0 opacity-75" /> : null)}
      </span>
      {children ?? <span className="flex-1">{label}</span>}
    </ArcoAction>
  )
}

export function ConversationMenuSeparator() {
  return <div className="mx-1 my-1 h-px bg-overlay-strong" />
}
