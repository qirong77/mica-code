import { describe, expect, test } from 'bun:test'
import { remoteMachineId, runtimeUrl } from './runtime-url.js'

describe('remote runtime URLs', () => {
  test('keeps local requests unchanged', () => {
    expect(remoteMachineId('')).toBe('')
    expect(runtimeUrl('/api/invoke', '')).toBe('/api/invoke')
  })

  test('routes every runtime request through the selected machine', () => {
    const search = '?session=one&remoteMachine=machine-b'
    expect(remoteMachineId(search)).toBe('machine-b')
    expect(runtimeUrl('/api/events', search)).toBe(
      '/remote-runtime/machine-b/api/events'
    )
    expect(runtimeUrl('/plugins/mica-server/api/machines', search)).toBe(
      '/remote-runtime/machine-b/plugins/mica-server/api/machines'
    )
  })
})
