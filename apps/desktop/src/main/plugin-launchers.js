import { mkdirSync, readFileSync, renameSync, watchFile, unwatchFile, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createPluginSettingsStore } from '@packages/mica-plugin/PluginSettings.js'
import { resolveMicaHome } from '@packages/mica-config/index.js'
import { resolveEditorTarget } from './editor-window.js'
import { createLauncherFavicons, inlineIconDataUrl } from './launcher-favicon.js'
import { createIconFetch } from './icon-fetch.js'

/** 浮窗位置：`{ "<pluginId>": { x, y } }`，键是启动器，值是窗口左上角。 */
const WINDOW_POSITIONS_FILE = 'launcher-windows.json'
/** macOS 拖窗时 move 事件很密；停手后再落盘，Linux 没有 moved 事件所以还得靠它。 */
const POSITION_WRITE_DELAY_MS = 300
/** 窗口至少要和一块屏幕重叠这么多，才算「用户还够得着」。 */
const REACHABLE_WIDTH = 80
const REACHABLE_HEIGHT = 40
/** 同时开着的网页标签页上限：每个标签页都是独立渲染进程，浮窗不该变成资源黑洞。 */
const MAX_WEB_TABS = 12
/** 拖动浮窗时多久读一次系统光标（一帧一次）。 */
const DRAG_POLL_MS = 16
/** 松手那一下没到（页面被别的视图接走、窗口被隐藏）时兜底：一次拖动撑不过一分钟。 */
const DRAG_MAX_MS = 60_000

/**
 * Native lifecycle for manifest-declared launchers. No session process is needed.
 *
 * The global shortcut normally comes from the manifest. A launcher may instead point
 * at one of its settings (`shortcutSetting`), in which case the value is read from the
 * same `$MICA_HOME/plugin-settings/<id>.json` the config page writes and re-applied
 * whenever that file changes — no restart, and no silent fall back to the manifest
 * default when the user clears it.
 */
export function createPluginLaunchers({
  manifests,
  readDisabled,
  statePath,
  BrowserWindow,
  WebContentsView,
  globalShortcut,
  screen,
  net,
  pageUrl,
  backgroundColor,
  deliver,
  openEditorWindow,
  platform = process.platform,
  home = process.env.MICA_HOME || resolveMicaHome(),
  readSettings,
  onError = console.warn
}) {
  const records = new Map()
  const settingsStores = new Map()
  const positionsPath = join(home, WINDOW_POSITIONS_FILE)
  let disposed = false

  function readWindowPositions() {
    try {
      const parsed = JSON.parse(readFileSync(positionsPath, 'utf-8'))
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    } catch {
      // 坏文件不能挡住浮窗打开：当作没记过位置，下一次拖动会重写它。
      return {}
    }
  }

  function savedPosition(id) {
    const value = readWindowPositions()[id]
    if (!value || typeof value !== 'object') return null
    const { x, y } = value
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null
    return { x: Math.round(x), y: Math.round(y) }
  }

  function rememberPosition(id, point) {
    try {
      mkdirSync(dirname(positionsPath), { recursive: true })
      const temporary = join(dirname(positionsPath), `.${WINDOW_POSITIONS_FILE}.${process.pid}.tmp`)
      const next = { ...readWindowPositions(), [id]: point }
      writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, 'utf-8')
      renameSync(temporary, positionsPath)
    } catch (error) {
      onError(`无法保存浮窗位置：${error?.message || error}`)
    }
  }

  /**
   * 记住的落点只有真的够不着时才挪：拔掉副屏或换了分辨率之后，旧坐标可能整块落在
   * 屏幕外，那种窗口用户只能靠系统的「窗口归位」才找得回来。部分探出屏幕边缘是用户
   * 自己的选择，照旧留在那儿。
   */
  function placeablePoint(point, [width, height], displays, nearest) {
    const rect = { x: point.x, y: point.y, width, height }
    const reachable = displays.some(({ workArea: area }) => {
      const across = Math.min(rect.x + width, area.x + area.width) - Math.max(rect.x, area.x)
      const down = Math.min(rect.y + height, area.y + area.height) - Math.max(rect.y, area.y)
      return across >= REACHABLE_WIDTH && down >= REACHABLE_HEIGHT
    })
    if (reachable) return point
    const area = nearest.workArea
    return {
      x: Math.round(Math.min(Math.max(point.x, area.x), area.x + Math.max(0, area.width - width))),
      y: Math.round(Math.min(Math.max(point.y, area.y), area.y + Math.max(0, area.height - height)))
    }
  }

  function settingsStore(manifest) {
    let store = settingsStores.get(manifest.id)
    if (!store) {
      store = createPluginSettingsStore(
        manifest.id,
        Array.isArray(manifest.settings) ? manifest.settings : [],
        { configDir: home }
      )
      settingsStores.set(manifest.id, store)
    }
    return store
  }

  function settingsValues(manifest) {
    if (typeof readSettings === 'function') return readSettings(manifest) ?? {}
    return settingsStore(manifest).get()
  }

  /**
   * The accelerator a launcher should own right now. A declared setting always wins,
   * including when it is empty: an empty value is a visible error, because quietly
   * registering the manifest default makes the user's edit look applied while the key
   * they configured does nothing.
   */
  function resolveShortcut(manifest) {
    const spec = manifest.desktopLauncher
    const key = spec.shortcutSetting
    if (!key) return { shortcut: spec.shortcut, error: '' }
    let raw
    try {
      raw = settingsValues(manifest)[key]
    } catch (error) {
      return { shortcut: '', error: `无法读取快捷键设置 ${key}：${error?.message || error}` }
    }
    const shortcut = typeof raw === 'string' ? raw.trim() : ''
    if (!shortcut) return { shortcut: '', error: `快捷键设置 ${key} 为空，请填写一个全局快捷键` }
    return { shortcut, error: '' }
  }

  function toggle(id, record) {
    const win = record.win
    // 不取焦点的启动器永远不是 focused，所以只要它还开着，再按一次就该收起来，
    // 而不是再 show 一遍。
    const hidesWhenOpen = record.spec.webContent || record.spec.focusOnShow === false
    if (win?.isVisible() && (hidesWhenOpen || win.isFocused())) {
      win.hide()
      return
    }
    void show(id).catch((error) => onError(error.message))
  }

  function register(id, record) {
    if (record.registered || !record.shortcut) return
    record.error = ''
    try {
      record.registered = globalShortcut.register(record.shortcut, () => toggle(id, record))
      if (!record.registered)
        record.error = `快捷键 ${record.shortcut} 已被其他应用占用，请释放后重试`
    } catch (error) {
      record.error = `无法注册快捷键 ${record.shortcut}：${error.message}`
    }
    if (record.error) onError(record.error)
  }

  /**
   * Make the registered shortcut match the current settings.
   *
   * Idempotent on purpose: it runs from `sync()`, from showing the window and from the
   * settings watcher. Only a changed accelerator or a cleared error retries the
   * registration, so an occupied key is not re-announced on every request.
   */
  function applyShortcut(id, record, { retry = false } = {}) {
    const next = resolveShortcut(record.manifest)
    // `settingError` is what the setting says; `error` may also hold a registration
    // failure. Keeping them apart means a status poll does not retry (and re-log) an
    // occupied key, while a new value from the settings file always does.
    const changed = next.shortcut !== record.shortcut || next.error !== record.settingError
    if (record.registered && (next.error || next.shortcut !== record.shortcut)) {
      globalShortcut.unregister(record.shortcut)
      record.registered = false
    }
    record.shortcut = next.shortcut
    record.settingError = next.error
    if (next.error) {
      record.error = next.error
      if (changed) onError(next.error)
      return
    }
    // The setting itself is fine; a registration failure from the previous attempt
    // stays visible until something actually retries it (`show` / `retry` / a change).
    if (record.registered) {
      record.error = ''
      return
    }
    if (!changed && !retry) return
    register(id, record)
  }

  function watchSettings(id, record) {
    if (typeof readSettings === 'function') return
    // Only a launcher whose shortcut comes from a setting has a file worth polling;
    // ordinary launchers must not add a watcher (or a settings store) for nothing.
    if (!record.spec.shortcutSetting) return
    const path = settingsStore(record.manifest).path
    if (!path) return
    record.settingsPath = path
    record.onSettings = () => {
      if (disposed || records.get(id) !== record) return
      sync()
    }
    watchFile(path, { interval: 400, persistent: false }, record.onSettings)
  }

  function createRecord(manifest) {
    const spec = manifest.desktopLauncher
    return {
      manifest,
      spec,
      win: null,
      // 每个标签页一个独立的 WebContentsView：切换只是把要显示的那个挂到窗口上，页面不重新
      // 加载，各自的后退历史与滚动位置都留在原处。登录态共享（同一个分区）。
      tabs: [],
      activeTabId: '',
      /** 当前真正挂在窗口上的标签页（`''` = 没有挂任何视图：欢迎页、页面浮层让位）。 */
      attachedTabId: '',
      /** 页面要在网页区域上画浮层（地址栏下拉）：临时把视图摘下来，页面本身不换。 */
      cover: false,
      tabSeq: 0,
      loading: null,
      shortcut: '',
      settingError: '',
      registered: false,
      error: '',
      webIcons: null,
      settingsPath: null,
      onSettings: null,
      positionTracking: false,
      positionTimer: null,
      /** 正在进行的「拖动标签栏移动窗口」的轮询句柄（`null` = 没有在拖）。 */
      dragTimer: null
    }
  }

  function sync() {
    if (disposed) return
    const disabled = readDisabled()
    for (const [id, record] of [...records]) {
      if (disabled.has(id)) remove(id, record)
    }
    for (const manifest of manifests) {
      if (!manifest.desktopLauncher) continue
      if (disabled.has(manifest.id)) continue
      let record = records.get(manifest.id)
      if (!record) {
        record = createRecord(manifest)
        records.set(manifest.id, record)
        watchSettings(manifest.id, record)
      }
      applyShortcut(manifest.id, record)
    }
    for (const id of [...settingsStores.keys()]) {
      if (!manifests.some((manifest) => manifest.id === id && manifest.desktopLauncher)) {
        settingsStores.delete(id)
      }
    }
  }

  function requireRecord(id) {
    sync()
    const record = records.get(id)
    if (!record || disposed) throw new Error('插件已停用或没有桌面启动器')
    return record
  }

  function allowedWebUrl(value) {
    // URL 中的空白和 ASCII 控制字符一律拒绝；这是安全边界，不是格式偏好。
    // eslint-disable-next-line no-control-regex
    if (typeof value !== 'string' || /[\s\x00-\x1f\x7f]/.test(value) || value.length > 8192)
      return false
    if (value === 'about:blank') return true
    if (!/^https?:\/\//i.test(value)) return false
    try {
      const url = new URL(value)
      return (
        ['http:', 'https:'].includes(url.protocol) &&
        !!url.hostname &&
        !url.username &&
        !url.password
      )
    } catch {
      return false
    }
  }

  function activeTab(record) {
    return record.tabs.find((tab) => tab.id === record.activeTabId) || null
  }

  /** 一个标签页自己的地址、标题与图标；标签页列表说的就是这台窗口里现在有什么。 */
  function tabState(tab) {
    const wc = tab.view.webContents
    if (wc.isDestroyed())
      return {
        id: tab.id,
        url: '',
        home: true,
        title: '',
        loading: false,
        canGoBack: false,
        canGoForward: false
      }
    const url = wc.getURL()
    const stateUrl = tab.home || url === 'about:blank' ? '' : url
    return {
      id: tab.id,
      url: stateUrl,
      home: tab.home,
      title: tab.home ? '' : wc.getTitle(),
      loading: wc.isLoading(),
      canGoBack: wc.navigationHistory.canGoBack(),
      canGoForward: wc.navigationHistory.canGoForward(),
      // An icon belongs to the page it was reported for. Keyed by URL instead of
      // cleared on every load, because a single-page app reports its icon once and
      // then navigates within itself: clearing on the next `did-start-loading` threw
      // the icon away for good, since Chromium only re-announces a *changed* icon.
      ...(tab.favicon && tab.faviconFor && tab.faviconFor === stateUrl
        ? { faviconUrl: tab.favicon }
        : {}),
      ...(tab.error ? { error: tab.error } : {})
    }
  }

  /**
   * 标签页是外壳的事实，页面只照着画：`activeId` 说哪个在最前，`tabs` 按排列顺序给每一页的
   * 地址、标题与图标。两边各存一份列表必然漂移（关掉的那页被页面自己又画回来）。
   */
  function webState(record) {
    return { activeId: record.activeTabId, tabs: record.tabs.map(tabState) }
  }

  function pushWebState(id, record) {
    const win = record.win
    if (!win || win.isDestroyed()) return
    if (!isLauncherPage(win.webContents.getURL(), id)) return
    const detail = JSON.stringify({ pluginId: id, state: webState(record) })
    void win.webContents
      .executeJavaScript(
        `window.dispatchEvent(new CustomEvent('mica:launcher-web-state', { detail: ${detail} }))`
      )
      .catch(() => {})
  }

  /**
   * The launcher page is identified by its `pluginLauncher` parameter, not by the
   * exact URL string: the page normalizes its own query and may grow a fragment, and
   * a byte-for-byte comparison would then silently drop every state push — the view
   * keeps browsing while the plugin UI never hears about it, so nothing is
   * remembered and the welcome page keeps showing a list from its first mount.
   */
  function isLauncherPage(current, id) {
    try {
      const url = new URL(current)
      return url.origin === new URL(pageUrl).origin && url.searchParams.get('pluginLauncher') === id
    } catch {
      return false
    }
  }

  /**
   * 网页视图抢走了键盘：⌘T / ⌘1–9 这类在浏览页里也要生效的键只能由外壳转给启动器页面。
   * 不 `preventDefault`——站点自己的快捷键照旧工作，页面只处理它认识的那几个。
   */
  function relayKey(record, input) {
    const win = record.win
    const id = record.manifest.id
    if (!win || win.isDestroyed() || !isLauncherPage(win.webContents.getURL(), id)) return
    const detail = JSON.stringify({
      pluginId: id,
      key: input.key,
      meta: !!input.meta,
      control: !!input.control,
      shift: !!input.shift,
      alt: !!input.alt
    })
    void win.webContents
      .executeJavaScript(
        `window.dispatchEvent(new CustomEvent('mica:launcher-key', { detail: ${detail} }))`
      )
      .catch(() => {})
  }

  /** Icons are inlined here because the plugin page may only draw `data:` images. */
  function webIcons(record) {
    if (!record.webIcons) {
      // 所有标签页共用一个分区，取图标用哪个 session 都一样；没有标签页时没人会问图标。
      const tab = activeTab(record) || record.tabs[0]
      if (!tab) return null
      record.webIcons = createLauncherFavicons({
        // 走 net.request 而不是 session.fetch：见 icon-fetch.js 顶部注释（响应头非 Latin-1 会炸主进程）。
        fetchImage: createIconFetch(
          tab.view.webContents.session,
          (options) => net.request(options)
        )
      })
    }
    return record.webIcons
  }

  /**
   * 只把活动标签页的视图挂在窗口上。切换标签页就是换挂哪一个：摘下来的视图还活着，页面不
   * 重新加载，滚动位置、登录态与后退历史都不受影响。欢迎页（`home`）与页面浮层让位
   * （`cover`）都是「什么都不挂」。
   */
  function syncWebVisibility(record) {
    const win = record.win
    if (!win || win.isDestroyed()) return
    const tab = activeTab(record)
    const wanted =
      tab && !tab.home && !record.cover && !tab.view.webContents.isDestroyed() ? tab : null
    const attached = record.attachedTabId
      ? record.tabs.find((item) => item.id === record.attachedTabId)
      : null
    if (attached && attached !== wanted) {
      win.contentView.removeChildView(attached.view)
      record.attachedTabId = ''
    }
    if (!wanted || record.attachedTabId === wanted.id) return
    win.contentView.addChildView(wanted.view)
    record.attachedTabId = wanted.id
  }

  function resizeTab(record, tab, width, height) {
    if (tab.view.webContents.isDestroyed()) return
    const top = Math.min(record.spec.webContent.top, height)
    tab.view.setBounds({ x: 0, y: top, width, height: Math.max(0, height - top) })
  }

  function requireWeb(record) {
    if (!record.win || record.win.isDestroyed() || !record.tabs.length)
      throw new Error('网页浮窗尚未打开')
    return record.win
  }

  function closeTabView(tab) {
    if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close()
  }

  /** 新标签页默认是空白的「新标签页」（欢迎页画在插件页面上）。 */
  function createWebTab(record, win) {
    const view = new WebContentsView({
      webPreferences: {
        partition: `persist:mica-launcher-${record.manifest.id}`,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false
      }
    })
    const tab = {
      id: `tab-${++record.tabSeq}`,
      view,
      home: true,
      error: '',
      favicon: '',
      faviconFor: '',
      title: ''
    }
    record.tabs.push(tab)
    bindTabEvents(record, tab, win)
    const [width, height] = win.getContentSize()
    resizeTab(record, tab, width, height)
    return tab
  }

  /** 开一个标签页并切到它；`url` 为空就是空白的新标签页。 */
  function openWebTab(record, win, url = '') {
    if (record.tabs.length >= MAX_WEB_TABS) throw new Error(`最多同时打开 ${MAX_WEB_TABS} 个标签页`)
    const tab = createWebTab(record, win)
    record.activeTabId = tab.id
    if (url) {
      tab.home = false
      void tab.view.webContents.loadURL(url).catch(() => {})
    }
    syncWebVisibility(record)
    return tab
  }

  function closeWebTab(record, win, tabId) {
    const index = record.tabs.findIndex((item) => item.id === tabId)
    if (index < 0) throw new Error('标签页不存在')
    const [closed] = record.tabs.splice(index, 1)
    if (record.attachedTabId === closed.id) {
      win.contentView.removeChildView(closed.view)
      record.attachedTabId = ''
    }
    closeTabView(closed)
    if (record.activeTabId === closed.id) {
      // 关掉当前标签页后落到右边那个，没有就往左找一个，和浏览器一样。
      const next = record.tabs[index] || record.tabs[index - 1] || null
      record.activeTabId = next ? next.id : ''
    }
    // 最后一页关掉就留一个空白页：浮窗不该变成一片什么都没有的窗口。
    if (!record.tabs.length) record.activeTabId = openWebTab(record, win).id
    syncWebVisibility(record)
  }

  function bindTabEvents(record, tab, win) {
    const id = record.manifest.id
    const wc = tab.view.webContents
    wc.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
    wc.session.setPermissionCheckHandler(() => false)
    const guard = (event, url) => {
      if (!allowedWebUrl(event.url ?? url)) event.preventDefault()
    }
    wc.on('will-navigate', guard)
    wc.on('will-redirect', guard)
    wc.on('will-frame-navigate', guard)
    // 页面里的 `window.open` / `target=_blank` 像浏览器一样开成新标签页，而不是把当前页顶掉。
    wc.setWindowOpenHandler(({ url }) => {
      if (allowedWebUrl(url)) {
        try {
          openWebTab(record, win, url)
          pushWebState(id, record)
        } catch (error) {
          onError(error?.message || error)
        }
      }
      return { action: 'deny' }
    })
    for (const event of [
      'did-navigate',
      'did-navigate-in-page',
      'did-start-loading',
      'did-stop-loading',
      'page-title-updated'
    ]) {
      wc.on(event, () => {
        if (event === 'did-start-loading') tab.error = ''
        pushWebState(id, record)
      })
    }
    wc.on('page-favicon-updated', (_event, favicons) => {
      if (tab.home) return
      // Inline icons arrive as `data:image/…` and are already drawable by the page;
      // sites that declare one this way usually have no `/favicon.ico` to fall back to.
      const candidate = Array.isArray(favicons)
        ? favicons.find((value) => {
            return allowedWebUrl(value) || Boolean(inlineIconDataUrl(value))
          })
        : ''
      tab.favicon = candidate || ''
      tab.faviconFor = candidate ? wc.getURL() : ''
      pushWebState(id, record)
    })
    wc.on('did-fail-load', (_event, code, description, _url, mainFrame) => {
      if (mainFrame && code !== -3) {
        tab.error = description
        pushWebState(id, record)
      }
    })
    wc.on('before-input-event', (_event, input) => {
      if (input.type !== 'keyDown' || input.isAutoRepeat) return
      if (!input.meta && !input.control) return
      relayKey(record, input)
    })
  }

  /**
   * 拖动整扇浮窗：页面按住标签栏走开几像素后开一次拖动，主进程按系统光标挪窗口。
   * 页面读不出这件事——窗口跟着光标走时，鼠标在页面里的坐标反而不变，所以只能在这里
   * 按帧读光标；松手由页面调 `dragEnd` 收尾。
   */
  function endWindowDrag(record) {
    if (record.dragTimer) clearInterval(record.dragTimer)
    record.dragTimer = null
  }

  function beginWindowDrag(record) {
    const win = record.win
    if (!win || win.isDestroyed()) throw new Error('浮窗尚未打开')
    endWindowDrag(record)
    const origin = screen.getCursorScreenPoint()
    const [left, top] = win.getPosition()
    const startedAt = Date.now()
    const timer = setInterval(() => {
      const current = record.win
      if (!current || current.isDestroyed() || Date.now() - startedAt > DRAG_MAX_MS) {
        endWindowDrag(record)
        return
      }
      const point = screen.getCursorScreenPoint()
      current.setPosition(
        Math.round(left + point.x - origin.x),
        Math.round(top + point.y - origin.y)
      )
    }, DRAG_POLL_MS)
    // 拖动不该是「进程还活着」的理由。
    timer.unref?.()
    record.dragTimer = timer
  }

  async function show(id) {
    const record = requireRecord(id)
    // A failed or occupied shortcut is retried when the user opens the launcher, and
    // a settings change made in the meantime is picked up here too.
    applyShortcut(id, record, { retry: true })
    // 位置以用户拖到的地方为准。建窗时窗口会先落在系统默认位置，所以记录要在建窗
    // 之前读出来，免得那一次默认位置被当成用户的选择。
    let remembered = null
    let created = false
    if (!record.win || record.win.isDestroyed()) {
      created = true
      remembered = savedPosition(id)
      const spec = record.spec
      const win = new BrowserWindow({
        width: spec.width,
        height: spec.height,
        show: false,
        frame: false,
        resizable: !!spec.webContent,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        skipTaskbar: true,
        alwaysOnTop: true,
        ...(platform === 'darwin' ? { type: 'panel' } : {}),
        // 不取焦点的浮窗出现时不是 key window，第一下点击默认会被「先激活窗口」吞掉；
        // 让它直接落到页面上，用户点地址栏就是点地址栏。
        ...(platform === 'darwin' && spec.focusOnShow === false ? { acceptFirstMouse: true } : {}),
        title: spec.title,
        backgroundColor: backgroundColor(),
        webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true }
      })
      record.win = win
      win.on('closed', () => {
        if (record.win !== win) return
        clearTimeout(record.positionTimer)
        record.positionTimer = null
        record.positionTracking = false
        for (const tab of record.tabs) closeTabView(tab)
        record.tabs = []
        record.activeTabId = ''
        record.attachedTabId = ''
        record.cover = false
        record.webIcons?.clear()
        record.webIcons = null
        record.win = null
      })
      // macOS panels accept keyboard focus without activating the app and already
      // join all Spaces, including fullscreen. setVisibleOnAllWorkspaces would
      // additionally transform the app's process type and disturb other windows.
      if (platform !== 'darwin') win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
      if (!spec.webContent)
        win.on('blur', () => {
          if (!win.isDestroyed()) win.hide()
        })
      win.on('close', (event) => {
        if (!disposed && records.has(id)) {
          event.preventDefault()
          win.hide()
        }
      })
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      win.webContents.on('will-navigate', (event, target) => {
        if (target !== launcherUrl(id)) event.preventDefault()
      })
      win.webContents.on('before-input-event', (event, input) => {
        if (input.type === 'keyDown' && input.key === 'Escape') {
          event.preventDefault()
          win.hide()
        }
      })
      if (spec.webContent) {
        // 标签页跟着窗口走：视图按窗口尺寸排好，切换标签页时不用再算一次。
        win.on('resize', () => {
          const [width, height] = win.getContentSize()
          for (const tab of record.tabs) resizeTab(record, tab, width, height)
        })
        win.webContents.on('did-finish-load', () => pushWebState(id, record))
        record.activeTabId = createWebTab(record, win).id
      }
      try {
        record.loading = win.loadURL(launcherUrl(id))
        await record.loading
      } catch (error) {
        record.win = null
        for (const tab of record.tabs) closeTabView(tab)
        record.tabs = []
        record.activeTabId = ''
        record.attachedTabId = ''
        record.cover = false
        if (!win.isDestroyed()) win.destroy()
        throw error
      } finally {
        record.loading = null
      }
    } else if (record.loading) await record.loading
    // Loading can finish after the plugin was disabled or the application quit.
    if (disposed || records.get(id) !== record || !record.win || record.win.isDestroyed()) return
    const win = record.win
    const [width, height] = win.getSize()
    // 已经存在的窗口本来就在用户拖到的位置，保持不动；新开的窗口落回上次记录的位置，
    // 从没打开过时才在光标所在屏幕居中偏上。只有坐标真的够不着任何屏幕时才挪。
    const [left, top] = win.getPosition()
    const point = created ? remembered : { x: left, y: top }
    const nearest = screen.getDisplayNearestPoint(point || screen.getCursorScreenPoint())
    const target = point
      ? placeablePoint(point, [width, height], screen.getAllDisplays(), nearest)
      : {
          x: Math.round(nearest.workArea.x + (nearest.workArea.width - width) / 2),
          y: Math.round(nearest.workArea.y + Math.max(0, (nearest.workArea.height - height) / 3))
        }
    win.setPosition(target.x, target.y)
    if (!record.positionTracking) {
      record.positionTracking = true
      const track = () => {
        if (win.isDestroyed() || records.get(id) !== record) return
        const [x, y] = win.getPosition()
        rememberPosition(id, { x, y })
      }
      // 拖动过程中 move 事件很密，停手后再落盘；moved 在 macOS / Windows 上只在
      // 拖完时来一次，Linux 没有它，所以两条路都留着。
      win.on('move', () => {
        clearTimeout(record.positionTimer)
        record.positionTimer = setTimeout(track, POSITION_WRITE_DELAY_MS)
      })
      win.on('moved', () => {
        clearTimeout(record.positionTimer)
        record.positionTimer = null
        track()
      })
      // 拖完马上按 Esc 隐藏时不能把最后这段位移丢掉。
      win.on('hide', () => {
        // 窗口收起来了，还按着的那次拖动到此为止：别让它在后台继续跟光标。
        endWindowDrag(record)
        if (!record.positionTimer) return
        clearTimeout(record.positionTimer)
        record.positionTimer = null
        track()
      })
    }
    // 不取焦点的启动器只把窗口浮到最前：用户可能正在别的 app 里打字，唤出浮窗不该把
    // 那串字收走。macOS 的非激活面板一旦成为 key window，前一个 app 看着还是激活态，
    // 键却已经跑到这里——`showInactive` 不 makeKey，焦点留在原处，想输入时点一下窗口。
    if (record.spec.focusOnShow === false) win.showInactive()
    else {
      win.show()
      win.focus()
    }
  }

  function launcherUrl(id) {
    const url = new URL(pageUrl)
    url.searchParams.set('pluginLauncher', id)
    return url.href
  }

  function remove(id, record = records.get(id)) {
    if (!record) return
    if (records.get(id) === record) records.delete(id)
    endWindowDrag(record)
    clearTimeout(record.positionTimer)
    record.positionTimer = null
    record.positionTracking = false
    if (record.settingsPath && record.onSettings)
      unwatchFile(record.settingsPath, record.onSettings)
    record.settingsPath = null
    record.onSettings = null
    if (record.registered) globalShortcut.unregister(record.shortcut)
    record.registered = false
    for (const tab of record.tabs) closeTabView(tab)
    record.tabs = []
    record.activeTabId = ''
    record.attachedTabId = ''
    record.cover = false
    record.webIcons?.clear()
    record.webIcons = null
    if (record.win && !record.win.isDestroyed()) record.win.destroy()
    settingsStores.delete(id)
  }

  async function control({ pluginId, action, path, url } = {}) {
    const record = requireRecord(pluginId)
    // 拖动窗口是整个浮窗的事，不依赖网页视图：标签栏按下走开几像素就开拖，松手结束。
    if (action === 'window.dragBegin') {
      beginWindowDrag(record)
      return {}
    }
    if (action === 'window.dragEnd') {
      endWindowDrag(record)
      return {}
    }
    if (typeof action === 'string' && action.startsWith('web.')) {
      if (!record.spec.webContent) throw new Error('此启动器未声明网页内容')
      const win = requireWeb(record)
      if (action === 'web.state') return webState(record)
      if (action === 'web.openTab') {
        // 空串（或没给）就是空白标签页，其余必须是外壳认可的地址。
        if (url && !allowedWebUrl(url))
          throw new Error('只允许有效的 HTTP(S) 地址或 about:blank')
        const tab = openWebTab(record, win, url === 'about:blank' ? '' : url || '')
        pushWebState(pluginId, record)
        return { id: tab.id }
      }
      if (action === 'web.selectTab') {
        const id = String(path?.id || '')
        if (!record.tabs.some((tab) => tab.id === id)) throw new Error('标签页不存在')
        if (record.activeTabId !== id) {
          record.activeTabId = id
          syncWebVisibility(record)
          pushWebState(pluginId, record)
        }
        return {}
      }
      if (action === 'web.closeTab') {
        const id = String(path?.id || record.activeTabId || '')
        closeWebTab(record, win, id)
        pushWebState(pluginId, record)
        return {}
      }
      const tab = activeTab(record)
      const wc = tab?.view.webContents
      if (!tab || !wc || wc.isDestroyed()) throw new Error('网页浮窗尚未打开')
      if (action === 'web.navigate') {
        if (!allowedWebUrl(url)) throw new Error('只允许有效的 HTTP(S) 地址或 about:blank')
        tab.home = false
        tab.error = ''
        syncWebVisibility(record)
        void wc.loadURL(url).catch(() => {})
      } else if (action === 'web.home') {
        tab.home = true
        tab.error = ''
        tab.favicon = ''
        tab.faviconFor = ''
        syncWebVisibility(record)
        pushWebState(pluginId, record)
      } else if (action === 'web.back') {
        if (wc.navigationHistory.canGoBack()) {
          tab.home = false
          syncWebVisibility(record)
          wc.navigationHistory.goBack()
        }
      } else if (action === 'web.forward') {
        if (wc.navigationHistory.canGoForward()) {
          tab.home = false
          syncWebVisibility(record)
          wc.navigationHistory.goForward()
        }
      } else if (action === 'web.reload') {
        if (!tab.home) wc.reload()
      } else if (action === 'web.cover') {
        // 页面要在网页区域上画浮层（地址栏的最近访问列表）：临时把网页视图摘下来，
        // 关掉再挂回去。与 web.home 不同，标签页仍是「正在浏览」的那一页，只是暂时让位；
        // 摘下来的视图还活着，滚动位置与登录态都不受影响。
        record.cover = !(path && typeof path === 'object' && path.cover === false)
        syncWebVisibility(record)
      } else if (action === 'web.favicon') {
        if (!allowedWebUrl(url) && !inlineIconDataUrl(url))
          throw new Error('只允许有效的 HTTP(S) 图标地址')
        return { dataUrl: (await webIcons(record)?.load(url)) ?? '' }
      } else throw new Error('不支持的网页动作')
      return {}
    }
    if (action === 'status')
      return { shortcut: record.shortcut, registered: record.registered, error: record.error }
    if (action === 'show') {
      await show(pluginId)
      return {}
    }
    if (action === 'retry') {
      applyShortcut(pluginId, record, { retry: true })
      return control({ pluginId, action: 'status' })
    }
    if (action === 'close') {
      record.win?.hide()
      return {}
    }
    if (action === 'openPath') {
      // 搜索结果默认落在**新开的编辑器窗口**上：当前窗口（可能在对话里、可能连着别的
      // 机器）保持不动，看文件是一件并行的事。
      await openEditorWindow(await resolveEditorTarget(path))
    } else if (action === 'configure') {
      await deliver({ type: 'configurePlugin', pluginId })
    } else throw new Error('不支持的启动器动作')
    record.win?.hide()
    return {}
  }

  sync()
  watchFile(statePath, { interval: 400, persistent: false }, sync)
  return {
    control,
    sync,
    close() {
      disposed = true
      unwatchFile(statePath, sync)
      for (const [id, record] of [...records]) remove(id, record)
    }
  }
}
