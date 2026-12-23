import { describe, expect, it } from 'bun:test'

import {
  CONVERSATION_ANCHOR_TOLERANCE,
  conversationAnchorIndex,
  promptJumpPlan,
  promptRailWindow,
  promptReplyExcerpt,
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

  it('预览只取该条提问的首段可见回答，不混入工具、思考和后续轮次', () => {
    const ask = { role: 'user', kind: 'message', text: '请检查' }
    const next = { ...ask }
    const answer = {
      role: 'assistant',
      kind: 'message',
      text: '## 结果\n**通过** `check`，见[报告](https://example.org)'
    }
    const rows = [
      ask,
      { ...answer, kind: 'tool' },
      { ...answer, kind: 'reasoning' },
      { ...answer, compactNote: true },
      { ...answer, text: ' ' },
      next,
      answer,
      { ...answer, text: '第二段' }
    ]
    expect(promptReplyExcerpt(rows, ask)).toBe('')
    expect(promptReplyExcerpt(rows, next)).toBe('结果 通过 check，见报告')
    expect(promptReplyExcerpt(rows, { ...ask })).toBe('')
  })

  it('按轮次滚动，只渲染可见刻度和缓冲区，两端按剩余历史渐隐', () => {
    expect(promptRailWindow(4, 500, 0)).toEqual({
      height: 40,
      start: 0,
      end: 4,
      fadeTop: false,
      fadeBottom: false
    })
    expect(promptRailWindow(1000, 500, 0)).toEqual({
      height: 350,
      start: 0,
      end: 39,
      fadeTop: false,
      fadeBottom: true
    })
    expect(promptRailWindow(1000, 500, 1005)).toEqual({
      height: 350,
      start: 96,
      end: 140,
      fadeTop: true,
      fadeBottom: true
    })
    expect(promptRailWindow(1000, 500, 9999)).toEqual({
      height: 350,
      start: 961,
      end: 1000,
      fadeTop: true,
      fadeBottom: false
    })
    expect(promptRailWindow(1000, 30, 0).height).toBe(10)
  })

  it('跳转不越界，远距离只缓动最后半屏，拖动或减少动效时直接定位', () => {
    const list = { scrollTop: 1600, scrollHeight: 4000, clientHeight: 400 }
    expect(promptJumpPlan(list, 100, true)).toEqual({ start: 1600, top: 1700 })
    expect(promptJumpPlan(list, -1700, true)).toEqual({ start: 200, top: 0 })
    expect(promptJumpPlan(list, 3000, true)).toEqual({ start: 3400, top: 3600 })
    expect(promptJumpPlan(list, -700, false)).toEqual({ start: 900, top: 900 })
  })

  it('触屏手柄最多五点，保留首尾和实际当前提问', () => {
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
