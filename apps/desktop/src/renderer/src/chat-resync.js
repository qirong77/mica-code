// Coalesce requests while a restore is in flight, but always run once more after
// it finishes: a transport gap can occur after the snapshot was requested.
export function createChatResyncQueue(run, onError = () => {}, {
  retryDelays = [1000, 3000, 10000],
  schedule = setTimeout,
  cancel = clearTimeout,
  canRead = () => true
} = {}) {
  let running = false
  let pending = false
  let disposed = false
  let retryTimer = null
  let failures = 0

  function resume() {
    if (!disposed && pending && !running && retryTimer === null && canRead()) void drain()
  }

  async function drain() {
    running = true
    while (pending && !disposed && canRead()) {
      pending = false
      try {
        await run()
        failures = 0
      } catch (error) {
        if (disposed) break
        onError(error)
        if (disposed) break
        const status = error?.status
        const retryable = error?.name !== 'AbortError' &&
          !(status >= 400 && status < 500 && status !== 408 && status !== 429)
        if (retryable && (failures < retryDelays.length || (pending && retryDelays.length))) {
          pending = true
          const delay = retryDelays[Math.min(failures, retryDelays.length - 1)]
          failures = failures < retryDelays.length ? failures + 1 : 0
          retryTimer = schedule(() => {
            retryTimer = null
            resume()
          }, delay)
        } else {
          pending = false
          failures = 0
        }
        break
      }
    }
    running = false
  }

  return {
    request() {
      if (disposed) return
      pending = true
      resume()
    },
    resume,
    retryNow() {
      if (disposed || running) return
      if (retryTimer !== null) cancel(retryTimer)
      retryTimer = null
      failures = 0
      pending = true
      resume()
    },
    dispose() {
      disposed = true
      pending = false
      if (retryTimer !== null) cancel(retryTimer)
      retryTimer = null
    }
  }
}
