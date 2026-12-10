import { describe, expect, test } from 'bun:test'
import {
  createHostSpawnSingleFlight,
  DEFAULT_MAX_RESIDENT_HOSTS,
  hostFailureBackoffMs,
  hostSpawnKey,
  residentHostLimit,
} from './chat-host-lifecycle.js'

describe('chat host lifecycle guards', () => {
  test('coalesces concurrent starts for one key', async () => {
    const starts = createHostSpawnSingleFlight()
    let calls = 0
    let release
    const first = starts.run('node-1', async () => {
      calls++
      await new Promise((resolve) => {
        release = resolve
      })
      return { pid: 42 }
    })
    const second = starts.run('node-1', async () => {
      calls++
      return { pid: 99 }
    })
    expect(second).toBe(first)
    await Promise.resolve()
    expect(calls).toBe(1)
    release()
    await expect(first).resolves.toEqual({ pid: 42 })
    expect(starts.size).toBe(0)
  })

  test('releases a rejected start without an unhandled rejection', async () => {
    const starts = createHostSpawnSingleFlight()
    const rejected = starts.run('session-1', async () => {
      throw new Error('initialize failed')
    })
    const coalesced = starts.run('session-1', () => ({ pid: 2 }))
    expect(coalesced).toBe(rejected)
    await expect(rejected).rejects.toThrow('initialize failed')
    expect(starts.size).toBe(0)
    await expect(starts.run('session-1', () => ({ pid: 3 }))).resolves.toEqual({ pid: 3 })
  })

  test('shares one spawn key across pages serving the same session', () => {
    expect(hostSpawnKey('tab-one', 'session-1')).toBe('session:session-1')
    expect(hostSpawnKey('tab-two', ' session-1 ')).toBe('session:session-1')
    expect(hostSpawnKey('draft-a', '')).toBe('node:draft-a')
    expect(hostSpawnKey('draft-b', null)).toBe('node:draft-b')
  })

  test('backs failed starts off exponentially and caps at one minute', () => {
    expect([1, 2, 3, 4, 5, 10].map(hostFailureBackoffMs)).toEqual([
      5_000,
      10_000,
      20_000,
      40_000,
      60_000,
      60_000,
    ])
  })

  test('keeps a hard process cap that can be overridden safely', () => {
    // 这是防进程泄漏的上限，不是并发会话的产品限制：至少能同时开 20 个。
    expect(DEFAULT_MAX_RESIDENT_HOSTS).toBe(20)
    expect(residentHostLimit(undefined)).toBe(DEFAULT_MAX_RESIDENT_HOSTS)
    expect(residentHostLimit('2')).toBe(2)
    expect(residentHostLimit('0')).toBe(DEFAULT_MAX_RESIDENT_HOSTS)
    expect(residentHostLimit('not-a-number')).toBe(DEFAULT_MAX_RESIDENT_HOSTS)
  })
})
