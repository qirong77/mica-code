import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { createUrlWindows } from './url-window.js'
import { URL_WINDOW_RETENTION_MS } from './window-retention.js'

class FakeWindow extends EventEmitter {
  constructor(options) {
    super()
    this.options = options
    this.destroyed = false
    this.visible = false
    this.focused = false
    this.urls = []
    this.webContents = {
      url: '',
      setWindowOpenHandler: (handler) => {
        this.windowOpenHandler = handler
      },
      getURL: () => this.webContents.url
    }
  }

  async loadURL(url) {
    this.urls.push(url)
    this.webContents.url = url
  }

  isDestroyed() {
    return this.destroyed
  }

  isVisible() {
    return this.visible
  }

  show() {
    this.visible = true
    this.emit('show')
  }

  hide() {
    this.visible = false
    this.emit('hide')
  }

  focus() {
    this.focused = true
  }

  destroy() {
    this.destroyed = true
    this.emit('closed')
  }

  close() {
    let prevented = false
    this.emit('close', {
      preventDefault: () => {
        prevented = true
      }
    })
    if (!prevented) this.destroy()
  }

  emitReady() {
    this.emit('ready-to-show')
  }
}

function fixture({ isQuitting = () => false } = {}) {
  const created = []
  let now = 0
  let sequence = 0
  const timers = new Map()
  class Window extends FakeWindow {
    constructor(options) {
      super(options)
      created.push(this)
    }
  }
  const external = []
  const controller = createUrlWindows({
    BrowserWindow: Window,
    backgroundColor: () => '#101010',
    openExternal: (url) => external.push(url),
    onError: () => {},
    isQuitting,
    schedule: (callback, ms) => {
      const id = ++sequence
      timers.set(id, { at: now + ms, callback })
      return id
    },
    cancel: (id) => timers.delete(id)
  })
  const advance = (ms) => {
    now += ms
    for (const [id, timer] of [...timers]) {
      if (timer.at <= now && timers.delete(id)) timer.callback()
    }
  }
  return { controller, created, external, timers, advance }
}

test('opens an ordinary HTTP(S) window without a preload and shows it when ready', () => {
  const { controller, created } = fixture()
  const win = controller.open('https://example.com/path?q=1')

  assert.equal(created.length, 1)
  assert.equal(win.options.webPreferences.preload, undefined)
  assert.equal(win.options.titleBarStyle, undefined)
  assert.deepEqual(win.urls, ['https://example.com/path?q=1'])
  assert.equal(win.visible, false)
  win.emitReady()
  assert.equal(win.visible, true)
  assert.equal(win.focused, true)
  assert.equal(controller.size, 1)
})

test('reuses the window of the same site instead of creating another one', () => {
  const { controller, created } = fixture()
  const first = controller.open('https://example.com/a')
  first.emitReady()
  first.close()
  assert.equal(first.visible, false)

  const second = controller.open('https://example.com/b')

  // 同一个 origin 只有一扇窗：关闭只是隐藏，再打开就是端回来。
  assert.equal(created.length, 1)
  assert.equal(second, first)
  assert.equal(second.visible, true)
  // 换了一条地址才导航；同一条再点一次不重载。
  assert.deepEqual(second.urls, ['https://example.com/a', 'https://example.com/b'])
  controller.open('https://example.com/b')
  assert.deepEqual(second.urls, ['https://example.com/a', 'https://example.com/b'])
})

test('keeps the page where it is when the same entry is opened again', () => {
  const { controller } = fixture()
  const win = controller.open('https://example.com/?session=one')
  win.emitReady()
  // 页面自己走到别处（同一站点的另一个会话）
  win.webContents.url = 'https://example.com/?session=two'
  win.close()

  controller.open('https://example.com/?session=one')

  assert.equal(win.visible, true)
  assert.deepEqual(win.urls, ['https://example.com/?session=one'])
})

test('a different site gets its own window', () => {
  const { controller, created } = fixture()
  const first = controller.open('https://example.com/')
  const second = controller.open('http://example.org/')

  assert.equal(created.length, 2)
  assert.notEqual(first, second)
  assert.equal(controller.size, 2)
})

test('closing hides the window and keeps it until the idle period runs out', () => {
  const { controller, timers, advance } = fixture()
  const win = controller.open('https://example.com/')
  win.emitReady()

  win.close()
  assert.equal(win.destroyed, false)
  assert.equal(win.visible, false)
  assert.equal(timers.size, 1)

  advance(URL_WINDOW_RETENTION_MS - 1)
  assert.equal(win.destroyed, false)
  advance(1)
  assert.equal(win.destroyed, true)
  assert.equal(controller.size, 0)
})

test('reopening before the deadline keeps the same window alive', () => {
  const { controller, timers, advance } = fixture()
  const win = controller.open('https://example.com/')
  win.emitReady()
  win.close()
  advance(URL_WINDOW_RETENTION_MS - 1)

  controller.open('https://example.com/')
  assert.equal(timers.size, 0)
  advance(URL_WINDOW_RETENTION_MS * 2)
  assert.equal(win.destroyed, false)
  assert.equal(win.visible, true)
})

test('destroys all outstanding windows on shutdown', () => {
  const { controller, external } = fixture()
  const first = controller.open('https://example.com/')
  const second = controller.open('http://example.org/')

  first.emitReady()
  second.emitReady()
  assert.deepEqual(first.windowOpenHandler({ url: 'https://other.example/' }), { action: 'deny' })
  assert.deepEqual(first.windowOpenHandler({ url: 'mailto:user@example.com' }), { action: 'deny' })
  assert.deepEqual(external, ['https://other.example/', 'mailto:user@example.com'])
  controller.close()
  assert.equal(first.destroyed, true)
  assert.equal(second.destroyed, true)
  assert.equal(controller.size, 0)
})

test('closing for the last time during quit is not turned into a hide', () => {
  let quitting = false
  const { controller } = fixture({ isQuitting: () => quitting })
  const win = controller.open('https://example.com/')

  win.close()
  assert.equal(win.destroyed, false)

  quitting = true
  win.close()
  assert.equal(win.destroyed, true)
  assert.equal(controller.size, 0)
})

test('only accepts HTTP(S) addresses', () => {
  const { controller } = fixture()
  for (const value of ['file:///tmp/a', 'javascript:alert(1)', '', 'not a url']) {
    assert.throws(() => controller.open(value), /Only HTTP and HTTPS/)
  }
})
