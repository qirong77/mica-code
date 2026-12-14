import { afterEach, describe, expect, test } from 'bun:test'
import { createServer } from 'node:http'
import { MachineRelayHub } from '../../../session-service/src/http/machine-relay.ts'
import { createSessionServer } from '../../../session-service/src/http/server.ts'
import { createMachineRelayClient, startMachineRelayAgent } from './machine-relay-client.js'

const MACHINE = '11111111-1111-4111-8111-111111111111'
const cleanups = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${server.address().port}`
}

async function closeServer(server) {
  server.closeAllConnections?.()
  await new Promise((resolve) => server.close(() => resolve()))
}

describe('machine relay client', () => {
  test('never overlaps heartbeats, retries after failure and stops even on external abort', async () => {
    const saved = globalThis.setTimeout
    const savedClear = globalThis.clearTimeout
    const timers = new Map()
    const aborter = new AbortController()
    const first = Promise.withResolvers()
    let calls = 0
    let aborted = false
    try {
      globalThis.setTimeout = (callback, ms) => { timers.set(callback, ms); return callback }
      globalThis.clearTimeout = (key) => timers.delete(key)
      const tick = async () => {
        const [callback] = timers.keys()
        timers.delete(callback)
        await callback()
      }
      const stop = startMachineRelayAgent({
        enabled: true,
        nextCommand: (_token, _wait, _started, signal) => new Promise((resolve) => {
          signal.addEventListener('abort', () => { aborted = true; resolve(null) }, { once: true })
        }),
        heartbeat: async () => { if (++calls === 1) await first.promise }
      }, 'http://127.0.0.1', { signal: aborter.signal })
      expect([...timers.values()]).toEqual([4000])
      const outstanding = tick()
      expect(timers.size).toBe(0)
      first.reject(new Error('network'))
      await outstanding
      expect([...timers.values()]).toEqual([1000])
      await tick()
      expect(calls).toBe(2)
      expect(timers.size).toBe(1)
      aborter.abort()
      expect(timers.size).toBe(0)
      expect(aborted).toBe(true)
      stop()
    } finally {
      globalThis.setTimeout = saved
      globalThis.clearTimeout = savedClear
    }
  })

  test('keeps the event stream open without blocking API calls and propagates cancellation', async () => {
    const localRequests = []
    let streamStarted
    const streamReady = new Promise((resolve) => {
      streamStarted = resolve
    })
    const runtime = createServer(async (request, response) => {
      localRequests.push({ method: request.method, url: request.url })
      if (request.method === 'GET' && request.url === '/api/events') {
        response.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache'
        })
        response.write('data: first\n\n')
        const heartbeat = setInterval(() => response.write(': ping\n\n'), 100)
        heartbeat.unref?.()
        streamStarted()
        return
      }
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({
          method: request.method,
          url: request.url,
          body: Buffer.concat(chunks).toString()
        })
      )
    })
    cleanups.push(() => closeServer(runtime))
    const localOrigin = await listen(runtime)

    const relay = new MachineRelayHub()
    const sessionService = createSessionServer(
      { repository: {}, objects: {} },
      {
        relay,
        machines: {
          list: () => [{ machineId: MACHINE, machineName: 'Machine B' }],
          register: (machine) => machine
        }
      }
    )
    cleanups.push(async () => {
      relay.close()
      await closeServer(sessionService)
    })
    const serviceOrigin = await listen(sessionService)

    const relayClient = createMachineRelayClient({
      config: { url: `${serviceOrigin}/`, machineName: 'Machine B' },
      machineId: MACHINE
    })
    const stopAgent = startMachineRelayAgent(relayClient, localOrigin)
    cleanups.push(stopAgent)
    await new Promise((resolve) => setTimeout(resolve, 30))

    const streamId = await relayClient.submit(MACHINE, {
      method: 'GET',
      target: '/api/events',
      headers: {},
      body: '',
      stream: true
    })
    await Promise.race([
      streamReady,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('event stream did not start')), 1000)
      )
    ])

    const requestId = await relayClient.submit(MACHINE, {
      method: 'POST',
      target: '/api/invoke?priority=high',
      headers: { 'content-type': 'application/json', priority: 'high' },
      body: Buffer.from('{"channel":"chat:models"}').toString('base64'),
      stream: false
    })
    const response = await Promise.race([
      relayClient.response(MACHINE, requestId),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('API call was blocked by the event stream')), 1000)
      )
    ])
    expect(response.status).toBe(200)
    expect(JSON.parse(Buffer.from(response.body, 'base64').toString())).toEqual({
      method: 'POST',
      url: '/api/invoke?priority=high',
      body: '{"channel":"chat:models"}'
    })

    const events = await relayClient.events(MACHINE, streamId, 0)
    expect(Buffer.from(events.events[0].data, 'base64').toString()).toBe('data: first\n\n')
    await relayClient.cancel(MACHINE, streamId)
    await expect(relayClient.events(MACHINE, streamId, 0)).rejects.toThrow(/not found/i)
    expect(localRequests.filter((item) => item.url === '/api/events')).toHaveLength(1)
  }, 10_000)
})
