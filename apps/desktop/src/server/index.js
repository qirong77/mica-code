import { createServer } from 'node:http'
import { promisify } from 'node:util'
import { gunzip } from 'node:zlib'
import { createReadStream, existsSync, statSync, unwatchFile, watchFile } from 'node:fs'
import { extname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { networkInterfaces, release as osRelease } from 'node:os'
import { processIdentity } from '@packages/mica-diagnostics/index.js'
import { setBroadcast, invokeChannel, ipcMain } from './electron-shim.js'
import { createRuntimeEvents, drainRuntimeHttp } from './runtime-events.js'
import {
  registerAccessIpc,
  setRuntimeAddress,
  trustedClients,
  verifyRequestOrigin
} from '../host/access.js'
import {
  isLoopbackAddress,
  isTrustedClientAddress,
  shareSessionIdFromTarget
} from '../host/access-core.js'
import {
  REMOTE_ACCESS_COOKIE,
  REMOTE_ACCESS_LOGIN_ENDPOINT,
  REMOTE_ACCESS_LOGIN_PATH,
  REMOTE_ACCESS_LOGOUT_ENDPOINT,
  REMOTE_ACCESS_MAX_AGE,
  SHARE_SCOPE_COOKIE,
  clearedCookie,
  createLoginThrottle,
  hasScopeToken,
  parseCookies,
  remoteAccessCookie,
  remoteAccessDecision,
  remoteAccessToken,
  safeNextPath,
  verifyRemoteAccessPassword
} from '../host/remote-access-core.js'
import { readRemoteAccessPolicy, setRemoteAccessPort } from '../host/remote-access.js'
import { loadConfigWithSessionServiceFallback } from '@packages/mica-config/configStore.js'
import {
  initializeSessionServiceConfig,
  SESSION_SERVICE_RECOVERY,
  SESSION_SERVICE_PLUGIN_ID,
  sessionServiceSettingsChanged,
  sessionServiceFallbackMessage
} from '@packages/mica-config/sessionServiceConfig.js'
import { resolvePluginSettingsPath } from '@packages/mica-plugin/PluginSettings.js'
import { createNotifyServer } from '../host/notifyServer.js'
import { disposeAllTerminals, registerTerminalIpc, setNotifyServer } from '../host/terminals.js'
import {
  describeChatHosts,
  disposeAllChatRuns,
  countBusyChatHosts,
  registerChatIpc,
  runPluginSession,
  setChatNotifyServer
} from '../host/chat.js'
import {
  cloudSessionsEnabled,
  sessionExistsAsync
} from '../host/chat-session-read.js'
import {
  registerBrowserControlIpc,
  setBrowserControlBroadcaster,
  startBrowserControl,
  stopBrowserControl
} from '../host/browser-control.js'
import {
  BROWSER_CONTROL_PREFIX,
  BROWSER_SOCKET_ENV,
  BROWSER_URL_ENV
} from '../host/browser-control-core.js'
import { createBrowserControlProxy, isBrowserControlPath } from '../host/browser-control-proxy.js'
import {
  registerTerminalControlIpc,
  setTerminalControlBroadcaster,
  startTerminalControl,
  stopTerminalControl
} from '../host/terminal-control.js'
import {
  TERMINAL_CONTROL_PREFIX,
  TERMINAL_SOCKET_ENV,
  TERMINAL_URL_ENV
} from '../host/terminal-control-core.js'
import {
  createTerminalControlProxy,
  isTerminalControlPath
} from '../host/terminal-control-proxy.js'
import { DESKTOP_ORIGIN_ENV } from '../host/session-mcp-config.js'
import { createPluginMcpRuntime } from '../host/plugin-mcp-runtime.js'
import { createPluginMcpHandler } from '../host/plugin-mcp.js'
import { withPluginLauncherRequest } from '../host/plugin-launcher-runtime.js'
import { setPluginMcpCatalog } from '../host/plugin-mcp-config.js'
import { createPluginMcpRoute } from './plugin-mcp-route.js'
import { createPluginWebRuntime } from '../host/plugin-web-runtime.js'
import { createPluginWebRoute } from './plugin-web-route.js'
import { createPluginApiRuntime } from '../host/plugin-api-runtime.js'
import { createPluginApiRoute } from './plugin-api-route.js'
import { createMachineRelayClient, startMachineRelayAgent } from '../host/machine-relay-client.js'
import { createRemoteRuntimeRoute } from './remote-runtime-route.js'
import { servePluginPage } from './plugin-page-route.js'
import {
  officialDefaultDisabledPluginIds,
  officialPluginManifests
} from '@packages/mica-official-plugins/manifests.js'
import { readDisabledPluginIds } from '@packages/mica-plugin/PluginState.js'
import { readUserPluginDeclarations } from '@packages/mica-plugin/FilePluginLoader.js'
import { resolveMicaHome } from '@packages/mica-config/index.js'
import {
  DEFAULT_RUNTIME_PORT,
  RUNTIME_PORT_ENV,
  SHARE_BASE_PATH,
  isBrowserChromePagePath,
  isSharePath,
  isTerminalPagePath,
  parseRuntimePort,
  toAssetPath
} from '@packages/mica-web-shared'
import { registerFilesIpc } from '../host/files.js'
import { registerDocumentsIpc } from '../host/documents.js'
import { registerGitIpc } from '../host/git.js'
import { disposeGitWatchers, setGitWatchBroadcaster } from '../host/git-watch.js'
import {
  registerGitComparePinsIpc,
  setGitComparePinsBroadcaster,
  stopGitComparePinsWatch
} from '../host/git-compare-pins.js'
import { bindSessionList, registerStatsIpc, setStatsBroadcaster } from '../host/stats.js'
import { setAnnotationBroadcaster } from '../host/session-annotations.js'
import { registerSkillsIpc } from '../host/skills.js'
import { registerMcpCandidatesIpc } from '../host/mcp-candidates.js'
import { registerPerfIpc } from '../host/perf.js'
import { flushLogs, logger, registerDiagnosticsIpc, startMemorySampler } from '../host/log.js'
import { registerClipboardIpc } from '../host/clipboard.js'
import { registerPluginHostIpc } from '../host/plugin-host.js'
import { registerConfigWebIpc } from '../host/configWeb.js'
import { isConfigWebAction } from '../host/configWebData.js'
import { makeCallerTags } from './invoke-tags.js'
import { flushUiState, getUiStateKey, registerUiStateIpc, setUiStateSender } from '../host/ui-state.js'
import { mobileNavigation, startupPreview } from './startup-preview.js'
import { registerSharedSessionIpc } from '../host/shared-sessions.js'
import { registerToolIconIpc } from '../host/tool-icons.js'
import { initializeDesktopProcessPath, stripContainerEnv } from '../host/desktop-process-env.js'
import { warmShellEnv } from '../host/shell-env.js'
import { createAttachmentUploads } from './attachment-uploads.js'
import { sendJson } from './json-response.js'
import { MIME_TYPES, serveStatic } from './static-response.js'
import { installNodeNetworkProxyFetch } from '../host/node-network-proxy.js'
import { readNetworkProxySettings } from '@packages/mica-config/networkProxyStore.js'
import { requestRuntimeRestart, setRuntimeRestartHandler } from '../host/runtime-restart.js'

// Node 22 的内置 fetch 不认系统代理也不支持 per-request 代理参数：注册 undici 的 ProxyAgent
// 实现；本机代理设置同步读，赶在启动后的第一份配置/会话请求之前生效（关闭代理时等同原生 fetch）。
installNodeNetworkProxyFetch()
readNetworkProxySettings()

// host 通道统一计时：一次调用超过阈值就记 slow，并累计到 slowReport。
const invokeLog = logger('invoke')
const runtimeLog = logger('runtime')

/**
 * Mica Code 桌面端的运行时本体：`src/host` 下的能力（PTY 终端、mica app-server
 * 会话、文件/Git/统计/配置）以 `POST /api/invoke` + SSE 推送的形式暴露给页面，
 * 同一个 renderer 产物直接由它托管。Electron 只是它的一个容器（见 src/main/index.js）。
 *
 * 它只监听**一个端口**（默认 8787），所有能力靠路径区分，谁也不额外占端口（地址约定见
 * `@packages/mica-web-shared` 的 app-paths）：
 *
 * - `/`、`/mica-web`：完整的应用（左侧会话列表、文件、终端、设置都在）
 * - `/share`：分享出去的界面——`/share?session=<id>` 打开某一条会话，`/share` 本身是
 *   分享链接列表。见 renderer 的 shareView 分支
 * - `/remote/control`：受控浏览器（窗口服务在 Electron 主进程里、只监听 Unix socket，
 *   由这里转发，见 ../host/browser-control-proxy.js）
 * - `/api/*`：运行时能力
 *
 * 所有这些是同一台运行时、同一份状态（无账号体系，能连上就等于能操作）。分享视图上
 * 少画一个侧栏只是**呈现**，不是权限边界——别把它当访问控制用。
 *
 * 唯一的路径级收窄在「谁在连」这一侧：非本机（非回环、也不在 `MICA_DESKTOP_TRUSTED_CLIENTS`
 * 里）的连接只拿得到分享视图与它用到的 `/api/*`，主页面 / 文件页 / 终端窗口 / `/remote/*`
 * / `/mcp/*` 一律 404。目的不是给它一个只读视图（分享本来就是把 agent 借出去），而是别让
 * 「同一个局域网 + 一个 IP」就等于拿到这台机器的入口。
 *
 * 用法：node out/server/index.mjs [--host 0.0.0.0] [--port 8787] [--no-share]
 *                                [--renderer <dir>]
 */

const MODULE_DIR = resolve(fileURLToPath(new URL('.', import.meta.url)))
const PACKAGE_ROOT = resolve(MODULE_DIR, '..', '..')
const MAX_BODY_BYTES = 64 * 1024 * 1024
const gunzipBody = promisify(gunzip)

/** 分享视图开关：`0`/`off`/`false` 关掉 `/share` 路由，其余值表示开启。 */
function parseSharing(value) {
  const text = String(value ?? '')
    .trim()
    .toLowerCase()
  if (text === '0' || text === 'off' || text === 'false' || text === 'no') return false
  return true
}

function parseArgs(argv) {
  const options = {
    host: process.env.MICA_DESKTOP_HOST || '0.0.0.0',
    port: parseRuntimePort(process.env[RUNTIME_PORT_ENV]),
    sharing: parseSharing(process.env.MICA_DESKTOP_SHARING),
    renderer: process.env.MICA_DESKTOP_RENDERER || join(PACKAGE_ROOT, 'out', 'renderer'),
    // dev 模式下页面由 Vite dev server 提供，服务端只承载 API
    requireRenderer: process.env.MICA_DESKTOP_ALLOW_MISSING_RENDERER !== '1'
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--host' && argv[index + 1]) options.host = argv[(index += 1)]
    else if (arg === '--port' && argv[index + 1])
      options.port = parseRuntimePort(argv[(index += 1)])
    else if (arg === '--no-share') options.sharing = false
    else if (arg === '--share') options.sharing = true
    else if (arg === '--renderer' && argv[index + 1]) options.renderer = resolve(argv[(index += 1)])
    else if (arg === '--allow-missing-renderer') options.requireRenderer = false
  }
  return options
}

/**
 * 这个连接算不算「本机」：回环，或使用者显式信任的客户端（`MICA_DESKTOP_TRUSTED_CLIENTS`）。
 *
 * 只看连接的对端地址，**不看** `Host` / `X-Forwarded-For`：那些是请求方自己写的，拿它们
 * 判断等于把「你是不是本机」交给对方回答。代价是隧道 / 反向代理后面的请求全部看起来
 * 来自回环——那种部署本来就是把这台机器放到公网上，边界交给隧道自己。
 */
function isLocalClient(req) {
  const address = req?.socket?.remoteAddress || ''
  return isLoopbackAddress(address) || isTrustedClientAddress(address, trustedClients())
}

/**
 * 请求行里的路径部分，只接受 origin-form（一个前导斜杠）。
 *
 * 不用 `url.pathname` 判可见性：`new URL('//host/x', base)` 会把它当成**协议相对地址**
 * （host 变成 host、pathname 变成 `/x`），于是 `//evil.example/share` 在判定里看起来就是
 * `/share`，而静态服务取文件时走的又是另一个路径。别的形态（协议相对、absolute-form）
 * 一律返回 null，交给调用方按拒绝处理。
 */
function requestPathname(req) {
  const target = String(req?.url || '')
  if (!target.startsWith('/') || target.startsWith('//')) return null
  const cut = target.search(/[?#]/)
  return cut < 0 ? target : target.slice(0, cut)
}

/**
 * 远程请求碰到了分享视图之外的东西。
 *
 * 回 404 而不是 403：对远程来说这个地址上就是「没有这些页面」，403 等于承认那里有东西。
 * 浏览器导航给一段能自己解释的提示（同事输错地址时不用猜是不是运行时坏了），其余请求
 * 走和「路径不存在」一样的 JSON。
 */
function sendRemoteNotFound(req, res) {
  if (!/\btext\/html\b/.test(String(req.headers?.accept || ''))) {
    return sendJson(res, 404, { ok: false, error: 'Not found' })
  }
  const body = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Not Found</title>
<style>
:root { color-scheme: dark }
body {
  margin: 0; min-height: 100vh; display: grid; place-items: center;
  background: #1e1f22; color: #d7dae0;
  font: 14px/1.7 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
}
main { max-width: 32rem; padding: 2rem }
h1 { margin: 0 0 0.75rem; font-size: 0.8rem; font-weight: 600; letter-spacing: 0.08em; color: #8b909a }
p { margin: 0.4rem 0 }
code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: #cdd3dd }
</style>
</head>
<body>
<main>
<h1>NOT FOUND</h1>
<p>这个地址只提供分享出去的会话：请用分享链接（<code>/share?session=…</code>）打开。</p>
<p>其余页面只在运行这本机的 Mica Code 里可用。</p>
</main>
</body>
</html>`
  res.writeHead(404, {
    'content-type': MIME_TYPES['.html'],
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store'
  })
  res.end(body)
}

/**
 * 限速本身在 `remote-access-core` 的 `createLoginThrottle` 里（要能单测）；这里只是按
 * 来源地址取一个键。进程内记录，重启即清空——这条口令不是账号体系。
 */
const loginThrottle = createLoginThrottle()

function loginPeer(req) {
  return String(req?.socket?.remoteAddress || '')
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/**
 * 口令登录页。刻意做成一张自包含的静态表单：它要在**页面产物之外**工作——
 * 没过口令时主界面根本不该被下发，这里也就不能依赖它。
 */
function renderLoginPage({ next = '/', error = '', locked = false, enabled = true } = {}) {
  const hint = !enabled
    ? `<p class="hint">这台机器没有开启远程访问：完整界面只在本机可用，别的设备只能打开分享链接。</p>`
    : error
      ? `<p class="error">${escapeHtml(error)}</p>`
      : `<p class="hint">这台机器上的 Mica Code 要求先输入访问口令。口令在它侧栏的 Connections 卡片里（「局域网/公网可访问」）。</p>`
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<meta name="robots" content="noindex" />
<title>Mica Code</title>
<style>
:root { color-scheme: dark }
body {
  margin: 0; min-height: 100vh; display: grid; place-items: center;
  background: #1e1f22; color: #d7dae0;
  font: 14px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif;
}
main { width: min(22rem, calc(100vw - 3rem)); padding: 2rem 0 }
h1 { margin: 0 0 0.2rem; font-size: 1rem; font-weight: 600 }
.sub { margin: 0 0 1.2rem; font-size: 0.72rem; letter-spacing: 0.1em; color: #8b909a }
.hint, .error { margin: 0 0 1rem; font-size: 0.75rem; line-height: 1.7; color: #8b909a }
.error { color: #f0a8a8 }
form { display: grid; gap: 0.6rem }
input {
  height: 2.25rem; padding: 0 0.7rem; border-radius: 4px;
  border: 1px solid #3a3d44; background: #26282c; color: #e6e8ec;
  font-size: 0.95rem; letter-spacing: 0.18em;
}
input:focus { outline: none; border-color: #5c6470 }
button {
  height: 2.25rem; border: 0; border-radius: 4px; cursor: pointer;
  background: #3f4550; color: #f0f2f5; font-size: 0.85rem;
}
button:hover { background: #4a515d }
button:disabled, input:disabled { background: #2f333a; color: #6d737d; cursor: default }
</style>
</head>
<body>
<main>
<h1>Mica Code</h1>
<p class="sub">REMOTE ACCESS</p>
${hint}
<form method="post" action="${REMOTE_ACCESS_LOGIN_ENDPOINT}">
<input type="hidden" name="next" value="${escapeHtml(next)}" />
<input type="password" name="password" autocomplete="current-password" placeholder="访问口令" autofocus ${locked || !enabled ? 'disabled' : ''} />
<button type="submit" ${locked || !enabled ? 'disabled' : ''}>${locked ? '稍后再试' : enabled ? '进入' : '未开启'}</button>
</form>
</main>
</body>
</html>`
}

function sendLoginPage(req, res, options = {}) {
  const body = renderLoginPage({ ...options, enabled: readRemoteAccessPolicy().enabled })
  res.writeHead(options.locked ? 429 : options.error ? 401 : 200, {
    'content-type': MIME_TYPES['.html'],
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store'
  })
  res.end(body)
}

function parseFormBody(text) {
  const params = new URLSearchParams(String(text ?? ''))
  return { password: params.get('password') ?? '', next: params.get('next') ?? '/' }
}

/** 登录提交：过限速 → 校验口令 → 发 cookie → 回到原来想去的路径。 */
async function handleLoginSubmit(req, res) {
  const peer = loginPeer(req)
  if (loginThrottle.retryAfterMs(peer) > 0) {
    return sendLoginPage(req, res, { locked: true, error: '尝试次数过多，请稍后再试' })
  }
  let form = { password: '', next: '/' }
  try {
    form = parseFormBody(await readBody(req))
  } catch {
    return sendLoginPage(req, res, { error: '请求体读不出来' })
  }
  const policy = readRemoteAccessPolicy()
  if (!verifyRemoteAccessPassword(form.password, policy)) {
    loginThrottle.recordFailure(peer)
    return sendLoginPage(req, res, { next: safeNextPath(form.next), error: '口令不对' })
  }
  loginThrottle.recordSuccess(peer)
  res.setHeader(
    'set-cookie',
    remoteAccessCookie(REMOTE_ACCESS_COOKIE, remoteAccessToken(policy, 'access'), {
      maxAge: REMOTE_ACCESS_MAX_AGE
    })
  )
  res.writeHead(303, { location: safeNextPath(form.next), 'cache-control': 'no-store' })
  res.end()
}

function handleLogout(_req, res) {
  res.setHeader('set-cookie', [
    clearedCookie(REMOTE_ACCESS_COOKIE),
    clearedCookie(SHARE_SCOPE_COOKIE)
  ])
  res.writeHead(303, { location: REMOTE_ACCESS_LOGIN_PATH, 'cache-control': 'no-store' })
  res.end()
}

/** 一个远程请求过不过门（判定本身在 remote-access-core）。 */
function remoteGate(req, pathname, shareLinkSession = '') {
  const policy = readRemoteAccessPolicy()
  const cookies = parseCookies(req?.headers?.cookie)
  return remoteAccessDecision({
    local: isLocalClient(req),
    policy,
    pathname: pathname ?? '',
    hasAccess: hasScopeToken(cookies, policy, 'access'),
    hasShare: hasScopeToken(cookies, policy, 'share'),
    shareLink: Boolean(shareLinkSession)
  })
}

/**
 * 这个路径是不是「一条有效的分享链接」：必须是 `/share` 本身、带 `session` 参数，而且那条
 * 会话在这台机器上确实存在。
 *
 * 分享链接就是凭据（见 remote-access-core 的注释），所以这里绝不能只看到 `/share` 就认：
 * 裸 `/share` 是分享列表页，随便编个 id 更不该换到任何东西。
 */
async function shareLinkSessionId(target) {
  const sessionId = shareSessionIdFromTarget(target)
  if (!sessionId) return ''
  // 本地与云端都必须验证真实存在的会话。云端验证只读轻量 meta，不下载整段历史。
  return (await sessionExistsAsync(sessionId)) ? sessionId : ''
}

/**
 * 没过口令。
 *
 * 浏览器导航送去登录页并记住原来想去的地址；其余（`fetch`、curl）回 401——它们没有
 * 表单可填，给一个 HTML 只会让调用方更难判断。
 */
function sendLoginRequired(req, res, pathname, search = '') {
  const acceptsHtml = /\btext\/html\b/.test(String(req?.headers?.accept || ''))
  if (!acceptsHtml) {
    return sendJson(res, 401, { ok: false, error: '需要访问口令', login: REMOTE_ACCESS_LOGIN_PATH })
  }
  const next = `${pathname}${search}`
  res.writeHead(302, {
    location: `${REMOTE_ACCESS_LOGIN_PATH}?next=${encodeURIComponent(safeNextPath(next))}`,
    'cache-control': 'no-store'
  })
  res.end()
}

function errorMessage(error) {
  const message = error instanceof Error ? error.message : String(error)
  // ipcRenderer.invoke 的 rejection 会带 "Error invoking remote method 'x':" 前缀，
  // renderer 只需可读文案，这里保持干净的 message。
  return message.replace(/^Error invoking remote method '[^']*':\s*(Error:\s*)?/, '')
}

function readBody(req, binary = false) {
  return new Promise((resolvePromise, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const data = Buffer.concat(chunks)
      resolvePromise(binary ? data : data.toString('utf8'))
    })
    req.on('error', reject)
  })
}

/* ------------------------------------------------------------------ 静态资源 */

function pipeFile(res, file) {
  const source = createReadStream(file)
  const fail = () => {
    if (!res.headersSent) sendJson(res, 500, { error: '读取文件失败' })
    else res.end()
  }
  source.on('error', fail)
  source.pipe(res)
}

/* -------------------------------------------------------------------- 路由 */

/**
 * 一次宿主调用的「调用方」标签，只挑能回答「这 14933 次是谁发的」的几个字段。
 *
 * 同一个通道会被十几个调用方打（5 个缓存中的 ChatView、多个窗口、侧栏、分享页…），
 * 只按通道名聚合时，面板上只会看到「chat:plugin-panel-view 14933 次」，
 * 分不出其中多少来自隐藏会话。字段来自 payload，缺了就不写。
 */
const callerTags = makeCallerTags(isConfigWebAction)

async function handleInvoke(req, res) {
  let body
  try {
    const gzip = req.headers['content-encoding'] === 'gzip'
    const text = gzip
      ? (await gunzipBody(await readBody(req, true), { maxOutputLength: MAX_BODY_BYTES })).toString('utf8')
      : await readBody(req)
    body = JSON.parse(text || '{}')
    if (gzip && body?.channel !== 'ui-state:patch') {
      return sendJson(res, 415, { ok: false, error: '仅界面状态补丁支持 gzip' })
    }
  } catch {
    sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' })
    return
  }
  const channel = body?.channel
  if (typeof channel !== 'string' || !channel) {
    sendJson(res, 400, { ok: false, error: '缺少 channel' })
    return
  }
  // A share cookie opens the shared page, not the live feed of other local processes.
  // Private observation requires the same access as opening the application root.
  if (
    (channel === 'chat:follow' ||
      (channel === 'chat:restore' && body.payload?.preview === true) ||
      (channel === 'stats:list-sessions' && body.payload?.cacheIndex) ||
      (channel === 'ui-state:get' && body.payload?.workspaceCache)) &&
    remoteGate(req, '/') !== 'allow'
  ) {
    return sendJson(res, 403, { ok: false, error: '此读取需要完整工作区访问权限' })
  }
  // Launcher operations have their own redacted operation envelope and timer.
  // Do not send their result/errors to the generic timer, which copies messages.
  // There is deliberately no fixed timeout: the caller/disconnect owns the wait.
  if (channel === 'plugin-host:launcher-request') {
    const controller = new AbortController()
    const abort = () => {
      if (!res.writableEnded)
        controller.abort(new DOMException('Launcher caller disconnected', 'AbortError'))
    }
    req.once('aborted', abort)
    res.once('close', abort)
    if (req.aborted || res.destroyed) abort()
    try {
      const result = await withPluginLauncherRequest({ signal: controller.signal }, () =>
        invokeChannel(channel, body.payload)
      )
      if (!res.destroyed) sendJson(res, 200, { ok: true, result })
    } catch (error) {
      if (!res.destroyed) sendJson(res, 200, { ok: false, error: errorMessage(error) })
    } finally {
      req.off('aborted', abort)
      res.off('close', abort)
    }
    return
  }
  // 所有功能都从这一个入口进入，所以只在这里计时就能覆盖 chat/files/git/stats/config…
  try {
    // 大量通道把失败包在返回值里（`{ error }` / `{ ok:false }`）而不抛：记下原因，
    // 否则日志只剩一条慢调用，分不清是超时、被取消还是真报错。
    const result = await invokeLog.timedResult(
      channel,
      () =>
        channel === 'chat:restore' && body.payload?.preview === true && body.payload.startup === true
          ? startupPreview(body.payload, getUiStateKey, invokeChannel)
          : invokeChannel(channel, body.payload),
      undefined,
      callerTags(channel, body.payload)
    )
    // 文件回执只给完整工作区。共享历史与只读预览不附加本机路径，也不改缓存对象。
    if (['chat:history', 'chat:history-page', 'chat:restore'].includes(channel) && remoteGate(req, '/') !== 'allow') {
      const withoutFiles = (rows) => rows.map((row) => {
        if (!row?.recordedFiles) return row
        const visible = { ...row }
        delete visible.recordedFiles
        return visible
      })
      const page = channel === 'chat:restore' ? result?.page : result
      if (Array.isArray(page)) return sendJson(res, 200, { ok: true, result: withoutFiles(page) })
      if (Array.isArray(page?.rows)) {
        const filtered = { ...page, rows: withoutFiles(page.rows) }
        return sendJson(res, 200, { ok: true, result: channel === 'chat:restore' ? { ...result, page: filtered } : filtered })
      }
    }
    sendJson(res, 200, { ok: true, result })
  } catch (error) {
    sendJson(res, 200, { ok: false, error: errorMessage(error) })
  }
}

async function handleImage(res, url) {
  const file = url.searchParams.get('path')
  if (!file) {
    sendJson(res, 400, { error: '缺少 path' })
    return
  }
  const absolute = resolve(file)
  let info
  try {
    info = statSync(absolute)
  } catch {
    sendJson(res, 404, { error: '文件不存在' })
    return
  }
  if (!info.isFile() || info.size > 32 * 1024 * 1024) {
    sendJson(res, 403, { error: '无法读取该文件' })
    return
  }
  const extension = extname(absolute).toLowerCase()
  const type = MIME_TYPES[extension]
  if (!type || !type.startsWith('image/')) {
    sendJson(res, 403, { error: '不是图片文件' })
    return
  }
  res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' })
  pipeFile(res, absolute)
}

/* -------------------------------------------------------------------- 启动 */

/**
 * 端口被占用时回退随机端口。
 *
 * 这里只监听一个端口，默认 8787，但**不能**把它钉死：8787 上可能已经跑着另一台运行时
 * （打包版 + dev 一起开着，或上一个实例没退干净），Electron 容器本来就会先探活再复用，
 * 探不到时才让新实例起来，所以随机回退是「起得来」的兜底——外壳与页面都从 `ready` 行拿
 * 实际端口，不需要复现。分享链接因此必须**现取现用**（`access:info` 用实际绑定端口拼）。
 */
async function listenWithFallback(server, host, port, { label = '端口' } = {}) {
  const bind = (value) =>
    new Promise((resolvePromise, reject) => {
      const onError = (error) => {
        server.removeListener('listening', onListening)
        reject(error)
      }
      const onListening = () => {
        server.removeListener('error', onError)
        resolvePromise()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(value, host)
    })

  try {
    await bind(port)
    return port
  } catch (error) {
    if (error?.code !== 'EADDRINUSE' || !port) throw error
  }

  console.warn(`[mica-desktop] ${label} ${port} 已被占用，改用随机端口`)
  await bind(0)
  return server.address().port
}

export async function startDesktopServer(options = {}) {
  const rendererRoot = resolve(options.renderer || join(PACKAGE_ROOT, 'out', 'renderer'))
  if (options.requireRenderer !== false && !existsSync(join(rendererRoot, 'index.html'))) {
    throw new Error(`未找到 renderer 产物：${rendererRoot}（先执行 npm run build）`)
  }

  // 先摘掉容器标记再采样 shell env / 派生 PTY 与子进程，否则用户会在自己的
  // 终端里继承 ELECTRON_RUN_AS_NODE（见 desktop-process-env.js 的说明）
  stripContainerEnv()
  initializeDesktopProcessPath()
  warmShellEnv()
  const notifyServer = await createNotifyServer()
  setNotifyServer(notifyServer)
  setChatNotifyServer(notifyServer)
  const events = createRuntimeEvents()
  const { broadcast } = events
  setBroadcast(broadcast)
  // 页面 UI 状态（草稿/工作区/面板布局）由 host 持有并广播，第二个窗口看到的是同一份
  setUiStateSender(broadcast)
  // 会话统计索引在后台构建：页面的会话列表与统计页跟着进度刷新，不用轮询等它
  setStatsBroadcaster(broadcast)
  // 插件在自己的页面里改了会话行标记的色板（标签的增删改）：侧栏的点与右键菜单跟着变
  setAnnotationBroadcaster(broadcast)
  // 受控浏览器窗口活在 Electron 主进程里（只有主进程能开窗口），运行时经 HTTP 访问它；
  // 浏览器状态变化要实时推给所有页面，图标才知道该不该亮
  setBrowserControlBroadcaster(broadcast)
  // 终端控制同理：会话状态变化推给页面，顶栏图标与设置页据此显示
  setTerminalControlBroadcaster(broadcast)
  // 仓库变更由宿主里的 `.git` 监听推给页面：提交 / 切分支 / 暂存之后编辑器与徽标
  // 立刻刷新，不必等 3s / 10s 的兜底轮询（见 host/git-watch.js）
  setGitWatchBroadcaster(broadcast)
  // 收藏的 Git 比较落在 `$MICA_HOME/git-compare-pins.json`：脚本（`job pin` 之类）直接写
  // 这个文件，运行时只负责校验、原子写与把变化推给页面（见 host/git-compare-pins.js）
  setGitComparePinsBroadcaster(broadcast)
  // 与 Electron 版 index.js 的 notify 桥一致：PTY 里的插件上报状态后推给所有页面
  const stopNotifyBridge = notifyServer.onChange((payload) => broadcast('notify:changed', payload))

  registerTerminalIpc()
  registerChatIpc()
  registerBrowserControlIpc()
  registerTerminalControlIpc()
  registerUiStateIpc()
  registerToolIconIpc()
  registerFilesIpc()
  registerDocumentsIpc()
  registerGitIpc()
  registerGitComparePinsIpc()
  registerStatsIpc()
  registerSkillsIpc()
  registerMcpCandidatesIpc()
  registerPerfIpc()
  registerDiagnosticsIpc(ipcMain)
  registerClipboardIpc()
  const disposePluginHost = registerPluginHostIpc({ bindSessionList, runSession: runPluginSession })
  registerConfigWebIpc()
  registerAccessIpc()
  registerSharedSessionIpc()

  // renderer 会用「窗口是否聚焦/可见」决定是否把通知标记为已读；网页端没有窗口，
  // 统一返回可见（真实的可读性由浏览器 tab 的 document.visibilityState 参与判断）
  ipcMain.handle('app:get-window-state', () => ({ focused: true, visible: true }))

  // 受控浏览器的窗口服务只监听 Unix socket（Electron 外壳给的 `MICA_BROWSER_SOCKET`），
  // 这里把它代理成自己端口上的 /remote/control——agent 因此只需要一个已有的端口。
  const browserProxy = createBrowserControlProxy({ socketPath: process.env[BROWSER_SOCKET_ENV] })
  // 终端控制服务同样只监听主进程的 Unix socket，这里代理成 /remote/terminal
  const terminalProxy = createTerminalControlProxy({
    socketPath: process.env[TERMINAL_SOCKET_ENV]
  })
  // 插件独立后端与 launcher 一样由应用托管，不借用任何会话 app-server。
  const pluginMcpLoaders = new Map()
  for (const [file, load] of Object.entries(import.meta.glob('../../../../plugins/*/mcp.ts'))) {
    const match = /\/([^/]+)\/mcp\.ts$/.exec(file)
    if (match) pluginMcpLoaders.set(match[1], load)
  }
  const home = resolveMicaHome()
  const pluginStatePath = join(home, 'plugins-state.json')
  const sessionServiceSettingsPaths = [
    resolvePluginSettingsPath(SESSION_SERVICE_PLUGIN_ID, home),
    pluginStatePath
  ]
  const onSessionServiceSettingsFileChange = () => {
    if (!sessionServiceSettingsChanged()) return
    requestRuntimeRestart('mica-server 设置文件已变化')
  }
  for (const path of sessionServiceSettingsPaths) {
    // The settings page normally requests the restart directly. This watcher
    // also covers the standalone config-web worker and edits made by scripts.
    watchFile(path, { interval: 400, persistent: false }, onSessionServiceSettingsFileChange)
  }
  let disabledPlugins = readDisabledPluginIds({
    path: pluginStatePath,
    defaultDisabled: officialDefaultDisabledPluginIds
  })
  /**
   * 用户插件里能被运行时直接托管的那部分声明。
   *
   * 只在启停变化时重读（`syncPluginRuntimes`）：静态页面与机读接口都是 HTTP 上回答的，
   * 每个请求都去扫一遍插件目录既慢又会让「刚刚还打得开」变得不确定。清单是用户的文件，
   * 改完重启宿主就生效——与其它插件声明同一个节奏。
   */
  let userPluginDeclarations = new Map()
  const refreshUserPluginDeclarations = () => {
    userPluginDeclarations = new Map(
      // 这里给的是 `$MICA_HOME/plugins`：`homeDir` 在加载器里指「用户主目录」，
      // 而运行时手上的 `home` 已经是 `$MICA_HOME`（可能被 MICA_HOME 覆盖过）。
      readUserPluginDeclarations({ pluginsDir: join(home, 'plugins'), disabled: disabledPlugins }).map((item) => [item.id, item])
    )
  }
  refreshUserPluginDeclarations()
  /** 插件整页的静态目录：声明了 `desktop.page.static` 的插件（通常就是用户插件）才有。 */
  const pluginStaticPages = {
    rootOf: (pluginId) => {
      const declaration = userPluginDeclarations.get(pluginId)
      const dir = declaration?.manifest.desktopPage?.static
      return declaration && dir ? join(declaration.dir, dir) : null
    },
    manifestOf: (pluginId) => userPluginDeclarations.get(pluginId)?.manifest ?? null
  }
  const pluginMcpRuntime = createPluginMcpRuntime({
    manifests: officialPluginManifests,
    loaders: pluginMcpLoaders,
    home,
    readDisabled: () => disabledPlugins
  })
  const pluginWebLoaders = new Map()
  for (const [file, load] of Object.entries(import.meta.glob('../../../../plugins/*/web.ts'))) {
    const match = /\/([^/]+)\/web\.ts$/.exec(file)
    if (match) pluginWebLoaders.set(match[1], load)
  }
  const pluginWebRuntime = createPluginWebRuntime({
    manifests: officialPluginManifests,
    loaders: pluginWebLoaders,
    home,
    readDisabled: () => disabledPlugins
  })
  const pluginApiLoaders = new Map()
  for (const [file, load] of Object.entries(import.meta.glob('../../../../plugins/*/api.ts'))) {
    const match = /\/([^/]+)\/api\.ts$/.exec(file)
    if (match) pluginApiLoaders.set(match[1], load)
  }
  /**
   * 用户插件的机读接口：`<插件目录>/api.js`，按清单 `api: true` 现用现加载。
   *
   * 随包插件的接口文件在构建期被打进产物（上面的 glob），用户插件没有这一步，只能
   * 从磁盘导入——这也是「插件自己写页面」能配上「页面自己拿数据」的唯一一条路：
   * 页面在 URL 上打开，靠同源的 `/plugin/<id>/api` 读写，不经过任何会话。
   * 运行期 id 带 `user.` 前缀，与 app-server 里那份插件代码是同一个命名空间。
   */
  const userPluginApiManifests = () =>
    [...userPluginDeclarations.values()]
      .filter((declaration) => declaration.manifest.api === true)
      .map((declaration) => ({ ...declaration.manifest, id: declaration.id }))
  const userPluginApiLoaders = () => {
    const loaders = new Map()
    for (const declaration of userPluginDeclarations.values()) {
      if (declaration.manifest.api !== true) continue
      // ESM 优先：`api.mjs` 一定是 ES 模块；`api.js` 只有在插件目录的 package.json 声明
      // `type: "module"` 时才不会被 Node 当成 CJS。运行时是直接 import 磁盘文件的，
      // 没有构建期帮插件决定模块类型。
      const file = ['api.mjs', 'api.js']
        .map((name) => join(declaration.dir, name))
        .find((candidate) => existsSync(candidate))
      if (!file) continue
      loaders.set(declaration.id, () => import(pathToFileURL(file).href))
    }
    return loaders
  }
  const pluginApiRuntime = createPluginApiRuntime({
    // 用户插件的清单在运行期才知道，所以这里给的是函数：runtime 每次判断都现算，
    // 装一个、停一个之后立刻反映到 has() / manifestOf() 上。
    manifests: () => [...officialPluginManifests, ...userPluginApiManifests()],
    loaders: () => {
      const merged = new Map(pluginApiLoaders)
      for (const [id, load] of userPluginApiLoaders()) merged.set(id, load)
      return merged
    },
    home,
    readDisabled: () => disabledPlugins
  })
  const syncPluginRuntimes = () => {
    disabledPlugins = readDisabledPluginIds({
      path: pluginStatePath,
      defaultDisabled: officialDefaultDisabledPluginIds
    })
    // 用户插件的页面目录与接口模块跟着启停一起刷新：停用的插件不该留下一个还打得开的页面。
    refreshUserPluginDeclarations()
    void pluginMcpRuntime
      .sync()
      .catch((error) => runtimeLog.error('plugin-mcp:sync-failed', { error }))
    void pluginWebRuntime
      .sync()
      .catch(() => runtimeLog.error('plugin-web:sync-failed', { code: 'sync_failed' }))
    void pluginApiRuntime
      .sync()
      .catch(() => runtimeLog.error('plugin-api:sync-failed', { code: 'sync_failed' }))
  }
  watchFile(pluginStatePath, { interval: 400, persistent: false }, syncPluginRuntimes)
  setPluginMcpCatalog(() =>
    officialPluginManifests.filter((manifest) => pluginMcpRuntime.has(manifest.id))
  )
  const pluginMcpRoute = createPluginMcpRoute({
    runtime: pluginMcpRuntime,
    handle: createPluginMcpHandler({ runtime: pluginMcpRuntime }),
    verifyOrigin: verifyRequestOrigin
  })
  // 机读接口（`/plugin/<id>/api`）排在 MCP 路由之前：MCP 路由接管整个 `/plugin/*`
  // 命名空间（非 `/mcp` 的路径一律 404），注册在它后面就永远收不到请求。
  // `/plugins/*`（复数）是只读查询与插件页面，前缀不同，两边互不影响。
  const pluginApiRoute = createPluginApiRoute({
    runtime: pluginApiRuntime,
    verifyOrigin: verifyRequestOrigin
  })
  const pluginWebRoute = createPluginWebRoute({
    runtime: pluginWebRuntime,
    manifests: officialPluginManifests,
    readDisabled: () => disabledPlugins,
    verifyOrigin: verifyRequestOrigin,
    // 用户插件声明的静态页面：目录来自插件自己的目录，宿主只负责把它托管在同一组地址上。
    staticPages: pluginStaticPages,
    servePage: (req, res, allowed) => servePluginPage(req, res, rendererRoot, allowed)
  })
  const machineRelay = createMachineRelayClient()
  const remoteRuntimeRoute = createRemoteRuntimeRoute({ relay: machineRelay })

  // 分享链接只读当前运行时的会话；本地 SQLite 和云端 Session Service 都支持，不能因为
  // 存储目标切换成云端就把已有的分享入口静默关掉。
  const sharing = options.sharing !== false
  const attachmentUploads = createAttachmentUploads({ sendJson })
  const server = createServer(
    createRequestHandler({
      events,
      rendererRoot,
      sharing,
      browserProxy,
      terminalProxy,
      pluginMcpRoute,
      pluginWebRoute,
      pluginApiRoute,
      attachmentUploads,
      remoteRuntimeRoute
    })
  )
  const host = options.host || '0.0.0.0'
  const port = await listenWithFallback(server, host, options.port || DEFAULT_RUNTIME_PORT, {
    label: '端口'
  })
  const relayAbort = new AbortController()
  const stopMachineRelay = startMachineRelayAgent(
    machineRelay,
    `http://127.0.0.1:${port}`,
    { signal: relayAbort.signal }
  )

  // 分享链接要拼出「别人能连到」的地址（自己这个端口 + /share），所以必须在端口确定
  // （可能已回退）之后告知
  setRuntimeAddress({ port, host, sharing })
  // 口令卡片要回答「别人从哪个地址进来」，端口可能已从默认值回退，所以只能等到这里才告知
  setRemoteAccessPort(port)

  // 会话进程按这个地址拼插件 MCP 端点（`${origin}/plugin/<id>/mcp`）；端口可能从默认值
  // 回退，所以只能等到这里才写。
  process.env[DESKTOP_ORIGIN_ENV] = `http://127.0.0.1:${port}`

  // HTTP 代理地址：**运行时自己的端口** + /remote/control（端口可能已从默认值回退，
  // 所以必须等到这里才定）。页面、插件工具与排查用的 curl 都走这条路径。
  if (process.env[BROWSER_SOCKET_ENV]) {
    process.env[BROWSER_URL_ENV] = `http://127.0.0.1:${port}${BROWSER_CONTROL_PREFIX}`
  }
  // 挂上浏览器服务：取一次窗口列表，再订阅它的 SSE。
  // 纯浏览器宿主（`npm run start:web`）没有 socket，什么都不做。
  void startBrowserControl()

  // 终端控制：端点路径相对服务根（`/sessions`…），所以给的就是服务根，
  // agent 拼出来是 `$MICA_TERMINAL_URL/sessions` = `/remote/terminal/sessions`
  if (process.env[TERMINAL_SOCKET_ENV]) {
    process.env[TERMINAL_URL_ENV] = `http://127.0.0.1:${port}${TERMINAL_CONTROL_PREFIX}`
  }
  void startTerminalControl()

  const dispose = async () => {
    const started = performance.now()
    const draining = drainRuntimeHttp(server, events)
    relayAbort.abort()
    stopMachineRelay()
    await attachmentUploads.dispose()
    disposeAllTerminals()
    disposeAllChatRuns()
    disposeGitWatchers()
    stopGitComparePinsWatch()
    stopBrowserControl()
    stopTerminalControl()
    stopNotifyBridge()
    unwatchFile(pluginStatePath, syncPluginRuntimes)
    for (const path of sessionServiceSettingsPaths)
      unwatchFile(path, onSessionServiceSettingsFileChange)
    setPluginMcpCatalog()
    await Promise.all([
      pluginMcpRuntime.close(),
      pluginWebRuntime.close(),
      pluginApiRuntime.close()
    ])
    await disposePluginHost()
    // 攒在防抖里的界面状态是用户最后那次输入/拖动，必须在退出前落盘
    flushUiState()
    await notifyServer.close()
    const http = await draining
    const fields = {
      ...processIdentity(),
      ...http,
      elapsedMs: Math.round(performance.now() - started)
    }
    if (http.forced) runtimeLog.warn('shutdown.http-timeout', fields)
    else runtimeLog.info('shutdown.complete', fields)
  }
  let closePromise
  const close = () => (closePromise ??= dispose())

  return {
    server,
    port,
    host,
    url: `http://127.0.0.1:${port}`,
    sharing,
    shareUrl: sharing ? `http://127.0.0.1:${port}${SHARE_BASE_PATH}` : null,
    rendererRoot,
    countEventStreams: () => events.size,
    close
  }
}

/**
 * 一个端口上的请求处理：先按路径分派服务（/api/*、/remote/control/*、/share、页面产物），
 * 再交给静态服务。`/share` 与 `/mica-web` 都是页面产物的别名，页面自己按 location.pathname
 * 判断「是不是分享视图」——判断只有一份，在 @packages/mica-web-shared 的 app-paths 里。
 */
function createRequestHandler({
  events,
  rendererRoot,
  sharing = true,
  browserProxy = null,
  terminalProxy = null,
  pluginMcpRoute = null,
  pluginApiRoute = null,
  pluginWebRoute = null,
  attachmentUploads = null,
  remoteRuntimeRoute = null
}) {
  return (req, res) => {
    void (async () => {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
      try {
        const pathname = requestPathname(req)

        // 口令登录页 / 登录 / 登出：它就是这道门本身，必须在判定之前处理。
        if (
          pathname === REMOTE_ACCESS_LOGIN_PATH &&
          (req.method === 'GET' || req.method === 'HEAD')
        ) {
          return sendLoginPage(req, res, {
            next: safeNextPath(url.searchParams.get('next')),
            locked: loginThrottle.retryAfterMs(loginPeer(req)) > 0
          })
        }
        if (pathname === REMOTE_ACCESS_LOGIN_ENDPOINT && req.method === 'POST') {
          return await handleLoginSubmit(req, res)
        }
        if (pathname === REMOTE_ACCESS_LOGOUT_ENDPOINT) return handleLogout(req, res)

        // 同一个端口上挂着整台机器，而分享出去的链接只是 `/share?session=<id>`：
        // 远程只有三件事可做——打开分享视图、用它的资源、在开启口令后凭口令进完整应用。
        // 判定在 remote-access-core 的 remoteAccessDecision 里，这里只负责接线。
        if (pathname === null) return sendRemoteNotFound(req, res)
        const shareLinkSession = await shareLinkSessionId(req.url)
        const gate = remoteGate(req, pathname, shareLinkSession)
        if (gate === 'not-found') return sendRemoteNotFound(req, res)
        if (gate === 'login') return sendLoginRequired(req, res, pathname, url.search)

        // 分享关闭时连有效链接也不能拿到 cookie；否则先签发再 404，会给浏览器留下
        // 一张仍能调用 `/api/*` 的旧凭据。
        if (isSharePath(url.pathname) && !sharing) {
          return sendJson(res, 404, { ok: false, error: '分享视图已关闭' })
        }

        // 打开一条**有效**的分享链接，才给它一张用 `/api/*` 的凭据：链接本身即凭据，
        // 所以裸 `/share`、编造的 id 都换不到。分享页因此不必输口令，而没拿到链接的人
        // 连接口都摸不到——之前只要请求一次 `/share` 就能换到这张 cookie，等于口令形同虚设。
        const accessPolicy = readRemoteAccessPolicy()
        if (shareLinkSession && /\btext\/html\b/.test(String(req.headers.accept || ''))) {
          res.setHeader(
            'set-cookie',
            remoteAccessCookie(SHARE_SCOPE_COOKIE, remoteAccessToken(accessPolicy, 'share'))
          )
        }

        // 独立插件机读接口（`/plugin/<id>/api`）必须排在 MCP 之前分派：MCP 路由接管整个
        // `/plugin/*` 命名空间，其它路径直接 404，排在后面就永远轮不到这里。
        if (pluginApiRoute && (await pluginApiRoute(req, res, pathname))) return
        // 独立插件 MCP：沿用前面的远程访问门禁，并由通用路由做 Host/Origin 校验。
        if (pluginMcpRoute && (await pluginMcpRoute(req, res, pathname))) return
        // Pages and read-only queries share the current HTTP port and origin guard.
        // Consume all /plugins paths, including unknown ones, before static SPA fallback.
        if (pluginWebRoute && (await pluginWebRoute(req, res, pathname))) return
        if (remoteRuntimeRoute && (await remoteRuntimeRoute(req, res, pathname, url))) return

        // 受控浏览器：窗口服务住在 Electron 主进程里（只有它开得了窗口），只监听 Unix
        // socket，这里原样转发，agent 于是只用到运行时这一个端口。校验与 /api 同款
        // （curl 没有 Origin、Host 是本机，正常放行；网页发来的跨站请求被挡住）。
        if (browserProxy && isBrowserControlPath(url.pathname)) {
          const origin = verifyRequestOrigin(req)
          if (!origin.ok) return sendJson(res, origin.status, { ok: false, error: origin.error })
          if (browserProxy(req, res, url)) return
        }

        // 终端控制：真实 PTY 与窗口在 Electron 主进程里，同样只监听 Unix socket，
        // 这里代理成 /remote/terminal/*（AI 与终端页面都用这一个地址）。
        if (isTerminalControlPath(url.pathname)) {
          const origin = verifyRequestOrigin(req)
          if (!origin.ok) return sendJson(res, origin.status, { ok: false, error: origin.error })
          if (terminalProxy && terminalProxy(req, res, url)) return
          // 纯浏览器宿主没有主进程：明确回 503，别让 SPA 回退把首页当成接口响应
          return sendJson(res, 503, {
            ok: false,
            error: '终端控制服务不可用（只有在 Mica Code 桌面应用里才有）'
          })
        }

        // 探活接口：另一台运行时（Node）靠它判断「这个端口上是不是一台 Mica Code」，
        // 所以只回一个不含任何数据的指纹。`access` 说明「别人进来要不要口令」——
        // 对方据此才能给出可操作的提示，而不是干巴巴一句连接失败。
        if (req.method === 'GET' && url.pathname === '/api/health') {
          return sendJson(res, 200, {
            ok: true,
            app: 'mica-code-app',
            access: accessPolicy.enabled ? 'password' : 'off'
          })
        }

        if (url.pathname.startsWith('/api/')) {
          // 运行时没有账号体系：这里只挡「不是本页发来的浏览器请求」（DNS rebinding /
          // 任意网页替访客静默请求本机），过了这一关的客户端一律是对等的完整客户端。
          const origin = verifyRequestOrigin(req)
          if (!origin.ok) return sendJson(res, origin.status, { ok: false, error: origin.error })
          if (req.method === 'POST' && url.pathname === '/api/invoke')
            return await handleInvoke(req, res)
          if (attachmentUploads && (await attachmentUploads.handle(req, res, url))) return
          if (req.method === 'GET' && url.pathname === '/api/events') return events.subscribe(res)
          if (req.method === 'GET' && url.pathname === '/api/image')
            return await handleImage(res, url)
          if (req.method === 'GET' && url.pathname === '/api/env') {
            return sendJson(res, 200, {
              platform: process.platform,
              uiPatchGzip: true,
              homeDir: process.env.HOME || '',
              // 当前绑定端口与分享视图的地址：页面用它拼分享链接（`shareBaseUrl` 在
              // access:info 里另有一份「别人能连到」的地址）。
              sharePath: SHARE_BASE_PATH,
              shareEnabled: sharing,
              cloudSessions: cloudSessionsEnabled(),
              windowsBuildNumber:
                process.platform === 'win32'
                  ? Number.parseInt(osRelease().split('.')[2], 10) || null
                  : null
            })
          }
          // `/api/` 下没命中的路径没有东西可给了：**不能**掉进下面的静态服务。它会把
          // `/api/任意东西` 回退成 index.html——那是主应用页面，而 `/api/*` 恰好是远程
          // 唯一被放行的非分享前缀（分享页要用它），于是 `GET /api/invoke` 就等于「用
          // 浏览器拿到完整界面」。
          return sendJson(res, 404, { ok: false, error: 'Not found' })
        }
        // 受控浏览器：主进程的窗口服务只监听 Unix socket，这里把它代理成运行时端口上的
        // /remote/control/*。校验与 /api 同款（curl 没有 Origin、Host 是本机，正常放行；
        // 网页发来的跨站请求被挡住）。
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          return sendJson(res, 405, { error: 'Method not allowed' })
        }
        // 终端控制窗口的页面：独立入口（terminal.html），与主应用共享同一份产物目录。
        // 页面通过同源 /remote/terminal/* 读写终端，所以窗口只需要运行时地址。
        if (isTerminalPagePath(url.pathname)) {
          return await serveStatic(req, res, rendererRoot, '/terminal.html')
        }
        // 受控浏览器顶栏 / 最近访问浮层：同样是独立入口（browser-chrome.html）。
        // 页面不访问任何 HTTP 接口，状态与动作走主进程的日志桥。
        if (isBrowserChromePagePath(url.pathname)) {
          return await serveStatic(req, res, rendererRoot, '/browser-chrome.html')
        }
        // 仅已授权的根路径能接收内存预览。缺失时直接发原始页面，不在此处等网络。
        if (pathname === '/' && mobileNavigation(req, url) && verifyRequestOrigin(req).ok) {
          const sessionId = (url.searchParams.get('session') || '').trim()
          const preview = await startupPreview(
            { sessionId, cachedOnly: true, warmCurrent: cloudSessionsEnabled() },
            getUiStateKey,
            invokeChannel
          ).catch(() => null)
          if (preview) return await serveStatic(req, res, rendererRoot, '/', preview)
        }
        // 页面产物：`/share` 与 `/mica-web` 都是别名，剥掉服务前缀后走同一份静态资源。
        // 产物里的资源引用是相对的（`./assets/x.js`），从 `/mica-web/`、`/share/` 下取时会
        // 解析成 `/mica-web/assets/x.js` 这种形态，所以这里剥前缀是必需的，不是顺手为之。
        return await serveStatic(req, res, rendererRoot, toAssetPath(url.pathname))
      } catch (error) {
        if (!res.headersSent) sendJson(res, 500, { error: errorMessage(error) })
        else res.end()
      }
    })()
  }
}

function lanAddresses(port) {
  const addresses = []
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family === 'IPv4' && !entry.internal)
        addresses.push(`http://${entry.address}:${port}`)
    }
  }
  return addresses
}

async function main() {
  // Pin the backend before loading settings or serving any requests.
  try {
    initializeSessionServiceConfig()
    const loaded = await loadConfigWithSessionServiceFallback()
    if (loaded.fallback) {
      // 页面上看不出差别（本地会话照常列），所以这条必须留在运行日志里：下次「云端会话去哪儿了」先查它。
      runtimeLog.warn('session-service-fallback', {
        url: loaded.fallback.remoteUrl,
        reason: loaded.fallback.reason
      })
      console.warn(sessionServiceFallbackMessage(loaded.fallback))
    }
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\n${SESSION_SERVICE_RECOVERY}`
    )
  }
  const options = parseArgs(process.argv.slice(2))
  let closing = false
  let requestShutdown = null
  let pendingRestartReason = ''
  let restartTimer = null
  let restartScheduled = false

  const tryRestartRuntime = () => {
    restartTimer = null
    if (closing || !restartScheduled) return
    // If the user changed the value back before the runtime became idle, the
    // pinned target is already the desired one and no restart is needed.
    if (!sessionServiceSettingsChanged()) {
      restartScheduled = false
      pendingRestartReason = ''
      return
    }
    if (!requestShutdown || countBusyChatHosts() > 0) {
      restartTimer = setTimeout(tryRestartRuntime, 500)
      restartTimer.unref?.()
      return
    }
    const reason = pendingRestartReason || 'Session Service 设置已更新'
    pendingRestartReason = ''
    runtimeLog.info('session-service-restart', { reason })
    requestShutdown(reason)
  }

  const stopRuntimeRestartHandler = setRuntimeRestartHandler((reason) => {
    if (process.env.MICA_DESKTOP_EXIT_ON_STDIN_CLOSE !== '1') return false
    if (closing) return true
    restartScheduled = true
    pendingRestartReason =
      typeof reason === 'string' && reason.trim() ? reason.trim() : 'Session Service 设置已更新'
    // Let the current config request finish its HTTP response before closing
    // the runtime. The Electron shell will then reload the same page after the
    // replacement runtime reports ready.
    if (!restartTimer) {
      restartTimer = setTimeout(tryRestartRuntime, 100)
      restartTimer.unref?.()
    }
    return true
  })
  const running = await startDesktopServer(options)
  runtimeLog.info('ready', {
    port: running.port,
    version: process.env.MICA_DESKTOP_CLI_VERSION || undefined,
    node: process.version,
    ...processIdentity()
  })
  // 机器可读的就绪行：Electron 容器（src/main/index.js）据此拿到实际端口
  console.log(
    `[mica-desktop] ready ${JSON.stringify({ url: running.url, port: running.port, host: running.host })}`
  )
  console.log(`[mica-desktop] 本机访问: http://127.0.0.1:${running.port}`)
  // 运行时无账号体系：能连上端口就等于拿到这台机器（终端是 shell、files 是任意读写、
  // 配置页里有 API key）。这些地址是给别人连的，打印出来是为了让人知道它开在哪张网上。
  for (const address of lanAddresses(running.port)) {
    console.log(`[mica-desktop] 局域网访问: ${address}`)
  }
  // 分享页面与主页面在同一个端口上，只差一个路径：`/share?session=<id>` 打开一条会话
  // （不画左侧会话列表），`/share` 是分享链接列表。同一台运行时、同一份状态，只是少画
  // 一个侧栏——不是权限边界。
  if (running.sharing) {
    console.log(`[mica-desktop] 分享页面: http://127.0.0.1:${running.port}${SHARE_BASE_PATH}`)
    for (const address of lanAddresses(running.port)) {
      console.log(`[mica-desktop] 分享链接: ${address}${SHARE_BASE_PATH}`)
    }
  } else {
    console.log('[mica-desktop] 分享视图已关闭，分享链接不可用')
  }
  if (process.env.MICA_DESKTOP_PUBLIC_URL)
    console.log(`[mica-desktop] 公网地址: ${process.env.MICA_DESKTOP_PUBLIC_URL}`)
  console.log(`[mica-desktop] renderer 目录: ${running.rendererRoot}`)

  const shutdown = async (signal) => {
    if (closing) return
    closing = true
    if (restartTimer) clearTimeout(restartTimer)
    stopRuntimeRestartHandler()
    console.log(`\n[mica-desktop] 收到 ${signal}，正在关闭…`)
    runtimeLog.info('shutdown', {
      ...processIdentity(),
      signal,
      sseClients: running.countEventStreams()
    })
    flushLogs()
    try {
      await running.close()
    } catch (error) {
      runtimeLog.error('shutdown.failed', { ...processIdentity(), error })
      flushLogs()
      process.exit(1)
    }
    flushLogs()
    process.exit(0)
  }
  requestShutdown = (reason) => {
    void shutdown(`Session Service 配置变化：${reason}`)
  }
  if (restartScheduled) tryRestartRuntime()

  // 运行时的内存采样。占用大头在每个 app-server 自己的进程里（它们各自上报一条），
  // 这一条补的是「父进程 + 一共挂了几个宿主」，用来判断增长是宿主变多还是单个宿主在涨。
  runtimeLog.info('boot', { pid: process.pid, port: running.port, node: process.version })
  startMemorySampler({
    host: 'runtime',
    describe: () => ({
      ...describeChatHosts(),
      sseClients: running.countEventStreams(),
      ppid: process.ppid
    })
  })
  process.on('exit', () => flushLogs())

  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  // 未捕获异常记下来再走默认流程：进程被杀后这些是唯一线索。
  process.on('uncaughtException', (error) => {
    runtimeLog.error('uncaughtException', { error })
    flushLogs()
    // The runtime owns chat hosts, plugin state and sockets. Continuing after
    // an uncaught exception leaves a listening but partially broken process;
    // let the Electron parent record/recover a real exit instead of turning
    // later requests into unexplained timeouts.
    void shutdown('uncaughtException')
  })
  process.on('unhandledRejection', (reason) => {
    runtimeLog.error('unhandledRejection', { error: reason })
    flushLogs()
  })

  // 被 Electron 容器以 `stdio: ['pipe', ...]` 拉起时，父进程消失会关闭 stdin 管道，
  // 这里跟着退出，避免留下孤儿运行时（占着端口与 PTY）。
  if (process.env.MICA_DESKTOP_EXIT_ON_STDIN_CLOSE === '1') {
    process.stdin.on('end', () => void shutdown('容器已退出'))
    process.stdin.on('close', () => void shutdown('容器已退出'))
    process.stdin.resume()
  }
}

const isDirectRun =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (isDirectRun) {
  main().catch((error) => {
    console.error('[mica-desktop] 启动失败:', error)
    process.exit(1)
  })
}
