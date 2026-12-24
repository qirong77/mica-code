import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArcoAction, clickCameFromTextSelection } from '@mica-config-ui/web'

/** 贴着指针开，越界时退回窗口内；留给边缘 4px。 */
export function conversationMenuPosition(x, y, w, h, viewportWidth, viewportHeight) {
  let px = x
  let py = y
  if (px + w > viewportWidth - 4) px = Math.max(4, viewportWidth - w - 4)
  if (py + h > viewportHeight - 4) py = Math.max(4, viewportHeight - h - 4)
  return { x: px, y: py }
}

/**
 * 二级菜单贴着父行展开：默认在右侧，放不下翻到左侧；纵向与父行顶对齐，底部越界时往上收。
 * `anchor` 是父行的 `getBoundingClientRect()` 形状（left / right / top）。
 */
export function submenuPosition(anchor, w, h, viewportWidth, viewportHeight) {
  const gap = 4
  let px = anchor.right + gap
  if (px + w > viewportWidth - 4) px = Math.max(4, anchor.left - w - gap)
  let py = anchor.top
  if (py + h > viewportHeight - 4) py = Math.max(4, viewportHeight - h - 4)
  return { x: px, y: py }
}

/**
 * 菜单表面的统一样式：根菜单与二级菜单共用浮层那一套皮肤（`.mica-picker-surface`：
 * 画布底、1px 描边、6px 圆角与浅投影），与 `FloatingMenu` / Arco 菜单同色同形。
 * 位置、层级与最小宽度由调用处补。
 */
export const conversationMenuSurface =
  'conversation-menu-surface fixed flex flex-col mica-picker-surface p-1'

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
      className={`${conversationMenuSurface} z-[10000] min-w-[220px]`}
      style={{ left: pos.x, top: pos.y }}
      role="menu"
      onPointerDown={(event) => event.stopPropagation()}
    >
      {children}
    </div>
  )
}

/**
 * 一行动作：图标位固定 16px，标签吃掉剩余宽度，禁用与危险态沿用同一组类。
 *
 * `iconOnly` 给行尾的纯图标动作（例如二级菜单里每行右侧的删除）：只留居中的图标格，
 * 不画文字位，宽度 28px。其余排版与普通行同一份皮肤。
 */
export function ConversationMenuRow({
  icon: Icon,
  leading,
  label,
  hint,
  danger,
  children,
  className = '',
  iconOnly = false,
  onClick,
  ...props
}) {
  // danger 是调用方的语义标记（删除类动作），不落成 DOM 属性。
  void danger
  return (
    <ArcoAction
      type="button"
      role="menuitem"
      className={`flex h-7 ${iconOnly ? 'w-7 justify-center' : 'w-full gap-2 px-2'} items-center mica-arco-row text-left text-[13px] select-text disabled:opacity-35${className ? ` ${className}` : ''}`}
      onClick={(event) => {
        // 菜单行文字可拖选，松手不执行动作（含行尾纯图标删除行，detail 0 的键盘触发不受影响）。
        if (clickCameFromTextSelection(event)) return
        onClick?.(event)
      }}
      {...props}
    >
      <span className="grid w-4 shrink-0 place-items-center">
        {leading ?? (Icon ? <Icon size={14} className="shrink-0 opacity-75" /> : null)}
      </span>
      {iconOnly ? null : (children ?? <span className="flex-1">{label}</span>)}
      {!iconOnly && hint ? (
        <span className="ml-2 shrink-0 text-[11px] font-normal tracking-wide text-fg-muted">
          {hint}
        </span>
      ) : null}
    </ArcoAction>
  )
}

export function ConversationMenuSeparator() {
  return <div className="mx-1 my-1 h-px bg-overlay-strong" />
}
