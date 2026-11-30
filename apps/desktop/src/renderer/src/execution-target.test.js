import { describe, expect, test } from 'bun:test'
import { canChangeExecutionTarget, executionTargetLabel, normalizeExecutionTarget } from './execution-target.js'

describe('execution target', () => {
  test('requires an absolute remote project target', () => {
    expect(normalizeExecutionTarget({ deviceId: 'office', cwd: ' /repo ' })).toEqual({
      deviceId: 'office',
      cwd: '/repo'
    })
    expect(normalizeExecutionTarget({ deviceId: 'office' })).toBeNull()
    expect(normalizeExecutionTarget({ cwd: '/repo' })).toBeNull()
  })

  test('only drafts can change target', () => {
    expect(canChangeExecutionTarget({})).toBe(true)
    expect(canChangeExecutionTarget({ sessionId: 'session-1' })).toBe(false)
    expect(canChangeExecutionTarget({ locked: true })).toBe(false)
  })

  test('uses the nickname when one is available', () => {
    expect(executionTargetLabel(null)).toBe('本机')
    expect(executionTargetLabel({ deviceId: 'office-machine', cwd: '/repo' })).toBe('office-m')
    expect(executionTargetLabel({ deviceId: 'office-machine', cwd: '/repo', machineName: '公司电脑' })).toBe('公司电脑')
  })
})
