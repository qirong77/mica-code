import { describe, expect, it } from 'vitest'
import { resolveHostRole, shouldReplaceHostForRole } from './chat-host-role'

describe('resolveHostRole', () => {
  it('uses an explicit composer role before any persisted value', () => {
    expect(
      resolveHostRole({
        explicitRole: '项目开发',
        sessionRole: '项目维护',
        storedRole: 'reviewer'
      })
    ).toBe('项目开发')
  })

  it('reuses the role already fetched with the cloud workspace', () => {
    expect(resolveHostRole({ sessionRole: '项目开发', storedRole: 'reviewer' })).toBe('项目开发')
  })

  it('falls back to the stored local session role and then default', () => {
    expect(resolveHostRole({ storedRole: '项目维护' })).toBe('项目维护')
    expect(resolveHostRole()).toBe('default')
  })

  it('treats blank role names as absent', () => {
    expect(resolveHostRole({ explicitRole: ' ', sessionRole: '', storedRole: '  ' })).toBe('default')
  })
})

describe('shouldReplaceHostForRole', () => {
  it('never replaces a live host for a panel read without an explicit role', () => {
    // 草稿会话的 sessionRole 恒为占位 default：刚选完角色发出去的那轮还在握手，
    // 面板轮询不能用它把新起的角色宿主拆掉。
    expect(shouldReplaceHostForRole({ explicitRole: '', hostRole: '需求开发', running: false })).toBe(
      false
    )
    expect(shouldReplaceHostForRole({ hostRole: '需求开发', running: false })).toBe(false)
  })

  it('replaces an idle host when the request explicitly asks for another role', () => {
    expect(
      shouldReplaceHostForRole({ explicitRole: '需求开发', hostRole: 'default', running: false })
    ).toBe(true)
  })

  it('keeps the host when the role matches or a turn is running', () => {
    expect(
      shouldReplaceHostForRole({ explicitRole: '需求开发', hostRole: '需求开发', running: false })
    ).toBe(false)
    expect(
      shouldReplaceHostForRole({ explicitRole: '需求开发', hostRole: 'default', running: true })
    ).toBe(false)
  })

  it('keeps a host that is still completing its cloud handshake', () => {
    expect(
      shouldReplaceHostForRole({
        explicitRole: '需求开发',
        hostRole: 'default',
        running: false,
        starting: true
      })
    ).toBe(false)
  })
})
