import { describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { createIconFetch } from './icon-fetch.js'

const session = { id: 'fake-session' }

/** 假 net.request：记录 options，按给定响应回放（或永远不回，用来看中止）。 */
function fakeNet({ status = 200, headers = {}, body = [1, 2, 3], stall = false } = {}) {
  const requests = []
  function request(options) {
    const client = new EventEmitter()
    client.options = options
    client.aborted = false
    client.abort = () => {
      client.aborted = true
      client.emit('abort')
    }
    client.end = () => {
      if (stall) return
      queueMicrotask(() => {
        const response = new EventEmitter()
        response.statusCode = status
        response.headers = headers
        client.emit('response', response)
        if (body) response.emit('data', Buffer.from(body))
        response.emit('end')
      })
    }
    requests.push(client)
    return client
  }
  return { request, requests }
}

describe('site icon fetch', () => {
  test('returns the body and content-type even when response headers carry non-Latin-1 text', async () => {
    const net = fakeNet({
      headers: {
        'content-type': 'image/png',
        location: 'https://example.com/汽车/favicon.ico',
        'set-cookie': ['a=1; Path=/', 'title=汽车']
      },
      body: [9, 8, 7]
    })
    const fetchIcon = createIconFetch(session, net.request)
    const response = await fetchIcon('https://a.example/favicon.ico', {
      signal: AbortSignal.timeout(4000)
    })
    expect(response.ok).toBe(true)
    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')).toBe('image/png')
    expect(response.headers.get('location')).toBe(null)
    expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([9, 8, 7])
    expect(net.requests[0].options).toMatchObject({
      url: 'https://a.example/favicon.ico',
      session,
      method: 'GET',
      credentials: 'include',
      redirect: 'follow'
    })
  })

  test('marks non-2xx responses as not ok and takes the first of duplicate content-type headers', async () => {
    const missing = createIconFetch(session, fakeNet({ status: 404 }).request)
    expect((await missing('https://a.example/missing.ico')).ok).toBe(false)

    const duplicate = createIconFetch(
      session,
      fakeNet({ headers: { 'content-type': ['image/svg+xml', 'text/plain'] } }).request
    )
    expect((await duplicate('https://a.example/icon.svg')).headers.get('content-type')).toBe(
      'image/svg+xml'
    )
  })

  test('aborts the underlying request when the signal fires', async () => {
    const net = fakeNet({ stall: true })
    const fetchIcon = createIconFetch(session, net.request)
    const controller = new AbortController()
    const pending = fetchIcon('https://a.example/slow.ico', { signal: controller.signal })
    controller.abort(new Error('timeout'))
    await expect(pending).rejects.toThrow('timeout')
    expect(net.requests[0].aborted).toBe(true)
  })

  test('rejects on request errors and when the signal is already aborted', async () => {
    const failing = fakeNet({ stall: true })
    const fetchIcon = createIconFetch(session, failing.request)
    const pending = fetchIcon('https://a.example/offline.ico')
    failing.requests[0].emit('error', new Error('offline'))
    await expect(pending).rejects.toThrow('offline')

    const never = createIconFetch(session, fakeNet({ stall: true }).request)
    const controller = new AbortController()
    controller.abort(new Error('cancelled'))
    await expect(never('https://a.example/icon.ico', { signal: controller.signal })).rejects.toThrow(
      'cancelled'
    )
  })
})
