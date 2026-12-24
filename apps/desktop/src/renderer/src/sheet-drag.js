// 只从面板标题拖动。正文区的原生滚动、文字选择和标题中的按钮不参与手势。
export function beginSheetDrag(event, close) {
  if (!close || event.pointerType === 'mouse' || !event.isPrimary || event.button !== 0) return
  if (event.target.closest('button, input, a, [role="button"], [role="tab"]')) return
  const header = event.currentTarget
  const panel = header.closest('[data-mobile]')
  if (!panel) return
  const { pointerId, clientY } = event
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  let offset = 0
  function move(next) {
    if (next.pointerId !== pointerId) return
    offset = Math.max(0, next.clientY - clientY)
    if (!reduced) panel.style.translate = `0 ${offset}px`
  }
  function end(next) {
    if (next.pointerId !== pointerId) return
    header.removeEventListener('pointermove', move)
    header.removeEventListener('pointerup', end)
    header.removeEventListener('lostpointercapture', end)
    header.removeEventListener('pointercancel', end)
    panel.removeAttribute('data-dragging')
    panel.style.removeProperty('translate')
    if (next.type === 'pointerup' && offset >= 64) close()
  }
  header.setPointerCapture(pointerId)
  panel.dataset.dragging = 'true'
  header.addEventListener('pointermove', move)
  header.addEventListener('pointerup', end)
  header.addEventListener('pointercancel', end)
  header.addEventListener('lostpointercapture', end)
}
