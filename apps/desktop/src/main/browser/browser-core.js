/**
 * 受控浏览器的纯逻辑：状态投影、owner 解析、cookie 归一化、路由编译、按键映射。
 *
 * 这里刻意不 import electron —— 主进程的窗口/视图部分在 browser-manager.js，这里只放
 * 「不需要 Electron 就能算出来」的部分，好让 bun test 直接覆盖（含路由与请求契约）。
 */

import { join } from 'node:path'
import {
  OWNER_HEADER,
  compileRoutes,
  matchPath,
  normalizeOwner,
  parseBoolean,
  resolveOwner,
  resolveRoute
} from '../shared/endpoint-http.js'

// 路由、归属头与布尔解析与终端控制共用一份实现（见 shared/endpoint-http.js）
export {
  OWNER_HEADER,
  compileRoutes,
  matchPath,
  normalizeOwner,
  parseBoolean,
  resolveOwner,
  resolveRoute
}

export const BROWSER_PARTITION = 'persist:mica-browser'

/**
 * 让「被遮挡」的窗口照常出帧的启动开关。
 *
 * 受控浏览器的窗口默认是隐藏的，而 Chromium 把隐藏/被遮挡的窗口当后台窗口：页面里
 * `requestAnimationFrame` 完全不触发（实测 4 秒 0 次）、`document.visibilityState`
 * 停在 `hidden`。于是靠 rAF 推进的页面（图表、canvas、部分虚拟列表）整页冻结，按可见性
 * 自暂停的 SPA 也主动停下 —— 截图只能拿到冻结前的那一帧。
 *
 * 只有这个开关能解（视图级 `backgroundThrottling: false` 只解定时器节流，rAF 依旧 0；
 * `Page.startScreencast` / `Emulation.setVirtualTimePolicy` / `disable-renderer-backgrounding`
 * / `CalculateNativeWinOcclusion` 都无效）。代价是隐藏窗口持续渲染，见 `browserUnthrottleEnabled`。
 */
export const BROWSER_UNTHROTTLE_SWITCH = 'disable-backgrounding-occluded-windows'

/**
 * Cookie 缓存文件名：按作用域域名派生（`:` → `_`），好让别的进程直接 `cat`。
 * 同一台机器上多个后端（osim000 / osim108 / pre…）各写各的文件，不会互相覆盖。
 */
export function cookieCacheKey(url) {
  let host = ''
  try {
    host = new URL(normalizeUrl(url)).host
  } catch {
    host = ''
  }
  return host.replace(/[^a-zA-Z0-9._-]/g, '_') || 'unknown'
}

/** 缓存写成一对文件：`.txt` 是可直接塞进请求头的 Cookie 头，`.json` 留明细（含过期时间）。 */
export function cookieCachePaths(cacheDir, url) {
  const key = cookieCacheKey(url)
  return {
    key,
    headerPath: join(cacheDir, `${key}.txt`),
    jsonPath: join(cacheDir, `${key}.json`)
  }
}

/** 请求级错误：HTTP 层据此决定状态码（400 参数/状态问题、404 找不到、504 超时） */
export class BrowserRequestError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.name = 'BrowserRequestError'
    this.status = status
  }
}

export function notFoundError(message) {
  return new BrowserRequestError(message, 404)
}

export function timeoutError(message) {
  return new BrowserRequestError(message, 504)
}
/** chrome 条（标签 + 只读地址）的高度，视图从它下面开始 */
export const CHROME_HEIGHT = 38
export const DEFAULT_BROWSER_SIZE = { width: 1180, height: 800 }
const TITLE_MAX = 200
const URL_MAX = 2048

function text(value, max) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed
}

/** 没有协议时按 https 补全：agent 更常直接给 `example.com/path` */
export function normalizeUrl(value) {
  const raw = text(value, URL_MAX)
  if (!raw) return ''
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return raw
  if (raw.startsWith('//')) return `https:${raw}`
  return `https://${raw}`
}

export function normalizeLabel(value, fallback = '受控浏览器') {
  return text(value, 60) || fallback
}

/**
 * 是否让隐藏窗口照常渲染。默认开：受控浏览器的全部意义就是让 agent 看到真实页面，
 * 截到冻结的旧帧等于功能失效。`MICA_BROWSER_UNTHROTTLE=0`（或 false/no/off）关掉，
 * 省下隐藏窗口持续渲染的 CPU —— 代价是上面那段注释里的旧帧问题会回来。
 */
export function browserUnthrottleEnabled(env = {}) {
  return parseBoolean(env.MICA_BROWSER_UNTHROTTLE) !== false
}

/**
 * 把开关挂到 Electron 的 commandLine 上（必须在 app ready 之前调用，晚一点就不生效）。
 * 收成一个函数是为了能单测「默认挂、显式关时不挂」，而不是散在 index.js 里。
 * 返回是否真的挂上了。
 */
export function applyBrowserRenderSwitch(commandLine, env = {}) {
  if (!browserUnthrottleEnabled(env)) return false
  commandLine.appendSwitch(BROWSER_UNTHROTTLE_SWITCH)
  return true
}

/**
 * 逻辑可见状态是否需要广播变更。
 *
 * 「可见」只由用户点顶栏图标或显式演示改变，不跟窗口的 show/hide 事件走（用户最小化、
 * 从 Dock 唤回都会触发那些事件，跟着广播会让顶栏图标乱闪）。这里只在逻辑状态真变了时
 * 才返回事件名。
 */
export function visibilityEventName(logicalVisible, physicalVisible) {
  const next = Boolean(physicalVisible)
  if (next === Boolean(logicalVisible)) return null
  return next ? 'shown' : 'hidden'
}

export function parsePositiveInt(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ''), 10)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback
}

/** 目录里只需要「这个窗口是谁的、叫什么、现在在哪」，明细留给 getBrowser */
export function browserSummary(record) {
  if (!record) return null
  const active = tabSummary(activeTab(record))
  return {
    id: record.id,
    owner: record.owner || null,
    label: record.label,
    incognito: Boolean(record.incognito),
    visible: Boolean(record.visible),
    createdAt: record.createdAt || null,
    // 最近一次被接口调用 / 显示的时间：顶栏那枚按钮按它决定「点一下作用在哪一扇窗口」，
    // 下拉里也按它排序（最近用过的在最上）。
    lastUsedAt: Number(record.lastUsedAt) || 0,
    title: text(active?.title || record.title || '', TITLE_MAX) || '新标签页',
    url: active?.url || '',
    loading: Boolean(active?.loading),
    activeTabId: record.activeTabId || null,
    tabs: (record.tabs || []).map((tab) => tabSummary(tab))
  }
}

export function tabSummary(tab) {
  if (!tab) return null
  return {
    id: tab.id,
    browserId: tab.browserId || null,
    url: tab.url || '',
    title: text(tab.title || '', TITLE_MAX) || tab.url || '新标签页',
    loading: Boolean(tab.loading),
    active: Boolean(tab.active)
  }
}

export function activeTab(record) {
  if (!record) return null
  return (
    (record.tabs || []).find((tab) => tab.id === record.activeTabId) ||
    (record.tabs || [])[0] ||
    null
  )
}

/**
 * 「临时把目标标签页挂上窗口 → 跑一次页面操作 → 切回原来那个」的临界区。
 *
 * 同一窗口上必须串行：窗口同时只挂一个标签页，坐标点击、原生输入、截图与读页面全都按挂载中
 * 的那个算。两段临界区交错时（同一窗口两个标签页并发，或 agent 操作撞上用户点标签栏），后
 * 进去的 run 会落回别人切过去的页面，点歪、截错页。队列按 record 身份分开（WeakMap），不同
 * 窗口照旧并行。
 *
 * 队列尾存的是「已消化错误」的 promise：run 抛错也会先切回再放行下一段，一次失败不卡死整条
 * 队列；错误照原样抛给调用方，不重试。
 *
 * `activate` 是真正切换标签页那一步（主进程里是 activateTabIn，要动 WebContentsView）。这里
 * 只依赖 record 的 activeTabId / tabs，好在 bun test 里直接覆盖并发交错。
 */
export function createTabSwitcher(activate) {
  const tails = new WeakMap()

  return function withTargetTab(record, tab, run) {
    const result = (tails.get(record) || Promise.resolve()).then(async () => {
      // previous 只能在临界区里读：排队期间前一段会把 activeTabId 切回它自己的 previous，
      // 在外面读到的是过期值（切回去就切错了页面）。
      const previous = activeTab(record)
      const switched = !previous || previous.id !== tab.id
      if (switched) activate(record, tab.id)
      try {
        return await run()
      } finally {
        if (switched && previous && record.tabs.includes(previous)) activate(record, previous.id)
      }
    })
    tails.set(
      record,
      result.then(
        () => {},
        () => {}
      )
    )
    return result
  }
}

/**
 * Cookie 头按浏览器自己的顺序拼：path 长的在前，这样同名 cookie 不会取到宽 path 那一个
 * （与 Chromium 的发送顺序一致）。`session` 项的过期时间缺省，按创建时间兜底排序。
 */
export function sortCookiesForHeader(cookies) {
  return [...(cookies || [])].sort((left, right) => {
    const pathDelta = String(right.path || '/').length - String(left.path || '/').length
    if (pathDelta !== 0) return pathDelta
    return (left.creationDate || 0) - (right.creationDate || 0)
  })
}

export function formatCookieHeader(cookies) {
  return sortCookiesForHeader(cookies)
    .map((cookie) => `${cookie.name}=${cookie.value ?? ''}`)
    .join('; ')
}

export function publicCookie(cookie) {
  return {
    name: cookie.name,
    value: cookie.value ?? '',
    domain: cookie.domain || '',
    path: cookie.path || '/',
    httpOnly: Boolean(cookie.httpOnly),
    secure: Boolean(cookie.secure),
    session: Boolean(cookie.session),
    sameSite: cookie.sameSite || 'unspecified',
    hostOnly: Boolean(cookie.hostOnly),
    expirationDate: cookie.expirationDate ?? null
  }
}

/** Electron 认的 sameSite 取值；别的值一律当 unspecified，写库时不会因为一个陌生词整条失败。 */
export const COOKIE_SAME_SITE = ['unspecified', 'no_restriction', 'lax', 'strict']

/**
 * 域 / url → 规范域名：`cookies.get({ domain })` 只认裸域名（`example.com`），
 * 传 URL 或带前导点都匹配不到子域。
 */
export function normalizeCookieDomain(value) {
  const stripped = String(value || '').trim()
  const raw = stripped.replace(/^\.+/, '')
  if (!raw) return ''
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`).hostname
  } catch {
    return ''
  }
}

/**
 * 一条 cookie 的作用域地址。
 *
 * set 用 url 确定来源协议与主机，domain / path 确定精确作用域。
 * remove 的 URL 匹配不等于精确身份删除，不能单凭这个地址隔离父域或同名 path。
 */
export function cookieScopeUrl(cookie) {
  const host = normalizeCookieDomain(cookie?.domain || cookie?.url)
  if (!host) throw new BrowserRequestError('cookie 缺少可用的 domain（或 url）')
  const path = String(cookie?.path || '/').trim() || '/'
  const scheme = cookie?.secure === false ? 'http' : 'https'
  return `${scheme}://${host}${path.startsWith('/') ? path : `/${path}`}`
}

/**
 * 外部写进来的那一条 cookie → Electron `cookies.set` 的参数。
 *
 * 只认已知字段：多传的键会被 Electron 忽略，但把 `value` 之外的字符串原样透传会让
 * 「写进去的到底是什么」变得不可读。`expirationDate` 缺省即会话 cookie。
 */
export function toElectronCookie(input) {
  const cookie = input && typeof input === 'object' ? input : {}
  const name = String(cookie.name ?? '').trim()
  if (!name) throw new BrowserRequestError('cookie 缺少 name')
  const url = cookie.url ? normalizeUrl(cookie.url) : cookieScopeUrl(cookie)
  if (!url) throw new BrowserRequestError(`cookie 的 url 不可用：${cookie.url}`)
  const sameSite = COOKIE_SAME_SITE.includes(cookie.sameSite) ? cookie.sameSite : 'unspecified'
  const expiration =
    Number.isFinite(Number(cookie.expirationDate)) && Number(cookie.expirationDate) > 0
      ? { expirationDate: Number(cookie.expirationDate) }
      : {}
  return {
    url,
    name,
    value: String(cookie.value ?? ''),
    path: String(cookie.path || '/') || '/',
    secure: cookie.secure !== false,
    httpOnly: Boolean(cookie.httpOnly),
    sameSite,
    ...expiration,
    // 只有明确是域 cookie 时才给 domain：给了它 Electron 会写成一个对子域都有效的 cookie，
    // host-only 的那条（登录态里绝大多数）会被悄悄放宽作用域。
    ...(cookie.hostOnly || !cookie.domain ? {} : { domain: String(cookie.domain) })
  }
}

/** 批量写入 / 删除的入参：数组、上限内、每条都带 name。 */
export function normalizeCookiePayload(value, { limit = 2000 } = {}) {
  if (!Array.isArray(value)) throw new BrowserRequestError('cookies 必须是数组')
  if (value.length > limit) throw new BrowserRequestError(`一次最多 ${limit} 条 cookie`)
  return value.map((entry) => (entry && typeof entry === 'object' ? entry : null)).filter(Boolean)
}

/**
 * 一次 evaluate 的返回值：对象照原样 JSON 化（agent 常常直接读 DOM 数据），
 * 函数/undefined 统一成 null，避免 JSON.stringify 把整个响应变成 undefined。
 */
export function serializeEvaluation(value) {
  if (value === undefined) return null
  try {
    JSON.stringify(value)
    return value
  } catch {
    return String(value)
  }
}

const NETWORK_HEADER_DENY =
  /^(cookie|set-cookie|authorization|proxy-authorization|content-length)$/i
const NETWORK_HEADER_MAX = 200

/**
 * 网络记录里保留的请求头：只去掉 Cookie / Authorization 这类又长又敏感的头。
 *
 * 排查「请求到底打给哪个后端」靠的就是 `nuwa-wings: env=osim149-v` 这类自定义头；之前
 * `network` 只留 method/url/status，agent 只能靠「改一个变量再打一次」反推请求头带没带上。
 */
export function pickNetworkHeaders(headers) {
  const picked = {}
  if (!headers || typeof headers !== 'object') return picked
  for (const [rawName, rawValue] of Object.entries(headers)) {
    const name = String(rawName || '')
    if (!name || NETWORK_HEADER_DENY.test(name)) continue
    const value = rawValue == null ? '' : String(rawValue)
    picked[name] =
      value.length > NETWORK_HEADER_MAX ? `${value.slice(0, NETWORK_HEADER_MAX)}…` : value
  }
  return picked
}

/**
 * 等待条件：selector / text / url 任一即可；三个都不给表示「等页面加载完成」。
 *
 * 最后这种空条件是有意支持的：agent 想等一次导航结束时，之前只能自己挑一个近似选择器，
 * 挑不到就只能 `sleep` 硬等（既慢又不可靠）。
 */
export function normalizeWaitCondition(input = {}) {
  const selector = text(input.selector, 500)
  const expected = text(input.text, 500)
  const url = text(input.url, URL_MAX)
  return { selector, text: expected, url, ready: !selector && !expected && !url }
}

const NAMED_KEYS = {
  enter: { key: 'Enter', code: 'Enter', keyCode: 13 },
  tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  space: { key: ' ', code: 'Space', keyCode: 32 },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  home: { key: 'Home', code: 'Home', keyCode: 36 },
  end: { key: 'End', code: 'End', keyCode: 35 }
}

/** 键盘映射只覆盖「agent 真的会按」的那些键，其余一律报错而不是猜 */
export function keyDescriptors(input) {
  const list = Array.isArray(input) ? input : typeof input === 'string' ? [input] : []
  if (list.length === 0) throw new Error('keys 需要一个非空数组')
  return list.map((raw) => {
    const name = String(raw || '')
    const named = NAMED_KEYS[name.toLowerCase()]
    if (named) return named
    if (name.length === 1) {
      const code = name.toUpperCase()
      return { key: name, code: /[A-Za-z]/.test(name) ? `Key${code}` : '', text: name }
    }
    throw new Error(unsupportedKeyMessage(name))
  })
}

/**
 * 按键报错是最容易被模型「猜第二次」的地方：它凭 Playwright / puppeteer 的印象写
 * `Meta+Shift+KeyB` 这类键盘码，而这里只认具名键与单字符。所以报错要把合法取值、
 * 正确写法（`Meta+Shift+B`，不是 `Meta+Shift+KeyB`）和替代做法一次说清。
 */
function unsupportedKeyMessage(name) {
  const named = Object.keys(NAMED_KEYS)
    .filter((key) => key !== 'esc')
    .map((key) => NAMED_KEYS[key].key.trim() || 'Space')
  const accepted = [...new Set(named)]
  return [
    `不支持的按键：${name}`,
    `keys 每项只能是具名键（${accepted.join(' / ')}，大小写不敏感）或单个可打印字符（"a" / "1" / "/"）。`,
    '不要把键盘码当键名：要发 Meta+Shift+B 这种组合键时，紧凑写法是 "Meta+Shift+B"，不是 "Meta+Shift+KeyB" —— 但本实现不映射修饰键，组合键一律不生效。',
    '需要快捷键时改用 evaluate 在页面里 dispatchEvent(new KeyboardEvent("keydown", { key: "b", code: "KeyB", metaKey: true, shiftKey: true, bubbles: true }))，或者直接点页面上那个按钮。',
    '有效取值来源：不带 action 调用 control，读 keys 这条操作的 params 说明。'
  ].join('\n')
}

export function truncateOutput(value, max = 200000) {
  const content = typeof value === 'string' ? value : ''
  if (content.length <= max) return { content, truncated: false }
  return { content: content.slice(0, max), truncated: true }
}

/**
 * 原生 CDP 逃生口的命令校验：只收页级 `Domain.command`，并挡住两类命令——
 * - 窗口/标签页生命周期（`Browser.*` / `Target.*` / `Page.close` / `Page.crash`）：
 *   关窗关标签页有具名动作，绕过它们会让管理器的窗口 / 标签页记录悬空；
 * - 管理器自己依赖的域开关（Network / Page 不能 disable，隐藏页的焦点模拟不能关）。
 * 其余一律放行——`Emulation` / `DOM` / `Input` / `CSS` 等页级 CDP 正是这条动作的意义。
 */
const CDP_METHOD_PATTERN = /^[A-Za-z][A-Za-z0-9]*\.[A-Za-z][A-Za-z0-9]*$/
const CDP_BLOCKED_DOMAINS = new Set(['Browser', 'Target'])
const CDP_BLOCKED_METHODS = new Map([
  ['Page.close', '关标签页请用 closeTab'],
  ['Page.crash', '会让受控页面崩掉；重载请用 navigate(action: "reload")'],
  ['Network.disable', 'network 记录依赖这个域，不能关掉'],
  ['Page.disable', '页面事件依赖这个域，不能关掉']
])

export function normalizeCdpCommand(input = {}) {
  const method = String(input?.method ?? '').trim()
  if (!method) {
    throw new BrowserRequestError(
      'cdp 需要 method，形如 "Domain.command"（如 Emulation.setDeviceMetricsOverride、DOM.getBoxModel）'
    )
  }
  if (!CDP_METHOD_PATTERN.test(method)) {
    throw new BrowserRequestError(
      `cdp method 形如 "Domain.command"（如 Page.getLayoutMetrics），收到：${method}`
    )
  }
  const domain = method.slice(0, method.indexOf('.'))
  if (CDP_BLOCKED_DOMAINS.has(domain)) {
    throw new BrowserRequestError(
      `cdp 不支持 ${domain} 域：窗口/标签页的创建与关闭走具名动作（createBrowser / createTab / closeTab / closeBrowser）`
    )
  }
  const blocked = CDP_BLOCKED_METHODS.get(method)
  if (blocked) throw new BrowserRequestError(`cdp 不允许 ${method}：${blocked}`)
  if (method === 'Emulation.setFocusEmulationEnabled' && input?.params?.enabled === false) {
    throw new BrowserRequestError(
      'cdp 不允许关掉焦点模拟：隐藏窗口依赖它（否则部分站点会关掉自动聚焦与快捷键）'
    )
  }
  const params = input?.params
  if (params !== undefined && params !== null && (typeof params !== 'object' || Array.isArray(params))) {
    throw new BrowserRequestError('cdp 的 params 必须是一个对象（CDP 命令参数，可省略），不要传 JSON 字符串')
  }
  return { method, params: params && typeof params === 'object' ? params : {} }
}

/** cdp 结果的大小上限：超过就只回预览，避免 `Page.captureScreenshot` 这类大 base64 撑爆上下文。 */
export const MAX_CDP_RESULT_CHARS = 200000

export function compactCdpResult(result, max = MAX_CDP_RESULT_CHARS) {
  if (result === undefined) return { result: null }
  let json
  try {
    json = JSON.stringify(result)
  } catch {
    return { result: String(result) }
  }
  if (json === undefined) return { result: null }
  if (json.length <= max) return { result }
  return { result: null, truncated: true, chars: json.length, preview: json.slice(0, 4000) }
}
