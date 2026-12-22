import { describe, expect, it } from 'bun:test'
import {
  collectGroupStates,
  dismissSessionInterruptions,
  draftMarkers,
  draftTitles,
  isSubagentSession,
  liveSessionRowState,
  mergeRowStates,
  runningTerminalSessions,
  sameSessionSnapshot
} from './session-state'

describe('draftMarkers', () => {
  it('marks the nodes whose unsent text is non-empty', () => {
    expect([...draftMarkers({ a: 'hello' })]).toEqual(['a'])
    // 空白文本不算未发送内容（输入几个空格就亮图标没有意义）
    expect([...draftMarkers({ a: '   \n' })]).toEqual([])
    expect([...draftMarkers({ a: 'x', b: 'y' })]).toEqual(['a', 'b'])
    expect([...draftMarkers(null)]).toEqual([])
  })

  it('keeps the same reference when the members are unchanged, so the sidebar does not rerender', () => {
    const markers = draftMarkers({ a: 'x' })
    expect(draftMarkers({ a: 'yy' }, markers)).toBe(markers)
    expect(draftMarkers({ a: 'x', b: '' }, markers)).toBe(markers)
    expect(draftMarkers({ a: 'x', b: 'y' }, markers)).not.toBe(markers)
  })
})

describe('draftTitles', () => {
  it('updates only unbound conversations and restores the default when cleared', () => {
    const nodes = [
      { id: 'new', type: 'terminal' },
      { id: 'existing', type: 'terminal', sessionId: 's1' }
    ]
    const titles = draftTitles(nodes, { new: '  hello\n world ', existing: 'reply' })
    expect(titles).toEqual({ new: 'hello world' })
    expect(draftTitles(nodes, { new: 'hello world', existing: 'changed' }, titles)).toBe(titles)
    expect(draftTitles(nodes, { new: '   ' }, titles)).toEqual({})
    expect(draftTitles([{ ...nodes[0], sessionId: 's2' }], { new: 'hello' }, titles)).toEqual({})
  })
})

describe('runningTerminalSessions', () => {
  const terms = [
    { id: 'rt-1', sessionId: 's1' },
    { id: 'rt-2', sessionId: 's1' },
    { id: 'rt-3', sessionId: 's2' },
    { id: 'rt-4', sessionId: null }
  ]

  it('marks a session when one of its terminals runs a foreground process', () => {
    expect(runningTerminalSessions(terms, { 'rt-2': { processRunning: true } })).toEqual(
      new Set(['s1'])
    )
  })

  it('ignores agent turns and terminals without an owning session', () => {
    expect(
      runningTerminalSessions(terms, {
        'rt-3': { running: true, agentRunning: true, processRunning: false },
        'rt-4': { processRunning: true }
      })
    ).toEqual(new Set())
  })

  it('drops the mark once the process exits', () => {
    expect(
      runningTerminalSessions([{ id: 'rt-1', sessionId: 's1' }], {
        'rt-1': { processRunning: false }
      })
    ).toEqual(new Set())
  })
})

describe('liveSessionRowState', () => {
  it('puts「等你选」above every other activity, including running', () => {
    // 这一轮卡在等用户动手：比「正在跑」更该让人点进去。
    expect(liveSessionRowState({ awaiting: true })).toBe('awaiting')
    expect(
      liveSessionRowState({ awaiting: true, notificationState: { running: true }, remoteRunning: true })
    ).toBe('awaiting')
    // 标记不在时一切照旧。
    expect(liveSessionRowState({ awaiting: false, notificationState: { running: true } })).toBe(
      'running'
    )
    // 折叠容器替里面的行显示状态时也要能上浮。
    expect(mergeRowStates(['unread', 'running', 'awaiting'])).toBe('awaiting')
    expect(mergeRowStates(['unread', 'running'])).toBe('running')
  })

  it('only reports activity received from the current app process', () => {
    expect(liveSessionRowState({})).toBeNull()
    expect(liveSessionRowState({ notificationState: { unread: true, running: false } })).toBe(
      'unread'
    )
    expect(liveSessionRowState({ notificationState: { unread: false, running: true } })).toBe(
      'running'
    )
    expect(liveSessionRowState({ notificationState: { unread: true, running: true } })).toBe(
      'running'
    )
    expect(liveSessionRowState({ notificationState: null })).toBeNull()
  })

  it('turns red when the last turn errored, before its result is read', () => {
    expect(
      liveSessionRowState({
        notificationState: { unread: true, running: false, lastType: 'turn.error' }
      })
    ).toBe('error')
    expect(
      liveSessionRowState({
        notificationState: { unread: false, running: false, lastType: 'turn.error' }
      })
    ).toBeNull()
  })

  it('keeps a user-requested abort on the unread dot', () => {
    expect(
      liveSessionRowState({
        notificationState: { unread: true, running: false, lastType: 'turn.aborted' }
      })
    ).toBe('unread')
  })

  it('turns red for a session the host marked as interrupted', () => {
    expect(liveSessionRowState({ interrupted: true })).toBe('error')
    // running 只是没跑完的一种，恢复运行后绿点优先。
    expect(liveSessionRowState({ interrupted: true, notificationState: { running: true } })).toBe(
      'running'
    )
    // 红点比同一次事件带来的未读更值得看，不能被蓝色盖掉。
    expect(liveSessionRowState({ interrupted: true, notificationState: { unread: true } })).toBe(
      'error'
    )
  })

  it('breathes green for a turn another window or runtime is holding the lease for', () => {
    expect(liveSessionRowState({ remoteRunning: true })).toBe('running')
    // 别处正在跑比上一轮的错误更贴近现状：这条会话现在确实在动。
    expect(
      liveSessionRowState({ remoteRunning: true, notificationState: { lastType: 'turn.error' } })
    ).toBe('running')
    expect(liveSessionRowState({ remoteRunning: true, notificationState: { unread: true } })).toBe(
      'running'
    )
    expect(liveSessionRowState({ remoteRunning: false })).toBe(null)
  })

  it('子代理行跑完不亮未读，只留运行中与报错', () => {
    // 模型派出去的活跟用户无关：完成后的未读蓝点 / 短闪一律不显示。
    expect(
      liveSessionRowState({
        subagent: true,
        notificationState: { unread: true, running: false, lastType: 'turn.completed' }
      })
    ).toBeNull()
    expect(liveSessionRowState({ subagent: true })).toBeNull()
    // 在跑是绿的，报错是红的。
    expect(liveSessionRowState({ subagent: true, remoteRunning: true })).toBe('running')
    expect(liveSessionRowState({ subagent: true, interrupted: true })).toBe('error')
    expect(
      liveSessionRowState({
        subagent: true,
        notificationState: { unread: true, running: false, lastType: 'turn.error' }
      })
    ).toBe('error')
    // 子代理卡在问用户要答案时仍然照常亮 ask 点。
    expect(liveSessionRowState({ subagent: true, awaiting: true })).toBe('awaiting')
  })

  it('只把没有 forkedFromSessionId 的 parentSessionId 行认作子代理', () => {
    expect(isSubagentSession({ parentSessionId: 'parent' })).toBe(true)
    expect(isSubagentSession({ parentSessionId: 'parent', forkedFromSessionId: 'source' })).toBe(
      false
    )
    expect(isSubagentSession({})).toBe(false)
    expect(isSubagentSession(null)).toBe(false)
  })
})

describe('dismissSessionInterruptions', () => {
  it('dismisses only the acknowledged interruption and shows a later one', () => {
    const sessions = [
      { id: 'a', interrupted: true, updatedAtMs: 10 },
      { id: 'b', interrupted: true, updatedAtMs: 20 },
      { id: 'c', interrupted: true, updatedAtMs: 30 }
    ]
    const displayed = dismissSessionInterruptions(sessions, { a: 10, b: 19 })
    expect(displayed.map((row) => row.interrupted)).toEqual([false, true, true])
    expect(sessions[0].interrupted).toBe(true)
    expect(liveSessionRowState({ interrupted: displayed[0].interrupted })).toBeNull()
  })
})

describe('mergeRowStates', () => {
  it('reports nothing when no row inside has anything to say', () => {
    expect(mergeRowStates([])).toBeNull()
    expect(mergeRowStates([null, undefined, null])).toBeNull()
  })

  it('ranks running above unread, same as the row dot', () => {
    expect(mergeRowStates(['unread', 'running'])).toBe('running')
    expect(mergeRowStates([null, 'unread', null])).toBe('unread')
  })

  it('never floats a failed turn up to a collapsed ancestor', () => {
    expect(mergeRowStates(['error'])).toBeNull()
    expect(mergeRowStates(['error', 'unread'])).toBe('unread')
    expect(mergeRowStates(['error', 'running'])).toBe('running')
  })
})

describe('collectGroupStates', () => {
  const projects = {
    groups: [
      { id: 'g1', name: 'A', parentId: null },
      { id: 'g2', name: 'B', parentId: 'g1' },
      { id: 'g3', name: 'C', parentId: null }
    ],
    assignments: {}
  }
  const row = (id, state) => ({ id, state })
  const stateOf = (item) => item.state

  it('merges the whole subtree so a collapsed parent can speak for hidden rows', () => {
    const states = collectGroupStates({
      projects,
      sessionsByGroup: new Map([
        ['g1', [row('s1', 'unread')]],
        ['g2', [row('s2', 'running')]],
        ['g3', [row('s3', 'error')]]
      ]),
      draftsByGroup: new Map(),
      stateOfSession: stateOf,
      stateOfDraft: stateOf
    })
    expect(states.get('g1')).toBe('running')
    expect(states.get('g2')).toBe('running')
    // 兄弟分组之间不互相污染，且失败会话不上浮到容器
    expect(states.get('g3')).toBeNull()
  })

  it('keeps empty groups empty instead of borrowing a sibling activity', () => {
    const states = collectGroupStates({
      projects,
      sessionsByGroup: new Map([['g1', [row('s1', 'running')]]]),
      draftsByGroup: new Map(),
      stateOfSession: stateOf,
      stateOfDraft: stateOf
    })
    expect(states.get('g2')).toBeNull()
    expect(states.get('g3')).toBeNull()
  })

  it('counts drafts in the group and asks the right callback for each kind', () => {
    const seen = []
    const states = collectGroupStates({
      projects,
      sessionsByGroup: new Map([['g1', [row('s1', null)]]]),
      draftsByGroup: new Map([['g1', [row('d1', 'unread')]]]),
      stateOfSession: (item) => {
        seen.push(`session:${item.id}`)
        return item.state
      },
      stateOfDraft: (item) => {
        seen.push(`draft:${item.id}`)
        return item.state
      }
    })
    expect(seen).toEqual(['session:s1', 'draft:d1'])
    expect(states.get('g1')).toBe('unread')
  })
})

describe('sameSessionSnapshot', () => {
  const row = (overrides = {}) => ({
    id: 's1',
    title: '标题',
    cwd: '/repo',
    updatedAtMs: 1000,
    turnState: 'completed',
    ...overrides
  })

  it('字段全等时认为没变（轮询结果可以直接丢掉）', () => {
    expect(sameSessionSnapshot([row()], [row()])).toBe(true)
  })

  it('空列表与缺失参数都算没变', () => {
    expect(sameSessionSnapshot([], [])).toBe(true)
    expect(sameSessionSnapshot(null, undefined)).toBe(true)
  })

  it('任一字段变化都算变了', () => {
    const cases = [
      { title: '新标题' },
      { cwd: '/other' },
      { parentSessionId: 'parent' },
      { updatedAtMs: 2000 },
      { turnState: 'running' },
      { interrupted: true },
      { remoteRunning: true },
      { awaiting: true }
    ]
    for (const change of cases) {
      expect(sameSessionSnapshot([row()], [row(change)])).toBe(false)
    }
  })

  it('顺序或数量变化也算变了', () => {
    expect(sameSessionSnapshot([row()], [row(), row({ id: 's2' })])).toBe(false)
    expect(sameSessionSnapshot([row(), row({ id: 's2' })], [row({ id: 's2' }), row()])).toBe(
      false
    )
  })

  it('新增会话时能立刻被发现', () => {
    const before = [row()]
    const next = [row(), row({ id: 's2', updatedAtMs: 2000 })]
    expect(sameSessionSnapshot(before, next)).toBe(false)
  })
})
