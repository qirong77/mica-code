import { useLayoutEffect, useMemo, useSyncExternalStore } from 'react'

// 每棵树一个手势状态。按下只记住已显示的数据引用，不扫描 DOM，也不要求整棵树重渲染。
// 原生拖动在 dragstart 后会收到 pointercancel，需由 drag 状态接管到 dragend。
export function createSessionLayoutHold(host = globalThis.window) {
  let snapshot = null
  let detach = null
  let busy = false
  let frame = null
  let notify = null

  function cancelRelease() {
    if (frame !== null) host.cancelAnimationFrame(frame)
    frame = null
  }

  function releaseAfterClick() {
    if (!snapshot || busy || detach || frame !== null) return
    frame = host.requestAnimationFrame(() => {
      frame = null
      snapshot = null
      notify?.()
    })
  }

  function capture(event, current) {
    const { target, currentTarget, pointerId, key } = event
    if (event.defaultPrevented || !currentTarget.contains(target)) return
    if (target.closest('input, textarea, [contenteditable], .session-tree-toolbar')) return
    if (!target.closest('.session-tree-row, .session-tree-section')) return
    const keyboard = event.type === 'keydown'
    if (keyboard) {
      if (event.repeat || !['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(key)) return
    } else if (!event.isPrimary || ![0, 2].includes(event.button)) return

    cancelRelease()
    detach?.()
    snapshot ??= current
    const events = keyboard ? ['keyup'] : ['pointerup', 'pointercancel']
    const end = (up) => {
      if (up.type !== 'blur' && (keyboard ? up.key !== key : up.pointerId !== pointerId)) return
      detach()
      releaseAfterClick()
    }
    for (const name of events) host.addEventListener(name, end, true)
    // 只接收窗口本身的失焦。捕获子节点 blur 会在搜索框把焦点交给行时提前解锁。
    host.addEventListener('blur', end)
    detach = () => {
      for (const name of events) host.removeEventListener(name, end, true)
      host.removeEventListener('blur', end)
      detach = null
    }
  }

  return {
    capture,
    read: (current) => snapshot ?? current,
    setBusy(value) {
      busy = value
      if (busy) cancelRelease()
      else releaseAfterClick()
    },
    subscribe(listener) {
      notify = listener
      return () => {
        detach?.()
        cancelRelease()
        snapshot = null
        notify = null
      }
    }
  }
}

export function useSessionLayout(current, { busy, scope }) {
  // 机器、时间档等筛选改变时，直接切到新范围且清掉旧范围监听。
  const hold = useMemo(() => createSessionLayoutHold(), [scope])
  useLayoutEffect(() => hold.setBusy(busy), [hold, busy])
  const layout = useSyncExternalStore(hold.subscribe, () => hold.read(current), () => current)
  return { layout, capture: (event) => hold.capture(event, layout) }
}
