import { expect, it } from 'bun:test'
import { composerReadonlyReason } from './composer-readonly'

it('lets a session this window owns stay writable', () => {
  expect(composerReadonlyReason()).toBeNull()
  expect(composerReadonlyReason({ foreignLabel: '' })).toBeNull()
})

it('explains that a session from another machine can only be continued there', () => {
  expect(composerReadonlyReason({ foreignLabel: '书房的 iMac' })).toBe(
    '这条会话属于「书房的 iMac」，不能在这里继续'
  )
})
