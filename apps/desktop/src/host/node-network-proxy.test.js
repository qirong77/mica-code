import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import http from 'node:http'
import net from 'node:net'
import { gzipSync } from 'node:zlib'
import { proxyFetch } from './node-network-proxy.js'

let target
let targetPort
let proxy
let proxyPort
let requests = []

beforeAll(async () => {
  target = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, host: req.headers.host })
    if (req.url === '/gzip') {
      const body = gzipSync(Buffer.from(JSON.stringify({ ok: true, source: 'gzip' })))
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
        'content-length': body.length
      })
      res.end(body)
      return
    }
    if (req.url === '/redirect') {
      res.writeHead(302, { location: '/json' })
      res.end()
      return
    }
    if (req.url === '/echo') {
      let received = ''
      req.on('data', (chunk) => {
        received += chunk
      })
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ method: req.method, body: received }))
      })
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })
  await new Promise((resolve) => target.listen(0, '127.0.0.1', resolve))
  targetPort = target.address().port

  // 极简 HTTP 代理：absolute-form 转发与 CONNECT 隧道。
  proxy = http.createServer((req, res) => {
    const url = new URL(req.url)
    const upstream = http.request(
      {
        host: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method: req.method,
        headers: req.headers
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
        upstreamRes.pipe(res)
      }
    )
    upstream.on('error', () => {
      res.writeHead(502)
      res.end()
    })
    req.pipe(upstream)
  })
  proxy.on('connect', (req, socket, head) => {
    const [host, port] = String(req.url).split(':')
    const tunnel = net.connect(Number(port), host, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) tunnel.write(head)
      tunnel.pipe(socket)
      socket.pipe(tunnel)
    })
    tunnel.on('error', () => socket.destroy())
  })
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  proxyPort = proxy.address().port
})

afterAll(async () => {
  await new Promise((resolve) => proxy.close(resolve))
  await new Promise((resolve) => target.close(resolve))
})

describe('node-network-proxy proxyFetch', () => {
  test('sends plain http targets through the proxy in absolute-form', async () => {
    requests = []
    const response = await proxyFetch(
      `http://127.0.0.1:${targetPort}/json`,
      {},
      `http://127.0.0.1:${proxyPort}`
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true })
    expect(requests[0]).toMatchObject({ method: 'GET', url: '/json' })
  })

  test('decodes gzip responses like fetch does', async () => {
    const response = await proxyFetch(
      `http://127.0.0.1:${targetPort}/gzip`,
      {},
      `http://127.0.0.1:${proxyPort}`
    )
    expect(await response.json()).toEqual({ ok: true, source: 'gzip' })
    expect(response.headers.get('content-encoding')).toBeNull()
  })

  test('posts bodies and follows or rejects redirects per redirect mode', async () => {
    const response = await proxyFetch(
      `http://127.0.0.1:${targetPort}/echo`,
      {
        method: 'POST',
        body: JSON.stringify({ n: 1 }),
        headers: { 'content-type': 'application/json' }
      },
      `http://127.0.0.1:${proxyPort}`
    )
    expect(await response.json()).toEqual({ method: 'POST', body: JSON.stringify({ n: 1 }) })

    const followed = await proxyFetch(
      `http://127.0.0.1:${targetPort}/redirect`,
      {},
      `http://127.0.0.1:${proxyPort}`
    )
    expect(followed.status).toBe(200)
    expect(await followed.json()).toEqual({ ok: true })

    await expect(
      proxyFetch(
        `http://127.0.0.1:${targetPort}/redirect`,
        { redirect: 'error' },
        `http://127.0.0.1:${proxyPort}`
      )
    ).rejects.toThrow(/Unexpected redirect/)
  })
})
