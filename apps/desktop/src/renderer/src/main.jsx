import '@packages/mica-config-ui/web/styles.css'
import { createRoot } from 'react-dom/client'
import { lazy, Suspense } from 'react'
import {
  ArcoProvider,
  setConfigWebClient,
  setConfigWebEditor,
  setConfigWebThemeHost
} from '@mica-config-ui/web'
import { NotificationHost } from './NotificationHost'
import { ErrorBoundary } from './ErrorBoundary'
import '../assets/app.css'
import { LocalTextEditor } from './config-web-editor'
import { ensureMicaApi, readSessionPreview, startupUiStateApi } from './transport'
import { ensureUiState, subscribeUiState, uiStateKeys } from './ui-state'
import {
  THEME_UI_STATE_KEY,
  DEFAULT_RUNTIME_URL,
  isLoopbackRuntime,
  isSharePath,
  readPluginPageId
} from '@packages/mica-web-shared/index.js'
import { readAppUrl } from './app-url'
import { createDesktopConfigWebClient } from './config-web'
import { createStartupTiming } from './startup-timing'
import { installTabKeyGuard } from './tab-key-guard'

const startup = createStartupTiming(window)
startup.mark('main')

// 不要把所有页面的动态 import 写在一个条件表达式里。Rolldown 会把这类表达式的
// 依赖合并成一张 preload 表，打开插件页也会先拉 App / ChatView / Monaco 等
// 其它页面的 chunk。每条路由各自一个 loader，才能让 modulepreload 保持按页面隔离。
const VIEW_LOADERS = {
  editor: () => import('./EditorWindow'),
  pluginPage: () => import('./PluginPageWindow'),
  launcher: () => import('./PluginLauncher'),
  share: () => import('./ShareIndex'),
  app: () => import('./App')
}

// 对话页的确认弹窗依赖 chat-modal；独立插件页没有调用它的宿主动作，不应为一个空
// 的 DialogHost 把这份公共 chunk 也拉下来。需要弹窗的页面在内容真正挂载后再加载。
const LazyDesktopDialogHost = lazy(() =>
  import('./desktop-dialog').then(({ DesktopDialogHost }) => ({ default: DesktopDialogHost }))
)

function DesktopDialogSlot() {
  return (
    <Suspense fallback={null}>
      <LazyDesktopDialogHost />
    </Suspense>
  )
}

document.body.classList.add('mica-arco-theme')

// APP 里 Tab 不做焦点遍历（细则见 tab-key-guard.js）：终端、代码编辑器这类「Tab 真有
// 功能」的输入区照旧，其余地方的 Tab 既不跳焦点也不落到下一个控件上。
installTabKeyGuard(window)

// 编辑器在这里注册一次：设置页、会话详情和插件卡片（笔记）都读这一份。跟着设置页懒加载
// 会让「还没打开过设置就点开插件页面」拿到朴素文本域，再也不会切回 monaco。
setConfigWebEditor(LocalTextEditor)
import {
  currentThemePreference,
  initThemeFromCache,
  setThemePreference,
  subscribeThemePreference,
  syncThemeFromUiState
} from './theme'

// 配置页的数据源在这里接一次：会话详情（对话记录 / Context 分析 / 原始文件）也会在
// 对话区与统计页里打开，那些入口不经过设置页，不能等到 SettingsView 被懒加载才注册。
setConfigWebClient(createDesktopConfigWebClient())

// 主题：首帧已经在 theme-boot.js 里按缓存上过色，这里把运行时的偏好接进来。
// 设置页（Appearance）通过这个宿主读写主题——桌面端的唯一事实来源是运行时界面状态，
// 所以两个窗口同时开着设置页也会同步，关掉重开、换设备都还是同一个选择。
initThemeFromCache()
setConfigWebThemeHost({
  get: currentThemePreference,
  set: setThemePreference,
  subscribe: subscribeThemePreference
})

if (new URLSearchParams(window.location.search).get('viewport-debug') === '1') {
  void import('./viewport-diagnostics')
    .then(({ startViewportDiagnostics }) => startViewportDiagnostics(window, document))
    .catch((error) => console.warn('无法启动视口诊断', error))
}

// 性能埋点默认开启：每秒采样、每 15 秒整批落到日志目录（保留 7 天，重启不丢）。
// `?perf=0` 只在需要排除探针干扰时关闭。
const perfParam = new URLSearchParams(window.location.search).get('perf')
if (perfParam !== '0') {
  void import('./perf-probe')
    .then(({ startPerfProbe }) => startPerfProbe(window, document))
    .catch((error) => console.warn('无法启动性能探针', error))
}

// 渲染层错误采集：console.error/warn 与未捕获异常进同一套日志（scope=renderer）。
// 白屏和渲染抛错往往没有别的痕迹，这一条是唯一的现场。
void import('./log-probe')
  .then(({ startLogProbe }) => startLogProbe(window))
  .catch((error) => console.warn('无法启动日志采集', error))

// 页面在任何容器里都是同一份代码：window.mica 由 transport 适配层通过 HTTP + SSE
// 建立（Electron 外壳只是装载同一个地址）。连不上运行时时给出可读提示，不要白屏。
{
  // 在等待运行时环境与共享状态的同时加载对应页面；首次渲染仍必须等状态快照。
  const params = new URLSearchParams(window.location.search)
  // 编辑器窗口（`?editor=<路径>`）：外壳开的独立窗口，页面只画编辑器。
  const editorTarget = params.get('editor') || ''
  // 插件整页（`/plugins/pages/<插件 id>`）：同一份产物按路径画某个插件的整页，
  // 所以它既是应用里点开的那一屏，也是一个可以复制、收藏、在浏览器里直接打开的地址。
  const pluginPageTarget = readPluginPageId(window.location.pathname) || ''
  const expectedView = editorTarget
    ? 'editor'
    : pluginPageTarget
      ? 'pluginPage'
      : params.get('pluginLauncher') && !isSharePath(window.location.pathname)
        ? 'launcher'
        : isSharePath(window.location.pathname) && !readAppUrl(window.location.search).sessionId
          ? 'share'
          : 'app'
  const modules = new Map()
  const loadView = (view) => {
    if (!modules.has(view)) {
      const loader = VIEW_LOADERS[view] || VIEW_LOADERS.app
      const promise = loader().then(
        (module) => ({ module, loadedAt: window.performance.now() }),
        (error) => ({ error })
      )
      modules.set(view, promise)
    }
    return modules.get(view)
  }
  void loadView(expectedView)
  const linkedSessionId = readAppUrl(window.location.search).sessionId
  const earlyPreview = window.__micaRuntimeBootV5?.preview
  if (earlyPreview) delete window.__micaRuntimeBootV5.preview
  const previewEnabled =
    expectedView === 'app' &&
    !isSharePath(window.location.pathname) &&
    (earlyPreview || !isLoopbackRuntime(window.location.origin))
  const previewController = new AbortController()
  let initialPreview = null
  function prefetchPreview(sessionId) {
    if (!previewEnabled || typeof sessionId !== 'string' || !sessionId || initialPreview) return
    const pending = earlyPreview
      ? earlyPreview.then((result) => result?.sessionId === sessionId ? result.preview : null)
      : readSessionPreview(sessionId, previewController.signal)
    initialPreview = { sessionId, pending }
  }
  prefetchPreview(linkedSessionId)

  void (async () => {
    // Subscribe before connecting SSE; do not mount workspace writers until the snapshot arrives.
    const uiStateReady = ensureUiState(startupUiStateApi()).then(() => {
      startup.mark('uiState')
      const { workspace, layout } = uiStateKeys()
      if (Array.isArray(workspace?.nodes) && layout?.view !== 'files') {
        prefetchPreview(workspace.nodes.find((node) => node?.id === workspace.activeId)?.sessionId)
      }
    })
    const apiReady = ensureMicaApi().then((runtime) => {
      startup.mark('api')
      return runtime
    })
    const [, api] = await Promise.all([uiStateReady, apiReady])
    // 分享视图不读写运行时的共享界面状态，主题沿用本页缓存（首次访问即 auto）。
    if (!isSharePath(window.location.pathname)) {
      syncThemeFromUiState(uiStateKeys()[THEME_UI_STATE_KEY])
      subscribeUiState(() => syncThemeFromUiState(uiStateKeys()[THEME_UI_STATE_KEY]))
    }

    const launcherId = params.get('pluginLauncher')
    const view = editorTarget
      ? 'editor'
      : pluginPageTarget
        ? 'pluginPage'
        : launcherId && !api.shareView
          ? 'launcher'
          : api.shareView && !readAppUrl(window.location.search).sessionId
            ? 'share'
            : 'app'
    const [{ module, error, loadedAt }, styles] = await Promise.all([
      loadView(view),
      window.__micaRuntimeBootV5?.styles
    ])
    if (error || styles?.includes(false)) {
      const failure = error || new Error('页面样式加载失败')
      console.error('加载页面资源失败', failure)
      startup.setView('error')
      renderBootError(failure, true)
      return
    }
    startup.mark('viewReady')
    startup.setTime('viewLoaded', loadedAt)
    startup.setView(view)
    const content =
      view === 'editor' ? (
        <>
          <module.default path={editorTarget} />
          <DesktopDialogSlot />
        </>
      ) : view === 'pluginPage' ? (
        <>
          <NotificationHost />
          <module.default pluginId={pluginPageTarget} />
        </>
      ) : view === 'launcher' ? (
        <module.PluginLauncher pluginId={launcherId} />
      ) : view === 'share' ? (
        <>
          <module.default />
          <DesktopDialogSlot />
        </>
      ) : (
        <>
          <NotificationHost />
          <module.default
            takeInitialPreview={(sessionId) => {
              if (initialPreview?.sessionId !== sessionId) return null
              const { pending } = initialPreview
              initialPreview = null
              return pending
            }}
          />
          <DesktopDialogSlot />
        </>
      )
    createRoot(document.getElementById('root')).render(
      <ErrorBoundary>
        <ArcoProvider>{content}</ArcoProvider>
      </ErrorBoundary>
    )
    dismissBootPlaceholder()
  })().catch((error) => {
    previewController.abort()
    console.error('启动 Mica 失败', error)
    startup.setView('error')
    renderBootError(error)
  })
}

/**
 * 摘掉 index.html 里的启动占位（首帧底色 + 「正在载入…」）。React 18 的首次提交是
 * 异步的，render() 返回时 DOM 还可能是空的，所以按 #root 的子节点变化来摘。
 */
function dismissBootPlaceholder() {
  const boot = document.getElementById('boot')
  if (!boot) {
    startup.finish()
    return
  }
  const root = document.getElementById('root')
  if (!root || root.childElementCount > 0) {
    boot.remove()
    startup.finish()
    return
  }
  const observer = new MutationObserver(() => {
    if (root.childElementCount === 0) return
    observer.disconnect()
    boot.remove()
    startup.finish()
  })
  observer.observe(root, { childList: true })
}

function renderBootError(error, resourceFailure = false) {
  const root = document.getElementById('root')
  if (!root) return
  const box = document.createElement('div')
  box.className = 'flex h-full flex-col items-center justify-center gap-2 p-8 text-center'
  const title = document.createElement('p')
  title.className = 'text-sm text-[var(--chat-text)]'
  title.textContent = resourceFailure ? '无法加载页面资源' : '无法连接 Mica Code 运行时'
  const hint = document.createElement('p')
  hint.className = 'text-xs text-[var(--chat-text-dim)]'
  hint.textContent = resourceFailure
    ? '请检查网络连接，然后刷新页面重试。'
    : '请确认运行时进程仍在运行（npm run start:web 或重新启动应用）。'
  const detail = document.createElement('p')
  detail.className = 'max-w-md text-[11px] text-[var(--chat-text-dim)]'
  detail.textContent = String(error?.message || error)
  box.append(title, hint, detail)
  const retry = document.createElement('button')
  retry.type = 'button'
  retry.className =
    'mt-2 rounded-sm border border-line bg-panel-hi px-3 py-1 text-xs text-fg hover:bg-active'
  retry.textContent = '重新加载'
  retry.addEventListener('click', () => window.location.reload())
  box.append(retry)

  // 地址是切过去的另一台 mica 时（那台关机/重启了）给一条回本机的退路，
  // 否则整页停在错误页、连切换入口都点不到。
  if (!isLoopbackRuntime(window.location.origin)) {
    const home = document.createElement('button')
    home.type = 'button'
    home.className =
      'mt-2 rounded-sm border border-line bg-panel-hi px-3 py-1 text-xs text-fg hover:bg-active'
    home.textContent = '返回本机'
    home.addEventListener('click', () => window.location.assign(DEFAULT_RUNTIME_URL))
    box.append(home)
  }
  root.replaceChildren(box)
  dismissBootPlaceholder()
}
