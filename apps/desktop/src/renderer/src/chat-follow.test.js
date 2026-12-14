import { expect, it, mock } from 'bun:test'
import { externalDisplayRows, externalTurnPhase, startExternalFollow } from './chat-follow.js'

const user = { role: 'user', text: 'hi' }
const checkpoint = { role: 'assistant', kind: 'reasoning', activeCheckpoint: true, text: 'old' }
const preview = { sequence: 1, baseRevision: 3, savedRevision: 5, text: 'draft', activity: [
  { id: 'r', kind: 'reasoning', text: 'thinking', at: 300 },
  { id: 't', kind: 'tool', name: 'read', status: 'completed', at: 400, finishedAt: 450 }
] }

it('uses the observed phase for the status line without treating a finished tool as still running', () => {
  expect(externalTurnPhase(preview, ['read'])).toBe('working')
  expect(externalTurnPhase(preview, [])).toBe('streaming')
  expect(externalTurnPhase({ ...preview, text: '' }, [])).toBe('connecting')
  expect(externalTurnPhase({ activity: preview.activity.slice(0, 1) }, [])).toBe('thinking')
})

it('keeps one stream row, replaces failed attempts, and never appends a draft to a different commit', () => {
  const history = [user, checkpoint]
  const project = (p, revision = 5) => externalDisplayRows(history, { turn: 'a', revision, preview: p })
  const first = project(preview)
  expect(first[0]).toBe(user)
  expect(first.slice(1).map(m => m.kind)).toEqual(['reasoning', 'tool', 'message'])
  expect(first[2].tool).toMatchObject({ status: 'completed', startedAt: 400, finishedAt: 450, summaryOnly: true })
  expect(first[3]).toMatchObject({ text: 'draft', done: false })
  expect(project({ ...preview, text: 'draft grows' }).at(-1).id).toBe(first[3].id)
  expect(project({ ...preview, text: '', activity: [] })).toEqual([user])
  expect(project(preview, 4).some(m => m.text === 'draft')).toBe(false)
  expect(project(preview, 6).some(m => m.text === 'draft')).toBe(false)
  expect(externalDisplayRows(history, null)).toBe(history)
  expect(history).toEqual([user, checkpoint]) // no live state in the archive/cache
})

it('discards in-flight samples after pagination and unmount; a new range needs its own base', async () => {
  let next, range = { startCursor: 'first' }, signal
  const pending = Promise.withResolvers()
  const read = mock(async () => ({ status: 'following', cursor: { turn: 'abc' }, preview }))
  const apply = mock()
  const stop = startExternalFollow({
    read, apply, range: () => range, ready: () => true, failed: mock(), ended: mock(),
    schedule(fn) { next = fn; return 1 }, cancel: mock()
  })
  await Promise.resolve()
  expect(apply).toHaveBeenCalledTimes(1)
  read.mockImplementationOnce(async (_options, s) => { signal = s; return pending.promise })
  const active = next()
  expect(read.mock.calls[1][0].since).toEqual({ turn: 'abc' })
  range = { startCursor: 'earlier' }
  pending.resolve({ status: 'following', cursor: { turn: 'stale' } })
  await active
  expect(apply).toHaveBeenCalledTimes(1)
  const late = Promise.withResolvers()
  read.mockImplementationOnce(() => late.promise)
  const last = next()
  expect(read.mock.calls[2][0]).toEqual({ since: null, from: 'earlier' })
  stop()
  expect(signal.aborted).toBe(true)
  late.resolve({ status: 'following', cursor: { turn: 'late' } })
  await last
  expect(apply).toHaveBeenCalledTimes(1)
})

it('retries a broken read from a full frame, skips hidden reads, and requests a final restore', async () => {
  let next, visible = true
  const ended = mock(), failed = mock(), apply = mock()
  const read = mock().mockResolvedValueOnce({ status: 'following', cursor: 'a', preview })
    .mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ status: 'ended' })
  const stop = startExternalFollow({ read, range: () => null, ready: () => visible, apply, ended, failed,
    schedule(fn) { next = fn; return 1 }, cancel: mock() })
  await Promise.resolve()
  await next()
  expect(failed).toHaveBeenCalledTimes(1)
  visible = false
  await next()
  expect(read).toHaveBeenCalledTimes(2)
  visible = true
  await next()
  expect(read.mock.calls[2][0].since).toBeNull()
  expect(ended).toHaveBeenCalledTimes(1)
  expect(apply).toHaveBeenCalledTimes(1)
  stop()
})
