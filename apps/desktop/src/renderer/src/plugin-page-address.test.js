import { describe, expect, test } from 'bun:test'
import { createPageAddressPinner } from './plugin-page-address'

/**
 * 「主窗口刷新留在远程会话上」靠的就是这一层：进页面把地址钉住、关页面还原成
 * **进来之前**那个地址。它错一处，用户刷新一次就掉回本机对话（或者反过来，关掉
 * 页面后又被送进插件页、或者从编辑器进来却被丢回根地址）。
 */

const fakeWindow = (pathname = '/', search = '', hash = '') => {
  const calls = []
  return {
    calls,
    location: { pathname, search, hash },
    history: {
      replaceState(state, title, url) {
        calls.push(url)
        // 真 replaceState 会改地址本身：还原之后再看 location 就是新地址
        const [path, query = ''] = String(url).split('?')
        this.owner.location.pathname = path
        this.owner.location.search = query ? `?${query}` : ''
      }
    }
  }
}

const pinner = (window) => {
  window.history.owner = window
  return createPageAddressPinner(() => window.location, () => window.history)
}

describe('钉住插件页地址', () => {
  test('钉住之后窗口地址就是那个页面的真地址，再钉一次跟着换', () => {
    const window = fakeWindow()
    const pin = pinner(window)
    expect(pin.pin('http://127.0.0.1:8787/plugins/pages/remote?view=remote&conversationId=c-1')).toBe(true)
    expect(pin.current()).toBe('http://127.0.0.1:8787/plugins/pages/remote?view=remote&conversationId=c-1')
    expect(pin.pin('/plugins/pages/remote?view=remote')).toBe(true)
    expect(window.calls).toEqual([
      'http://127.0.0.1:8787/plugins/pages/remote?view=remote&conversationId=c-1',
      '/plugins/pages/remote?view=remote'
    ])
  })

  test('还原的是**进入前**那个地址，不是写死的根地址', () => {
    const window = fakeWindow('/editor', '?path=%2Ftmp%2Fa.md')
    const pin = pinner(window)
    pin.pin('/plugins/pages/remote?view=remote')
    expect(pin.release()).toBe(true)
    expect(window.calls).toEqual(['/plugins/pages/remote?view=remote', '/editor?path=%2Ftmp%2Fa.md'])
    expect(window.location.pathname).toBe('/editor')
  })

  test('只记第一次：页面内部换会话不该改掉「进来时的入口」', () => {
    const window = fakeWindow('/', '?session=abc')
    const pin = pinner(window)
    pin.pin('/plugins/pages/remote?view=remote')
    pin.pin('/plugins/pages/remote?view=remote&conversationId=c-1')
    pin.release()
    expect(window.calls.at(-1)).toBe('/?session=abc')
  })

  test('没钉过就不动（不会把已经在根地址的窗口再写一遍），重复还原是空操作', () => {
    const window = fakeWindow()
    const pin = pinner(window)
    expect(pin.release()).toBe(false)
    expect(window.calls).toEqual([])
    pin.pin('/plugins/pages/remote?view=remote')
    expect(pin.release()).toBe(true)
    expect(pin.release()).toBe(false)
    expect(window.calls).toEqual(['/plugins/pages/remote?view=remote', '/'])
  })

  test('宿主拒绝 replaceState 时如实回 false，不记成已钉住', () => {
    const window = fakeWindow()
    const pin = createPageAddressPinner(() => window.location, () => ({
      replaceState() {
        throw new Error('SecurityError')
      }
    }))
    expect(pin.pin('/plugins/pages/remote?view=remote')).toBe(false)
    expect(pin.current()).toBe('')
    expect(pin.release()).toBe(false)
  })

  test('空地址与没有 window 的环境都不炸', () => {
    const pin = createPageAddressPinner(() => null, () => null)
    expect(pin.pin('')).toBe(false)
    expect(pin.pin(null)).toBe(false)
    expect(pin.pin('/x')).toBe(false)
  })
})
