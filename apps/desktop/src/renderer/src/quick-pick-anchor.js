import { useLayoutEffect, useState } from 'react'

/** 面板与窗口边缘之间至少留出的距离（px）。 */
export const QUICK_PICK_MARGIN = 8
/** 面板与触发按钮之间的空隙（px）：贴太近会盖住按钮本身。 */
export const QUICK_PICK_GAP = 6
/** 面板再窄也要留出的宽度 / 再矮也要留出的高度（px）。 */
const MIN_WIDTH = 240
const MIN_HEIGHT = 120
const MAX_HEIGHT = 360

/**
 * 把 quick pick 面板摆到触发按钮的**上方**，让「分支切换」「项目切换」这类
 * 从底栏打开的面板出现在鼠标附近，而不是跑到屏幕顶部居中。
 *
 * - `align: 'start'`：面板左边缘与按钮左边缘对齐（左下角的分支按钮）。
 * - `align: 'end'`：面板右边缘与按钮右边缘对齐（右下角的目录按钮）。
 *
 * 优先向上展开。上方放不下时改用下方，两侧都很矮时使用视口内可用高度。
 */
export function anchoredQuickPickStyle({ rect, viewportWidth, viewportHeight, align = 'start' }) {
  const width = Number(viewportWidth) || 0
  const height = Number(viewportHeight) || 0
  if (!rect || width <= 0 || height <= 0) return null
  const fromEnd = align === 'end'
  const inset = Math.round(Math.max(QUICK_PICK_MARGIN,
    Math.min(fromEnd ? width - rect.right : rect.left, width - QUICK_PICK_MARGIN - MIN_WIDTH)))
  const style = { [fromEnd ? 'right' : 'left']: inset, maxWidth: Math.max(0, width - inset - QUICK_PICK_MARGIN) }
  const above = rect.top - QUICK_PICK_GAP - QUICK_PICK_MARGIN
  const below = height - rect.bottom - QUICK_PICK_GAP - QUICK_PICK_MARGIN
  if (above >= MIN_HEIGHT) {
    style.bottom = Math.round(height - rect.top + QUICK_PICK_GAP)
    style.maxHeight = Math.min(MAX_HEIGHT, Math.floor(above))
  } else if (below >= MIN_HEIGHT) {
    style.top = Math.round(rect.bottom + QUICK_PICK_GAP)
    style.maxHeight = Math.min(MAX_HEIGHT, Math.floor(below))
  } else {
    style.top = QUICK_PICK_MARGIN
    style.maxHeight = Math.max(0, height - 2 * QUICK_PICK_MARGIN)
  }
  return style
}

/**
 * 打开期间跟随触发按钮定位：打开时量一次，窗口尺寸变化时重量。
 *
 * 快捷按钮异步到达或工具栏换行时，已经打开的面板也要跟随触发按钮。
 */
export function useQuickPickAnchor(anchorRef, { align = 'start', enabled = true } = {}) {
  const [style, setStyle] = useState(null)
  useLayoutEffect(() => {
    if (!enabled) {
      setStyle(null)
      return undefined
    }
    const measure = () => {
      const anchor = anchorRef?.current
      if (!anchor) {
        setStyle(null)
        return
      }
      // 补全层在移动端位于随键盘缩小、平移的 #root 内，按同一坐标系算上方空间。
      const root = anchor.closest('.main-chat.is-mobile')?.closest('#root')
      const viewport = root?.getBoundingClientRect()
      const rect = anchor.getBoundingClientRect()
      setStyle(
        anchoredQuickPickStyle({
          rect: viewport
            ? { left: rect.left, right: rect.right, top: rect.top - viewport.top, bottom: rect.bottom - viewport.top }
            : rect,
          viewportWidth: window.innerWidth,
          viewportHeight: viewport?.height ?? window.innerHeight,
          align
        })
      )
    }
    measure()
    const toolbar = anchorRef?.current?.closest('.chat-workspace-toolbar')
    const observer = anchorRef?.current && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null
    if (observer) {
      observer.observe(anchorRef.current)
      const root = anchorRef.current.closest('.main-chat.is-mobile')?.closest('#root')
      if (root) observer.observe(root)
    }
    if (toolbar) {
      observer?.observe(toolbar)
      toolbar.addEventListener('scroll', measure, { passive: true })
    }
    window.addEventListener('resize', measure)
    return () => {
      window.removeEventListener('resize', measure)
      observer?.disconnect()
      toolbar?.removeEventListener('scroll', measure)
    }
  }, [align, anchorRef, enabled])
  return style
}
