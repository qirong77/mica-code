import { describe, expect, it } from 'vitest'
import { resolvePanelRunId, resolveSessionMenuRunId } from './chat-panel-routing.js'

function run(sessionId, writable = true) {
  return {
    sessionId,
    child: { stdin: { writable } }
  }
}

describe('resolvePanelRunId', () => {
  it('reuses a live host from another node in the same session', () => {
    const runs = new Map([
      ['current-node', run('session-1', false)],
      ['session-node', run('session-1')]
    ])

    expect(resolvePanelRunId(runs, 'current-node', 'session-1')).toBe('session-node')
  })

  it('does not reuse a live host from a different session', () => {
    const runs = new Map([['other-session-node', run('session-2')]])

    expect(resolvePanelRunId(runs, 'current-node', 'session-1')).toBe('current-node')
  })

  it('falls back to the requested node when the same-session host is dead', () => {
    const runs = new Map([['dead-session-node', run('session-1', false)]])

    expect(resolvePanelRunId(runs, 'current-node', 'session-1')).toBe('current-node')
  })

  it('keeps the requested node for drafts without a session', () => {
    const runs = new Map([['session-node', run('session-1')]])

    expect(resolvePanelRunId(runs, 'draft-node', '')).toBe('draft-node')
  })
})

describe('resolveSessionMenuRunId', () => {
  it('prefers the host that serves the session over the requesting tab', () => {
    // 同一个目录里开着两条真会话：页签属于 sib，右键的是 session-1。
    expect(
      resolveSessionMenuRunId({
        requested: 'sib-node',
        sessionId: 'session-1',
        liveForSession: 'session-node',
        hasRequestedRun: true,
        requestedRunSession: 'sib'
      })
    ).toBe('session-node')
  })

  it('keeps the requesting tab when it serves the same session', () => {
    expect(
      resolveSessionMenuRunId({
        requested: 'session-node',
        sessionId: 'session-1',
        hasRequestedRun: true,
        requestedRunSession: 'session-1'
      })
    ).toBe('session-node')
  })

  it('never borrows a tab that serves another session (or is still a draft)', () => {
    const other = resolveSessionMenuRunId({
      requested: 'sib-node',
      sessionId: 'session-1',
      hasRequestedRun: true,
      requestedRunSession: 'sib'
    })
    expect(other).toBe('')
    // 页签的宿主还没绑定会话：也不能拿它压一条真会话。
    expect(
      resolveSessionMenuRunId({
        requested: 'draft-node',
        sessionId: 'session-1',
        hasRequestedRun: true,
        requestedRunSession: null
      })
    ).toBe('')
  })

  it('uses the tab id when that tab has no host yet, and keeps drafts on their own tab', () => {
    expect(
      resolveSessionMenuRunId({ requested: 'fresh-node', sessionId: 'session-1' })
    ).toBe('fresh-node')
    expect(resolveSessionMenuRunId({ requested: 'draft-node', sessionId: '' })).toBe('draft-node')
    // 侧栏右键没有页签 id：交给调用方另起一个（空串）。
    expect(resolveSessionMenuRunId({ sessionId: 'session-1' })).toBe('')
  })
})
