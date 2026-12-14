// Versioned URL so cached HTML assets cannot claim requests from another boot protocol.
;(function startRuntimeRequests() {
  if (window.__micaRuntimeBootV4 || window.mica) return
  if (location.protocol !== 'http:' && location.protocol !== 'https:') return
  var params = new URLSearchParams(location.search)
  var machineId = (params.get('remoteMachine') || '').trim()
  var runtimeBase = machineId ? '/remote-runtime/' + encodeURIComponent(machineId) : ''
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
  window.__micaRuntimeBootV4 = {
    env: fetchEarly(runtimeBase + '/api/env', { cache: 'no-store' }),
    uiState: fetchEarly(runtimeBase + '/api/invoke', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: machineId
        ? '{"channel":"ui-state:get"}'
        : '{"channel":"ui-state:get","payload":{"versioned":true}}'
    })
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
    (layout !== 'desktop' && window.matchMedia?.('(max-width: 767px)').matches)
  if (
    chatPage &&
    mobile &&
    !machineId &&
    typeof document !== 'undefined' &&
    typeof setTimeout === 'function'
  ) {
    const sessionId = (params.get('session') || '').trim()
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
    const preview = request.pending
      .then(async ({ response }) => {
        if (!response?.ok || response.redirected) return null
        const { ok, result } = await response.json()
        if (!ok || !result?.sessionId || (sessionId && sessionId !== result.sessionId)) return null
        if (!Array.isArray(result.preview) || !result.preview.length) return null
        return result
      })
      .catch(() => null)
      .finally(() => clearTimeout(timer))
    window.__micaRuntimeBootV4.preview = preview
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
      else document.addEventListener('DOMContentLoaded', () => paint(result), { once: true })
    })
  }

  const styles = /* mainStyles */ []
  window.__micaRuntimeBootV4.styles = Promise.all(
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
