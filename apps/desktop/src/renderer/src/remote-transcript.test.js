import { expect, test } from 'bun:test'
import { remoteRows, remoteSendBlock } from './remote-transcript.js'

const turn = (seq, payload) => ({ seq, payload })

test('流式正文合并成同一行，位置停在第一次出现的地方', () => {
  const rows = remoteRows([
    turn('1', { kind: 'turn.local', text: '你好' }),
    turn('2', { kind: 'turn.event', requestId: 'r1', event: { type: 'item.updated', item: { id: 'a', type: 'agent_message', text: '你' } } }),
    turn('3', { kind: 'turn.event', requestId: 'r1', event: { type: 'item.updated', item: { id: 'a', type: 'agent_message', text: '你好' } } }),
    turn('4', { kind: 'turn.done', status: 'ok' }),
  ])
  expect(rows.map((row) => [row.kind, row.text])).toEqual([
    ['user', '你好'],
    ['agent', '你好'],
    ['done', '这一轮完成'],
  ])
})

test('命令条目带退出码与输出，失败时是 error', () => {
  const rows = remoteRows([
    turn('1', {
      kind: 'turn.event',
      requestId: 'r2',
      event: { type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: 'bun test', status: 'failed', exit_code: 1, aggregated_output: 'FAIL' } },
    }),
  ])
  expect(rows[0]).toMatchObject({ kind: 'error', text: 'bun test', sub: 'failed · 退出码 1\nFAIL' })
})

test('报错与提示各自成行，空条目被丢掉', () => {
  const rows = remoteRows([
    turn('1', { kind: 'turn.events', requestId: 'r3', events: [{ type: 'warning', message: '慢' }, { type: 'item.updated', item: { id: 'x', type: 'agent_message', text: '' } }] }),
    turn('2', { kind: 'turn.event', requestId: 'r3', event: { type: 'turn.failed', message: '炸了' } }),
  ])
  expect(rows.map((row) => [row.kind, row.text])).toEqual([
    ['notice', '慢'],
    ['error', '炸了'],
  ])
})

test('发不出去的时候给出原因', () => {
  expect(remoteSendBlock(null)).toBe('还没连上那台电脑')
  expect(remoteSendBlock({ peerOnline: false })).toBe('那台电脑现在不在线')
  expect(remoteSendBlock({ ready: false })).toBe('那台电脑还在准备这条会话')
  expect(remoteSendBlock({ pending: true })).toBe('那一轮还在跑，等它结束或者先中止')
  expect(remoteSendBlock({ ready: true, peerOnline: true })).toBe('')
})
