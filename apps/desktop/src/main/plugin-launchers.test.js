import { afterEach, describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createPluginLaunchers } from './plugin-launchers.js'

const cleanups = []
afterEach(() => {
  for (const close of cleanups.splice(0)) close()
})

function fixture({
  occupied = false,
  load,
  platform = 'darwin',
  webContent,
  launcher: launcherOverride = {},
  settingsFile,
  settingsValues,
  extraManifests = [],
  home: existingHome,
  pageUrl = 'http://127.0.0.1:8787/?existing=1'
} = {}) {
  let shortcutOccupied = occupied
  const home = existingHome || mkdtempSync(join(tmpdir(), 'mica-launcher-test-'))
  const settingsPath = join(home, 'plugin-settings', 'sample.json')
  if (settingsFile) {
    mkdirSync(join(home, 'plugin-settings'), { recursive: true })
    writeFileSync(settingsPath, `${JSON.stringify(settingsFile)}\n`)
  }
  const disabled = new Set()
  const bindings = new Map()
  // 拖动窗口按系统光标算，测试里自己挪光标。
  const cursor = { x: -500, y: 500 }
  const windows = []
  const views = []
  const delivered = []
  const opened = []
  class Window extends EventEmitter {
    constructor(options) {
      super()
      this.options = options
      this.calls = []
      this.webContents = new EventEmitter()
      this.webContents.setWindowOpenHandler = () => {}
      this.webContents.getURL = () => this.url
      this.webContents.executeJavaScript = async (script) => { this.script = script }
      this.contentView = {
        addChildView: (view) => { this.view = view },
        removeChildView: (view) => { if (this.view === view) this.view = null }
      }
      windows.push(this)
    }
    setVisibleOnAllWorkspaces(...args) {
      this.calls.push(['setVisibleOnAllWorkspaces', ...args])
    }
    async loadURL(url) {
      this.url = url
      await load?.()
    }
    isDestroyed() {
      return this.destroyed === true
    }
    isVisible() {
      return this.visible === true
    }
    isFocused() {
      return this.visible === true
    }
    destroy() {
      this.destroyed = true
    }
    hide() {
      this.calls.push(['hide'])
      this.visible = false
    }
    show() {
      this.calls.push(['show'])
      this.visible = true
    }
    showInactive() {
      this.calls.push(['showInactive'])
      this.visible = true
    }
    focus() {
      this.calls.push(['focus'])
    }
    getSize() {
      return [720, 480]
    }
    getPosition() {
      return this.position || [0, 0]
    }
    getContentSize() { return this.contentSize || [720, 480] }
    setPosition(x, y) {
      this.position = [x, y]
    }
  }
  class View {
    constructor(options) {
      this.options = options
      const wc = this.webContents = new EventEmitter()
      wc.session = {
        setPermissionRequestHandler: (fn) => { this.permissionRequest = fn },
        setPermissionCheckHandler: (fn) => { this.permissionCheck = fn },
        webRequest: { onBeforeRequest: (fn) => { this.request = fn } }
      }
      wc.navigationHistory = {
        canGoBack: () => !!this.backAvailable, canGoForward: () => !!this.forwardAvailable,
        goBack: () => { this.wentBack = true }, goForward: () => { this.wentForward = true }
      }
      wc.isDestroyed = () => !!this.destroyed
      wc.close = () => { this.destroyed = true }
      wc.isLoading = () => !!this.loading
      wc.getURL = () => this.url || ''
      wc.getTitle = () => this.title || ''
      wc.loadURL = async (url) => { this.url = url; wc.emit('did-navigate') }
      wc.reload = () => { this.reloaded = true }
      wc.setWindowOpenHandler = (fn) => { this.open = fn }
      views.push(this)
    }
    setBounds(bounds) { this.bounds = bounds }
  }
  const controller = createPluginLaunchers({
    manifests: [
      {
        id: 'sample',
        settings: [{ key: 'keyboardShortcut', type: 'text', label: '快捷键', default: '' }],
        desktopLauncher: {
          title: 'Sample',
          shortcut: 'Alt+Space',
          width: 720,
          height: 480,
          ...(webContent ? { webContent } : {}),
          ...launcherOverride
        }
      },
      ...extraManifests
    ],
    statePath: join(home, 'state.json'),
    readDisabled: () => disabled,
    home,
    ...(settingsValues ? { readSettings: () => settingsValues } : {}),
    BrowserWindow: Window,
    WebContentsView: View,
    globalShortcut: {
      register(key, callback) {
        if (shortcutOccupied) return false
        bindings.set(key, callback)
        return true
      },
      unregister(key) {
        bindings.delete(key)
      }
    },
    screen: {
      getCursorScreenPoint: () => ({ ...cursor }),
      getDisplayNearestPoint: () => ({ workArea: { x: -1920, y: 100, width: 1920, height: 1080 } }),
      getAllDisplays: () => [{ workArea: { x: -1920, y: 100, width: 1920, height: 1080 } }]
    },
    pageUrl,
    backgroundColor: () => '#ffffff',
    platform,
    deliver: async (intent) => {
      delivered.push(intent)
    },
    openEditorWindow: async (target) => {
      opened.push(target)
    },
    onError: () => {}
  })
  cleanups.push(() => {
    controller.close()
    rmSync(home, { recursive: true, force: true })
  })
  const control = (action, values = {}) =>
    controller.control({ pluginId: 'sample', action, ...values })
  /** 状态里的标签页列表是外壳的事实：这里取活动标签页那一条，和页面看到的一样。 */
  const activeState = async () => {
    const state = await control('web.state')
    return state.tabs.find((tab) => tab.id === state.activeId)
  }
  return {
    controller,
    control,
    activeState,
    bindings,
    windows,
    views,
    disabled,
    delivered,
    opened,
    home,
    settingsPath,
    setCursor: (x, y) => {
      cursor.x = x
      cursor.y = y
    },
    sync: () => controller.sync(),
    settingsValues,
    releaseShortcut: () => {
      shortcutOccupied = false
    }
  }
}

describe('manifest desktop launchers', () => {
  test('opens the local Mica runtime like any other HTTP(S) address', async () => {
    const f = fixture({ webContent: { top: 64 }, pageUrl: 'http://localhost:5173/' })
    await f.control('show')
    await f.control('web.navigate', { url: 'http://127.0.0.1:8787/plugins/pages/notebook?note=1' })
    expect(await f.activeState()).toMatchObject({ url: 'http://127.0.0.1:8787/plugins/pages/notebook?note=1', home: false })
  })

  test('embeds a sandboxed isolated view, handles navigation and destroys it on disable', async () => {
    const f = fixture({ webContent: { top: 64 } })
    await expect(f.control('web.state')).rejects.toThrow('尚未打开')
    await f.control('show')
    const win = f.windows[0]
    const view = f.views[0]
    expect(win.options.resizable).toBe(true)
    expect(view.options.webPreferences).toEqual({ partition: 'persist:mica-launcher-sample', sandbox: true, contextIsolation: true, nodeIntegration: false })
    expect(view.bounds).toEqual({ x: 0, y: 64, width: 720, height: 416 })
    expect(win.view).toBeUndefined()
    expect(await f.activeState()).toMatchObject({ url: '', home: true })
    expect(view.permissionCheck()).toBe(false)
    let permission
    view.permissionRequest(null, 'media', (value) => { permission = value })
    expect(permission).toBe(false)
    win.contentSize = [850, 700]
    win.emit('resize')
    expect(view.bounds).toEqual({ x: 0, y: 64, width: 850, height: 636 })
    win.emit('blur')
    expect(win.visible).toBe(true)
    await f.control('web.navigate', { url: 'https://example.com/' })
    expect(await f.activeState()).toEqual({ id: 'tab-1', url: 'https://example.com/', home: false, title: '', canGoBack: false, canGoForward: false, loading: false })
    expect(win.view).toBe(view)
    expect(win.script).toContain('mica:launcher-web-state')
    view.webContents.emit('page-favicon-updated', {}, ['javascript:alert(1)', 'https://cdn.example/icon.svg?cache=1'])
    expect(await f.activeState()).toMatchObject({ faviconUrl: 'https://cdn.example/icon.svg?cache=1' })
    // 页面内联声明的图标（这类站点通常没有 /favicon.ico）也要带出来，别的 data: 一律不认。
    const inline = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3C/svg%3E"
    view.webContents.emit('page-favicon-updated', {}, ['data:text/html,<b>x</b>', inline])
    expect(await f.activeState()).toMatchObject({ faviconUrl: inline })
    // 单页应用加载完会在自己内部再导航一次（same-document），Chromium 不会重发图标
    // 事件：这次加载不能把已经拿到的图标抹掉，否则卡片永远只剩地球图标。
    view.webContents.emit('did-start-loading')
    view.webContents.emit('did-navigate-in-page')
    expect((await f.activeState()).faviconUrl).toBe(inline)
    // 图标属于它被声明的那一页：换成别的地址后不能再挂上去。
    await f.control('web.navigate', { url: 'https://other.example/' })
    expect((await f.activeState()).faviconUrl).toBeUndefined()
    for (const url of ['javascript:alert(1)', 'file:///tmp/a', ' http://example.com', 'http://x:bad', 'http://u:p@example.com']) {
      await expect(f.control('web.navigate', { url })).rejects.toThrow()
    }
    let prevented = false
    view.webContents.emit('will-redirect', { preventDefault: () => { prevented = true } }, 'file:///etc/passwd')
    expect(prevented).toBe(true)
    prevented = false
    view.webContents.emit('will-frame-navigate', { url: 'https://example.com/', preventDefault: () => { prevented = true } })
    expect(prevented).toBe(false)
    view.webContents.emit('will-frame-navigate', { url: 'file:///etc/passwd', preventDefault: () => { prevented = true } })
    expect(prevented).toBe(true)
    // `window.open` 现在开成新标签页（专门有一条测试），这里切回原来那一页继续往下走。
    expect(view.open({ url: 'https://example.org/' })).toEqual({ action: 'deny' })
    expect(f.views).toHaveLength(2)
    expect(f.views[1].url).toBe('https://example.org/')
    await f.control('web.selectTab', { path: { id: 'tab-1' } })
    expect(win.view).toBe(view)
    view.loading = true
    view.webContents.emit('did-start-loading')
    expect((await f.activeState()).loading).toBe(true)
    view.webContents.emit('did-fail-load', {}, -105, 'NAME_NOT_RESOLVED', 'https://example.org/', true)
    expect((await f.activeState()).error).toBe('NAME_NOT_RESOLVED')
    view.loading = false
    view.webContents.emit('did-stop-loading')
    view.backAvailable = view.forwardAvailable = true
    await f.control('web.back'); await f.control('web.forward'); await f.control('web.reload')
    expect([view.wentBack, view.wentForward, view.reloaded]).toEqual([true, true, true])
    // 地址栏下拉这类页面浮层要盖在网页区域上：`web.cover` 只把原生视图摘下来，
    // 页面本身不换（`home` 仍是 false），回来时同一个视图挂回去，不重新加载。
    await f.control('web.cover', { path: { cover: true } })
    expect(win.view).toBeNull()
    await f.control('web.cover', { path: { cover: true } })
    expect(win.view).toBeNull()
    expect(await f.activeState()).toMatchObject({ url: 'https://other.example/', home: false })
    await f.control('web.cover', { path: { cover: false } })
    expect(win.view).toBe(view)
    expect(view.url).toBe('https://other.example/')
    await f.control('web.home')
    expect(win.view).toBeNull()
    expect(await f.activeState()).toMatchObject({ url: '', home: true })
    // 欢迎页本来就没有视图：这时候「挂回来」不能凭空把它挂上去。
    await f.control('web.cover', { path: { cover: true } })
    await f.control('web.cover', { path: { cover: false } })
    expect(win.view).toBeNull()
    f.bindings.get('Alt+Space')()
    expect(win.visible).toBe(false)
    await f.control('show')
    // 隐藏在窗口上的标签页一个都没少：再唤出来还是这一排。
    expect(f.views).toHaveLength(2)
    expect(view.url).toBe('https://other.example/')
    f.disabled.add('sample')
    await expect(f.control('web.state')).rejects.toThrow('停用')
    expect(view.destroyed).toBe(true)
    expect(f.views[1].destroyed).toBe(true)
  })

  test('rejects web actions on ordinary launchers', async () => {
    const f = fixture()
    await f.control('show')
    await expect(f.control('web.state')).rejects.toThrow('未声明')
  })

  test('keeps one view per tab: switching swaps the attached view and keeps the pages alive', async () => {
    const f = fixture({ webContent: { top: 74 } })
    await f.control('show')
    const win = f.windows[0]
    const first = f.views[0]
    await f.control('web.navigate', { url: 'https://a.example/' })
    expect(win.view).toBe(first)
    const opened = await f.control('web.openTab', { url: 'https://b.example/deep' })
    const second = f.views[1]
    expect(opened.id).toBe('tab-2')
    // 新标签页立刻成为当前页，挂上来的是它自己的视图；第一页被摘下来但还活着。
    expect(win.view).toBe(second)
    expect(second.url).toBe('https://b.example/deep')
    expect(first.destroyed).not.toBe(true)
    let state = await f.control('web.state')
    expect(state.tabs.map((tab) => [tab.id, tab.url])).toEqual([
      ['tab-1', 'https://a.example/'],
      ['tab-2', 'https://b.example/deep']
    ])
    expect(state.activeId).toBe('tab-2')
    // 切回第一页：页面本身没换、没有重新加载，只是换了挂上来的是哪一个。
    await f.control('web.selectTab', { path: { id: 'tab-1' } })
    expect(win.view).toBe(first)
    expect(first.url).toBe('https://a.example/')
    expect(await f.activeState()).toMatchObject({ id: 'tab-1', url: 'https://a.example/' })
    // 每个标签页各有自己的尺寸：视图跟着窗口走，不只是那一页。
    win.contentSize = [900, 640]
    win.emit('resize')
    expect(first.bounds).toEqual({ x: 0, y: 74, width: 900, height: 566 })
    expect(second.bounds).toEqual({ x: 0, y: 74, width: 900, height: 566 })
    await f.control('web.navigate', { url: 'https://a.example/next' })
    expect(first.url).toBe('https://a.example/next')
    expect(second.url).toBe('https://b.example/deep')
  })

  test('closing tabs falls to the neighbour, keeps the last one as a blank tab, and frees views', async () => {
    const f = fixture({ webContent: { top: 74 } })
    await f.control('show')
    const win = f.windows[0]
    await f.control('web.navigate', { url: 'https://a.example/' })
    await f.control('web.openTab', { url: 'https://b.example/' })
    await f.control('web.openTab', { url: 'https://c.example/' })
    const [first, second, third] = f.views
    expect(win.view).toBe(third)
    // 关掉当前标签页：落到右边那个，没有就往左找一个。
    await f.control('web.closeTab', { path: { id: 'tab-3' } })
    expect(third.destroyed).toBe(true)
    expect(win.view).toBe(second)
    expect(await f.activeState()).toMatchObject({ id: 'tab-2', url: 'https://b.example/' })
    await f.control('web.closeTab', { path: { id: 'tab-1' } })
    expect(first.destroyed).toBe(true)
    expect(await f.activeState()).toMatchObject({ id: 'tab-2' })
    // 最后一个标签页关掉不能留下一片空白：补一个空白页，视图回到欢迎页那种状态。
    await f.control('web.closeTab', { path: { id: 'tab-2' } })
    expect(second.destroyed).toBe(true)
    expect(win.view).toBeNull()
    const state = await f.control('web.state')
    expect(state.tabs).toHaveLength(1)
    expect(state.tabs[0]).toMatchObject({ id: 'tab-4', url: '', home: true })
    await expect(f.control('web.closeTab', { path: { id: 'tab-1' } })).rejects.toThrow('标签页不存在')
  })

  test('opens a new tab for window.open and hands browsing keys to the launcher page', async () => {
    const f = fixture({ webContent: { top: 74 } })
    await f.control('show')
    const view = f.views[0]
    await f.control('web.navigate', { url: 'https://a.example/' })
    // 页面里的 target=_blank 像浏览器一样开成新标签页，而不是把当前页顶掉。
    expect(view.open({ url: 'https://b.example/spawn' })).toEqual({ action: 'deny' })
    expect(f.views).toHaveLength(2)
    expect(f.views[1].url).toBe('https://b.example/spawn')
    expect(f.windows[0].view).toBe(f.views[1])
    // 网页视图持有焦点时页面收不到 keydown：外壳把带修饰键的按键转给启动器页面。
    view.webContents.emit('before-input-event', { preventDefault: () => {} }, { type: 'keyDown', key: 't', meta: true, control: false, shift: false, alt: false })
    expect(f.windows[0].script).toContain('mica:launcher-key')
    expect(f.windows[0].script).toContain('"key":"t"')
    // 没有修饰键的普通输入不转（那是站点自己的键盘）。
    const plain = f.windows[0].script
    view.webContents.emit('before-input-event', { preventDefault: () => {} }, { type: 'keyDown', key: 'a', meta: false, control: false })
    expect(f.windows[0].script).toBe(plain)
    // 转过去的键不 preventDefault：站点自己的快捷键照旧工作。
    let prevented = false
    view.webContents.emit('before-input-event', { preventDefault: () => { prevented = true } }, { type: 'keyDown', key: '1', meta: true })
    expect(prevented).toBe(false)
  })

  test('registers globally, reuses a sandboxed window and positions on the cursor display', async () => {
    const f = fixture()
    expect(f.bindings.has('Alt+Space')).toBe(true)
    await f.control('show')
    await f.control('show')
    expect(f.windows).toHaveLength(1)
    expect(f.windows[0].url).toContain('pluginLauncher=sample')
    expect(f.windows[0].options.webPreferences).toEqual({
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    })
    expect(f.windows[0].position[0]).toBeLessThan(0)
    f.windows[0].emit('blur')
    expect(f.windows[0].visible).toBe(false)
  })

  test('reopens where the user dragged the window instead of recentring it', async () => {
    const f = fixture()
    await f.control('show')
    const win = f.windows[0]
    expect(win.position).toEqual([-1320, 300])
    // 探出屏幕右边缘一点是用户自己的选择，再次显示时不能被拉回去。
    win.position = [-500, 240]
    win.emit('moved')
    await f.control('close')
    await f.control('show')
    expect(f.windows).toHaveLength(1)
    expect(win.position).toEqual([-500, 240])
  })

  test('drags the whole window while a tab is held and stops on release', async () => {
    const f = fixture()
    // 浮窗还没出来：拖动无从谈起，如实报错而不是悄悄什么都不做。
    await expect(f.control('window.dragBegin')).rejects.toThrow('尚未打开')
    await f.control('show')
    const win = f.windows[0]
    const [left, top] = win.position
    f.setCursor(0, 0)
    await f.control('window.dragBegin')
    // 窗口按系统光标跟手：光标走多少，窗口就走多少。
    f.setCursor(30, -20)
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(win.position).toEqual([left + 30, top - 20])
    await f.control('window.dragEnd')
    f.setCursor(300, 300)
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(win.position).toEqual([left + 30, top - 20])
    // 还按着的时候窗口被收起来（Esc / 快捷键）：这次拖动到此为止，别在后台继续跟光标。
    f.setCursor(40, 40)
    await f.control('window.dragBegin')
    win.emit('hide')
    f.setCursor(400, 400)
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(win.position).toEqual([left + 30, top - 20])
  })

  test('a fresh window starts at the position saved by the previous run', async () => {
    const f = fixture()
    await f.control('show')
    f.windows[0].position = [-1100, 260]
    f.windows[0].emit('moved')
    expect(JSON.parse(readFileSync(join(f.home, 'launcher-windows.json'), 'utf-8'))).toEqual({ sample: { x: -1100, y: 260 } })
    const restarted = fixture({ home: f.home })
    await restarted.control('show')
    expect(restarted.windows[0].position).toEqual([-1100, 260])
  })

  test('pulls an unreachable saved position back on screen and survives a broken file', async () => {
    const f = fixture()
    writeFileSync(join(f.home, 'launcher-windows.json'), JSON.stringify({ sample: { x: -99999, y: 99999 } }))
    await f.control('show')
    expect(f.windows[0].position).toEqual([-1920, 700])
    const broken = fixture()
    writeFileSync(join(broken.home, 'launcher-windows.json'), '{not json')
    await broken.control('show')
    expect(broken.windows[0].position).toEqual([-1320, 300])
  })

  test('reports shortcut conflicts and still permits opening from settings', async () => {
    const f = fixture({ occupied: true })
    expect(await f.control('status')).toMatchObject({ registered: false })
    expect((await f.control('status')).error).toContain('占用')
    await f.control('show')
    expect(f.windows[0].visible).toBe(true)
    f.releaseShortcut()
    expect(await f.control('retry')).toMatchObject({ registered: true, error: '' })
    expect(f.windows[0].destroyed).not.toBe(true)
  })

  test('macOS uses a nonactivating panel without changing the app process type', async () => {
    const f = fixture()
    await f.control('show')
    const win = f.windows[0]
    expect(win.options.type).toBe('panel')
    expect(win.options.focusable).not.toBe(false)
    expect(win.options.parent).toBeUndefined()
    expect(win.calls).toEqual([['show'], ['focus']])
    await f.control('close')
    f.bindings.get('Alt+Space')()
    await Promise.resolve()
    expect(f.windows).toHaveLength(1)
    expect(win.calls).toEqual([['show'], ['focus'], ['hide'], ['show'], ['focus']])
    win.emit('blur')
    expect(win.isVisible()).toBe(false)
    expect(f.delivered).toEqual([])
  })

  test('a launcher that never takes focus is hidden by its shortcut, not reshown', async () => {
    const f = fixture({ launcher: { focusOnShow: false } })
    await f.control('show')
    const win = f.windows[0]
    expect(win.options.acceptFirstMouse).toBe(true)
    expect(win.calls).toEqual([['showInactive']])
    // 这种窗口从头到尾都不是 focused（stub 默认按 isVisible 作答），
    // 所以「已打开」只能靠可见性判断，否则快捷键永远只能 show。
    win.isFocused = () => false
    f.bindings.get('Alt+Space')()
    await Promise.resolve()
    expect(win.isVisible()).toBe(false)
    expect(win.calls).toEqual([['showInactive'], ['hide']])
  })

  for (const platform of ['win32', 'linux']) {
    test(`${platform} retains the ordinary focusable launcher window`, async () => {
      const f = fixture({ platform })
      await f.control('show')
      const win = f.windows[0]
      expect(win.options.type).toBeUndefined()
      expect(win.calls).toEqual([
        ['setVisibleOnAllWorkspaces', true, { visibleOnFullScreen: true }],
        ['show'],
        ['focus']
      ])
    })
  }

  test('does not reshow a pending window after disabling and toggles the visible palette off', async () => {
    let finishLoad
    const f = fixture({
      load: () =>
        new Promise((resolve) => {
          finishLoad = resolve
        })
    })
    const showing = f.control('show')
    f.disabled.add('sample')
    await expect(f.control('status')).rejects.toThrow('停用')
    finishLoad()
    await showing
    expect(f.windows[0].visible).not.toBe(true)
    const ready = fixture()
    await ready.control('show')
    ready.bindings.get('Alt+Space')()
    expect(ready.windows[0].visible).toBe(false)
  })

  test('opens an editor window for an existing file before hiding; rejects missing or relative targets', async () => {
    const f = fixture()
    const path = join(f.home, '中文 file.txt')
    writeFileSync(path, 'hello')
    await f.control('show')
    await f.control('openPath', { path })
    expect(f.opened).toEqual([path])
    expect(f.delivered).toEqual([])
    expect(f.windows[0].visible).toBe(false)
    await expect(f.control('openPath', { path: 'relative.txt' })).rejects.toThrow('绝对路径')
    await expect(f.control('openPath', { path: join(f.home, 'missing') })).rejects.toThrow()
    await f.control('openPath', { path: f.home })
    expect(f.opened.at(-1)).toBe(f.home)
  })

  test('Escape only hides the panel; settings explicitly delivers to the main window', async () => {
    const f = fixture()
    await f.control('show')
    let prevented = false
    f.windows[0].webContents.emit(
      'before-input-event',
      {
        preventDefault: () => {
          prevented = true
        }
      },
      { type: 'keyDown', key: 'Escape' }
    )
    expect(prevented).toBe(true)
    expect(f.windows[0].isVisible()).toBe(false)
    expect(f.delivered).toEqual([])
    await f.control('show')
    await f.control('configure')
    expect(f.delivered).toEqual([{ type: 'configurePlugin', pluginId: 'sample' }])
    expect(f.windows[0].isVisible()).toBe(false)
  })

  test('disabling releases only the owned shortcut and destroys its palette', async () => {
    const f = fixture()
    await f.control('show')
    f.disabled.add('sample')
    await expect(f.control('show')).rejects.toThrow('停用')
    expect(f.bindings.size).toBe(0)
    expect(f.windows[0].destroyed).toBe(true)
    f.disabled.clear()
    await f.control('show')
    expect(f.windows).toHaveLength(2)
    f.controller.close()
    expect(f.bindings.size).toBe(0)
  })

  test('takes the global shortcut from a declared plugin setting', async () => {
    const f = fixture({
      launcher: { shortcutSetting: 'keyboardShortcut' },
      settingsValues: { keyboardShortcut: ' CommandOrControl+Shift+V ' }
    })
    expect(f.bindings.has('CommandOrControl+Shift+V')).toBe(true)
    // The manifest default is not registered as a second, silent fallback.
    expect(f.bindings.has('Alt+Space')).toBe(false)
    expect(await f.control('status')).toEqual({
      shortcut: 'CommandOrControl+Shift+V',
      registered: true,
      error: ''
    })
  })

  test('swaps the global shortcut when the setting changes', async () => {
    const values = { keyboardShortcut: 'Alt+1' }
    const f = fixture({
      launcher: { shortcutSetting: 'keyboardShortcut' },
      settingsValues: values
    })
    expect(f.bindings.has('Alt+1')).toBe(true)
    values.keyboardShortcut = 'Alt+2'
    f.sync()
    expect(f.bindings.has('Alt+1')).toBe(false)
    expect(f.bindings.has('Alt+2')).toBe(true)
    expect(await f.control('status')).toMatchObject({ shortcut: 'Alt+2', registered: true, error: '' })
  })

  test('reports an empty shortcut setting instead of falling back to the manifest', async () => {
    const values = { keyboardShortcut: '   ' }
    const f = fixture({
      launcher: { shortcutSetting: 'keyboardShortcut' },
      settingsValues: values
    })
    expect(f.bindings.has('Alt+Space')).toBe(false)
    const status = await f.control('status')
    expect(status).toMatchObject({ shortcut: '', registered: false })
    expect(status.error).toContain('keyboardShortcut')
    values.keyboardShortcut = 'Alt+9'
    f.sync()
    expect(f.bindings.has('Alt+9')).toBe(true)
    expect((await f.control('status')).error).toBe('')
  })

  test('keeps a conflict visible for a setting-driven shortcut', async () => {
    const f = fixture({
      occupied: true,
      launcher: { shortcutSetting: 'keyboardShortcut' },
      settingsValues: { keyboardShortcut: 'Alt+1' }
    })
    expect(await f.control('status')).toMatchObject({ shortcut: 'Alt+1', registered: false })
    expect((await f.control('status')).error).toContain('占用')
    f.releaseShortcut()
    expect(await f.control('retry')).toMatchObject({ registered: true, error: '' })
  })

  test('watches the plugin settings file and moves the global shortcut', async () => {
    const f = fixture({
      launcher: { shortcutSetting: 'keyboardShortcut' },
      settingsFile: { keyboardShortcut: 'Alt+1' },
      extraManifests: [
        {
          id: 'other',
          desktopLauncher: { title: 'Other', shortcut: 'Alt+7', width: 720, height: 480 }
        }
      ]
    })
    expect(f.bindings.has('Alt+1')).toBe(true)
    // A launcher that declares no setting keeps its manifest shortcut untouched.
    expect(f.bindings.has('Alt+7')).toBe(true)
    writeFileSync(f.settingsPath, `${JSON.stringify({ keyboardShortcut: 'Alt+2' })}\n`)
    const deadline = Date.now() + 3000
    while (!f.bindings.has('Alt+2') && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    expect(f.bindings.has('Alt+2')).toBe(true)
    expect(f.bindings.has('Alt+1')).toBe(false)
    expect(f.bindings.has('Alt+7')).toBe(true)
    expect(await f.control('status')).toMatchObject({
      shortcut: 'Alt+2',
      registered: true
    })
  })

  test('launchers without a shortcut setting keep their manifest shortcut', async () => {
    const f = fixture({ settingsValues: { keyboardShortcut: 'Alt+1' } })
    expect(f.bindings.has('Alt+Space')).toBe(true)
    expect(f.bindings.has('Alt+1')).toBe(false)
  })
})
