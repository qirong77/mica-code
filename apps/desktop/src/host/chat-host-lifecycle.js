// 一个会话一个常驻 app-server。上限只用来挡住失控的进程泄漏，不是「同时只能开
// 几个会话」的产品限制：20 个宿主已经覆盖日常并排开的会话，真要更多可以用
// MICA_CHAT_MAX_HOSTS 调大。闲置宿主仍有各自的回收策略（chat-idle.js）。
export const DEFAULT_MAX_RESIDENT_HOSTS = 20
export const DEFAULT_HOST_FAILURE_BACKOFF_MS = 5_000
export const MAX_HOST_FAILURE_BACKOFF_MS = 60_000

export function hostSpawnKey(id, sessionId) {
  const target = typeof sessionId === 'string' ? sessionId.trim() : ''
  return target ? `session:${target}` : `node:${id}`
}

export function residentHostLimit(value = process.env.MICA_CHAT_MAX_HOSTS) {
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_RESIDENT_HOSTS
}

export function hostFailureBackoffMs(attempt) {
  const safeAttempt = Math.max(1, Math.floor(Number(attempt) || 1))
  return Math.min(
    MAX_HOST_FAILURE_BACKOFF_MS,
    DEFAULT_HOST_FAILURE_BACKOFF_MS * 2 ** (safeAttempt - 1),
  )
}

export function createHostSpawnSingleFlight() {
  const pending = new Map()
  return {
    run(key, work) {
      const existing = pending.get(key)
      if (existing) return existing
      const request = Promise.resolve().then(work)
      pending.set(key, request)
      const clear = () => {
        if (pending.get(key) === request) pending.delete(key)
      }
      // `finally()` returns another rejected promise when `work` fails. Use
      // both settlement branches so a failed spawn does not become an
      // unhandled rejection in the Electron main process.
      void request.then(clear, clear)
      return request
    },
    get size() {
      return pending.size
    },
    has(key) {
      return pending.has(key)
    },
  }
}
