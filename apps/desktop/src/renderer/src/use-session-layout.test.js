import { describe, expect, it } from 'bun:test'
import { createSessionLayoutHold } from './use-session-layout'

function fixture() {
  const listeners = new Map()
  const frames = new Set()
  const host = {
    addEventListener(type, listener, capture) {
      listeners.set(type, { listener, capture })
    },
    removeEventListener(type) { listeners.delete(type) },
    requestAnimationFrame(fn) { frames.add(fn); return fn },
    cancelAnimationFrame(fn) { frames.delete(fn) }
  }
  const press = (options = {}) => ({
    type: 'pointerdown', isPrimary: true, button: 0, pointerId: 9,
    currentTarget: { contains: () => true },
    target: { closest: (selector) => selector.includes('.session-tree-row') },
    ...options
  })
  const hold = createSessionLayoutHold(host)
  const before = { pinned: ['hidden', 'a'], tasks: ['b'], history: ['c', 'd'] }
  const after = { pinned: ['hidden', 'a'], tasks: ['c'], history: ['b', 'd'] }
  let changes = 0
  const dispose = hold.subscribe(() => changes++)
  const send = (type, props = {}) => listeners.get(type)?.listener({ type, pointerId: 9, ...props })
  function paint() {
    for (const frame of frames) frame()
    frames.clear()
  }
  return { hold, before, after, press, send, paint, dispose, listeners, changes: () => changes }
}

describe('会话树交互期间的布局', () => {
  it('后台任务跨区时保留整份原布局，松手派发 click 后才切到最新版本', () => {
    const { hold, before, after, press, send, paint, changes, listeners } = fixture()
    hold.capture(press(), before)
    expect(listeners.get('blur').capture).toBeFalsy()
    send('pointerup', { pointerId: 7 })
    paint()
    expect(hold.read(after)).toBe(before)
    expect(hold.read(after).pinned).toEqual(['hidden', 'a'])
    send('pointerup')
    expect(hold.read(after)).toBe(before)
    expect(changes()).toBe(0)
    paint()
    expect(hold.read(after)).toBe(after)
    expect(changes()).toBe(1)
    expect(listeners.size).toBe(0)
  })

  it('原生拖动、右键菜单接管后，pointercancel 和松手不会提早恢复排序', () => {
    for (const [button, end] of [[0, 'pointercancel'], [2, 'pointerup']]) {
      const { hold, before, after, press, send, paint } = fixture()
      hold.capture(press({ button }), before)
      send(end)
      hold.setBusy(true)
      paint()
      expect(hold.read(after)).toBe(before)
      hold.setBusy(false)
      paint()
      expect(hold.read(after)).toBe(after)
    }
  })

  it('方向键连按不会重置位置，切换手势取消上一帧释放，窗口失焦后恢复', () => {
    const { hold, before, after, press, send, paint } = fixture()
    hold.capture(press({ type: 'keydown', key: 'ArrowDown' }), before)
    hold.capture(press({ type: 'keydown', key: 'ArrowDown', repeat: true }), after)
    send('keyup', { key: 'ArrowRight' })
    paint()
    expect(hold.read(after)).toBe(before)
    send('keyup', { key: 'ArrowDown' })
    hold.capture(press(), before)
    paint()
    expect(hold.read(after)).toBe(before)
    send('blur')
    paint()
    expect(hold.read(after)).toBe(after)
  })

  it('编辑、筛选和非主指针不触发；视图卸载清理延后的更新', () => {
    const { hold, before, after, press, send, paint, dispose, listeners, changes } = fixture()
    hold.capture(press({ target: { closest: () => true } }), before)
    hold.capture(press({ isPrimary: false }), before)
    hold.capture(press({ type: 'keydown', key: 'Tab' }), before)
    expect(hold.read(after)).toBe(after)
    hold.capture(press(), before)
    send('pointerup')
    dispose()
    paint()
    expect(changes()).toBe(0)
    expect(listeners.size).toBe(0)
  })
})
