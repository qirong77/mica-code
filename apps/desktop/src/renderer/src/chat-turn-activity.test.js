import { describe, expect, it } from 'bun:test'
import {
  findTurnToolIndex,
  groupActivityRounds,
  mergeTurnThinking,
  planThinkingFlow,
  roundLabel,
  roundSwitchLabel,
  thinkingBlockAnchors,
  turnActivitySettledAt
} from './chat-turn-activity'

const user = (id, turnId) => ({ id, role: 'user', kind: 'message', text: id, turnId })
const answer = (id, turnId) => ({ id, role: 'assistant', kind: 'message', text: id, turnId })
const thinking = (id, turnId, text = id) => ({ id, kind: 'reasoning', text, turnId, updatedAt: 10 })
const tool = (id, turnId, status = 'completed', finishedAt = 20) => ({
  id,
  kind: 'tool',
  turnId,
  tool: { tool: 'read_file', status, startedAt: 5, finishedAt }
})

const shape = (rounds) => rounds.map((round) => `${round.label}:${round.messages.length}`)

describe('turn log rounds', () => {
  it('同名工具调用只更新本轮，缺失 step_start 的重放也不能改写旧轮次', () => {
    const write = (turnId) => ({ kind: 'tool', turnId, tool: { tool: 'todo_write', callID: '1' } })
    const rows = [write('t1')]
    expect(findTurnToolIndex(rows, 't2', '1')).toBe(-1)
    rows.push(write('t2'))
    expect(findTurnToolIndex(rows, 't2', '1')).toBe(1)
    expect(findTurnToolIndex(rows, null, '1')).toBe(-1)
    rows.push(write(undefined))
    expect(findTurnToolIndex(rows, null, '1')).toBe(2)
  })

  it('anchors the thinking footnote on the last assistant reply of its turn', () => {
    const rows = [
      user('u1', 't1'),
      answer('a1', 't1'),
      thinking('r1', 't1'),
      user('u2', 't2'),
      answer('a2', 't2')
    ]
    const anchors = thinkingBlockAnchors(rows)
    expect(anchors.get('t1')).toBe(rows[1])
    expect(anchors.get('t2')).toBe(rows[4])
    // 用户消息与通知都不是回复：轮次的 turnId 只落在它们身上时不能当落点，否则
    // 思考块会被插在用户消息与回复之间。这种轮次由回复流最底部承担。
    const onlyUser = user('u3', 't3')
    expect(thinkingBlockAnchors([onlyUser]).get('t3')).toBeUndefined()
    const notice = { id: 'n1', kind: 'notice', role: 'notice', text: 'x', turnId: 't4' }
    expect(thinkingBlockAnchors([notice]).get('t4')).toBeUndefined()
  })

  it('groups activity rows by turn and keeps dialogue rows out', () => {
    const rounds = groupActivityRounds([
      user('u1', 't1'),
      thinking('r1', 't1'),
      tool('c1', 't1'),
      answer('a1', 't1'),
      user('u2', 't2'),
      thinking('r2', 't2'),
      tool('c2', 't2')
    ])
    expect(shape(rounds)).toEqual(['轮次一:2', '轮次二:2'])
    expect(rounds.map((round) => round.key)).toEqual(['t1', 't2'])
  })

  it('keeps rows without a turn key as their own round', () => {
    // 重放缓冲被挤掉时拿不到 step_start：这些行单独成组，不会挤进别的轮次。
    const rounds = groupActivityRounds([thinking('r1', null), thinking('r2', 't2')])
    expect(rounds.map((round) => round.key)).toEqual(['', 't2'])
  })

  it('keeps only the newest rounds so the dock does not grow forever', () => {
    const messages = []
    for (let index = 1; index <= 9; index += 1) messages.push(thinking(`r${index}`, `t${index}`))
    const rounds = groupActivityRounds(messages, { limit: 3 })
    expect(rounds.map((round) => round.key)).toEqual(['t7', 't8', 't9'])
    expect(shape(rounds)).toEqual(['轮次一:1', '轮次二:1', '轮次三:1'])
  })

  it('labels rounds by their position in the dock', () => {
    expect(roundLabel(1)).toBe('轮次一')
    expect(roundLabel(12)).toBe('轮次12')
  })

  it('names the round the switch stands for', () => {
    // 开关上的位置与「轮次N」同一套数字：都只说停靠区里的第几轮。
    expect(roundSwitchLabel(1, true)).toBe('正在进行第一轮思考')
    expect(roundSwitchLabel(5, true)).toBe('正在进行第五轮思考')
    expect(roundSwitchLabel(12, true)).toBe('正在进行第12轮思考')
    // 回合收尾后停靠区还留着上一轮，这时候不能仍说「正在进行」。
    expect(roundSwitchLabel(1, false)).toBe('共一轮思考')
  })

  it('reports when a round settled so elapsed time stops growing', () => {
    expect(turnActivitySettledAt([thinking('r1', 't1'), tool('c1', 't1', 'completed', 42)])).toBe(
      42
    )
    expect(turnActivitySettledAt([thinking('r1', 't1')])).toBe(10)
    expect(turnActivitySettledAt([])).toBeNull()
  })
})

describe('merged thinking blocks', () => {
  it('keeps the chronological order of thinking and tool calls', () => {
    const messages = [
      thinking('r1', 't1', '先看现状'),
      tool('c1', 't1'),
      thinking('r2', 't1', '再看调用点'),
      tool('c2', 't1'),
      thinking('r3', 't1', '结论')
    ]
    const rows = mergeTurnThinking(messages)
    // 每段思考各自留在工具行之间，不跨工具行合并（否则工具行会被挤到末尾）。
    expect(rows.map((row) => row.id)).toEqual(['r1', 'c1', 'r2', 'c2', 'r3'])
    expect(rows.map((row) => row.text)).toEqual(['先看现状', undefined, '再看调用点', undefined, '结论'])
  })

  it('joins adjacent segments of the same turn', () => {
    const messages = [thinking('r1', 't1', 'A'), thinking('r2', 't1', 'B'), tool('c1', 't1')]
    expect(mergeTurnThinking(messages).map((row) => `${row.id}:${row.text}`)).toEqual([
      'r1:A\n\nB',
      'c1:undefined'
    ])
  })

  it('keeps turns apart and folds an empty segment into its neighbour', () => {
    const messages = [
      thinking('r1', 't1', 'A'),
      thinking('r2', 't2', 'B'),
      thinking('r3', 't1', ''),
      thinking('r4', 't1', 'C')
    ]
    expect(mergeTurnThinking(messages).map((row) => `${row.id}:${row.text}`)).toEqual([
      'r1:A',
      'r2:B',
      'r3:C'
    ])
  })

  it('keeps the growing segment in the merged text while it streams', () => {
    const messages = [thinking('r1', 't1', '第一段'), thinking('r2', 't1', '第二段在长')]
    const grown = [messages[0], { ...messages[1], text: '第二段在长，还在长' }]
    expect(mergeTurnThinking(grown)[0].text).toBe('第一段\n\n第二段在长，还在长')
  })
})

describe('thinking flow', () => {
  const dialogues = (messages) => messages.filter((message) => message.kind === 'message')
  const flow = (messages, options) =>
    planThinkingFlow(dialogues(messages), {
      rounds: groupActivityRounds(messages),
      ...options
    })
  const blocks = (rows) => rows.filter((row) => row.type === 'thinking')
  const keys = (rows) => blocks(rows).map((row) => row.round.key)

  it('keeps one live block before reasoning arrives and for tool-only frames', () => {
    const options = { following: true, thinkingRunning: true, liveTurnKey: 'child:2' }
    const old = [thinking('old', 'child:1', '之前的思考', { resumableThinking: true })]
    expect(blocks(flow(old, options))).toMatchObject([
      { round: { key: 'child:2', messages: [] }, running: true, collapsed: false }
    ])
    const call = { id: 'call', turnId: 'child:2', kind: 'tool', tool: { status: 'running' } }
    expect(blocks(flow([...old, call], options))).toMatchObject([
      { round: { messages: [call] }, running: true }
    ])
    expect(blocks(flow([call], { thinkingRunning: false }))).toHaveLength(0)
  })

  it('keeps one block in the flow while a turn runs', () => {
    // 历史里恢复的中断思考自成一轮（键是 `interrupted-…`），谁都没有这个 turnId，
    // 所以它永远挂不上脚注。再给正在跑的那一轮挂一个块，界面上就是上下两段原文：
    // 上面 `Thought`、下面 `Thinking`。
    const messages = [
      user('u1', undefined),
      answer('a1', undefined),
      thinking('r1', 'interrupted-session', '老思考', { resumableThinking: true }),
      user('u2', undefined),
      thinking('r2', 's:123')
    ]
    const rows = flow(messages, { thinkingRunning: true, liveTurnKey: 's:123' })
    expect(keys(rows)).toEqual(['s:123'])
    expect(blocks(rows)[0]).toMatchObject({ running: true, latest: true, collapsed: false })
  })

  it('moves a settled round into the reply footer', () => {
    const messages = [
      user('u1', 't1'),
      thinking('r1', 't1'),
      answer('a1', 't1'),
      user('u2', 't2'),
      thinking('r2', 't2')
    ]
    const rows = flow(messages, { thinkingRunning: true, liveTurnKey: 't2' })
    expect(
      rows.filter((row) => row.type === 'message' && row.footnote).map((row) => row.message.id)
    ).toEqual(['a1'])
    expect(keys(rows)).toEqual(['t2'])
  })

  it('keeps the block for a round that has no reply to anchor it', () => {
    const messages = [user('u1', 't1'), { ...thinking('r1', 't1', 'x'), resumableThinking: true }]
    const rows = flow(messages, { thinkingRunning: false })
    expect(keys(rows)).toEqual(['t1'])
    expect(blocks(rows)[0]).toMatchObject({ running: false, latest: true, collapsed: true })
  })

  it('keeps the entry for the interrupted thinking next to a settled turn', () => {
    const messages = [
      user('u1', 't1'),
      thinking('r1', 't1'),
      answer('a1', 't1'),
      { ...thinking('r2', 'interrupted-session', 'x'), resumableThinking: true }
    ]
    const rows = flow(messages, { thinkingRunning: false })
    // 已回复的轮次收进脚注，剩下那份中断的思考占流里这一行——两个块不会同时出现。
    expect(keys(rows)).toEqual(['interrupted-session'])
    expect(rows.filter((row) => row.type === 'message' && row.footnote)).toHaveLength(1)
  })

  it('waits for the new turn before hanging a block under the running label', () => {
    // 新一轮刚开跑、还没有自己的活动：不能把上一轮原文挂到「Thinking」下面。
    const messages = [user('u1', 't1'), thinking('r1', 't1'), answer('a1', 't1'), user('u2', 't2')]
    const rows = flow(messages, { thinkingRunning: true, liveTurnKey: 't2' })
    expect(blocks(rows)).toHaveLength(0)
    expect(rows.filter((row) => row.type === 'message' && row.footnote)).toHaveLength(1)
  })

  it('opens a settled round as a panel instead of a second block', () => {
    const messages = [user('u1', 't1'), thinking('r1', 't1'), answer('a1', 't1')]
    const rows = flow(messages, { thinkingRunning: false, openKey: 't1' })
    expect(blocks(rows)).toHaveLength(1)
    expect(blocks(rows)[0]).toMatchObject({ panel: true, running: false })
  })

  it('keeps the running block open when the checkpoint sits in its own round', () => {
    // 跑到一半重连时，历史里那份 checkpoint 行没有 turnId，自成一轮；这一轮的实时
    // 思考仍要摊开显示，别收成一行「Thinking」。
    const messages = [
      user('u1', 's:1'),
      thinking('r1', 's:1'),
      { ...thinking('ck', null, 'checkpoint'), resumableThinking: true, activeCheckpoint: true }
    ]
    const rows = flow(messages, { thinkingRunning: true, liveTurnKey: 's:1' })
    expect(blocks(rows)).toHaveLength(1)
    expect(blocks(rows)[0]).toMatchObject({ running: true, collapsed: false })
  })

  it('keeps the flow block at the very bottom when the round key only sits on the user row', () => {
    // 重连接管时存档行带的是持久化轮次键、实时回复带的是宿主事件里的另一个轮次键：
    // 「这一轮的思考」只对得上用户消息那一行，回复行对不上。块也不能插到那两行之间。
    const messages = [
      user('u1', 'archived:1'),
      { ...thinking('r0', 'archived:1', '存档的 checkpoint'), resumableThinking: true },
      thinking('r1', 'live:1', '实时思考'),
      answer('a1', 'live:1'),
      answer('a2', 'live:1')
    ]
    const rows = flow(messages, { thinkingRunning: false })
    expect(
      rows.map((row) => (row.type === 'thinking' ? `block:${row.round.key}` : row.message.id))
    ).toEqual(['u1', 'a1', 'a2', 'block:archived:1'])
    // 实时那一轮照旧把入口收进回复脚注。
    expect(
      rows.filter((row) => row.type === 'message' && row.footnote).map((row) => row.message.id)
    ).toEqual(['a2'])
  })
})
