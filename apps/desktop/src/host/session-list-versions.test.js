import { describe, expect, it } from 'bun:test'
import { createSessionListVersions } from './session-list-versions.js'
import { liveSessionRowState } from '../renderer/src/session-state.js'
import { applySessionListUpdate, withSessionLeases } from '../renderer/src/session-list-update.js'

const row = (id, extra = {}) => ({
  id,
  title: `会话 ${id}`,
  cwd: '/project',
  updatedAtMs: 1,
  ...extra
})

describe('session index versions', () => {
  it('sends only positions for a small change, insertion and deletion in a long list', () => {
    const list = createSessionListVersions()
    const previous = Array.from({ length: 2700 }, (_, i) => row(`session-${i}`))
    const { etag } = list(previous)
    const expected = [
      row('session-999', { title: 'new' }),
      ...previous.slice(1, 999),
      row('new'),
      ...previous.slice(1000)
    ]
    const options = { since: etag, delta: true, compactOrder: true }
    const patch = list(expected, options)
    expect(patch.positions).toEqual([0, 999])
    expect(patch.order).toBeUndefined()
    expect(JSON.stringify(patch).length).toBeLessThan(500)
    const next = applySessionListUpdate(previous, patch, etag)
    expect(next).toEqual(expected)
    expect(next[3]).toBe(previous[3])
    for (const positions of [[1], [0, 0], [1, 0], [0, 2700], [-1, 1], [1, 2.5]]) {
      expect(applySessionListUpdate(previous, { ...patch, positions }, etag)).toBeNull()
    }
    expect(applySessionListUpdate(previous, { ...patch, total: 3 }, etag)).toBeNull()
    expect(applySessionListUpdate(previous, patch, 'old')).toBeNull()
    const sorted = [...expected].reverse()
    const fullOrder = list(sorted, options)
    expect(fullOrder.order).toHaveLength(2700)
    expect(applySessionListUpdate(previous, fullOrder, etag)).toEqual(sorted)
  })

  it('lights a child on a warm list and keeps a stale directory delta from reviving it', () => {
    const rows = [row('parent'), row('child', { parentSessionId: 'parent' }), row('idle')]
    const list = createSessionListVersions()
    const first = list(rows)
    const running = withSessionLeases(rows, new Set(['child']))
    expect(liveSessionRowState(running[1])).toBe('running')
    expect(running[0]).toBe(rows[0])
    expect(rows[1].remoteRunning).toBeUndefined()
    const update = list(running, { since: first.etag, delta: true })
    const base = applySessionListUpdate(rows, update, first.etag)
    expect(liveSessionRowState(withSessionLeases(base, new Set())[1])).toBeNull()
    expect(base[1].remoteRunning).toBe(true)
  })

  it('shows awaiting from the cloud lease index and drops it when the turn releases', () => {
    const rows = [row('a'), row('b')]
    const asked = withSessionLeases(rows, new Set(['a', 'b']), new Set(['a']))
    expect(liveSessionRowState(asked[0])).toBe('awaiting')
    expect(liveSessionRowState(asked[1])).toBe('running')
    const answered = withSessionLeases(asked, new Set(['a', 'b']), new Set())
    expect(liveSessionRowState(answered[0])).toBe('running')
    const done = withSessionLeases(answered, new Set(), new Set())
    expect(liveSessionRowState(done[0])).toBeNull()
  })

  it('sends a full initial index and no data for an unchanged version', () => {
    const list = createSessionListVersions()
    const rows = [row('a'), row('b')]
    const first = list(rows, { delta: true })
    expect(first.delta).toBe(false)
    expect(first.sessions).toBe(rows)
    expect(list(rows, { since: first.etag, delta: true })).toEqual({
      sessions: [],
      etag: first.etag,
      unchanged: true
    })
  })

  it('transfers only the changed record while preserving unchanged client row references', () => {
    const list = createSessionListVersions()
    const rows = Array.from({ length: 1000 }, (_, index) => row(String(index)))
    const first = list(rows)
    const nextRows = [
      row('500', { updatedAtMs: 2, awaiting: true }),
      ...rows.filter((r) => r.id !== '500')
    ]
    const update = list(nextRows, { since: first.etag, delta: true })
    expect(update.delta).toBe(true)
    expect(update.sessions).toHaveLength(1)
    expect(update.removed).toEqual([])
    const merged = applySessionListUpdate(rows, update, first.etag)
    expect(merged).toEqual(nextRows)
    expect(merged[1]).toBe(rows[0])
    expect(Buffer.byteLength(JSON.stringify(update))).toBeLessThan(
      Buffer.byteLength(JSON.stringify(nextRows)) / 5
    )
  })

  it('handles additions, deletions, sorting and nested metadata across skipped versions', () => {
    const list = createSessionListVersions()
    const rows = [row('a'), row('b'), row('c'), row('d'), row('e')]
    const first = list(rows)
    list([row('c', { metadata: { running: true } }), ...rows.filter((r) => r.id !== 'c')])
    const expected = [row('f'), rows[3], rows[1], rows[0], rows[4]]
    const update = list(expected, { delta: true, since: first.etag })
    expect(update.delta).toBe(true)
    expect(update.removed).toEqual(['c'])
    expect(applySessionListUpdate(rows, update, first.etag)).toEqual(expected)
    const empty = list([], { delta: true, since: update.etag })
    expect(applySessionListUpdate(expected, empty, update.etag)).toEqual([])
  })

  it('sends the complete current index when the baseline expired or the runtime restarted', () => {
    const list = createSessionListVersions({ maxVersions: 2, generation: 'old' })
    const first = list([row('a')])
    list([row('b')])
    const current = [row('c')]
    const expired = list(current, { since: first.etag, delta: true })
    expect(expired.delta).toBe(false)
    expect(expired.sessions).toBe(current)
    const restarted = createSessionListVersions({ generation: 'new' })(current, {
      since: expired.etag,
      delta: true
    })
    expect(restarted.delta).toBe(false)
    expect(restarted.etag).not.toBe(expired.etag)
  })

  it('keeps callers that need a complete index explicit, and avoids large patches', () => {
    const list = createSessionListVersions()
    const first = list([row('a'), row('b'), row('c')])
    const rows = [row('a', { title: 'renamed' }), row('b'), row('c')]
    expect(list(rows, { since: first.etag }).sessions).toBe(rows)
    const replaced = [row('x'), row('y'), row('z')]
    expect(list(replaced, { since: first.etag, delta: true }).delta).toBe(false)
  })

  it('rejects a mismatched or incomplete delta instead of erasing other sessions', () => {
    const previous = [row('a'), row('b')]
    const patch = { delta: true, baseEtag: '1', sessions: [], removed: [], order: ['b', 'a'] }
    expect(applySessionListUpdate(previous, patch, 'wrong')).toBeNull()
    expect(applySessionListUpdate(previous, { ...patch, order: ['a'] }, '1')).toBeNull()
    expect(applySessionListUpdate(previous, { ...patch, order: ['a', 'a'] }, '1')).toBeNull()
    expect(applySessionListUpdate(previous, { ...patch, order: ['a', 'unknown'] }, '1')).toBeNull()
    expect(applySessionListUpdate(previous, { unchanged: true }, '1')).toBe(previous)
  })
})
