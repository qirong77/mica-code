/**
 * 站点图标抓取：用 Electron `net.request` 收一次响应，包装成 `launcher-favicon.js`
 * 需要的 Response 形状（`ok` / `headers.get('content-type')` / `arrayBuffer()`）。
 *
 * 为什么不用 `session.fetch`：Electron 的 net.fetch 在内部把响应头搬进 undici 的
 * `Headers`（`lib/browser/api/net-fetch.ts` 的 `response` 监听器里没有 try/catch），而
 * `Headers.set` 只接受 Latin-1（ByteString）。站点响应头里只要有一个非 Latin-1 字符
 * （`Location` / `Content-Disposition` / `Set-Cookie` / 自定义头都可能，比如带中文路径），
 * 就会在事件回调里同步抛 `TypeError: Cannot convert argument to a ByteString`：调用侧的
 * try/catch 与 `.catch()` 都接不住（Promise 永远不会 settle），直接变成主进程未捕获异常，
 * 弹出 Electron 的「A JavaScript error occurred in the main process」。
 * `net.request` 的 `IncomingMessage.headers` 只是普通对象，不做编码转换；这里只取
 * `content-type`，其余响应头一概不读。
 *
 * `request` 由调用方注入（主进程传 `(options) => net.request(options)`）：本模块不直接
 * import electron，bun 单测才能用假 request 跑。
 */

/** 响应头值可能是数组（Electron 对重复的头会给数组），我们只关心第一个。 */
function headerValue(value) {
  if (Array.isArray(value)) return value[0] ?? ''
  return typeof value === 'string' ? value : ''
}

function abortError(signal) {
  if (signal?.reason !== undefined) return signal.reason
  const error = new Error('图标请求已中止')
  error.name = 'AbortError'
  return error
}

export function createIconFetch(session, request) {
  if (!session) throw new TypeError('createIconFetch 需要 Electron Session')
  if (typeof request !== 'function') throw new TypeError('createIconFetch 需要 net.request')

  return function fetchIconResponse(url, options = {}) {
    const { signal } = options
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(abortError(signal))
        return
      }

      let client
      try {
        client = request({
          url,
          session,
          method: 'GET',
          // 与页面同一个身份：登录后才给的图标（内网 / 头像式 favicon）得带上页面的 cookie。
          credentials: 'include',
          redirect: 'follow'
        })
      } catch (error) {
        reject(error)
        return
      }

      let settled = false
      const settle = (error, response) => {
        if (settled) return
        settled = true
        signal?.removeEventListener('abort', onAbort)
        if (error) reject(error)
        else resolve(response)
      }
      const onAbort = () => {
        settle(abortError(signal))
        try {
          client.abort()
        } catch {
          // 已经结束的请求再 abort 可能抛错，忽略：结果已经按中止处理了。
        }
      }
      signal?.addEventListener('abort', onAbort, { once: true })

      client.on('response', (response) => {
        if (settled) return
        const chunks = []
        const status = response.statusCode
        const contentType = headerValue(response.headers?.['content-type'])
        response.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
        response.on('end', () => {
          const body = Buffer.concat(chunks)
          settle(null, {
            ok: status >= 200 && status < 300,
            status,
            headers: {
              get: (name) =>
                String(name).toLowerCase() === 'content-type' ? contentType || null : null
            },
            arrayBuffer: async () =>
              body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)
          })
        })
        // 响应体传一半断了：按失败处理，别把半张图当图标。
        response.on('aborted', () => settle(new Error('图标响应被中断')))
        response.on('error', (error) => settle(error))
      })
      client.on('error', (error) => settle(error))
      client.on('abort', () => settle(abortError(signal)))
      client.end()
    })
  }
}
