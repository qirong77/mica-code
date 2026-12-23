import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { createRuntimeEvents, drainRuntimeHttp } from './runtime-events.js'

test('runtime shutdown ends live loopback streams without waiting for peer disconnect', async () => {
  const events = createRuntimeEvents()
  const server = createServer((_req, res) => events.subscribe(res))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = `http://127.0.0.1:${server.address().port}/api/events`
  const controller = new AbortController()
  try {
    const streams = await Promise.all([0, 1].map(() => fetch(url, { signal: controller.signal })))
    assert.equal(events.size, 2)
    events.broadcast('change', { n: 1 })
    const bodies = Promise.all(streams.map((response) => response.text()))
    const result = await drainRuntimeHttp(server, events, 1000)
    assert.equal(result.sseClients, 2)
    assert.equal(result.forced, false)
    assert.equal(events.size, 0)
    const text = ': connected\n\ndata: {"channel":"change","payload":{"n":1}}\n\n'
    assert.deepEqual(await bodies, [text, text])
    assert.equal(events.close(), 0)
    assert.equal(server.listening, false)
  } finally {
    controller.abort()
    server.close()
    server.closeAllConnections()
  }
})

test('late subscriptions cannot reopen the stream, and a stalled HTTP drain is bounded', async () => {
  const events = createRuntimeEvents()
  let forced = 0
  const draining = drainRuntimeHttp({ close() {}, closeAllConnections: () => forced++ }, events, 5)
  let ended = false
  events.subscribe({
    writeHead: (status) => assert.equal(status, 503),
    end: () => {
      ended = true
    }
  })
  assert.ok(ended)
  assert.equal(events.size, 0)
  assert.equal((await draining).forced, true)
  assert.equal(forced, 1)
})
