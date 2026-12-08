// Versioned URL so cached HTML assets cannot claim requests from another boot protocol.
;(function startRuntimeRequests() {
  if (window.__micaRuntimeBootV3 || window.mica) return
  if (location.protocol !== 'http:' && location.protocol !== 'https:') return
  var machineId = new URLSearchParams(location.search).get('remoteMachine') || ''
  var runtimeBase = machineId ? '/remote-runtime/' + encodeURIComponent(machineId) : ''
  // 即使主模块还没加载，失败也立即被接住；由 transport 原样处理状态和异常。
  function fetchEarly(url, options) {
    const controller = new AbortController()
    let pending
    try {
      pending = fetch(url, { ...options, signal: controller.signal }).then(
        function (response) { return { response: response } },
        function (error) { return { error: error, failed: true } }
      )
    } catch (error) {
      pending = Promise.resolve({ error: error, failed: true })
    }
    return { pending: pending, abort: function (reason) { controller.abort(reason) } }
  }
  window.__micaRuntimeBootV3 = {
    env: fetchEarly(runtimeBase + '/api/env', { cache: 'no-store' }),
    uiState: fetchEarly(runtimeBase + '/api/invoke', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"channel":"ui-state:get"}'
    })
  }
})()
