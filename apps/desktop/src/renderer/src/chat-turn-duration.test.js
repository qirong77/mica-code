import { describe, expect, it } from 'bun:test'
import { markTurnDuration, markTurnFiles, statusLineLastRun } from './ChatView'

const user = (id, text, turnId) => ({ id, kind: 'message', role: 'user', text, done: true, turnId })
const reply = (id, text, turnId, extra = {}) => ({
  id,
  kind: 'message',
  role: 'assistant',
  text,
  done: true,
  turnId,
  ...extra
})
const tool = (id, turnId) => ({
  id,
  kind: 'tool',
  role: 'tool',
  tool: { tool: 'run_shell' },
  turnId
})
const notice = (id, text) => ({ id, kind: 'notice', role: 'notice', text, variant: 'info' })

it('文件记录只挂本轮最后的已完成回复，失败、其它轮和未收到回执的操作不计', () => {
  const write = (turnId, path, status = 'completed') => ({
    kind: 'tool', turnId, tool: { tool: 'write_file', status, output: `写入成功: ${path}` }
  })
  const messages = [write('t0', 'other'), reply('first', '检查', 't1'), write('t1', 'a'),
    write('t1', 'failed', 'error'), write('t1', 'b', 'running'), reply('last', '完成', 't1')]
  const result = markTurnFiles(messages, 't1')
  expect(result.at(-1).recordedFiles).toEqual([{ path: 'a', action: 'write' }])
  expect(result[1]).toBe(messages[1])
  expect(markTurnFiles(messages, null)).toBe(messages)
})

describe('markTurnDuration', () => {
  it('labels the last finished reply of the turn', () => {
    const messages = [user('m1', '你好', 't1'), reply('a1', '回答', 't1')]

    const next = markTurnDuration(messages, { turnId: 't1', durationMs: 8420 })

    expect(next[1].turnDurationMs).toBe(8420)
    expect(next[0]).toBe(messages[0])
  })

  it('marks only the last segment when one turn answered in several pieces', () => {
    const messages = [
      user('m1', '查一下', 't1'),
      reply('a1', '我先看看目录。', 't1'),
      tool('tool-1', 't1'),
      reply('a2', '找到了。', 't1')
    ]

    const next = markTurnDuration(messages, { turnId: 't1', durationMs: 12_300 })

    expect(next.map((message) => message.turnDurationMs)).toEqual([
      undefined,
      undefined,
      undefined,
      12_300
    ])
  })

  it('picks the reply even when notices were appended after it', () => {
    const messages = [
      user('m1', '你好', 't1'),
      reply('a1', '回答', 't1'),
      notice('n1', '已压缩上下文')
    ]

    const next = markTurnDuration(messages, { turnId: 't1', durationMs: 5_000 })

    expect(next[1].turnDurationMs).toBe(5_000)
    expect('turnDurationMs' in next[2]).toBe(false)
  })

  it('leaves turns that produced no reply alone', () => {
    const toolOnly = [user('m1', '跑一下', 't1'), tool('tool-1', 't1')]
    expect(markTurnDuration(toolOnly, { turnId: 't1', durationMs: 5_000 })).toBe(toolOnly)

    const noticeOnly = [user('m1', '你好', 't1'), notice('n1', '模型没有回复')]
    expect(markTurnDuration(noticeOnly, { turnId: 't1', durationMs: 5_000 })).toBe(noticeOnly)

    const blankReply = [user('m1', '你好', 't1'), reply('a1', '   ', 't1')]
    expect(markTurnDuration(blankReply, { turnId: 't1', durationMs: 5_000 })).toBe(blankReply)
  })

  it('never touches another turn, a streaming row or history rows without a turn id', () => {
    const previousTurn = [user('m0', '上一轮', 't0'), reply('a0', '上一轮回答', 't0')]
    expect(markTurnDuration(previousTurn, { turnId: 't1', durationMs: 5_000 })).toBe(previousTurn)

    const streaming = [reply('a1', '还没写完', 't1', { done: false })]
    expect(markTurnDuration(streaming, { turnId: 't1', durationMs: 5_000 })).toBe(streaming)

    // 存档恢复出来的行没有 turnId：重放出来的 step_finish 不许给它盖耗时
    const historyRows = [
      { id: 'history-s-1', kind: 'message', role: 'assistant', text: '旧回答', done: true }
    ]
    expect(markTurnDuration(historyRows, { turnId: 't1', durationMs: 5_000 })).toBe(historyRows)
    expect(markTurnDuration(historyRows, { turnId: undefined, durationMs: 5_000 })).toBe(
      historyRows
    )
  })

  it('does nothing without a usable duration', () => {
    const messages = [user('m1', '你好', 't1'), reply('a1', '回答', 't1')]
    for (const durationMs of [undefined, null, 0, -1, Number.NaN, 'n/a']) {
      expect(markTurnDuration(messages, { turnId: 't1', durationMs })).toBe(messages)
    }
    expect(markTurnDuration(messages, { durationMs: 8_420 })).toBe(messages)
  })

  it('is idempotent and does not mutate the input', () => {
    const messages = [user('m1', '你好', 't1'), reply('a1', '回答', 't1')]
    const once = markTurnDuration(messages, { turnId: 't1', durationMs: 8_420 })

    expect(markTurnDuration(once, { turnId: 't1', durationMs: 8_420 })).toBe(once)
    expect('turnDurationMs' in messages[1]).toBe(false)
    // 同一轮再次报告更长的耗时就地更新
    expect(markTurnDuration(once, { turnId: 't1', durationMs: 9_000 })[1].turnDurationMs).toBe(
      9_000
    )
  })

  it('keeps the duration on the reply when the next turn starts', () => {
    const first = markTurnDuration([user('m1', '你好', 't1'), reply('a1', '回答', 't1')], {
      turnId: 't1',
      durationMs: 8_420
    })
    const messages = [...first, user('m2', '再问一句', 't2'), reply('a2', '第二个回答', 't2')]

    const next = markTurnDuration(messages, { turnId: 't2', durationMs: 3_000 })

    expect(next.map((message) => message.turnDurationMs)).toEqual([
      undefined,
      8_420,
      undefined,
      3_000
    ])
  })
})

describe('statusLineLastRun', () => {
  it('hands a completed turn over to the transcript footer', () => {
    expect(
      statusLineLastRun({ state: 'completed', durationMs: 8_420, inTranscript: true })
    ).toBeNull()
  })

  it('keeps reporting a completed turn that has no reply to hang the time on', () => {
    expect(statusLineLastRun({ state: 'completed', durationMs: 8_420 })).toEqual({
      state: 'completed',
      label: '已完成',
      elapsed: '8.4s'
    })
  })

  it('always reports failed and stopped turns', () => {
    expect(statusLineLastRun({ state: 'aborted', durationMs: 8_420 })).toEqual({
      state: 'aborted',
      label: '已停止',
      elapsed: '8.4s'
    })
    expect(statusLineLastRun({ state: 'error', durationMs: 0 })).toEqual({
      state: 'error',
      label: '请求失败',
      elapsed: ''
    })
  })

  it('shows nothing without a last run', () => {
    expect(statusLineLastRun(null)).toBeNull()
    expect(statusLineLastRun({})).toBeNull()
  })
})
