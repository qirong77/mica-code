import { describe, expect, test } from 'bun:test'
import { applyTurnDurations } from './chat-turn-durations'

const row = (role, text, extra = {}) => ({ role, text, ...extra })

// 真实存档：一轮从 16:14:23.264 跑到 16:14:31.694，最后一条正文在 .688 完成。
const TURN = { startedAt: 1795968863264, endedAt: 1795968871694, outcome: 'completed' }
const DURATION = 1795968871694 - 1795968863264

describe('turn durations on history rows', () => {
  test('marks the reply that finished inside the turn', () => {
    const rows = [
      row('user', 'question', { sentAt: 1795968863240 }),
      row('assistant', 'answer', { finishedAt: 1795968871688 })
    ]
    expect(applyTurnDurations(rows, [TURN])).toEqual([rows[0], { ...rows[1], turnDurationMs: DURATION }])
    expect(DURATION).toBe(8430)
  })

  test('keeps the duration on the last reply of an iteration, not on every text part', () => {
    const rows = [
      row('assistant', '工具前说明', { finishedAt: 1795968864500 }),
      row('assistant', '最终回答', { finishedAt: 1795968871688 })
    ]
    const result = applyTurnDurations(rows, [TURN])
    expect(result[0].turnDurationMs).toBeUndefined()
    expect(result[1].turnDurationMs).toBe(DURATION)
  })

  test('leaves aborted and failed turns without a duration', () => {
    const rows = [row('assistant', 'half answer', { finishedAt: 1795968871688 })]
    expect(
      applyTurnDurations(rows, [
        { ...TURN, outcome: 'aborted' },
        { ...TURN, outcome: 'error' }
      ])
    ).toEqual(rows)
  })

  test('does not bind a reply whose finish time falls outside the turn', () => {
    const rows = [
      row('assistant', 'earlier turn', { finishedAt: 1795968860000 }),
      row('assistant', 'later turn', { finishedAt: 1795968875000 })
    ]
    expect(applyTurnDurations(rows, [TURN])).toEqual(rows)
  })

  test('keeps rows without a recorded finish time untouched', () => {
    const rows = [row('assistant', 'legacy answer')]
    expect(applyTurnDurations(rows, [TURN])).toEqual(rows)
  })

  test('writes nothing when the turn has no reply left to bind', () => {
    const rows = [row('user', 'question', { sentAt: 1795968863240 }), row('notice', 'compacted')]
    expect(applyTurnDurations(rows, [TURN])).toEqual(rows)
  })

  test('binds each turn to its own last reply, whatever order the records come in', () => {
    const first = { startedAt: 1795968800000, endedAt: 1795968805000, outcome: 'completed' }
    const second = { startedAt: 1795968810000, endedAt: 1795968818000, outcome: 'completed' }
    const rows = [
      row('assistant', 'first', { finishedAt: 1795968804200 }),
      row('assistant', 'second', { finishedAt: 1795968817900 })
    ]
    const result = applyTurnDurations(rows, [second, first])
    expect(result[0].turnDurationMs).toBe(5000)
    expect(result[1].turnDurationMs).toBe(8000)
  })

  test('skips broken records and never mutates the input rows', () => {
    const rows = [row('assistant', 'answer', { finishedAt: 1795968871688 })]
    const result = applyTurnDurations(rows, [
      null,
      { startedAt: 'yesterday', endedAt: 1795968871694 },
      { startedAt: 1795968871694, endedAt: 1795968863264 },
      // 0 毫秒不算一段时长，界面也把它当「没有」。
      { startedAt: TURN.startedAt, endedAt: TURN.startedAt, outcome: 'completed' },
      TURN
    ])
    expect(result[0].turnDurationMs).toBe(DURATION)
    expect(rows[0].turnDurationMs).toBeUndefined()
    expect(result).not.toBe(rows)
  })

  test('tolerates missing or non-array input', () => {
    expect(applyTurnDurations(undefined, undefined)).toEqual([])
    expect(applyTurnDurations([], 'nope')).toEqual([])
  })
})
