import { useLayoutEffect, useRef, useState } from 'react'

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
 * 光标补全浮层：贴着输入框里的当前光标展开（类似编辑器补全），而不是挂在整块底栏上。
 *
 * - 横向：默认左边缘对齐光标，靠近右边缘时整体往左挪，保证 640 的浮层能完整放下；
 * - 纵向：优先在光标上方（不挡正在打的字），上方放不下就翻到下方；两边都矮时选更宽的一侧，
 *   始终贴着光标，不会跳到屏幕顶部。
 */
export function anchoredCaretQuickPickStyle({
  rect,
  viewportWidth,
  viewportHeight,
  align = 'start'
}) {
  const width = Number(viewportWidth) || 0
  const height = Number(viewportHeight) || 0
  if (!rect || width <= 0 || height <= 0) return null
  const preferredWidth = Math.min(640, Math.max(MIN_WIDTH, width - 2 * QUICK_PICK_MARGIN))
  const desiredLeft = align === 'end' ? rect.right : rect.left
  const left = Math.round(
    Math.max(
      QUICK_PICK_MARGIN,
      Math.min(desiredLeft, width - QUICK_PICK_MARGIN - preferredWidth)
    )
  )
  const style = { left, maxWidth: Math.max(0, width - left - QUICK_PICK_MARGIN) }
  const above = rect.top - QUICK_PICK_GAP - QUICK_PICK_MARGIN
  const below = height - rect.bottom - QUICK_PICK_GAP - QUICK_PICK_MARGIN
  if (above >= MIN_HEIGHT || above >= below) {
    style.bottom = Math.round(height - rect.top + QUICK_PICK_GAP)
    style.maxHeight = Math.min(MAX_HEIGHT, Math.max(0, Math.floor(above)))
  } else {
    style.top = Math.round(rect.bottom + QUICK_PICK_GAP)
    style.maxHeight = Math.min(MAX_HEIGHT, Math.max(0, Math.floor(below)))
  }
  return style
}

function sameAnchorStyle(left, right) {
  if (!left || !right) return left === right
  return (
    left.left === right.left &&
    left.top === right.top &&
    left.bottom === right.bottom &&
    left.maxWidth === right.maxWidth &&
    left.maxHeight === right.maxHeight
  )
}

/**
 * 光标锚点：打开时量一次，输入 / 光标移动 / 滚动 / 窗口尺寸变化时重新量。
 * `follow` 由调用方传入任一「内容或位置变了」的值（例如当前查询），用来触发补量一次。
 */
export function useQuickPickCaretAnchor(getRect, { align = 'start', enabled = true, follow = null } = {}) {
  const [style, setStyle] = useState(null)
  const measureRef = useRef(() => {})
  useLayoutEffect(() => {
    if (!enabled || typeof getRect !== 'function') {
      setStyle(null)
      return undefined
    }
    let frame = 0
    const measure = () => {
      frame = 0
      let rect = null
      try {
        rect = getRect()
      } catch {
        rect = null
      }
      const next = anchoredCaretQuickPickStyle({
        rect,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        align
      })
      setStyle((current) => (sameAnchorStyle(current, next) ? current : next))
    }
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure)
    }
    measureRef.current = measure
    measure()
    window.addEventListener('resize', schedule)
    window.addEventListener('scroll', schedule, true)
    document.addEventListener('selectionchange', schedule)
    return () => {
      if (frame) cancelAnimationFrame(frame)
      measureRef.current = () => {}
      window.removeEventListener('resize', schedule)
      window.removeEventListener('scroll', schedule, true)
      document.removeEventListener('selectionchange', schedule)
    }
  }, [align, enabled, getRect])
  useLayoutEffect(() => {
    if (enabled) measureRef.current()
  }, [enabled, follow])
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
