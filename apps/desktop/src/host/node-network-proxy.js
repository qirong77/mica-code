import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import { Readable } from 'node:stream'
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib'
import { setNodeNetworkProxyFetch } from '@packages/mica-common/networkProxy.js'

/**
 * Electron-as-Node 的 8787 运行时跑在 Node 22：内置 fetch（undici）既不认系统代理，
 * 也不接受 per-request 的 proxy 选项（`NODE_USE_ENV_PROXY` 也只在进程启动时读一次）。
 *
 * 这里不引第三方包，直接用 node:http(s) 实现一条走 HTTP 代理的 fetch：
 * - https 目标：向代理发 CONNECT，隧道里建 TLS，再发 HTTP/1.1 请求；
 * - http 目标：向代理发 absolute-form 请求。
 * 响应按 fetch 的口径交回 `Response`（流式 body，自动解 gzip/deflate/br）。
 *
 * 只管 Mica 自己经 micaFetch 发出的请求：关闭代理时 micaFetch 直接走原生 fetch，
 * 不会走到这里；不改 process.env，也不影响子进程环境。
 */

const MAX_REDIRECTS = 10

function bodyToBuffer(body) {
  if (body == null) return undefined
  if (typeof body === 'string') return Buffer.from(body)
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength)
  if (body instanceof ArrayBuffer) return Buffer.from(body)
  if (body instanceof URLSearchParams) return Buffer.from(body.toString())
  throw new TypeError('This request body type is not supported when a proxy is enabled')
}

function headerRecord(init) {
  const headers = {}
  for (const [key, value] of new Headers(init.headers).entries()) headers[key] = value
  return headers
}

function decodeResponse(res, signal) {
  if (signal?.aborted) {
    res.destroy()
    throw signal.reason ?? new Error('The operation was aborted')
  }
  if (signal) {
    // 响应体读取阶段同样响应 AbortSignal（调用方的 AbortSignal.timeout 覆盖整段读取）。
    const onAbort = () => {
      res.destroy(
        signal.reason instanceof Error ? signal.reason : new Error('The operation was aborted')
      )
    }
    signal.addEventListener('abort', onAbort, { once: true })
    res.once('close', () => signal.removeEventListener('abort', onAbort))
  }
  const status = res.statusCode ?? 502
  const headers = new Headers()
  for (const [key, value] of Object.entries(res.headers)) {
    if (value === undefined) continue
    if (Array.isArray(value)) for (const item of value) headers.append(key, item)
    else headers.set(key, String(value))
  }
  if (status === 204 || status === 205 || status === 304) {
    res.resume()
    return new Response(null, { status, headers })
  }
  let stream = res
  const encoding = String(res.headers['content-encoding'] ?? '')
    .trim()
    .toLowerCase()
  const decoder =
    encoding === 'gzip' || encoding === 'x-gzip'
      ? createGunzip()
      : encoding === 'br'
        ? createBrotliDecompress()
        : encoding === 'deflate'
          ? createInflate()
          : null
  if (decoder) {
    headers.delete('content-encoding')
    headers.delete('content-length')
    stream = res.pipe(decoder)
  }
  return new Response(Readable.toWeb(stream), { status, headers })
}

function sendThroughProxy(url, init, proxyUrl, redirects) {
  return new Promise((resolve, reject) => {
    const proxy = new URL(proxyUrl)
    if (proxy.protocol !== 'http:' && proxy.protocol !== 'https:') {
      reject(new TypeError(`Unsupported proxy protocol: ${proxy.protocol}`))
      return
    }
    const method = (init.method ?? 'GET').toUpperCase()
    const headers = headerRecord(init)
    const body = bodyToBuffer(init.body)
    if (body) headers['content-length'] = String(body.byteLength)
    const signal = init.signal
    const targetPort = url.port || (url.protocol === 'https:' ? '443' : '80')
    const proxyPort = proxy.port || (proxy.protocol === 'https:' ? '443' : '80')

    let settled = false
    let upstream = null
    let tunnel = null
    const sockets = new Set()

    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort)
    }
    const fail = (error) => {
      if (settled) return
      settled = true
      cleanup()
      for (const socket of sockets) socket.destroy()
      reject(error)
    }
    const onAbort = () => {
      const reason = signal?.reason ?? new Error('The operation was aborted')
      if (upstream) upstream.destroy()
      fail(reason)
    }
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('The operation was aborted'))
      return
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })

    const onResponse = (res) => {
      if (settled) return
      const status = res.statusCode ?? 502
      const location = res.headers.location
      const mode = init.redirect ?? 'follow'
      if (status >= 300 && status < 400 && location && (mode === 'follow' || mode === 'error')) {
        res.resume()
        if (mode === 'error') {
          fail(new TypeError(`Unexpected redirect (HTTP ${status})`))
          return
        }
        if (redirects >= MAX_REDIRECTS) {
          fail(new TypeError('redirect count exceeded'))
          return
        }
        let next
        try {
          next = new URL(location, url)
        } catch {
          fail(new TypeError(`Invalid redirect location: ${location}`))
          return
        }
        settled = true
        cleanup()
        const nextInit = { ...init, signal, method: status === 303 ? 'GET' : method }
        if (status === 303) nextInit.body = undefined
        sendThroughProxy(next, nextInit, proxyUrl, redirects + 1).then(resolve, reject)
        return
      }
      settled = true
      cleanup()
      resolve(decodeResponse(res, signal))
    }

    if (url.protocol === 'https:') {
      const authority = `${url.hostname}:${targetPort}`
      const connectRequest = (proxy.protocol === 'https:' ? https : http).request({
        host: proxy.hostname,
        port: Number(proxyPort),
        method: 'CONNECT',
        path: authority,
        headers: { host: authority },
        agent: false
      })
      connectRequest.once('connect', (connectResponse, socket) => {
        sockets.add(socket)
        if (connectResponse.statusCode !== 200) {
          socket.destroy()
          fail(new TypeError(`Proxy CONNECT failed (HTTP ${connectResponse.statusCode ?? 0})`))
          return
        }
        tunnel = tls.connect({ socket, servername: url.hostname })
        sockets.add(tunnel)
        tunnel.once('error', fail)
        tunnel.once('secureConnect', () => {
          if (settled) {
            tunnel.destroy()
            return
          }
          // 必须用 Agent.createConnection 返回隧道 socket：`agent: false` 加
          // options.createConnection 在 Node 22 里会被忽略、退回直连（实测慢 10 倍）。
          const agent = new https.Agent({ keepAlive: false })
          agent.createConnection = () => tunnel
          upstream = https.request(
            {
              host: url.hostname,
              port: Number(targetPort),
              path: `${url.pathname}${url.search}`,
              method,
              headers: { ...headers, host: url.host },
              agent
            },
            onResponse
          )
          upstream.once('error', fail)
          upstream.end(body)
        })
      })
      connectRequest.once('error', fail)
      connectRequest.end()
      return
    }

    // http 目标：代理按 absolute-form 直接转发。
    upstream = (proxy.protocol === 'https:' ? https : http).request({
      host: proxy.hostname,
      port: Number(proxyPort),
      method,
      path: url.href,
      headers: { ...headers, host: url.host },
      agent: false
    })
    upstream.once('response', onResponse)
    upstream.once('error', fail)
    upstream.end(body)
  })
}

function toUrl(input) {
  if (typeof input === 'string') return new URL(input)
  if (input instanceof URL) return input
  const href =
    input && typeof input === 'object' && typeof input.url === 'string' ? input.url : String(input)
  return new URL(href)
}

export function proxyFetch(input, init, proxyUrl) {
  const url = toUrl(input)
  return sendThroughProxy(url, init ?? {}, proxyUrl, 0)
}

let installed = false

export function installNodeNetworkProxyFetch() {
  if (installed) return
  installed = true
  setNodeNetworkProxyFetch(proxyFetch)
}
