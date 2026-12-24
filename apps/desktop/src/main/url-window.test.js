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

test('keeps one window per remote computer instead of reusing the same origin', () => {
  const { controller, created } = fixture()
  const base = 'http://127.0.0.1:8787/'
  const first = controller.open(`${base}?remoteMachine=machine-a&remoteMachineName=Studio`)
  const second = controller.open(`${base}?remoteMachine=machine-b&remoteMachineName=Travel`)

  assert.equal(created.length, 2)
  assert.notEqual(first, second)
  assert.equal(first.options.title, 'Studio — Mica Code')
  assert.equal(second.options.title, 'Travel — Mica Code')

  // 同一台电脑再点一次仍回到那一扇窗，并带回它自己的入口。
  second.close()
  const again = controller.open(`${base}?remoteMachine=machine-a&remoteMachineName=Studio`)
  assert.equal(again, first)
  assert.equal(first.visible, true)
})

test('navigates back to the entry when the window left the site', () => {
  const { controller } = fixture()
  const win = controller.open('https://example.com/')
  win.emitReady()
  // 页面里的跳转把整扇窗带去了别的站点（没有客户端桥的页面点「本机」就是这样）
  win.webContents.url = 'http://127.0.0.1:8787/'
  win.close()

  const again = controller.open('https://example.com/')

  // 端到前面的必须还是这条记录指向的站点，而不是页面漂到的那一扇
  assert.equal(again, win)
  assert.equal(win.visible, true)
  assert.deepEqual(win.urls, ['https://example.com/', 'https://example.com/'])
})

test('does not reload a window that has not loaded a page yet', () => {
  const { controller } = fixture()
  const win = controller.open('https://example.com/')
  // 还没导航上：`getURL()` 是空的，这时不该再补一次重载
  win.webContents.url = ''

  controller.open('https://example.com/')

  assert.deepEqual(win.urls, ['https://example.com/'])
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
