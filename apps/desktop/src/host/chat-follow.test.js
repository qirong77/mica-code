import { afterEach, beforeEach, expect, it, mock } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acquireSessionTurnLease } from '../../../../packages/mica-session/sessionStore.ts'
import { createExternalTurnReader } from './chat-follow.js'

let root, lock, live, session, read, archive, local
const display = { baseRevision: 2, savedRevision: 2, text: 'draft', activity: [
  { kind: 'reasoning', id: 'r1', text: 'summary', at: 100 },
  { kind: 'tool', id: 't1', name: 'read_file', status: 'running', at: 101 }
] }
const request = (since, from) => read({ sessionId: 's', since, from })

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mica-follow-'))
  mkdirSync(join(root, '.turn-locks'))
  lock = join(root, '.turn-locks/s.lock')
  live = join(root, '.turn-locks/s.live')
  session = join(root, 's.json')
  writeFileSync(session, 'user')
  archive = mock(async (_id, from) => ({ page: { rows: [readFileSync(session, 'utf8')], from }, meta: { revision: 2 } }))
  local = false
  read = createExternalTurnReader({ directory: () => root, isLocalRunning: () => local, readArchive: archive })
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

it('late-attaches to the actual lease publisher, without re-reading history for live updates', async () => {
  const lease = acquireSessionTurnLease('s', root)
  lease.publishLive(display)
  const first = await request(null, { index: 0 })
  expect(first).toMatchObject({ status: 'following', preview: { ...display, sequence: 1 }, archive: { page: { from: { index: 0 } } } })
  expect(JSON.stringify(first)).not.toContain(JSON.parse(readFileSync(lock)).token)
  expect(await request(first.cursor)).toEqual({ status: 'unchanged' })
  lease.publishLive({ ...display, text: 'draft grows' })
  const update = await request(first.cursor)
  expect(update).toMatchObject({ status: 'following', preview: { sequence: 2, text: 'draft grows' } })
  expect(update.archive).toBeUndefined()
  expect(archive).toHaveBeenCalledTimes(1)
  expect(lease.isHeld()).toBe(true)
  lease.release()
  expect(await request(update.cursor)).toEqual({ status: 'ended' })
})

it('follows checkpoints from an older writer and never projects stale, corrupt or oversized data', async () => {
  writeFileSync(lock, JSON.stringify({ pid: process.pid, token: 'current' }))
  const first = await request()
  expect(first.preview).toBeNull()
  writeFileSync(session, 'user and answer')
  const updated = await request(first.cursor)
  expect(updated.archive.page.rows).toEqual(['user and answer'])
  const frame = { version: 1, token: 'current', sessionId: 's', sequence: 1, ...display }
  for (const contents of ['{', JSON.stringify({ ...frame, token: 'stale' }),
    JSON.stringify({ ...frame, sessionId: 'other' }), JSON.stringify({ ...frame, text: 'x'.repeat(512 * 1024) })]) {
    writeFileSync(live, contents)
    expect((await request(updated.cursor)).preview).toBeNull()
  }
  expect(archive).toHaveBeenCalledTimes(2)
})

it('discards a read spanning a same-PID lease replacement, a checkpoint, or a local takeover', async () => {
  writeFileSync(lock, JSON.stringify({ pid: process.pid, token: 'first' }))
  archive.mockImplementationOnce(async () => {
    writeFileSync(lock, JSON.stringify({ pid: process.pid, token: 'next' }))
    return { page: 'old' }
  })
  expect(await request()).toEqual({ status: 'retry' })
  archive.mockImplementationOnce(async () => { writeFileSync(session, 'newer'); return { page: 'old' } })
  expect(await request()).toEqual({ status: 'retry' })
  archive.mockImplementationOnce(async () => { local = true; return { page: 'old' } })
  expect(await request()).toEqual({ status: 'ended' })
})

it('never starts a writer, trusts a dead PID, or accepts a path in place of the session id', async () => {
  await expect(read({ sessionId: '../wrong' })).rejects.toThrow('无效')
  expect(await request()).toEqual({ status: 'ended' })
  expect(existsSync(lock)).toBe(false)
  writeFileSync(lock, JSON.stringify({ pid: 2147483647, token: 'old' }))
  writeFileSync(live, JSON.stringify({ version: 1, token: 'old', sessionId: 's', sequence: 9, ...display }))
  expect(await request()).toEqual({ status: 'ended' })
  expect(existsSync(lock)).toBe(true) // a reader doesn't reclaim orphan locks either
  expect(archive).not.toHaveBeenCalled()
})
