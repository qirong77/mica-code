import { describe, expect, it } from 'bun:test'
import { verifyCloudChatHost } from './chat-cloud-host.js'

describe('cloud chat host capability gate', () => {
  it('requires protocol v2 and an explicit cloud-storage capability before initialized', async () => {
    const calls = []
    const notifications = []
    await expect(verifyCloudChatHost(async (method, params) => {
      calls.push([method, params])
      if (method === 'initialize') return { ok: true, result: { capabilities: { protocolVersion: 2, sessionStorage: 'cloud-sql-v1' } } }
      return { ok: false, error: 'Invalid cloud session id' }
    }, (value) => notifications.push(value))).resolves.toBeUndefined()
    expect(calls.map(([method]) => method)).toEqual(['initialize'])
    expect(notifications).toEqual([{ method: 'initialized' }])
  })

  it('rejects an old or local-only app-server before writes', async () => {
    await expect(verifyCloudChatHost(async () => ({ ok: true, result: { capabilities: { protocolVersion: 2 } } }), () => {}))
      .rejects.toThrow('未确认云会话存储')
    await expect(verifyCloudChatHost(async () => ({ ok: true, result: { capabilities: { protocolVersion: 1 } } }), () => {}))
      .rejects.toThrow('协议版本不匹配（1）')
    await expect(verifyCloudChatHost(async () => ({ ok: false, error: '请求超时' }), () => {}))
      .rejects.toThrow('初始化失败：请求超时')
  })
})
