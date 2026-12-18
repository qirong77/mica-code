import { expect, it } from 'bun:test'
import { ensureMicaApi, needsReconnect } from './transport'

const SOURCE_CONNECTING = 0
const SOURCE_OPEN = 1
const SOURCE_CLOSED = 2

it('在重连、可见恢复、bfcache 恢复与网络恢复时同步，并在连接半死时重建', async () => {
  const documentEvents = new Map()
  const windowEvents = new Map()
  const signals = []
  const contextUpdates = []
  const sources = []
  globalThis.document = {
    hidden: false,
    addEventListener: (name, handler) => documentEvents.set(name, handler)
  }
  globalThis.window = {
    location: { pathname: '/' },
    addEventListener: (name, handler) => windowEvents.set(name, handler),
    dispatchEvent(event) {
      signals.push(event.type)
      if (event.type === 'mica:session-context-updated') contextUpdates.push(event.detail.sessionId)
    }
  }
  globalThis.CustomEvent = class { constructor(type, options) { this.type = type; this.detail = options?.detail } }
  globalThis.EventSource = class {
    static CONNECTING = SOURCE_CONNECTING
    static OPEN = SOURCE_OPEN
    static CLOSED = SOURCE_CLOSED
    constructor() {
      this.readyState = SOURCE_OPEN
      this.closed = false
      sources.push(this)
    }
    close() {
      this.closed = true
      this.readyState = SOURCE_CLOSED
    }
  }
  globalThis.fetch = async () => ({ ok: true, json: async () => ({}) })
  await ensureMicaApi()
  const source = sources[0]
  source.onopen()
  expect(signals).toEqual(['mica:transport-resync'])
  source.onopen()
  expect(signals).toHaveLength(2)
  document.hidden = true
  documentEvents.get('visibilitychange')()
  source.onopen()
  source.onmessage({ data: JSON.stringify({ channel: 'transport:resync' }) })
  expect(signals).toHaveLength(2)
  document.hidden = false
  documentEvents.get('visibilitychange')()
  expect(signals).toHaveLength(3)
  source.onmessage({ data: JSON.stringify({ channel: 'transport:resync' }) })
  expect(signals).toHaveLength(4)
  source.onmessage({ data: JSON.stringify({ channel: 'chat:event', payload: {
    id: 'sidebar', event: { type: 'session_context_updated', sessionID: 'compacted-session' }
  } }) })
  expect(contextUpdates).toEqual(['compacted-session'])

  // 网络恢复同样要补一次同步；从 bfcache 回来只认 pageshow(persisted)。
  // 上一步的 chat:event 自己也会派发一个窗口事件，所以这里按增量断言。
  const synced = () => signals.filter((type) => type === 'mica:transport-resync').length
  const before = synced()
  windowEvents.get('online')()
  expect(synced()).toBe(before + 1)
  windowEvents.get('pageshow')({ persisted: false })
  expect(synced()).toBe(before + 1)
  windowEvents.get('pageshow')({ persisted: true })
  expect(synced()).toBe(before + 2)

  // 连接停在 CONNECTING：可见恢复必须丢掉旧连接重建，否则之后的推送永远不到。
  source.readyState = SOURCE_CONNECTING
  document.hidden = true
  documentEvents.get('visibilitychange')()
  document.hidden = false
  documentEvents.get('visibilitychange')()
  expect(synced()).toBe(before + 3)
  expect(sources).toHaveLength(2)
  expect(source.closed).toBe(true)
  expect(sources[1].readyState).toBe(SOURCE_OPEN)
})

it('只在连接明确无救时才要求重建', () => {
  expect(needsReconnect({ readyState: SOURCE_OPEN })).toBe(false)
  expect(needsReconnect({ readyState: SOURCE_CLOSED })).toBe(true)
  expect(needsReconnect({ readyState: SOURCE_CONNECTING })).toBe(false)
  expect(needsReconnect({ readyState: SOURCE_CONNECTING, connectingSince: 1_000, now: 30_999 })).toBe(false)
  expect(needsReconnect({ readyState: SOURCE_CONNECTING, connectingSince: 1_000, now: 31_000 })).toBe(true)
  // 页面不可见时一律不动：隐藏期间的定时器本来就会被节流，重建只会制造无谓握手。
  expect(needsReconnect({ readyState: SOURCE_CLOSED, hidden: true })).toBe(false)
})
