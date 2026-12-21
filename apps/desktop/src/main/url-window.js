/**
 * 普通 URL 窗口（`client.openWindow`）：只装载一个 HTTP(S) 地址，不注入 preload，
 * 不加入主窗口集合。
 *
 * 同一个站点（origin）只留一扇窗：再次打开只是把它端到前面，页面留在内存里不重载 ——
 * 页面里没落盘的那部分现场（正在编辑的内容、滚动位置、跑着的页面逻辑）都还在。cookie 与
 * localStorage 本身写在 app 的默认 profile 里，窗口销毁也不丢；保活留下的是「活着的那份」。
 *
 * 用户点关闭不销毁窗口，只是隐藏；默认四小时没人再打开它才真正销毁（`window-retention.js`
 * 的 `URL_WINDOW_RETENTION_MS`）。应用退出时全部收掉。
 */

import { URL_WINDOW_RETENTION_MS, retainHiddenWindow } from './window-retention.js'

const DEFAULT_SIZE = { width: 1280, height: 800 }
const MIN_SIZE = { width: 900, height: 560 }

export function createUrlWindows({
  BrowserWindow,
  backgroundColor,
  openExternal = null,
  onError = console.warn,
  isQuitting = () => false,
  retentionMs = URL_WINDOW_RETENTION_MS,
  schedule,
  cancel
} = {}) {
  /** origin → 那扇窗；窗口真正销毁时自己从表里消失。 */
  const windows = new Map()

  function open(target) {
    const url = httpUrl(target)
    const key = new URL(url).origin
    const existing = windows.get(key)
    if (existing && !existing.win.isDestroyed()) {
      reuse(existing, url)
      return existing.win
    }
    return create(key, url)
  }

  function create(key, url) {
    const win = new BrowserWindow({
      ...DEFAULT_SIZE,
      minWidth: MIN_SIZE.width,
      minHeight: MIN_SIZE.height,
      show: false,
      autoHideMenuBar: true,
      title: 'Mica Code',
      backgroundColor: typeof backgroundColor === 'function' ? backgroundColor() : backgroundColor,
      // 不设置 titleBarStyle / preload，保持普通原生窗口和普通网页上下文。
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    })

    const state = { win, entry: url, dispose: null }
    windows.set(key, state)
    state.dispose = retainHiddenWindow(win, {
      retentionMs,
      ...(schedule ? { schedule } : {}),
      ...(cancel ? { cancel } : {})
    })

    win.on('close', (event) => {
      // 关闭只是隐藏：那边的登录态与页面现场留着，下次点同一个站点直接端回来。
      // 应用退出时不能再拦：否则「关闭即隐藏」会让 ⌘Q 关不完这些窗口。
      if (win.isDestroyed() || isQuitting()) return
      event.preventDefault()
      win.hide()
    })
    win.on('closed', () => {
      state.dispose?.()
      if (windows.get(key) === state) windows.delete(key)
    })
    win.on('ready-to-show', () => showWindow(win))
    // 网页自己请求新窗口时交给系统浏览器，避免普通 URL 窗口递归创建应用窗口。
    win.webContents.setWindowOpenHandler((details) => {
      if (openExternal && /^(https?:|mailto:)/i.test(details.url)) openExternal(details.url)
      return { action: 'deny' }
    })
    load(win, url)
    return win
  }

  /**
   * 已经有这个站点的窗口：端到前面。
   *
   * 同一个入口再点一次**不重载**（页面自己走到哪儿就留在哪儿）；换了一个地址才导航 ——
   * 用户点的是那条具体的链接，不是「把这台机器端出来」。
   */
  function reuse(state, url) {
    const win = state.win
    if (state.entry !== url) {
      state.entry = url
      load(win, url)
    }
    showWindow(win)
  }

  function load(win, url) {
    void win.loadURL(url).catch((error) => {
      onError(error)
      // 导航失败时也让用户看到这个窗口，避免点击后像没有反应。
      showWindow(win)
    })
  }

  return {
    open,
    get size() {
      return windows.size
    },
    close() {
      for (const state of windows.values()) {
        state.dispose?.()
        if (!state.win.isDestroyed()) state.win.destroy()
      }
      windows.clear()
    }
  }

  function showWindow(win) {
    if (win.isDestroyed()) return
    if (win.isMinimized?.()) win.restore()
    win.show()
    win.focus()
  }
}

function httpUrl(value) {
  let url
  try {
    url = new URL(String(value ?? ''))
  } catch {
    throw new Error('Only HTTP and HTTPS URLs are supported')
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error('Only HTTP and HTTPS URLs are supported')
  }
  return url.href
}
