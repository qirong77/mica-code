import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { brotliDecompressSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import {
  cloudSessionsEnabled,
  createChatSessionRead,
  mergeServiceMeta,
  sessionExistsAsync
} from './chat-session-read.js'
import {
  obfuscateMicaWire,
  MICA_WIRE_ENCODING_BR,
  MICA_WIRE_ENCODING_HEADER,
  MICA_WIRE_HEADER,
  MICA_WIRE_VERSION
} from '@packages/mica-common/wireObfuscation.js'

function decodeRequestBody(init) {
  const headers = new Headers(init.headers)
  const bytes = init.body instanceof Uint8Array ? init.body : new TextEncoder().encode(String(init.body))
  const xored = obfuscateMicaWire(bytes)
  return headers.get(MICA_WIRE_ENCODING_HEADER) === MICA_WIRE_ENCODING_BR ? brotliDecompressSync(xored) : xored
}

function wireJson(value, init = {}) {
  const headers = new Headers(init.headers)
  headers.set(MICA_WIRE_HEADER, MICA_WIRE_VERSION)
  return new Response(obfuscateMicaWire(new TextEncoder().encode(JSON.stringify(value))), { ...init, headers })
}

const previous = process.env.MICA_SESSION_SERVICE_URL
const previousHome = process.env.MICA_HOME
afterEach(() => {
  if (previous === undefined) delete process.env.MICA_SESSION_SERVICE_URL
  else process.env.MICA_SESSION_SERVICE_URL = previous
  if (previousHome === undefined) delete process.env.MICA_HOME
  else process.env.MICA_HOME = previousHome
})

describe('cloud chat session reader', () => {
  it('fails closed for cloud share links when the metadata lookup misses', async () => {
    process.env.MICA_SESSION_SERVICE_URL = 'https://cloud.example.test'
    const client = {
      meta: async (id) => {
        if (id === 'missing') throw new Error('not found')
        return { id }
      }
    }
    await expect(sessionExistsAsync('cloud-1', client)).resolves.toBe(true)
    await expect(sessionExistsAsync('missing', client)).resolves.toBe(false)
    await expect(sessionExistsAsync('../other', client)).resolves.toBe(false)
  })

  it('returns a warm preview while a single fresh read supplies the authoritative history', async () => {
    let reads = 0
    const refresh = Promise.withResolvers()
    const snapshot = (text) => ({
      id: 'a',
      snapshot: { conversationMessages: [{ role: 'assistant', content: text }] }
    })
    const read = createChatSessionRead({
      cloudClient: { detail: async () => (++reads === 1 ? snapshot('previous') : refresh.promise) },
      cacheTtlMs: 10,
      decode: async (row) => row
    })
    await read('a')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(await read.preview('missing', { cachedOnly: true })).toEqual([])
    expect(await read.preview('a', { cachedOnly: true })).toEqual([
      { role: 'assistant', text: 'previous' }
    ])
    expect(reads).toBe(1)
    const preview = await read.preview('a')
    expect(preview).toEqual([{ role: 'assistant', text: 'previous' }])
    expect(reads).toBe(2)
    const history = read('a')
    refresh.resolve(snapshot('new'))
    expect((await history).history[0].text).toBe('new')
    expect((await read.preview('a', { cachedOnly: true }))[0].text).toBe('new')
    expect(reads).toBe(2)
  })

  it('does not restore a preview from a read overtaken by deletion or replacement', async () => {
    const old = Promise.withResolvers()
    let reads = 0
    const read = createChatSessionRead({
      cloudClient: {
        detail: async () => {
          if (++reads === 1) return old.promise
          throw new Error('deleted')
        }
      },
      decode: async (row) => row
    })
    const pending = read('a')
    read.invalidate('a')
    old.resolve({
      id: 'a',
      snapshot: { conversationMessages: [{ role: 'user', content: 'removed' }] }
    })
    await pending
    await expect(read.preview('a')).rejects.toThrow('deleted')
  })

  it('uses the injected cloud decoder and survives a process restart without local files', async () => {
    process.env.MICA_SESSION_SERVICE_URL = 'https://cloud.example.test'
    const calls = []
    const decodeOptions = []
    const client = {
      detail: async (id) => { calls.push(id); return { id, messages: [] } },
      objectGet: async () => new Uint8Array()
    }
    const read = createChatSessionRead({
      cloudClient: client,
      localRead: () => { throw new Error('must not read ~/.mica/sessions') },
      decode: async (detail, _getObject, options) => (decodeOptions.push(options), {
        version: 1, id: detail.id, title: 'Cloud', cwd: '/remote', createdAt: new Date(1).toISOString(),
        updatedAt: new Date(2).toISOString(), turnState: 'completed',
        snapshot: {
          messages: [], conversationMessages: [{ role: 'user', content: 'hello' }],
          providerId: 'p', protocol: 'openai_responses', model: 'm', effort: 'medium', role: 'default'
        }
      })
    })
    await expect(read('cloud-1')).resolves.toMatchObject({ history: [{ text: 'hello' }], meta: { cwd: '/remote' } })
    await expect(read('cloud-1')).resolves.toMatchObject({ history: [{ text: 'hello' }] })
    // The restore and meta projections consume one short-lived read instead of
    // downloading and decoding the same cloud snapshot twice.
    expect(calls).toEqual(['cloud-1'])
    expect(decodeOptions).toEqual([{ historyOnly: true }])
  })

  it('uses the lightweight history and meta endpoints for first paint', async () => {
    process.env.MICA_SESSION_SERVICE_URL = 'https://cloud.example.test'
    const calls = []
    const client = {
      history: async (id) => { calls.push(`history:${id}`); return { id, messages: [] } },
      meta: async (id) => {
        calls.push(`meta:${id}`)
        return {
          id, providerId: 'p', model: 'm', effort: 'high', role: 'default', cwd: '/remote',
          revision: 7, turnState: 'completed', updatedAt: 2, contextWindowSize: 1000,
          contextUsage: { totalTokens: 42, estimated: false },
          lastUsage: { inputTokens: 10, cachedInputTokens: 4, outputTokens: 2, totalTokens: 16 },
          todoInput: [{ text: 'next step', status: 'pending' }], messageCount: 9
        }
      },
      detail: async () => { throw new Error('full detail must not be read') },
      objectGet: async () => new Uint8Array()
    }
    const read = createChatSessionRead({
      cloudClient: client,
      localRead: () => { throw new Error('must not read local sessions') },
      decode: async (detail) => ({
        version: 1, id: detail.id, title: 'Cloud', cwd: '/remote', createdAt: new Date(1).toISOString(),
        updatedAt: new Date(2).toISOString(), turnState: 'completed',
        snapshot: {
          messages: [], conversationMessages: [{ role: 'user', content: 'hello' }],
          providerId: 'p', protocol: 'openai_responses', model: 'm', effort: 'high', role: 'default'
        }
      })
    })

    await expect(read('cloud-fast')).resolves.toMatchObject({
      history: [{ text: 'hello' }],
      meta: {
        cwd: '/remote', revision: 7, contextWindowSize: 1000,
        contextUsage: { totalTokens: 42, estimated: false },
        todoInput: [{ text: 'next step', status: 'pending' }],
        messageCount: 9
      }
    })
    expect(calls).toEqual(['history:cloud-fast', 'meta:cloud-fast'])
  })

  it('uses the embedded context only for the same archive revision', async () => {
    let reads = 0
    let revision = 4
    const read = createChatSessionRead({
      cacheTtlMs: 0,
      cloudClient: {
        historyWithMeta: true,
        history: async (id) => ({ id, revision, snapshot: { conversationMessages: [] },
          serviceMeta: { id, revision: 4, contextUsage: { totalTokens: 77 } } }),
        meta: async () => { reads++; return { revision, contextUsage: { totalTokens: 88 } } }
      },
      decode: async (row) => row
    })
    expect((await read('s')).meta.contextUsage.totalTokens).toBe(77)
    expect(reads).toBe(0)
    revision++
    expect((await read('s')).meta.contextUsage.totalTokens).toBe(88)
    expect(reads).toBe(1)
  })

  it('uses the archive revision during follow and bypasses an older warm snapshot', async () => {
    let revision = 1
    const read = createChatSessionRead({
      cloudClient: {
        history: async (id) => ({ id, revision, snapshot: { conversationMessages: [] } }),
        meta: async () => ({ revision: revision + 1, turnState: 'running' })
      },
      decode: async (row) => row
    })
    expect((await read('child')).meta.revision).toBe(1)
    revision++
    expect((await read('child', 2)).meta.revision).toBe(2)
  })

  it('keeps a full decoded context instead of the service approximation', () => {
    const projected = {
      contextUsage: { totalTokens: 400, estimated: true },
      contextWindowSize: 1000,
      lastUsage: { usageId: 'main', totalTokens: 500 },
      cachedRate: 0.5
    }
    const serviceMeta = {
      contextUsage: { totalTokens: 1300, estimated: true },
      contextWindowSize: 2000,
      lastUsage: {
        usageId: 'helper',
        inputTokens: 1200,
        cachedInputTokens: 0,
        outputTokens: 100,
        totalTokens: 1300
      }
    }
    // 完整解码的快照（带 provider 消息，能算压缩后的尾部）优先。
    expect(
      mergeServiceMeta(projected, serviceMeta, { preferProjectedContext: true })
    ).toMatchObject({
      contextUsage: { totalTokens: 400, estimated: true },
      contextWindowSize: 1000,
      lastUsage: { usageId: 'main', totalTokens: 500 },
      cachedRate: 0.5
    })
    // 轻量 history 没有消息可算，仍用服务端 meta。
    expect(mergeServiceMeta(projected, serviceMeta)).toMatchObject({
      contextUsage: { totalTokens: 1300, estimated: true },
      lastUsage: { usageId: 'helper', totalTokens: 1300 }
    })
  })

  it('drops the short-lived snapshot after the host replaces session history', async () => {
    process.env.MICA_SESSION_SERVICE_URL = 'https://cloud.example.test'
    let historyReads = 0
    let content = 'before'
    const client = {
      history: async (id) => {
        historyReads += 1
        return { id, messages: [] }
      },
      meta: async (id) => ({ id, providerId: 'p', model: 'm', effort: 'high', role: 'default', cwd: '/' }),
      objectGet: async () => new Uint8Array()
    }
    const read = createChatSessionRead({
      cloudClient: client,
      decode: async (detail) => ({
        version: 1, id: detail.id, title: 'Cloud', cwd: '/', createdAt: new Date(1).toISOString(),
        updatedAt: new Date(2).toISOString(), turnState: 'completed',
        snapshot: {
          messages: [], conversationMessages: [{ role: 'assistant', content }],
          providerId: 'p', protocol: 'openai_responses', model: 'm', effort: 'high', role: 'default'
        }
      })
    })

    await expect(read('cloud-1')).resolves.toMatchObject({ history: [{ text: 'before' }] })
    await expect(read('cloud-1')).resolves.toMatchObject({ history: [{ text: 'before' }] })
    expect(historyReads).toBe(1)
    content = 'after'
    read.invalidate('cloud-1')
    await expect(read('cloud-1')).resolves.toMatchObject({ history: [{ text: 'after' }] })
    expect(historyReads).toBe(2)
  })

  it('selects cloud sessions from mica-server settings when no environment URL is present', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mica-desktop-cloud-selection-'))
    const originalFetch = globalThis.fetch
    try {
      process.env.MICA_HOME = home
      delete process.env.MICA_SESSION_SERVICE_URL
      mkdirSync(join(home, 'plugin-settings'), { recursive: true })
      writeFileSync(join(home, 'plugin-settings', 'mica-server.json'), JSON.stringify({
        serverUrl: 'https://configured.example.test',
        machineName: 'desktop-test'
      }))

      const calls = []
      globalThis.fetch = async (url, init) => {
        expect(url.origin).toBe('https://configured.example.test')
        calls.push(url.pathname)
        if (url.pathname === '/v1/machines/register') {
          return wireJson({ ok: true, data: JSON.parse(new TextDecoder().decode(decodeRequestBody(init))) })
        }
        if (url.pathname === '/v1/sessions/configured-1/history') {
          return wireJson({ ok: true, data: { id: 'configured-1', messages: [] } })
        }
        if (url.pathname === '/v1/sessions/configured-1/meta') {
          return wireJson({ ok: true, data: { id: 'configured-1', model: 'm', cwd: '/remote' } })
        }
        return wireJson({ ok: false, error: { code: 'not_found', message: 'unexpected path' } }, { status: 404 })
      }
      expect(cloudSessionsEnabled()).toBe(true)
      const read = createChatSessionRead({
        localRead: () => { throw new Error('configured cloud mode must not read local storage') },
        decode: async (detail) => ({
          version: 1, id: detail.id, title: 'Configured cloud', cwd: '/remote',
          createdAt: new Date(1).toISOString(), updatedAt: new Date(2).toISOString(),
          turnState: 'completed',
          snapshot: {
            messages: [], conversationMessages: [{ role: 'user', content: 'from plugin settings' }],
            providerId: 'p', protocol: 'openai_responses', model: 'm', effort: 'medium', role: 'default'
          }
        })
      })
      await expect(read('configured-1')).resolves.toMatchObject({
        history: [{ text: 'from plugin settings' }]
      })
      expect(calls).toEqual([
        '/v1/machines/register',
        '/v1/sessions/configured-1/history',
        '/v1/sessions/configured-1/meta'
      ])
    } finally {
      globalThis.fetch = originalFetch
      rmSync(home, { recursive: true, force: true })
    }
  })
})
