import { afterEach, describe, expect, it } from 'vitest'
import { createChatSessionRead } from './chat-session-read.js'

const previous = process.env.MICA_SESSION_SERVICE_URL
afterEach(() => {
  if (previous === undefined) delete process.env.MICA_SESSION_SERVICE_URL
  else process.env.MICA_SESSION_SERVICE_URL = previous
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
})
