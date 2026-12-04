import { expect, it } from 'bun:test'
import { composerReadonlyReason } from './composer-readonly'

it('lets a session this window owns stay writable', () => {
  expect(composerReadonlyReason()).toBeNull()
  expect(composerReadonlyReason({ foreignLabel: '', nestedSession: false })).toBeNull()
})

it('explains that a session from another machine can only be continued there', () => {
  expect(composerReadonlyReason({ foreignLabel: '书房的 iMac' })).toBe(
    '这条会话属于「书房的 iMac」，不能在这里继续'
  )
})

it('names the parent session as the place to continue a derived session', () => {
  expect(composerReadonlyReason({ nestedSession: true })).toBe('这是派生会话，只能在父会话里继续')
})

// 别的问题（别的机器 + 派生）同时成立时说外机那条：它还牵着归属，比「派生」更该先知道。
it('prefers the foreign-machine reason when both apply', () => {
  expect(composerReadonlyReason({ foreignLabel: '单位的 Mac mini', nestedSession: true })).toBe(
    '这条会话属于「单位的 Mac mini」，不能在这里继续'
  )
})
