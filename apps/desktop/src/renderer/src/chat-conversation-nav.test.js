import { describe, expect, it } from 'bun:test'

import {
  CONVERSATION_ANCHOR_TOLERANCE,
  conversationAnchorIndex,
  timelineDotIndices,
  timelineUserMessages
} from './chat-conversation-nav.js'

// 四条用户消息在滚动坐标系里的位置
const TOPS = [5, 300, 700, 1200]

describe('提问时间线', () => {
  it('只列可跳转的用户消息，流式更新回答沿用现有列表', () => {
    const row = { kind: 'message', role: 'user', id: 'u1', text: '第一轮' }
    const reply = { kind: 'message', role: 'assistant', text: '回复' }
    const rows = [row, reply, { ...row, queued: true }, { ...row, compactNote: true }]
    const prompts = timelineUserMessages(rows)
    expect(prompts).toEqual([row])
    expect(timelineUserMessages([row, { ...reply, text: '新的片段' }], prompts)).toBe(prompts)
    const edited = { ...row, text: '已修改' }
    expect(timelineUserMessages([edited, reply], prompts)).toEqual([edited])
  })

  it('短会话逐条显示，长会话最多五点，保留首尾和实际当前提问', () => {
    expect(timelineDotIndices(0, 500)).toEqual([])
    expect(timelineDotIndices(4, 500)).toEqual([0, 1, 2, 3])
    expect(timelineDotIndices(100, 72)).toEqual([0, 50, 99])
    expect(timelineDotIndices(100, 72, 1)).toEqual([0, 1, 99])
    expect(timelineDotIndices(100, 58, 13)).toEqual([0, 99])
    for (const height of [0, 72, 1000]) {
      for (let current = 0; current < 150; current++) {
        const indices = timelineDotIndices(150, height, current)
        expect(indices).toHaveLength(height === 72 ? 3 : 5)
        expect(indices).toEqual([...new Set(indices)].sort((a, b) => a - b))
        expect(indices[0]).toBe(0)
        expect(indices.at(-1)).toBe(149)
        expect(indices).toContain(current)
      }
    }
  })
})

describe('conversationAnchorIndex', () => {
  it('停在最顶上时上方什么也没有', () => {
    expect(conversationAnchorIndex(TOPS, 0)).toBe(0)
  })

  it('取视野顶部及上方最后一条', () => {
    expect(conversationAnchorIndex(TOPS, 400)).toBe(1)
    expect(conversationAnchorIndex(TOPS, 300)).toBe(1)
  })

  it('刚好压在边缘上也算这一条在顶部（容差内）', () => {
    expect(conversationAnchorIndex(TOPS, 300 - CONVERSATION_ANCHOR_TOLERANCE + 1)).toBe(1)
    expect(conversationAnchorIndex(TOPS, 300 - CONVERSATION_ANCHOR_TOLERANCE - 1)).toBe(0)
  })

  it('滚过最后一条之后锚点停在最后一条，不会越界', () => {
    expect(conversationAnchorIndex(TOPS, 99999)).toBe(TOPS.length - 1)
  })

  it('没有用户消息时是 -1', () => {
    expect(conversationAnchorIndex([], 500)).toBe(-1)
  })
})

