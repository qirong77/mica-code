import { describe, expect, test } from 'bun:test'
import {
  pruneSentQueueItems,
  queuedStateIds,
  staleQueueItemIds,
  staleQueueStateIds
} from './chat-queue-view'

const user = (id, queued) => ({
  id,
  kind: 'message',
  role: 'user',
  text: id,
  ...(queued === undefined ? {} : { queued })
})

describe('pruneSentQueueItems', () => {
  test('drops a queue item whose message was already sent', () => {
    const items = [{ id: 'a', text: '先回我' }]
    // 乐观行解除 queued 或从历史恢复出来的已发送行：同 id 不再是待发送。
    expect(staleQueueItemIds(items, [user('a'), user('older')])).toEqual(new Set(['a']))
    expect(pruneSentQueueItems(items, [user('a')])).toEqual([])
  })

  test('keeps a queue item while its message is still marked queued', () => {
    const items = [{ id: 'a', text: '先回我' }]
    expect(pruneSentQueueItems(items, [user('a', true)])).toBe(items)
  })

  test('keeps host queue items the renderer has no message row for', () => {
    const items = [{ id: 'other-window', text: '别的窗口排的' }]
    expect(pruneSentQueueItems(items, [user('a')])).toBe(items)
  })

  test('keeps assistant rows out of the sent-id set', () => {
    const items = [{ id: 'a', text: '先回我' }]
    expect(
      pruneSentQueueItems(items, [
        { id: 'a', kind: 'message', role: 'assistant', text: '回答' }
      ])
    ).toBe(items)
  })

  test('drops a restored steer whose text already became the last user message', () => {
    const items = [
      { id: 'old-client-id', text: '先回我', queueMode: 'after_iteration', queuedAt: 1000 }
    ]
    const messages = [
      { id: 'history-1', kind: 'message', role: 'user', text: '先回我', sentAt: 2000 },
      { id: 'history-2', kind: 'message', role: 'assistant', text: '好的' }
    ]
    // 恢复后历史行换了 id：id 对不上，但这句话已经进入对话、模型也在回答它。
    expect(pruneSentQueueItems(items, messages)).toEqual([])
  })

  test('keeps a genuine duplicate that is still queued as a row', () => {
    const items = [{ id: 'queued-id', text: '先回我', queueMode: 'after_iteration' }]
    const messages = [
      { id: 'history-1', kind: 'message', role: 'user', text: '先回我' },
      { id: 'queued-id', kind: 'message', role: 'user', text: '先回我', queued: true }
    ]
    expect(pruneSentQueueItems(items, messages)).toBe(items)
  })

  test('keeps the same words queued again after an earlier turn', () => {
    const items = [
      { id: 'new-client-id', text: '继续', queueMode: 'after_iteration', queuedAt: 9000 }
    ]
    const messages = [
      { id: 'history-1', kind: 'message', role: 'user', text: '继续', sentAt: 1000 },
      { id: 'history-2', kind: 'message', role: 'assistant', text: '上一轮的回答' }
    ]
    // 上一轮的「继续」早于这一次排队：不能把它当成这一条已经送出去。
    expect(pruneSentQueueItems(items, messages)).toBe(items)
  })

  test('keeps local after_turn items and pending optimistic rows', () => {
    const messages = [{ id: 'history-1', kind: 'message', role: 'user', text: '先回我' }]
    const local = [{ id: 'local-id', text: '先回我', queueMode: 'after_turn' }]
    const pending = [{ id: 'pending-id', text: '先回我', queueMode: 'after_iteration', pending: true }]
    expect(pruneSentQueueItems(local, messages)).toBe(local)
    expect(pruneSentQueueItems(pending, messages)).toBe(pending)
  })
})

describe('queuedStateIds / staleQueueStateIds', () => {
  test('includes a queued:true message row even when queuedItems is empty', () => {
    const messages = [user('msg-1', true), user('history-1')]
    const tracked = queuedStateIds([], messages)
    // 恢复/重挂后会只剩消息行上的 queued 标记：对账集合必须包含它。
    expect(tracked).toEqual(['msg-1'])
    expect(staleQueueStateIds(tracked, [])).toEqual(new Set(['msg-1']))
  })

  test('keeps tracked ids that the authoritative queue still holds', () => {
    const messages = [user('msg-1', true)]
    const tracked = queuedStateIds([{ id: 'msg-2' }], messages)
    expect(new Set(tracked)).toEqual(new Set(['msg-1', 'msg-2']))
    expect(staleQueueStateIds(tracked, [{ id: 'msg-2' }])).toEqual(new Set(['msg-1']))
  })

  test('ignores assistant rows and non-user messages', () => {
    const messages = [
      { id: 'a', kind: 'message', role: 'assistant', text: '回答', queued: true },
      { id: 'b', kind: 'tool', role: 'tool', queued: true }
    ]
    expect(queuedStateIds([], messages)).toEqual([])
  })
})
