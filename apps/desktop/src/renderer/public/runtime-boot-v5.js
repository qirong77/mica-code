// Versioned URL so cached HTML assets cannot claim requests from another boot protocol.
;(function startRuntimeRequests() {
  if (window.__micaRuntimeBootV5 || window.mica) return
  if (location.protocol !== 'http:' && location.protocol !== 'https:') return
  var params = new URLSearchParams(location.search)
  var machineId = (params.get('remoteMachine') || '').trim()
  var runtimeBase = machineId ? '/remote-runtime/' + encodeURIComponent(machineId) : ''
  // 分享视图是访客页面：运行时的界面状态（workspace / drafts…）只属于分享者自己的窗口，
  // 不提前取回，也不在页面里使用（见 renderer 的 ui-state.js）。
  var sharePage = location.pathname === '/share' || location.pathname.indexOf('/share/') === 0
  // 即使主模块还没加载，失败也立即被接住；由 transport 原样处理状态和异常。
  function fetchEarly(url, options) {
    const controller = new AbortController()
    let pending
    try {
      pending = fetch(url, { ...options, signal: controller.signal }).then(
        function (response) {
          return { response: response }
        },
        function (error) {
          return { error: error, failed: true }
        }
      )
    } catch (error) {
      pending = Promise.resolve({ error: error, failed: true })
    }
    return {
      pending: pending,
      abort: function (reason) {
        controller.abort(reason)
      }
    }
  }
  const chatPage =
    ['/', '/index.html', '/mica-web', '/mica-web/'].includes(location.pathname) &&
    !params.get('editor') &&
    !params.get('pluginLauncher') &&
    !params.get('section')
  // 手机无需等 UI 包下载完、解出数百个页签再取正文。仅获取已保存的短预览，
  // 当前页的 ChatView 会认领同一个 Promise；失败不阻塞正式恢复。
  const layout = params.get('layout')
  const mobile =
    layout === 'mobile' ||
    (layout !== 'desktop' &&
      window.matchMedia?.(
        '(max-width: 767px), (pointer: coarse) and (hover: none) and (max-width: 1024px) and (max-height: 500px)'
      ).matches)
  // 只把缓存版本发给运行时。会话正文和未提交的草稿不进入浏览器缓存。
  let workspaceCache
  if (chatPage && mobile && !machineId && window.crypto?.subtle) {
    try {
      const storage = window.sessionStorage
      if (storage) {
        const id = storage.getItem('mica.workspace.id')
        workspaceCache = id && id.length === 36 ? id : true
      }
    } catch {
      /* 禁用存储时直接读取 */
    }
  }
  window.__micaRuntimeBootV5 = {
    env: fetchEarly(runtimeBase + '/api/env', { cache: 'no-store' })
  }
  if (!sharePage) {
    window.__micaRuntimeBootV5.uiState = fetchEarly(runtimeBase + '/api/invoke', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        channel: 'ui-state:get',
        payload: machineId ? undefined : { versioned: true, workspaceCache }
      })
    })
  }
  if (
    chatPage &&
    mobile &&
    !machineId &&
    typeof document !== 'undefined' &&
    typeof setTimeout === 'function'
  ) {
    const sessionId = (params.get('session') || '').trim()
    const valid = (result) =>
      result?.sessionId &&
      (!sessionId || sessionId === result.sessionId) &&
      Array.isArray(result.preview) &&
      result.preview.length > 0
    async function loadPreview() {
      const data = document.getElementById('mica-preview-data')
      if (data?.textContent) {
        try {
          const result = JSON.parse(data.textContent)
          if (valid(result)) return result
        } catch {
          /* 无可用预览时通过只读接口获取 */
        } finally {
          data.remove()
        }
      }
      const request = fetchEarly('/api/invoke', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        priority: 'high',
        body: JSON.stringify({
          channel: 'chat:restore',
          payload: { preview: true, startup: true, sessionId }
        })
      })
      const timer = setTimeout(() => request.abort(), 4000)
      try {
        const { response } = await request.pending
        if (!response?.ok || response.redirected) return null
        const { ok, result } = await response.json()
        return ok && valid(result) ? result : null
      } finally {
        clearTimeout(timer)
      }
    }
    const preview = loadPreview().catch(() => null)
    window.__micaRuntimeBootV5.preview = preview
    const paint = (result) => {
      const container = document.getElementById('boot-preview')
      if (!result || !container || document.hidden) return
      for (const row of result.preview) {
        const message = document.createElement('p')
        message.className = row.role === 'user' ? 'boot-user' : 'boot-assistant'
        message.textContent = row.text
        container.appendChild(message)
      }
      container.hidden = false
      container.scrollTop = container.scrollHeight
      window.performance?.mark?.('mica-preview')
    }
    preview.then((result) => {
      if (document.body) paint(result)
      else {
        // HTML 解析结束就画，DOMContentLoaded 还要等整个模块图。
        const parsed = () => {
          if (!document.body) return
          document.removeEventListener('readystatechange', parsed)
          paint(result)
        }
        document.addEventListener('readystatechange', parsed)
      }
    })
  }

  const styles = /* mainStyles */ []
  window.__micaRuntimeBootV5.styles = Promise.all(
    styles.map(
      (file) =>
        new Promise((resolve) => {
          const link = document.createElement('link')
          link.rel = 'stylesheet'
          link.crossOrigin = ''
          link.href = './' + file
          link.onload = () => resolve(true)
          link.onerror = () => resolve(false)
          document.head.appendChild(link)
        })
    )
  )

  if (!chatPage) return
  var assets = /* chatAssets */ []
  for (const file of assets) {
    const link = document.createElement('link')
    const style = file.endsWith('.css')
    if (!style && !link.relList.supports?.('modulepreload')) continue
    link.rel = style ? 'preload' : 'modulepreload'
    link.as = style ? 'style' : 'script'
    link.fetchPriority = 'low'
    link.crossOrigin = ''
    link.href = './' + file
    document.head.appendChild(link)
  }
})()
