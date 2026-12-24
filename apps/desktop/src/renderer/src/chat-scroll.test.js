import { describe, expect, it } from 'bun:test'

import {
  SCROLL_CACHE_LIMIT,
  readScrollEntry,
  resolveScrollRestore,
  scrollTranscript,
  transcriptPosition,
  turnLogScrollOffset,
  writeScrollEntry
} from './chat-scroll.js'

const fresh = () => new Map()

describe('正文跟随与跳转', () => {
  it('刚离开末尾就停止跟随，但微小滚动不闪出按钮；缩放误差仍算到底', () => {
    const position = (gap) =>
      transcriptPosition({ scrollHeight: 900, clientHeight: 400, scrollTop: 500 - gap })
    expect(position(0.5)).toEqual({ stick: true, showLatest: false })
    expect(position(14)).toEqual({ stick: false, showLatest: false })
    expect(position(90)).toEqual({ stick: false, showLatest: true })
    expect(
      transcriptPosition({ scrollHeight: 900, clientHeight: 0, scrollTop: 0 }).showLatest
    ).toBe(false)
  })

  it('无动画时直接跳到目标；回到最新和逐轮定位用同一容器', () => {
    const list = { scrollHeight: 1400, clientHeight: 400, scrollTop: 80 }
    const offsets = []
    scrollTranscript(list, { smooth: false }, (top) => offsets.push(top))
    scrollTranscript(list, { smooth: false, delta: -600 }, (top) => offsets.push(top))
    expect(offsets).toEqual([1000, 400])
  })
})

describe('turnLogScrollOffset', () => {
  it('补偿日志展开时实际挤掉的对话高度', () => {
    expect(
      turnLogScrollOffset(
        { viewportHeight: 500, logHeight: 22 },
        { viewportHeight: 400, logHeight: 122 }
      )
    ).toBe(100)
    expect(
      turnLogScrollOffset(
        { viewportHeight: 500, logHeight: 22 },
        { viewportHeight: 470, logHeight: 122 }
      )
    ).toBe(30)
  })

  it('日志收起、其它区域变化或隐藏时不补偿', () => {
    const previous = { viewportHeight: 500, logHeight: 100 }
    expect(turnLogScrollOffset(previous, { viewportHeight: 550, logHeight: 50 })).toBe(0)
    expect(turnLogScrollOffset(previous, { viewportHeight: 450, logHeight: 100 })).toBe(0)
    expect(turnLogScrollOffset(previous, { viewportHeight: 0, logHeight: 150 })).toBe(0)
    expect(turnLogScrollOffset(null, { viewportHeight: 400, logHeight: 150 })).toBe(0)
  })
})

describe('writeScrollEntry', () => {
  it('按节点存起来，读得到', () => {
    const entries = writeScrollEntry(fresh(), 'node-a', { top: 120, stick: false })

    expect(readScrollEntry(entries, 'node-a')).toEqual({ top: 120, stick: false })
  })

  it('同一个节点再写一次是覆盖，不是追加', () => {
    let entries = writeScrollEntry(fresh(), 'node-a', { top: 120, stick: false })
    entries = writeScrollEntry(entries, 'node-a', { top: 40, stick: false })

    expect(entries.size).toBe(1)
    expect(readScrollEntry(entries, 'node-a')).toEqual({ top: 40, stick: false })
  })

  it('没有 nodeId 时不记录', () => {
    const entries = writeScrollEntry(fresh(), null, { top: 1, stick: false })

    expect(entries.size).toBe(0)
  })

  it('超过上限时淘汰最久没用的那个', () => {
    let entries = fresh()
    for (let index = 0; index < SCROLL_CACHE_LIMIT; index += 1) {
      entries = writeScrollEntry(entries, `node-${index}`, { top: index, stick: false })
    }

    entries = writeScrollEntry(entries, 'node-extra', { top: 99, stick: false })

    expect(entries.size).toBe(SCROLL_CACHE_LIMIT)
    expect(readScrollEntry(entries, 'node-0')).toBeNull()
    expect(readScrollEntry(entries, 'node-extra')).toEqual({ top: 99, stick: false })
  })
})

describe('readScrollEntry', () => {
  it('没记录过就是 null', () => {
    expect(readScrollEntry(fresh(), 'node-a')).toBeNull()
    expect(readScrollEntry(fresh(), null)).toBeNull()
  })

  it('命中之后变成最近使用的，不会被先淘汰', () => {
    let entries = fresh()
    for (let index = 0; index < SCROLL_CACHE_LIMIT; index += 1) {
      entries = writeScrollEntry(entries, `node-${index}`, { top: index, stick: false })
    }

    readScrollEntry(entries, 'node-0')
    entries = writeScrollEntry(entries, 'node-extra', { top: 99, stick: false })

    expect(readScrollEntry(entries, 'node-0')).toEqual({ top: 0, stick: false })
    expect(readScrollEntry(entries, 'node-1')).toBeNull()
  })
})

describe('resolveScrollRestore', () => {
  it('第一次进这个会话时跟随底部', () => {
    expect(resolveScrollRestore(null)).toEqual({ stick: true, top: 0 })
  })

  it('上次停在底部就继续跟随底部', () => {
    expect(resolveScrollRestore({ top: 300, stick: true })).toEqual({ stick: true, top: 0 })
  })

  it('上次读到一半就恢复那个偏移', () => {
    expect(resolveScrollRestore({ top: 300, stick: false })).toEqual({ stick: false, top: 300 })
  })

  it('停在最顶上也是有效位置，不能当成「跟随底部」', () => {
    expect(resolveScrollRestore({ top: 0, stick: false })).toEqual({ stick: false, top: 0 })
  })

  it('坏掉的偏移收敛成 0 而不是 NaN', () => {
    expect(resolveScrollRestore({ top: Number.NaN, stick: false })).toEqual({
      stick: false,
      top: 0
    })
    expect(resolveScrollRestore({ top: -50, stick: false })).toEqual({ stick: false, top: 0 })
    expect(resolveScrollRestore({ stick: false })).toEqual({ stick: false, top: 0 })
  })
})
