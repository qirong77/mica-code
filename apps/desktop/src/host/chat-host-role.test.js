import { describe, expect, it } from 'vitest'
import { resolveHostRole } from './chat-host-role'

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
