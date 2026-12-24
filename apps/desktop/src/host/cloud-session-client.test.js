import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { brotliDecompressSync } from 'node:zlib'
import { join } from 'node:path'
import { createCloudSessionClient } from './cloud-session-client.js'
import {
  obfuscateMicaWire,
  MICA_WIRE_ENCODING_BR,
  MICA_WIRE_ENCODING_HEADER,
  MICA_WIRE_HEADER,
  MICA_WIRE_VERSION
} from '@packages/mica-common/wireObfuscation.js'

function wireJson(value, init = {}) {
  const headers = new Headers(init.headers)
  headers.set(MICA_WIRE_HEADER, MICA_WIRE_VERSION)
  headers.set('content-type', 'application/x-mica-json')
  return new Response(obfuscateMicaWire(new TextEncoder().encode(JSON.stringify(value))), {
    ...init,
    headers
  })
}

function decodeRequestBody(init) {
  const headers = new Headers(init.headers)
  const bytes = init.body instanceof Uint8Array ? init.body : new TextEncoder().encode(String(init.body))
  const xored = obfuscateMicaWire(bytes)
  return headers.get(MICA_WIRE_ENCODING_HEADER) === MICA_WIRE_ENCODING_BR ? brotliDecompressSync(xored) : xored
}

function wireBody(init) {
  return JSON.parse(new TextDecoder().decode(decodeRequestBody(init)))
}

const originalFetch = globalThis.fetch
const originalMicaHome = process.env.MICA_HOME
const originalServiceUrl = process.env.MICA_SESSION_SERVICE_URL
const homes = []
afterEach(() => {
  globalThis.fetch = originalFetch
  if (originalMicaHome === undefined) delete process.env.MICA_HOME
  else process.env.MICA_HOME = originalMicaHome
  if (originalServiceUrl === undefined) delete process.env.MICA_SESSION_SERVICE_URL
  else process.env.MICA_SESSION_SERVICE_URL = originalServiceUrl
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

describe('cloud session client', () => {
  it('retries transient reads but never replays a mutation', async () => {
    let reads = 0
    let mutations = 0
    globalThis.fetch = vi.fn(async (url) => {
      const path = new URL(String(url)).pathname
      if (path === '/v1/sessions/s') {
        reads++
        if (reads === 1) throw new Error('socket reset')
        return wireJson({ ok: true, data: { id: 's' } })
      }
      return new Response(null, { status: 503 })
    })
    const client = createCloudSessionClient({ url: 'http://127.0.0.1:8787', token: 'x', timeoutMs: 1000 })
    await expect(client.detail('s')).resolves.toEqual({ id: 's' })
    expect(reads).toBe(2)

    // The lease may be retried (idempotent), but the PATCH itself is never replayed.
    globalThis.fetch = vi.fn(async (url, init) => {
      const path = new URL(String(url)).pathname
      if (path === '/v1/sessions/s/lease') return wireJson({ ok: true, data: { id: 'lease-1', revision: 1 } })
      if (init?.method === 'PATCH') {
        mutations++
        return new Response(null, { status: 503 })
      }
      return wireJson({ ok: true, data: { released: true } })
    })
    // The client captures fetchImpl at construction: rebuild it after swapping the
    // transport, otherwise this assertion silently exercises the read-only mock.
    const writer = createCloudSessionClient({ url: 'http://127.0.0.1:8787', token: 'x', timeoutMs: 1000 })
    await expect(writer.update('s', { title: 'x' })).rejects.toMatchObject({ status: 503 })
    expect(mutations).toBe(1)
  })

  it('retries a timed-out read instead of surfacing the first timeout', async () => {
    let attempts = 0
    globalThis.fetch = vi.fn((_url, init) => {
      attempts += 1
      if (attempts === 1) {
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener(
            'abort',
            () => reject(new DOMException('timed out', 'AbortError')),
            { once: true }
          )
        })
      }
      return Promise.resolve(wireJson({ ok: true, data: { id: 's' } }))
    })
    const client = createCloudSessionClient({ url: 'http://127.0.0.1:8787', token: 'x', timeoutMs: 10 })
    await expect(client.detail('s')).resolves.toEqual({ id: 's' })
    expect(attempts).toBe(2)
  })

  it('does not cut off a slow response body while chunks keep arriving', async () => {
    const payload = obfuscateMicaWire(new TextEncoder().encode(JSON.stringify({ ok: true, data: { id: 'slow' } })))
    globalThis.fetch = vi.fn(async () => new Response(new ReadableStream({
      async start(controller) {
        for (let offset = 0; offset < payload.length; offset += 6) {
          if (offset > 0) await new Promise((resolve) => setTimeout(resolve, 5))
          controller.enqueue(payload.slice(offset, offset + 6))
        }
        controller.close()
      }
    }), { headers: { [MICA_WIRE_HEADER]: MICA_WIRE_VERSION } }))
    const client = createCloudSessionClient({ url: 'http://127.0.0.1:8787', token: 'x', timeoutMs: 20 })
    await expect(client.detail('s')).resolves.toEqual({ id: 'slow' })
  })

  it('reports a stalled response body with its trace', async () => {
    globalThis.fetch = vi.fn(async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]))
      }
    }), { headers: { [MICA_WIRE_HEADER]: MICA_WIRE_VERSION } }))
    const client = createCloudSessionClient({ url: 'http://127.0.0.1:8787', token: 'x', timeoutMs: 20 })
    await expect(client.detail('s', { retryDelaysMs: [] })).rejects.toMatchObject({
      code: 'timeout',
      trace: expect.any(String)
    })
  })

  it('retries an idempotent lease but still never replays the mutation body', async () => {
    let leases = 0
    let patches = 0
    globalThis.fetch = vi.fn(async (url, init) => {
      const path = new URL(String(url)).pathname
      const method = init?.method || 'GET'
      if (path === '/v1/sessions/s/lease' && method === 'POST') {
        const body = wireBody(init)
        if (body.action === 'release') return wireJson({ ok: true, data: { released: true } })
        leases++
        if (leases === 1) throw new Error('The socket connection was closed unexpectedly')
        return wireJson({ ok: true, data: { id: 'lease-1', revision: 4 } })
      }
      if (path === '/v1/sessions/s' && method === 'PATCH') {
        patches++
        return wireJson({ ok: true, data: { revision: 5 } })
      }
      return wireJson({ ok: true, data: {} })
    })
    const client = createCloudSessionClient({ url: 'http://127.0.0.1:8787', token: 'x', timeoutMs: 1000 })
    await expect(client.update('s', { title: 'x' })).resolves.toMatchObject({ revision: 5 })
    expect(leases).toBe(2)
    expect(patches).toBe(1)
  })

  it('returns a metadata update without waiting for the lease release round-trip', async () => {
    let releaseGate
    let releaseStarted
    const releaseReady = new Promise((resolve) => {
      releaseStarted = resolve
    })
    globalThis.fetch = vi.fn(async (url, init) => {
      const path = new URL(String(url)).pathname
      const method = init?.method || 'GET'
      if (path === '/v1/sessions/s/lease' && method === 'POST') {
        const body = wireBody(init)
        if (body.action === 'release') {
          releaseStarted()
          await new Promise((resolve) => {
            releaseGate = resolve
          })
          return wireJson({ ok: true, data: { released: true } })
        }
        return wireJson({ ok: true, data: { id: 'lease-1', revision: 4 } })
      }
      if (path === '/v1/sessions/s' && method === 'PATCH') {
        return wireJson({ ok: true, data: { revision: 5 } })
      }
      return wireJson({ ok: true, data: {} })
    })
    const client = createCloudSessionClient({ url: 'http://127.0.0.1:8787', token: 'x', timeoutMs: 1000 })
    await expect(client.update('s', { title: 'x' })).resolves.toMatchObject({ revision: 5 })
    // The release was kicked off in the background and the mutation promise
    // already settled while its response is still pending.
    await releaseReady
    expect(typeof releaseGate).toBe('function')
    releaseGate()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })

  it('adds bearer auth and paginates session requests', async () => {
    const calls = []
    globalThis.fetch = vi.fn(async (url, init) => {
      calls.push({ url: String(url), init })
      return wireJson({ ok: true, data: { sessions: [], nextCursor: '4' } })
    })
    const client = createCloudSessionClient({ url: 'https://cloud.example.test/api', token: 'secret', timeoutMs: 50 })
    await expect(client.list({ cursor: '2', limit: 2 })).resolves.toEqual({ sessions: [], nextCursor: '4' })
    expect(calls[0].url).toBe('https://cloud.example.test/api/v1/sessions?cursor=2&limit=2')
    expect(new Headers(calls[0].init.headers).get('authorization')).toBe('Bearer secret')
  })

  it('merges session deltas and current leases, coalesces reads and recovers from an invalid base', async () => {
    const calls = []
    const pages = [
      { sessions: [{ id: 'a', updatedAt: 2, running: true }, { id: 'b', updatedAt: 1 }], version: 'one' },
      { sessions: [{ id: 'b', updatedAt: 4 }, { id: 'c', updatedAt: 4 }], removed: [], runningIds: ['b'], delta: true, baseVersion: 'one', version: 'two' },
      { sessions: [], removed: ['a'], runningIds: [], delta: true, baseVersion: 'two', version: 'three' },
      { sessions: [], removed: [], runningIds: [], delta: true, baseVersion: 'wrong', version: 'four' },
      { sessions: [{ id: 'new', updatedAt: 7 }], version: 'reset' }
    ]
    const fetchImpl = vi.fn(async (url) => {
      expect(url.searchParams.get('sync')).toBe('1')
      calls.push(url.searchParams.get('since'))
      return wireJson({ ok: true, data: pages.shift() })
    })
    const client = createCloudSessionClient({ url: 'http://127.0.0.1:8787', fetchImpl })
    const read = () => client.list({ limit: 5000 })
    const [first, second] = await Promise.all([read(), read()])
    expect(second).toBe(first)
    expect((await read()).sessions).toEqual([
      { id: 'c', updatedAt: 4 }, { id: 'b', updatedAt: 4, running: true }, { id: 'a', updatedAt: 2 }
    ])
    expect((await read()).sessions).toEqual([{ id: 'c', updatedAt: 4 }, { id: 'b', updatedAt: 4 }])
    await expect(read()).rejects.toThrow(/delta/)
    expect((await read()).sessions[0].id).toBe('new')
    expect(calls).toEqual([null, 'one', 'two', 'three', null])
  })

  it('shares concurrent metadata requests without caching across refreshes', async () => {
    let calls = 0
    const fetchImpl = async () => wireJson({ ok: true, data: { id: 's', revision: ++calls } })
    const client = createCloudSessionClient({ url: 'http://127.0.0.1:8787', fetchImpl })
    await Promise.all([client.meta('s'), client.meta('s')])
    expect(calls).toBe(1)
    expect((await client.meta('s')).revision).toBe(2)
  })

  it('coalesces concurrent running lease polls', async () => {
    let release
    const gate = new Promise((resolve) => {
      release = resolve
    })
    const calls = []
    globalThis.fetch = vi.fn(async (url, init) => {
      calls.push({ url: String(url), init })
      expect(new URL(String(url)).pathname).toBe('/v1/sessions/running')
      await gate
      return wireJson({ ok: true, data: { sessionIds: ['s'] } })
    })
    const client = createCloudSessionClient({ url: 'http://127.0.0.1:8787', token: 'x' })
    const first = client.running()
    const second = client.running()
    release()
    await expect(Promise.all([first, second])).resolves.toEqual([
      { sessionIds: ['s'] },
      { sessionIds: ['s'] }
    ])
    expect(calls).toHaveLength(1)
  })

  it('answers a lease poll from the directory page fetched moments ago', async () => {
    const paths = []
    globalThis.fetch = vi.fn(async (url) => {
      const parsed = new URL(String(url))
      paths.push(parsed.pathname)
      if (parsed.pathname === '/v1/sessions/running')
        return wireJson({ ok: true, data: { sessionIds: ['from-running'] } })
      expect(parsed.pathname).toBe('/v1/sessions')
      const since = parsed.searchParams.get('since')
      return wireJson({
        ok: true,
        data: since
          ? { version: 'v2', delta: true, baseVersion: since, sessions: [], removed: [], runningIds: ['a'] }
          : { version: 'v1', sessions: [{ id: 'a', updatedAt: 1, running: true }] }
      })
    })
    const client = createCloudSessionClient({ url: 'http://127.0.0.1:8787' })
    await client.list({ limit: 5000 })
    // 目录页缓存的租约快照与 /running 同形：「在等你选」的子集也一起给出。
    await expect(client.running()).resolves.toEqual({ sessionIds: ['a'], awaitingSessionIds: [] })
    await client.list({ limit: 5000 })
    await expect(client.running()).resolves.toEqual({ sessionIds: ['a'], awaitingSessionIds: [] })
    // 目录页已经给出同一版本的租约，2 秒轮询之间不再多打一次 /running。
    expect(paths.filter((path) => path === '/v1/sessions/running')).toHaveLength(0)
  })

  it('asks the running endpoint again once the directory snapshot is stale', async () => {
    const paths = []
    globalThis.fetch = vi.fn(async (url) => {
      const parsed = new URL(String(url))
      paths.push(parsed.pathname)
      if (parsed.pathname === '/v1/sessions/running')
        return wireJson({ ok: true, data: { sessionIds: ['fresh'] } })
      expect(parsed.pathname).toBe('/v1/sessions')
      return wireJson({
        ok: true,
        data: { version: 'v1', sessions: [{ id: 'a', updatedAt: 1, running: true }] }
      })
    })
    const client = createCloudSessionClient({
      url: 'http://127.0.0.1:8787',
      directoryLeaseFreshMs: 20
    })
    await client.list({ limit: 5000 })
    await new Promise((resolve) => setTimeout(resolve, 40))
    await expect(client.running()).resolves.toEqual({ sessionIds: ['fresh'] })
    expect(paths.filter((path) => path === '/v1/sessions/running')).toHaveLength(1)
  })

  it('never lets a dead proxy hold the running poll past its budget', async () => {
    let calls = 0
    globalThis.fetch = vi.fn((url, init) => {
      calls += 1
      expect(new URL(String(url)).pathname).toBe('/v1/sessions/running')
      return new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
      })
    })
    // 40ms 首次超时 + 200ms 重试 + 40ms 第二次超时；600ms 的下一次重试已超出 300ms 预算。
    const client = createCloudSessionClient({
      url: 'http://127.0.0.1:8787',
      token: 'x',
      runningTimeoutMs: 40,
      runningBudgetMs: 300
    })
    const startedAt = Date.now()
    await expect(client.running()).rejects.toMatchObject({ code: 'timeout' })
    expect(calls).toBe(2)
    expect(Date.now() - startedAt).toBeLessThan(1_000)
  })

  it('supports metadata, search, stats, fork, delete, changes and object bytes', async () => {
    const calls = []
    const paths = []
    globalThis.fetch = vi.fn(async (url, init) => {
      const parsed = new URL(String(url))
      calls.push({ url: String(url), init })
      paths.push([parsed.pathname, init.method || 'GET'])
      if (parsed.pathname.includes('/objects/')) {
        return new Response(obfuscateMicaWire(new Uint8Array([1, 2, 3])), { status: 200, headers: { [MICA_WIRE_HEADER]: MICA_WIRE_VERSION, 'content-type': 'application/octet-stream' } })
      }
      return wireJson({ ok: true, data: { revision: 2, id: 'new' } })
    })
    const client = createCloudSessionClient({ url: 'http://127.0.0.1:8787', token: 'x' })
    await client.detail('a:b')
    await client.meta('a:b')
    await client.history('a:b')
    await client.sessionUsage('a:b')
    await client.search('needle', 12)
    await client.stats({ from: '2026-01-01', to: '2026-01-07' })
    await client.update('a', { title: 'Renamed' })
    await client.fork('a')
    await client.delete('a')
    await client.changes({ cursor: 3, limit: 10 })
    await expect(client.objectGet('a'.repeat(64))).resolves.toEqual(new Uint8Array([1, 2, 3]))
    expect(paths).toEqual(expect.arrayContaining([
      ['/v1/sessions/a%3Ab', 'GET'], ['/v1/sessions/a%3Ab/meta', 'GET'],
      ['/v1/sessions/a%3Ab/history', 'GET'],
      ['/v1/sessions/a%3Ab/usage', 'GET'],
      ['/v1/sessions/search', 'GET'], ['/v1/stats', 'GET'], ['/v1/sessions/a', 'PATCH'],
      ['/v1/sessions/a/fork', 'POST'], ['/v1/sessions/a', 'DELETE'], ['/v1/changes', 'GET']
    ]))
    const statsCall = calls.find(({ url }) => new URL(url).pathname === '/v1/stats')
    expect(new URL(statsCall.url).search).toBe('?from=2026-01-01&to=2026-01-07')
  })

  it('forks without a revision round-trip and carries the sequence fallback', async () => {
    const paths = []
    const bodies = []
    globalThis.fetch = vi.fn(async (url, init) => {
      const parsed = new URL(String(url))
      paths.push([parsed.pathname, init.method || 'GET'])
      if (init.body !== undefined && parsed.pathname.endsWith('/fork')) bodies.push(wireBody(init))
      return wireJson({ ok: true, data: { revision: 9, id: 'new-fork' } })
    })
    const client = createCloudSessionClient({ url: 'http://127.0.0.1:8787', token: 'x' })
    await client.fork('running-session')
    await client.fork('running-session', { fromMessageId: 'm-1', fromSeq: 7 })
    // 只读复制不再先取 meta 对 revision：源会话运行中检查点推进也不会让 Fork 撞版本。
    expect(paths.filter(([path]) => path.includes('/meta'))).toEqual([])
    const [whole, node] = bodies
    expect(whole).not.toHaveProperty('expectedRevision')
    expect(node).toEqual({ fromMessageId: 'm-1', fromSeq: 7 })
  })

  it('names the missing object from a 404 details payload instead of one generic line', async () => {
    globalThis.fetch = vi.fn(async (url, init) => {
      const parsed = new URL(String(url))
      if (parsed.pathname.endsWith('/machines/register')) {
        const request = wireBody(init)
        return wireJson({ ok: true, data: { machineId: request.machineId, machineName: request.machineName } })
      }
      const missing = String(url).includes('/fork')
        ? { entity: 'message', id: 'gone-message' }
        : { entity: 'session', id: 'gone-session' }
      return wireJson(
        { ok: false, error: { code: 'not_found', message: `${missing.entity} ${missing.id} was not found`, details: missing } },
        { status: 404 }
      )
    })
    const client = createCloudSessionClient({ url: 'http://127.0.0.1:8787', token: 'x' })
    await expect(client.fork('s', { fromMessageId: 'gone-message' })).rejects.toThrow(/要分叉的这条消息.*gone-message/)
    await expect(client.meta('gone-session')).rejects.toThrow(/找不到这条会话.*gone-session/)
  })

  it('revalidates cached history and reuses the body after a 304', async () => {
    let calls = 0
    const conditionalHeaders = []
    globalThis.fetch = vi.fn(async (_url, init) => {
      calls += 1
      const headers = new Headers(init.headers)
      conditionalHeaders.push(headers.get('if-none-match'))
      if (calls === 1) {
        return wireJson(
          { ok: true, data: { id: 'cached', messages: [{ role: 'user', parts: [{ partType: 'text', inlinePayload: 'hello' }] }] } },
          { headers: { etag: '"history-cached-3-10"' } }
        )
      }
      return new Response(null, {
        status: 304,
        headers: { etag: '"history-cached-3-10"' }
      })
    })
    const client = createCloudSessionClient({ url: 'http://127.0.0.1:8787', token: 'x', timeoutMs: 1000 })
    const first = await client.history('cached')
    const second = await client.history('cached')
    expect(second).toEqual(first)
    expect(calls).toBe(2)
    expect(conditionalHeaders).toEqual([null, '"history-cached-3-10"'])
  })

  it('uses a public HTTP mica-server URL directly and never sends plugin credentials', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mica-session-client-'))
    homes.push(home)
    mkdirSync(join(home, 'plugin-settings'))
    writeFileSync(join(home, 'plugin-settings', 'mica-server.json'), JSON.stringify({
      serverUrl: 'http://sessions.example/install', machineName: 'My Mac', token: 'must-ignore'
    }))
    process.env.MICA_HOME = home
    delete process.env.MICA_SESSION_SERVICE_URL
    const calls = []
    globalThis.fetch = vi.fn(async (url, init) => {
      calls.push({ url: String(url), init })
      const parsed = new URL(String(url))
      if (parsed.pathname.endsWith('/machines/register')) {
        const request = wireBody(init)
        return wireJson({ ok: true, data: { machineId: request.machineId, machineName: request.machineName } })
      }
      return wireJson({ ok: true, data: { revision: 0, id: 's' } })
    })
    const client = createCloudSessionClient({ timeoutMs: 50, token: 'unpaired-token' })
    await client.detail('s')
    expect(calls.map(({ url }) => url)).toEqual([
      'http://sessions.example/install/v1/machines/register',
      'http://sessions.example/install/v1/sessions/s'
    ])
    for (const { init } of calls) expect(new Headers(init.headers).has('authorization')).toBe(false)
  })
})
