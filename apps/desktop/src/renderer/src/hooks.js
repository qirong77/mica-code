import { useCallback, useEffect, useRef, useState } from 'react'
import { syncVisualViewport } from './viewport-sync'

/** 移动端断点：< 768px 时 shell 从三栏网格切换为单栏 + 抽屉 */
export const MOBILE_QUERY = '(max-width: 767px)'
export const CHAT_MOBILE_QUERY =
  `${MOBILE_QUERY}, (pointer: coarse) and (hover: none) and (max-width: 1024px) and (max-height: 500px)`

/** `?layout=mobile` / `?layout=desktop` 可强制布局，便于在大屏上预览紧凑布局 */
function forcedMobileLayout() {
  if (typeof window === 'undefined') return null
  const value = new URLSearchParams(window.location.search).get('layout')
  if (value === 'mobile') return true
  if (value === 'desktop') return false
  return null
}

export function useIsMobile(media = MOBILE_QUERY) {
  const [mobile, setMobile] = useState(
    () => typeof window !== 'undefined' && window.matchMedia(media).matches
  )
  useEffect(() => {
    const query = window.matchMedia(media)
    const onChange = (event) => setMobile(event.matches)
    setMobile(query.matches)
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [media])
  const forced = forcedMobileLayout()
  return forced === null ? mobile : forced
}

/**
 * 把可见视口的高度与位移写到 `--vvh` / `--vvh-top` 上，供窄屏的根容器（app.css 的
 * 移动端块）使用。
 *
 * 软键盘弹起时 iOS Safari 和 Android Chrome 都只缩 visual viewport、不缩布局视口，
 * 高度写死成 100dvh 的容器会把底部内容（对话输入条、终端功能键条）留在键盘下面：
 * 看不见也点不到。`--vvh` 跟着可见区走，键盘弹起时底部自己让上来。
 *
 * 光有高度还不够：iOS 为了让被聚焦的输入框露出来，还会把布局视口整体上移
 * （`visualViewport.offsetTop`）。应用此时已经缩到可见区那么高，不补偿就会整体偏出
 * 屏幕上方、底下空出一块 —— 输入框跑到状态栏底下、中间一片空白。`--vvh-top` 记下这个
 * 位移，根容器按它平移回来（两个值怎么算、什么时候才该补偿见 viewport-metrics.js）。
 */
export function useVisualViewportHeight() {
  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return undefined
    return syncVisualViewport(window, document, CHAT_MOBILE_QUERY)
  }, [])
}

/**
 * 触屏长按等价于右键：只在非鼠标指针下生效，桌面端的右键菜单行为完全不受影响。
 *
 * 计时器挂在元素上（WeakMap）而不是组件 state，因此可以在列表的 render 函数里
 * 按行直接创建，不必为每个节点单独包一个组件。
 */
const longPressTimers = new WeakMap()
const longPressOrigins = new WeakMap()

export function longPressHandlers(onLongPress, { delay = 450, moveThreshold = 12 } = {}) {
  if (!onLongPress) return {}

  const cancel = (event) => {
    const target = event.currentTarget
    const timer = longPressTimers.get(target)
    if (timer) {
      clearTimeout(timer)
      longPressTimers.delete(target)
    }
  }

  return {
    onPointerDown(event) {
      if (event.pointerType === 'mouse') return
      const target = event.currentTarget
      cancel(event)
      longPressOrigins.set(target, { x: event.clientX, y: event.clientY })
      longPressTimers.set(
        target,
        setTimeout(() => {
          longPressTimers.delete(target)
          onLongPress(event)
        }, delay)
      )
    },
    onPointerMove(event) {
      const origin = longPressOrigins.get(event.currentTarget)
      if (!origin || !longPressTimers.has(event.currentTarget)) return
      if (
        Math.abs(event.clientX - origin.x) > moveThreshold ||
        Math.abs(event.clientY - origin.y) > moveThreshold
      ) {
        cancel(event)
      }
    },
    onPointerUp: cancel,
    onPointerCancel: cancel,
    onPointerLeave: cancel,
    onDragStart: cancel
  }
}

export function useLatest(value) {
  const ref = useRef(value)
  ref.current = value
  return ref
}

/**
 * 可拖拽的侧栏宽度（鼠标拖动、方向键微调、双击复位），宽度存 `localStorage`。
 *
 * `side` 是侧栏停在容器的哪一边：`left`（默认）宽 = 指针 x − 容器左边，`right` 是右侧停靠
 * （对话右侧的计划侧栏）宽 = 容器右边 − 指针 x；方向键的含义同样跟着翻过来。
 */
export function usePaneWidth({ storageKey, initial, min, minRight, containerRef, onLayout, side = 'left' }) {
  const saved = Number(localStorage.getItem(storageKey))
  const [width, setWidth] = useState(Number.isFinite(saved) && saved > 0 ? saved : initial)
  const [resizing, setResizing] = useState(false)

  const clamp = useCallback(
    (value) => {
      const available = containerRef.current?.clientWidth || value + minRight
      return Math.round(Math.min(Math.max(value, min), Math.max(min, available - minRight)))
    },
    [containerRef, min, minRight]
  )

  const resize = useCallback(
    (clientX, persist = false) => {
      const rect = containerRef.current?.getBoundingClientRect()
      const next = clamp(side === 'right' ? (rect?.right || 0) - clientX : clientX - (rect?.left || 0))
      setWidth(next)
      if (persist) localStorage.setItem(storageKey, String(next))
      requestAnimationFrame(() => onLayout?.())
    },
    [clamp, containerRef, onLayout, side, storageKey]
  )

  useEffect(() => {
    if (!resizing) return undefined
    document.body.classList.add('is-resizing')
    return () => document.body.classList.remove('is-resizing')
  }, [resizing])

  useEffect(() => {
    const container = containerRef.current
    if (!container) return undefined
    const observer = new ResizeObserver(() => setWidth((current) => clamp(current)))
    observer.observe(container)
    return () => observer.disconnect()
  }, [clamp, containerRef])

  const separatorProps = {
    'data-resizing': resizing,
    onPointerDown(event) {
      if (event.button !== 0) return
      event.preventDefault()
      event.currentTarget.setPointerCapture(event.pointerId)
      setResizing(true)
    },
    onPointerMove(event) {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) resize(event.clientX)
    },
    onPointerUp(event) {
      if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
      resize(event.clientX, true)
      event.currentTarget.releasePointerCapture(event.pointerId)
      setResizing(false)
    },
    onPointerCancel(event) {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
      setResizing(false)
    },
    onDoubleClick() {
      setWidth(initial)
      localStorage.setItem(storageKey, String(initial))
      requestAnimationFrame(() => onLayout?.())
    },
    onKeyDown(event) {
      if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return
      event.preventDefault()
      const delta = event.key === 'ArrowLeft' ? -16 : 16
      const next = clamp(width + (side === 'right' ? -delta : delta))
      setWidth(next)
      localStorage.setItem(storageKey, String(next))
      requestAnimationFrame(() => onLayout?.())
    }
  }

  return { width: clamp(width), separatorProps }
}
