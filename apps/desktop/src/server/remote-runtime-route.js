import { forwardedHeaders } from '../host/machine-relay-client.js'

const MAX_RELAY_BODY = 64 * 1024 * 1024
const REMOTE_PREFIX = '/remote-runtime/'

export function matchRemoteRuntimePath(pathname) {
  if (!pathname?.startsWith(REMOTE_PREFIX)) return null
  const rest = pathname.slice(REMOTE_PREFIX.length)
  const slash = rest.indexOf('/')
  if (slash <= 0) return null
  let machineId
  try {
    machineId = decodeURIComponent(rest.slice(0, slash))
  } catch {
    return null
  }
  return {
    machineId,
    target: rest.slice(slash) || '/'
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_RELAY_BODY) {
        req.destroy()
        reject(new Error('远程请求体超过 64 MiB'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function sendRelayError(res, error) {
  if (res.headersSent || res.writableEnded) return
  const status = Number(error?.status) || 502
  const body = JSON.stringify({
    ok: false,
    error: error?.message || String(error),
    code: error?.code || 'machine_relay_failed'
  })
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body)
  })
  res.end(body)
}

export function createRemoteRuntimeRoute({ relay }) {
  return async function remoteRuntimeRoute(req, res, pathname, url) {
    const matched = matchRemoteRuntimePath(pathname)
    if (!matched) return false
    if (!relay.enabled) {
      sendRelayError(res, new Error('Session Service 未配置，无法连接其它运行电脑'))
      return true
    }
    if (!/^\/(?:api|plugins)\//.test(matched.target)) {
      sendRelayError(res, Object.assign(new Error('远程运行时只开放 API'), { status: 404 }))
      return true
    }

    const target = `${matched.target}${url.search || ''}`
    const aborter = new AbortController()
    const abort = () => aborter.abort(new DOMException('Remote runtime caller disconnected', 'AbortError'))
    req.once('aborted', abort)
    res.once('close', abort)
    if (req.aborted || res.destroyed) abort()

    let requestId
    try {
      const body = await readBody(req)
      requestId = await relay.submit(matched.machineId, {
        method: req.method || 'GET',
        target,
        headers: forwardedHeaders(req.headers),
        body: body.toString('base64'),
        stream: req.method === 'GET' && matched.target === '/api/events',
        timeoutMs: 180_000
      })
      if (!requestId) throw new Error('运算电脑没有领取请求')

      if (matched.target === '/api/events' && req.method === 'GET') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no'
        })
        let after = 0
        let receivedAny = false
        const firstDeadline = Date.now() + 45_000
        while (!aborter.signal.aborted) {
          const value = await relay.events(matched.machineId, requestId, after, {
            signal: aborter.signal
          })
          for (const event of value?.events || []) {
            after = Math.max(after, event.sequence)
            receivedAny = true
            res.write(Buffer.from(event.data, 'base64'))
          }
          if (value?.error) throw new Error(value.error)
          if (value?.done) break
          if (!receivedAny && Date.now() >= firstDeadline) {
            throw new Error('运算电脑没有建立事件流')
          }
        }
        await relay.cancel(matched.machineId, requestId)
        res.end()
        return true
      }

      const value = await relay.response(matched.machineId, requestId, { signal: aborter.signal })
      if (!value) throw new Error('运算电脑响应超时，请确认那台电脑仍在运行')
      const bodyBuffer = Buffer.from(value?.body || '', 'base64')
      if (value?.error && bodyBuffer.length === 0) {
        sendRelayError(
          res,
          Object.assign(new Error(value.error), {
            status: Number(value.status) || 502,
            code: value.code
          })
        )
        return true
      }
      const headers = Object.fromEntries(
        Object.entries(value?.headers || {}).filter(
          ([key, value]) => typeof key === 'string' && typeof value === 'string'
        )
      )
      res.writeHead(Number(value?.status) || 502, {
        ...headers,
        'cache-control': headers['cache-control'] || 'no-store',
        'content-length': bodyBuffer.length
      })
      res.end(bodyBuffer)
      return true
    } catch (error) {
      if (requestId) await relay.cancel(matched.machineId, requestId)
      if (!aborter.signal.aborted || !res.headersSent) sendRelayError(res, error)
      else if (!res.writableEnded) res.end()
      return true
    } finally {
      req.off('aborted', abort)
      res.off('close', abort)
    }
  }
}
