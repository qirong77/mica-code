import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArcoAction, clickCameFromTextSelection } from '@mica-config-ui/web'

/**
 * 悬浮菜单的壳与行。资源管理器、源代码管理、Git 变更树都用它，样式因此天然一致
 * （浮层只有一套皮肤：与 `.mica-menu` / `.mica-picker-surface` 同一份底色、1px 描边、
 * 6px 圆角与投影；行高 28px）。
 */
export function FloatingMenu({
  x,
  y,
  minWidth,
  onClose,
  ignoreSelector,
  placement = 'below',
  children
}) {
  const ref = useRef(null)
  const [pos, setPos] = useState({ x, y })
  useEffect(() => {
    // 常驻按钮自己负责开合：按压事件不关菜单，否则按下即关、点开又被重新打开，无法收起
    const close = (event) => {
      if (ignoreSelector && event.target?.closest?.(ignoreSelector)) return
      onClose()
    }
    const keydown = (event) => event.key === 'Escape' && onClose()
    window.addEventListener('pointerdown', close)
    window.addEventListener('blur', close)
    window.addEventListener('keydown', keydown)
    return () => {
      window.removeEventListener('pointerdown', close)
      window.removeEventListener('blur', close)
      window.removeEventListener('keydown', keydown)
    }
  }, [ignoreSelector, onClose])
  useLayoutEffect(() => {
    if (!ref.current) return
    const w = ref.current.offsetWidth
    const h = ref.current.offsetHeight
    let px = x
    // `above`：y 给的是触发按钮的上沿，菜单整体摆到它上面（留 6px）。输入框上方那排
    // 快捷按钮往下开就会压住输入框，而菜单高度只有渲染完才知道，所以只能在这里算。
    let py = placement === 'above' ? y - h - 6 : y
    if (px + w > window.innerWidth - 4) px = Math.max(4, window.innerWidth - w - 4)
    if (py < 4) py = placement === 'above' ? y + 6 : 4
    if (py + h > window.innerHeight - 4) py = Math.max(4, window.innerHeight - h - 4)
    setPos({ x: px, y: py })
  }, [x, y, placement])
  return (
    <div
      ref={ref}
      className="floating-menu mica-picker-surface fixed z-[10000] p-1"
      style={{ left: pos.x, top: pos.y, minWidth }}
      role="menu"
      onPointerDown={(event) => event.stopPropagation()}
    >
      {children}
    </div>
  )
}

export function MenuSeparator() {
  return <div className="mx-1 my-1 h-px bg-overlay-strong" />
}

export function MenuItem({ icon: Icon, label, hint, title, danger, disabled, onClick }) {
  return (
    <ArcoAction
      type="button"
      role="menuitem"
      disabled={disabled}
      title={title}
      tone={danger ? 'danger' : undefined}
      className="flex h-7 w-full items-center gap-2 px-2 mica-arco-row text-left text-[13px] select-text"
      onClick={(event) => {
        // 菜单行文字可拖选，松手不执行动作。
        if (clickCameFromTextSelection(event)) return
        onClick?.(event)
      }}
    >
      {/* 图标槽固定占位：插件给的条目没有图标名，少一个图标不该让行高或缩进变样，
          更不该让整份菜单崩掉。 */}
      <span className="grid w-4 shrink-0 place-items-center">
        {Icon ? <Icon size={14} className="shrink-0 opacity-75" /> : null}
      </span>
      <span className="flex-1 truncate">{label}</span>
      {hint && <span className="shrink-0 text-[11px] text-fg-dim">{hint}</span>}
    </ArcoAction>
  )
}
