import { describe, expect, it } from 'vitest'
import { forkSessionSnapshot, forkSessionSnapshotAtMessage } from './chat-session-actions'

describe('forkSessionSnapshot', () => {
  it('creates an independent completed session with copied context', () => {
    const source = {
      version: 1,
      revision: 7,
      id: 'source',
      title: 'Investigate issue',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
      cwd: '/tmp/project',
      turnState: 'completed',
      snapshot: {
        messages: [{ role: 'user', content: 'hello' }],
        usageHistory: [{ usageId: 'u1', inputTokens: 100, outputTokens: 10 }],
        subagentUsageHistory: [{ taskId: 't1', requests: [{ usageId: 's1' }] }],
        lastUsage: { usageId: 'u1', inputTokens: 100, outputTokens: 10 }
      }
    }
    const fork = forkSessionSnapshot(source, 'fork-id', '2026-02-01T00:00:00.000Z')

    expect(fork).toMatchObject({
      id: 'fork-id',
      title: 'Investigate issue (fork)',
      titleSource: 'manual',
      revision: 1,
      createdAt: '2026-02-01T00:00:00.000Z',
      updatedAt: '2026-02-01T00:00:00.000Z',
      cwd: '/tmp/project',
      turnState: 'completed'
    })
    expect(fork.snapshot.messages).toEqual(source.snapshot.messages)
    expect(fork).not.toHaveProperty('parentSessionId')
    // 用量记账不继承（新会话的 token 统计从空开始），上下文占用照常继承。
    expect(fork.snapshot.usageHistory).toEqual([])
    expect(fork.snapshot.subagentUsageHistory).toEqual([])
    expect(fork.snapshot.lastUsage).toEqual(source.snapshot.lastUsage)
    expect(source.snapshot.usageHistory).toHaveLength(1)
    expect(fork.snapshot).not.toBe(source.snapshot)
  })

  it('forks a fork without stacking the marker', () => {
    const source = {
      version: 1,
      id: 'source',
      title: '违章处置线上化 (fork)',
      snapshot: { messages: [] }
    }
    const fork = forkSessionSnapshot(source, 'fork-id', '2026-02-01T00:00:00.000Z')
    expect(fork.title).toBe('违章处置线上化 (fork)')
  })

  it('forks a nested session as a root without detaching the source', () => {
    const child = { id: 'child', parentSessionId: 'parent', snapshot: { messages: [] } }
    const fork = forkSessionSnapshot(child, 'fork-id')
    expect(fork).not.toHaveProperty('parentSessionId')
    expect(child.parentSessionId).toBe('parent')
  })

  it('forks a running session from its last checkpoint without leaking run state', () => {
    const source = {
      version: 1,
      revision: 7,
      id: 'source',
      title: 'Investigate issue',
      cwd: '/tmp/project',
      turnState: 'running',
      awaitingInput: 'which option?',
      snapshot: {
        messages: [{ role: 'user', content: 'hello' }],
        usageHistory: [{ usageId: 'u1' }],
        lastUsage: { usageId: 'u1' },
        activeTurn: { input: 'next question', committed: false },
        activeThinking: { text: 'half thought' },
        interruptedThinking: { text: 'stale thought' },
        turnTimings: [{ turnKey: 'x' }]
      }
    }
    const fork = forkSessionSnapshot(source, 'fork-id', '2026-02-01T00:00:00.000Z')
    expect(fork.turnState).toBe('completed')
    expect(fork).not.toHaveProperty('awaitingInput')
    expect(fork.snapshot).not.toHaveProperty('activeTurn')
    expect(fork.snapshot).not.toHaveProperty('activeThinking')
    expect(fork.snapshot).not.toHaveProperty('interruptedThinking')
    expect(fork.snapshot).not.toHaveProperty('turnTimings')
    expect(fork.snapshot.messages).toEqual(source.snapshot.messages)
    // 源会话原样保留在运行中：Fork 只读，不碰它。
    expect(source.turnState).toBe('running')
    expect(source.snapshot).toHaveProperty('activeTurn')
  })
})


describe('forkSessionSnapshotAtMessage', () => {
  const source = () => ({
    version: 1,
    id: 'source',
    title: 'Investigate issue',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    cwd: '/tmp/project',
    turnState: 'completed',
    snapshot: {
      messages: [
        { role: 'user', content: 'first question', timestamp: 1 },
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'first answer' }, { type: 'toolCall', id: 'call-1', name: 'read' }],
          stopReason: 'toolUse',
          timestamp: 2
        },
        { role: 'toolResult', toolCallId: 'call-1', toolName: 'read', isError: false, content: [], timestamp: 3 },
        { role: 'assistant', content: [{ type: 'text', text: 'second answer' }], stopReason: 'stop', timestamp: 4 },
        { role: 'user', content: 'follow up', timestamp: 5 },
        { role: 'assistant', content: [{ type: 'text', text: 'third answer' }], stopReason: 'stop', timestamp: 6 }
      ],
      conversationMessages: [
        { role: 'user', content: 'first question' },
        { role: 'assistant', content: 'first answer' },
        { role: 'assistant', content: 'second answer' },
        { role: 'user', content: 'follow up' },
        { role: 'assistant', content: 'third answer' }
      ],
      usageHistory: [
        { usageId: 'u1', messageCount: 2 },
        { usageId: 'u2', messageCount: 4 },
        { usageId: 'u3', messageCount: 5 }
      ],
      subagentUsageHistory: [{ taskId: 't1' }],
      lastUsage: { usageId: 'u3', messageCount: 5 },
      activeThinking: { text: 'stale' },
      turnTimings: [{ turnKey: 'x' }]
    }
  })

  it('copies only the tree path up to the chosen assistant message and binds to its source', () => {
    const fork = forkSessionSnapshotAtMessage(
      source(),
      'fork-id',
      { text: 'second answer', occurrenceFromEnd: 1 },
      '2026-02-01T00:00:00.000Z'
    )

    expect(fork).toMatchObject({
      id: 'fork-id',
      title: 'Investigate issue (fork)',
      titleSource: 'manual',
      revision: 1,
      turnState: 'completed',
      parentSessionId: 'source',
      forkedFromSessionId: 'source'
    })
    expect(fork.snapshot.conversationMessages.map((row) => row.content)).toEqual([
      'first question',
      'first answer',
      'second answer'
    ])
    // provider 历史只保留到第二条回答，且挂起的工具调用被摘掉
    expect(fork.snapshot.messages).toHaveLength(4)
    expect(fork.snapshot.messages.at(-1)).toMatchObject({
      role: 'assistant',
      content: [{ type: 'text', text: 'second answer' }],
      stopReason: 'stop'
    })
    expect(fork.snapshot.usageHistory).toEqual([])
    expect(fork.snapshot.subagentUsageHistory).toEqual([])
    expect(fork.snapshot.lastUsage).toEqual({ usageId: 'u2', messageCount: 4 })
    expect(fork.snapshot).not.toHaveProperty('activeThinking')
    expect(fork.snapshot).not.toHaveProperty('turnTimings')
    expect(source().snapshot.messages).toHaveLength(6)
  })

  it('cuts right after an assistant tool-call segment without leaving dangling calls', () => {
    const fork = forkSessionSnapshotAtMessage(source(), 'fork-id', {
      text: 'first answer',
      occurrenceFromEnd: 1
    })
    expect(fork.snapshot.conversationMessages.map((row) => row.content)).toEqual([
      'first question',
      'first answer'
    ])
    expect(fork.snapshot.messages).toHaveLength(2)
    expect(fork.snapshot.messages[1].content).toEqual([{ type: 'text', text: 'first answer' }])
    expect(fork.snapshot.messages[1].stopReason).toBe('stop')
  })

  it('fails when the target node is not in persisted history', () => {
    expect(() =>
      forkSessionSnapshotAtMessage(source(), 'fork-id', { text: 'missing', occurrenceFromEnd: 1 })
    ).toThrow()
  })
})
