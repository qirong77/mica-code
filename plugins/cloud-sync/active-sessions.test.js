import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { activeSessionKeys, recentSessionKeys, syncPriorityKeys } from './active-sessions.js'

let home

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mica-active-'))
  mkdirSync(join(home, 'sessions', '.turn-locks'), { recursive: true })
})

afterEach(() => {
  rmSync(home, { recursive: true, force: true })
})

const lock = (id, pid) =>
  writeFileSync(join(home, 'sessions', '.turn-locks', `${id}.lock`), JSON.stringify({ pid, token: 'x' }))

test('只把持有进程仍活着的会话排到前面', () => {
  lock('a', 101)
  lock('b', 202)
  lock('c', 303)
  const alive = (pid) => pid !== 202
  expect(activeSessionKeys(home, { alive })).toEqual(['sessions/a.json', 'sessions/c.json'])
})

test('没有锁目录或锁内容坏掉时返回空列表', () => {
  expect(activeSessionKeys(join(home, 'missing'))).toEqual([])
  writeFileSync(join(home, 'sessions', '.turn-locks', 'bad.lock'), 'not json')
  expect(activeSessionKeys(home, { alive: () => true })).toEqual([])
})

test('非 .lock 文件与非法 pid 都被忽略', () => {
  writeFileSync(join(home, 'sessions', '.turn-locks', 'x.writes'), '{}')
  lock('ok', 7)
  lock('zero', 0)
  lock('nan', 'abc')
  expect(activeSessionKeys(home, { alive: () => true })).toEqual(['sessions/ok.json'])
})

test('最近动过的会话按时间倒序取前 N 条', () => {
  const write = (id, mtimeMs) => {
    const file = join(home, 'sessions', `${id}.json`)
    writeFileSync(file, '{}')
    utimesSync(file, new Date(mtimeMs), new Date(mtimeMs))
  }
  write('old', 1_000_000)
  write('mid', 2_000_000)
  write('new', 3_000_000)
  writeFileSync(join(home, 'sessions', 'index.json'), '{}')
  expect(recentSessionKeys(home, { limit: 2 })).toEqual(['sessions/new.json', 'sessions/mid.json'])
  expect(recentSessionKeys(home, { limit: 0 })).toEqual([])
})

test('权重合并：进行中的排最前，其次是最近动过的，且去重', () => {
  lock('hot', 11)
  const write = (id, mtimeMs) => {
    const file = join(home, 'sessions', `${id}.json`)
    writeFileSync(file, '{}')
    utimesSync(file, new Date(mtimeMs), new Date(mtimeMs))
  }
  write('hot', 1_000)
  write('recent', 9_000)
  write('older', 5_000)
  expect(syncPriorityKeys(home, { alive: () => true, limit: 5 })).toEqual([
    'sessions/hot.json',
    'sessions/recent.json',
    'sessions/older.json'
  ])
})
