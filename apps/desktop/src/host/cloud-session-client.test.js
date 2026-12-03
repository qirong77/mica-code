import { afterEach, describe, expect, it, vi } from 'vitest'
import { createCloudSessionClient } from './cloud-session-client.js'

const originalFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = originalFetch })

describe('cloud session client', () => {
  it('adds bearer auth and paginates session requests', async () => {
    const calls = []
    globalThis.fetch = vi.fn(async (url, init) => {
      calls.push({ url: String(url), init })
      return new Response(JSON.stringify({ ok: true, data: { sessions: [], nextCursor: '4' } }), {
        status: 200, headers: { 'content-type': 'application/json' }
      })
    })
    const client = createCloudSessionClient({ url: 'https://cloud.example.test/api', token: 'secret', timeoutMs: 50 })
    await expect(client.list({ cursor: '2', limit: 2 })).resolves.toEqual({ sessions: [], nextCursor: '4' })
    expect(calls[0].url).toBe('https://cloud.example.test/api/v1/sessions?cursor=2&limit=2')
    expect(calls[0].init.headers.authorization).toBe('Bearer secret')
  })

  it('supports metadata, fork, delete, changes and object bytes', async () => {
    const paths = []
    globalThis.fetch = vi.fn(async (url, init) => {
      const parsed = new URL(String(url))
      paths.push([parsed.pathname, init.method || 'GET'])
      if (parsed.pathname.includes('/objects/')) {
        return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'application/octet-stream' } })
      }
      return new Response(JSON.stringify({ ok: true, data: { revision: 2, id: 'new' } }), {
        status: 200, headers: { 'content-type': 'application/json' }
      })
    })
    const client = createCloudSessionClient({ url: 'http://127.0.0.1:8787', token: 'x' })
    await client.detail('a:b')
    await client.update('a', { title: 'Renamed' })
    await client.fork('a')
    await client.delete('a')
    await client.changes({ cursor: 3, limit: 10 })
    await expect(client.objectGet('a'.repeat(64))).resolves.toEqual(new Uint8Array([1, 2, 3]))
    expect(paths).toEqual(expect.arrayContaining([
      ['/v1/sessions/a%3Ab', 'GET'], ['/v1/sessions/a', 'PATCH'],
      ['/v1/sessions/a/fork', 'POST'], ['/v1/sessions/a', 'DELETE'], ['/v1/changes', 'GET']
    ]))
  })
})
