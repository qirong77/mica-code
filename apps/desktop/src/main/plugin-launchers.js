import { mkdirSync, readFileSync, renameSync, watchFile, unwatchFile, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createPluginSettingsStore } from '@packages/mica-plugin/PluginSettings.js'
import { resolveMicaHome } from '@packages/mica-config/index.js'
import { resolveEditorTarget } from './editor-window.js'
import { createLauncherFavicons, inlineIconDataUrl } from './launcher-favicon.js'

/** 浮窗位置：`{ "<pluginId>": { x, y } }`，键是启动器，值是窗口左上角。 */
const WINDOW_POSITIONS_FILE = 'launcher-windows.json'
/** macOS 拖窗时 move 事件很密；停手后再落盘，Linux 没有 moved 事件所以还得靠它。 */
const POSITION_WRITE_DELAY_MS = 300
/** 窗口至少要和一块屏幕重叠这么多，才算「用户还够得着」。 */
const REACHABLE_WIDTH = 80
const REACHABLE_HEIGHT = 40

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
      view: null,
      webAttached: false,
      webHome: !!spec.webContent,
      loading: null,
      shortcut: '',
      settingError: '',
      registered: false,
      error: '',
      webError: '',
      webFavicon: '',
      webFaviconFor: '',
      webIcons: null,
      settingsPath: null,
      onSettings: null,
      positionTracking: false,
      positionTimer: null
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

  function webState(record) {
    const wc = record.view.webContents
    const url = wc.getURL()
    const stateUrl = record.webHome || url === 'about:blank' ? '' : url
    return {
      url: stateUrl,
      home: record.webHome,
      canGoBack: wc.navigationHistory.canGoBack(),
      canGoForward: wc.navigationHistory.canGoForward(),
      loading: wc.isLoading(),
      // An icon belongs to the page it was reported for. Keyed by URL instead of
      // cleared on every load, because a single-page app reports its icon once and
      // then navigates within itself: clearing on the next `did-start-loading` threw
      // the icon away for good, since Chromium only re-announces a *changed* icon.
      ...(record.webFavicon && record.webFaviconFor && record.webFaviconFor === stateUrl
        ? { faviconUrl: record.webFavicon }
        : {}),
      ...(record.webError ? { error: record.webError } : {})
    }
  }

  function pushWebState(id, record) {
    const win = record.win
    if (!win || win.isDestroyed() || !record.view || record.view.webContents.isDestroyed()) return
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

  /** Icons are inlined here because the plugin page may only draw `data:` images. */
  function webIcons(record) {
    if (!record.webIcons) {
      record.webIcons = createLauncherFavicons({
        fetchImage: (url, options) => record.view.webContents.session.fetch(url, options)
      })
    }
    return record.webIcons
  }

  function showWebContent(record) {
    if (!record.view || record.webAttached) return
    record.win.contentView.addChildView(record.view)
    record.webAttached = true
  }

  function hideWebContent(record) {
    if (!record.view || !record.webAttached) return
    record.win.contentView.removeChildView(record.view)
    record.webAttached = false
  }

  function attachWebContent(id, record, win) {
    const view = new WebContentsView({
      webPreferences: {
        partition: `persist:mica-launcher-${id}`,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false
      }
    })
    record.view = view
    const wc = view.webContents
    wc.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
    wc.session.setPermissionCheckHandler(() => false)
    const resize = () => {
      if (win.isDestroyed() || wc.isDestroyed()) return
      const [width, height] = win.getContentSize()
      const top = Math.min(record.spec.webContent.top, height)
      view.setBounds({ x: 0, y: top, width, height: Math.max(0, height - top) })
    }
    resize()
    win.on('resize', resize)
    const guard = (event, url) => {
      if (!allowedWebUrl(event.url ?? url)) event.preventDefault()
    }
    wc.on('will-navigate', guard)
    wc.on('will-redirect', guard)
    wc.on('will-frame-navigate', guard)
    wc.setWindowOpenHandler(({ url }) => {
      if (allowedWebUrl(url)) void wc.loadURL(url).catch(() => {})
      return { action: 'deny' }
    })
    for (const event of [
      'did-navigate',
      'did-navigate-in-page',
      'did-start-loading',
      'did-stop-loading'
    ]) {
      wc.on(event, () => {
        if (event === 'did-start-loading') record.webError = ''
        pushWebState(id, record)
      })
    }
    wc.on('page-favicon-updated', (_event, favicons) => {
      if (record.webHome) return
      // Inline icons arrive as `data:image/…` and are already drawable by the page;
      // sites that declare one this way usually have no `/favicon.ico` to fall back to.
      const candidate = Array.isArray(favicons)
        ? favicons.find((value) => {
            return allowedWebUrl(value) || Boolean(inlineIconDataUrl(value))
          })
        : ''
      record.webFavicon = candidate || ''
      record.webFaviconFor = candidate ? wc.getURL() : ''
      pushWebState(id, record)
    })
    wc.on('did-fail-load', (_event, code, description, _url, mainFrame) => {
      if (mainFrame && code !== -3) {
        record.webError = description
        pushWebState(id, record)
      }
    })
    win.webContents.on('did-finish-load', () => pushWebState(id, record))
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
        if (record.view && !record.view.webContents.isDestroyed()) record.view.webContents.close()
        record.view = null
        record.webAttached = false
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
      if (spec.webContent) attachWebContent(id, record, win)
      try {
        record.loading = win.loadURL(launcherUrl(id))
        await record.loading
      } catch (error) {
        record.win = null
        if (record.view && !record.view.webContents.isDestroyed()) record.view.webContents.close()
        record.view = null
        record.webAttached = false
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
    clearTimeout(record.positionTimer)
    record.positionTimer = null
    record.positionTracking = false
    if (record.settingsPath && record.onSettings)
      unwatchFile(record.settingsPath, record.onSettings)
    record.settingsPath = null
    record.onSettings = null
    if (record.registered) globalShortcut.unregister(record.shortcut)
    record.registered = false
    if (record.view && !record.view.webContents.isDestroyed()) record.view.webContents.close()
    record.view = null
    record.webAttached = false
    record.webIcons?.clear()
    record.webIcons = null
    if (record.win && !record.win.isDestroyed()) record.win.destroy()
    settingsStores.delete(id)
  }

  async function control({ pluginId, action, path, url } = {}) {
    const record = requireRecord(pluginId)
    if (typeof action === 'string' && action.startsWith('web.')) {
      if (!record.spec.webContent) throw new Error('此启动器未声明网页内容')
      if (!record.view || record.view.webContents.isDestroyed()) throw new Error('网页浮窗尚未打开')
      const wc = record.view.webContents
      if (action === 'web.state') return webState(record)
      if (action === 'web.navigate') {
        if (!allowedWebUrl(url)) throw new Error('只允许有效的 HTTP(S) 地址或 about:blank')
        showWebContent(record)
        record.webHome = false
        record.webError = ''
        void wc.loadURL(url).catch(() => {})
      } else if (action === 'web.home') {
        record.webHome = true
        record.webError = ''
        record.webFavicon = ''
        record.webFaviconFor = ''
        hideWebContent(record)
        pushWebState(pluginId, record)
      } else if (action === 'web.back') {
        if (wc.navigationHistory.canGoBack()) {
          showWebContent(record)
          record.webHome = false
          wc.navigationHistory.goBack()
        }
      } else if (action === 'web.forward') {
        if (wc.navigationHistory.canGoForward()) {
          showWebContent(record)
          record.webHome = false
          wc.navigationHistory.goForward()
        }
      } else if (action === 'web.reload') {
        if (!record.webHome) wc.reload()
      } else if (action === 'web.cover') {
        // 页面要在网页区域上画浮层（地址栏的最近访问列表）：临时把网页视图摘下来，
        // 关掉再挂回去。与 web.home 不同，`webHome` 不变——页面仍是「正在浏览」的那一页，
        // 只是暂时让位；摘下来的视图还活着，滚动位置与登录态都不受影响。
        if (path && typeof path === 'object' && path.cover === false) {
          if (!record.webHome) showWebContent(record)
        } else {
          hideWebContent(record)
        }
      } else if (action === 'web.favicon') {
        if (!allowedWebUrl(url) && !inlineIconDataUrl(url))
          throw new Error('只允许有效的 HTTP(S) 图标地址')
        return { dataUrl: (await webIcons(record).load(url)) ?? '' }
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
