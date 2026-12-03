import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { cloudSessionsEnabled, createChatSessionRead } from './chat-session-read.js'

const previous = process.env.MICA_SESSION_SERVICE_URL
const previousHome = process.env.MICA_HOME
afterEach(() => {
  if (previous === undefined) delete process.env.MICA_SESSION_SERVICE_URL
  else process.env.MICA_SESSION_SERVICE_URL = previous
  if (previousHome === undefined) delete process.env.MICA_HOME
  else process.env.MICA_HOME = previousHome
})

describe('cloud chat session reader', () => {
  it('uses the injected cloud decoder and survives a process restart without local files', async () => {
    process.env.MICA_SESSION_SERVICE_URL = 'https://cloud.example.test'
    const calls = []
    const client = {
      detail: async (id) => { calls.push(id); return { id, messages: [] } },
      objectGet: async () => new Uint8Array()
    }
    const read = createChatSessionRead({
      cloudClient: client,
      localRead: () => { throw new Error('must not read ~/.mica/sessions') },
      decode: async (detail) => ({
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
    expect(calls).toEqual(['cloud-1', 'cloud-1'])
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
          return Response.json({ ok: true, data: JSON.parse(init.body) })
        }
        return Response.json({ ok: true, data: { id: 'configured-1', messages: [] } })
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
      expect(calls).toEqual(['/v1/machines/register', '/v1/sessions/configured-1'])
    } finally {
      globalThis.fetch = originalFetch
      rmSync(home, { recursive: true, force: true })
    }
  })
})
