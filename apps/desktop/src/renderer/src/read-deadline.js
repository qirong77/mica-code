export const SESSION_READ_TIMEOUT_MS = 12_000

/** Includes the response body. Only opt in read operations, never sends or edits. */
export async function readWithDeadline(load, { signal, timeoutMs = SESSION_READ_TIMEOUT_MS } = {}) {
  if (signal?.aborted) throw signal.reason
  const controller = new AbortController()
  const forwardAbort = () => controller.abort(signal.reason)
  signal?.addEventListener('abort', forwardAbort, { once: true })
  const timer = setTimeout(() => {
    controller.abort(new DOMException('读取超时，请检查连接后重试', 'TimeoutError'))
  }, timeoutMs)
  try {
    return await load(controller.signal)
  } catch (error) {
    // Fetch body readers may report AbortError even if the signal carried TimeoutError.
    throw controller.signal.aborted ? controller.signal.reason : error
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', forwardAbort)
  }
}
