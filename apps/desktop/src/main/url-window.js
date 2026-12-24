/**
 * 普通 URL 窗口（`client.openWindow`）：只装载一个 HTTP(S) 地址，不注入 preload，
 * 不加入主窗口集合。
 *
 * 同一个站点（origin）只留一扇窗：再次打开只是把它端到前面，页面留在内存里不重载 ——
 * 页面里没落盘的那部分现场（正在编辑的内容、滚动位置、跑着的页面逻辑）都还在。cookie 与
 * localStorage 本身写在 app 的默认 profile 里，窗口销毁也不丢；保活留下的是「活着的那份」。
 *
 * 保活有个前提：窗口里装的还是它自己的站点。页面里的链接与跳转（尤其在没有客户端桥的
 * 页面里）会把整扇窗带去别处，这时「再点这条记录」不能只是端到前面 —— 端出来的是另一
 * 个站点的窗，用户看到的就像是点错了窗口。
 *
 * 用户点关闭不销毁窗口，只是隐藏；默认四小时没人再打开它才真正销毁（`window-retention.js`
 * 的 `URL_WINDOW_RETENTION_MS`）。应用退出时全部收掉。
 *
 * 「运行电脑」弹窗里再选一台电脑时，页面没有客户端桥，只能用 `location.assign` 切过去。
 * 那种同源根路径、换了 `remoteMachine` 的导航由这里在 `will-navigate` 拦下交给
 * `onMachineSwitch`：外壳改为聚焦目标机器已有的窗口（本机主窗口或那台电脑的弹窗），
 * 当前弹窗留在后台原样保活、不重载——来回切机器是换显示，不是把当前这扇窗换掉内容。
 */

import { URL_WINDOW_RETENTION_MS, retainHiddenWindow } from './window-retention.js'

const DEFAULT_SIZE = { width: 1280, height: 800 }
const MIN_SIZE = { width: 900, height: 560 }

export function createUrlWindows({
  BrowserWindow,
  backgroundColor,
  openExternal = null,
  onMachineSwitch = null,
  onError = console.warn,
  isQuitting = () => false,
  retentionMs = URL_WINDOW_RETENTION_MS,
  schedule,
  cancel
} = {}) {
  /** 窗口键 → 那扇窗；窗口真正销毁时自己从表里消失。 */
  const windows = new Map()

  function open(target) {
    const url = httpUrl(target)
    const key = windowKey(url)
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
      // 机器窗口从第一帧起就带机器名：页面标题要等 bundle 跑起来才写，原生标题栏
      // 在加载期间先显示「Mica Code」会让人以为开的是本机窗口。
      title: windowTitle(url),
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
    // 换机器导航：只有「运行电脑」弹窗（入口带 `remoteMachine`）拦得下，普通地址的窗
    // 照常导航。页面内 `pushState` 不走这里，同台机器的整页跳转（带回自己的
    // `remoteMachine`）也不是换机器，都放行原样加载。
    win.webContents.on('will-navigate', (event, target) => {
      if (!onMachineSwitch || !machineSwitchFrom(state.entry, target)) return
      if (onMachineSwitch(target, win)) event.preventDefault()
    })
    load(win, url)
    return win
  }

  /**
   * 已经有这个站点的窗口：端到前面。
   *
   * 同一个入口再点一次**不重载**（页面自己走到哪儿就留在哪儿）；换了一个地址才导航 ——
   * 用户点的是那条具体的链接，不是「把这台机器端出来」。窗口已经离开这个站点时同样要
   * 导航回来：那时页面里留下的是别处的现场，留着它等于把「这条记录」指向另一扇窗。
   */
  function reuse(state, url) {
    const win = state.win
    if (state.entry !== url || !sameSite(currentUrl(win), url)) {
      state.entry = url
      load(win, url)
    }
    showWindow(win)
  }

  /** 窗口当下装着的地址；还没开始导航或已经销毁时是空串。 */
  function currentUrl(win) {
    try {
      if (win.isDestroyed() || win.webContents.isDestroyed?.()) return ''
      return win.webContents.getURL()
    } catch {
      return ''
    }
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

/** 机器窗口的标题：只认打开时带上的显示名，不参与任何判定。 */
function windowTitle(url) {
  try {
    const name = new URL(url).searchParams.get('remoteMachineName')?.trim()
    return name ? `${name} — Mica Code` : 'Mica Code'
  } catch {
    return 'Mica Code'
  }
}

/**
 * 窗口现在装的还是不是这个站点。
 *
 * 空地址（还没导航上 / 窗口刚建）算「还在」：那时重载一次只是白跑一趟。
 */
function sameSite(current, target) {
  if (!current) return true
  try {
    return new URL(current).origin === new URL(target).origin
  } catch {
    return false
  }
}

/**
 * 一台电脑一扇窗：机器窗口（`?remoteMachine=…`）的键带上机器 id，普通地址仍按 origin 认。
 *
 * 「运行电脑」打开的窗口都落在同一个 origin 上（本机运行时只是把请求中继到那台），
 * 只按 origin 复用会让第二台电脑把第一台的窗口导航走，用户看到的是同一扇窗换了内容。
 */
function windowKey(url) {
  const parsed = new URL(url)
  const machineId = remoteMachineIdOf(url)
  return machineId ? `${parsed.origin}|remote:${machineId}` : parsed.origin
}

/** 地址里带的运行电脑 id；只是给显示/窗口身份用的显示名参数不在这里认。 */
export function remoteMachineIdOf(url) {
  try {
    return new URL(url).searchParams.get('remoteMachine')?.trim() || ''
  } catch {
    return ''
  }
}

/**
 * 这次同源跳转是不是「换一台电脑」：目标与入口同一 origin、落在根路径、且
 * `remoteMachine` 与入口那台不同（目标没带该参数就是回本机）。
 *
 * 只认根路径：页面里带会话参数的整页跳转、分享页之类都不是选机器，放行原样加载，
 * 不能把它们劫成聚焦别的窗口。
 */
function machineSwitchFrom(entry, target) {
  const from = new URL(entry)
  const fromId = from.searchParams.get('remoteMachine')?.trim()
  if (!fromId) return false
  let to
  try {
    to = new URL(target)
  } catch {
    return false
  }
  if (to.origin !== from.origin) return false
  if (to.pathname !== '/' && to.pathname !== '/index.html') return false
  return (to.searchParams.get('remoteMachine')?.trim() || '') !== fromId
}
