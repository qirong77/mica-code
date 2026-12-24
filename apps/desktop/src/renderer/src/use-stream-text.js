import { useLayoutEffect, useRef, useReducer } from 'react'

// 仅在可见、连续的小批量追加时分帧显示。普通 token 直接渲染，一批最多分三帧。
export function frameText(previous, target) {
  const pending = target.length - previous.length
  if (pending < 12 || pending > 240 || !target.startsWith(previous)) return target
  const end = previous.length + Math.ceil(pending * 0.8)
  const next = target.charCodeAt(end)
  if ((next >= 0xdc00 && next <= 0xdfff) || next === 0x200d || next === 0xfe0f) return target
  return target.slice(0, end)
}

export function useStreamText(text, active) {
  const shown = useRef(text)
  const [, advance] = useReducer((tick) => tick + 1, 0)
  const smooth = active && typeof document !== 'undefined' && !document.hidden &&
    !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  const frame = smooth ? frameText(shown.current, text) : text
  useLayoutEffect(() => {
    shown.current = frame
    if (frame === text) return undefined
    const id = requestAnimationFrame(advance)
    return () => cancelAnimationFrame(id)
  }, [frame, text])
  return frame
}
