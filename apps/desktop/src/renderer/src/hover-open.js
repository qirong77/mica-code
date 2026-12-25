import { useCallback, useEffect, useRef, useState } from 'react'

/** 悬停多久才展开：太短会在鼠标扫过工具栏时一路弹面板。 */
export const HOVER_OPEN_DELAY_MS = 120
/** 离开面板多久才收起：留出从按钮移动到面板、以及点进搜索框的时间。 */
export const HOVER_CLOSE_DELAY_MS = 360

const DIALOG_SELECTOR = '.quick-pick-dialog'

/**
 * 悬停展开的判断只取决于指针类型和当前状态，抽成纯函数便于单测。
 * 触屏与笔不需要 hover；已经打开的面板也不该被 hover 再「打开」一次。
 */
export function shouldHoverOpen({ pointerType, enabled, open }) {
  return Boolean(enabled) && !open && pointerType !== 'touch' && pointerType !== 'pen'
}

export function insideHoverPreview(target, trigger) {
  // 事件已命中 DOM。不要在高频 pointermove 里反复测布局。
  return Boolean(target?.closest?.(DIALOG_SELECTOR) || (target && trigger?.contains(target)))
}

function finePointer() {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia('(hover: hover) and (pointer: fine)').matches
}

/**
 * 让「点一下才展开」的选择器按钮同时支持悬停预览。
 *
 * 只负责「悬停打开」这一层，面板本身仍由调用方渲染（项目目录 / Git 分支都是
 * `QuickPickDialog`）。三条收敛规则：
 *
 * - 悬停打开的面板**不抢焦点**：`byHover` 给调用方传下去，面板据此跳过自动聚焦；
 *   否则鼠标只是扫过工具栏，正在写的草稿就丢了焦点。
 * - 指针进入面板（或停在触发按钮上）就不收起；一旦焦点落进面板（点搜索框、Tab 进去）
 *   也视为用户接管，鼠标移开不会把面板关掉。
 * - 其余情况在指针离开后 `HOVER_CLOSE_DELAY_MS` 收起，回到「hover 预览」的语义；
 *   点击打开的面板（`byHover === false`）完全保持原来的行为。
 */
export function useHoverOpen({ enabled = true, open, onOpen, onClose, triggerRef = null }) {
  const [byHover, setByHover] = useState(false)
  const openTimer = useRef(0)
  const closeTimer = useRef(0)
  const latest = useRef({ open, enabled, onOpen, onClose })
  latest.current = { open, enabled, onOpen, onClose }

  const clearOpenTimer = useCallback(() => {
    if (!openTimer.current) return
    window.clearTimeout(openTimer.current)
    openTimer.current = 0
  }, [])
  const clearCloseTimer = useCallback(() => {
    if (!closeTimer.current) return
    window.clearTimeout(closeTimer.current)
    closeTimer.current = 0
  }, [])

  useEffect(
    () => () => {
      clearOpenTimer()
      clearCloseTimer()
    },
    [clearOpenTimer, clearCloseTimer]
  )

  // 面板不是 hover 打开的（点击 / 快捷键），或已经关掉：清掉预览状态与定时器。
  useEffect(() => {
    if (!enabled || open) clearOpenTimer()
    if (open) return
    clearCloseTimer()
    setByHover(false)
  }, [enabled, open, clearOpenTimer, clearCloseTimer])

  useEffect(() => {
    if (!open || !byHover) return undefined
    const onMove = (event) => {
      if (insideHoverPreview(event.target, triggerRef?.current)) return clearCloseTimer()
      // 焦点已经在面板里（正在搜目录 / 分支）：用户接管了，别把面板从他手里收走。
      if (document.activeElement?.closest?.(DIALOG_SELECTOR)) {
        clearCloseTimer()
        return
      }
      if (closeTimer.current) return
      closeTimer.current = window.setTimeout(() => {
        closeTimer.current = 0
        if (!latest.current.open || document.activeElement?.closest?.(DIALOG_SELECTOR)) return
        setByHover(false)
        latest.current.onClose()
      }, HOVER_CLOSE_DELAY_MS)
    }
    document.addEventListener('pointermove', onMove, true)
    return () => {
      document.removeEventListener('pointermove', onMove, true)
      clearCloseTimer()
    }
  }, [open, byHover, clearCloseTimer, triggerRef])

  const hoverProps = {
    onPointerEnter: (event) => {
      if (!shouldHoverOpen({ pointerType: event.pointerType, enabled, open })) return
      if (!finePointer()) return
      clearOpenTimer()
      openTimer.current = window.setTimeout(() => {
        openTimer.current = 0
        if (!latest.current.enabled || latest.current.open) return
        setByHover(true)
        latest.current.onOpen()
      }, HOVER_OPEN_DELAY_MS)
    },
    onPointerDown: clearOpenTimer,
    onPointerCancel: clearOpenTimer,
    onPointerLeave: clearOpenTimer
  }

  /** 点击打开时调用：转成「用户打开」，鼠标再移开也不收。 */
  const pin = useCallback(() => {
    clearOpenTimer()
    clearCloseTimer()
    setByHover(false)
  }, [clearCloseTimer, clearOpenTimer])

  return { byHover, hoverProps, pin }
}
