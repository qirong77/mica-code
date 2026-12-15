import { describe, expect, it } from 'bun:test'
import { byUpdatedDesc } from './session-dnd'
import { sessionOrderTime, withStableSessionOrder } from './session-order-stability'

const row = (id, updatedAtMs, extra = {}) => ({ id, updatedAtMs, ...extra })

describe('withStableSessionOrder', () => {
  it('不运行的会话直接用 updatedAtMs，且不改写行对象', () => {
    const state = new Map()
    const input = [row('a', 1000), row('b', 2000)]
    const out = withStableSessionOrder(input, state)
    expect(out[0]).toBe(input[0])
    expect(out[1]).toBe(input[1])
    expect(out[0].orderAtMs).toBeUndefined()
  })

  it('运行中冻结排序时刻，checkpoint 推进 updatedAtMs 不再改变排序', () => {
    const state = new Map()
    // A 在 1000 时开始运行
    withStableSessionOrder([row('a', 1000, { remoteRunning: true }), row('b', 900)], state)
    // 下一个 checkpoint 把 A 推进到 1500：排序时刻仍应是 1000
    const second = withStableSessionOrder(
      [row('a', 1500, { remoteRunning: true }), row('b', 900)],
      state
    )
    expect(sessionOrderTime(second[0])).toBe(1000)
    // 再推一次到 1900，仍然冻结
    const third = withStableSessionOrder(
      [row('a', 1900, { remoteRunning: true }), row('b', 900)],
      state
    )
    expect(sessionOrderTime(third[0])).toBe(1000)
  })

  it('并发运行的两条会话各自冻结在自己的开始时刻，不会互相顶到最前', () => {
    const state = new Map()
    const step = (a, b) => withStableSessionOrder([a, b], state).sort(byUpdatedDesc).map((x) => x.id)
    // t=1000：只有 A 在跑
    expect(step(row('a', 1000, { remoteRunning: true }), row('b', 500))).toEqual(['a', 'b'])
    // t=1200：B 也开始跑（B 顶到最前一次）
    expect(step(row('a', 1150, { remoteRunning: true }), row('b', 1200, { remoteRunning: true }))).toEqual([
      'b',
      'a'
    ])
    // 之后 A、B 的 checkpoint 交替推进，顺序保持 [b, a]
    expect(step(row('a', 5000, { remoteRunning: true }), row('b', 1300, { remoteRunning: true }))).toEqual([
      'b',
      'a'
    ])
    expect(step(row('a', 5100, { remoteRunning: true }), row('b', 6000, { remoteRunning: true }))).toEqual([
      'b',
      'a'
    ])
  })

  it('跑完后一次采用最终时间：刚结束的排到最前', () => {
    const state = new Map()
    withStableSessionOrder([row('a', 1000, { remoteRunning: true }), row('b', 1500)], state)
    // A 结束：拿到最终 updatedAtMs（3000），排序时刻跟着走
    const after = withStableSessionOrder(
      [row('a', 3000, { remoteRunning: true }), row('b', 1500)],
      state
    )
    const done = withStableSessionOrder([row('a', 3000), row('b', 1500)], state)
    expect(after[0].orderAtMs).toBe(1000)
    expect(done[0].orderAtMs).toBeUndefined()
    expect(sessionOrderTime(done[0])).toBe(3000)
    expect(done[0]).not.toBe(after[0])
  })

  it('从状态里清掉已经不在列表里的会话', () => {
    const state = new Map()
    withStableSessionOrder([row('a', 1000, { remoteRunning: true }), row('b', 900)], state)
    expect([...state.keys()].sort()).toEqual(['a', 'b'])
    withStableSessionOrder([row('b', 900)], state)
    expect([...state.keys()]).toEqual(['b'])
  })

  it('排序用 session-dnd 的 byUpdatedDesc，读的是冻结后的排序时刻', () => {
    const state = new Map()
    withStableSessionOrder([row('a', 1000, { remoteRunning: true })], state)
    const rows = withStableSessionOrder(
      [row('a', 9000, { remoteRunning: true }), row('b', 1500)],
      state
    )
    expect([...rows].sort(byUpdatedDesc).map((x) => x.id)).toEqual(['b', 'a'])
  })
})
