import { expect, test } from 'bun:test'
import { codexNotificationToEvent } from '../../host/chat-events.js'
import {
  mergeRequestContext,
  mergeSavedContext,
  ownsContextUpdate,
  ownsSessionProjectionUpdate
} from './chat-context-meta.js'

test('a saved quick compact wins over late reads and replayed usage, then a new receipt takes over', () => {
  const usage = { totalTokens: 5000, inputTokens: 1000, outputTokens: 4000, cachedInputTokens: 100 }
  const old = { revision: 2, contextUsage: { totalTokens: 5000, estimated: false }, lastUsage: { ...usage, usageId: 'old' } }
  const event = codexNotificationToEvent({ method: 'mica/sessionContext/updated', params: {
    threadId: 'session', revision: 3, contextUsage: { totalTokens: 1685, estimated: true },
    lastUsage: old.lastUsage, cachedRate: 0.1, contextWindowSize: 100_000
  } })
  expect(ownsContextUpdate(event, 'session')).toBe(true)
  expect(ownsContextUpdate(event, 'other-session')).toBe(false)
  expect(ownsSessionProjectionUpdate(event, 'session')).toBe(true)
  expect(
    ownsSessionProjectionUpdate({ type: 'session_history_replaced', sessionID: 'session' }, 'session')
  ).toBe(true)
  expect(
    ownsSessionProjectionUpdate({ type: 'session_history_replaced', sessionID: 'other-session' }, 'session')
  ).toBe(false)
  const compacted = mergeSavedContext(old, event.meta)
  expect(compacted.contextUsage).toEqual({ totalTokens: 1685, estimated: true })
  expect(mergeSavedContext(compacted, old)).toBe(compacted)
  expect(mergeRequestContext(compacted, usage, { revision: 2, usageId: 'old' })).toBe(compacted)
  const live = mergeRequestContext(compacted, usage, { revision: 3, usageId: 'new', tokenUsage: { model_context_window: 100_000 } })
  expect(live.contextUsage).toEqual({ totalTokens: 5000, estimated: false })
  expect(mergeSavedContext(live, event.meta)).toBe(live)
  const committed = { ...live, revision: 4, contextUsage: { totalTokens: 5100, estimated: true } }
  expect(mergeSavedContext(live, committed)).toMatchObject({ liveContext: false, contextUsage: committed.contextUsage })
})
