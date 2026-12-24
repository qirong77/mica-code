import { describe, expect, test } from 'bun:test'
import { remoteMachineHue, remoteMachineId, remoteWindowInfo, runtimeUrl } from './runtime-url.js'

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

describe('remoteWindowInfo', () => {
  test('reads the machine id and display name from the window address', () => {
    expect(remoteWindowInfo('?remoteMachine=machine-b&remoteMachineName=Travel%20Mac')).toMatchObject({
      id: 'machine-b',
      name: 'Travel Mac'
    })
  })

  test('has no remote identity for the main window', () => {
    expect(remoteWindowInfo('?session=one')).toBeNull()
  })

  test('keeps the same hue for the same machine', () => {
    expect(remoteMachineHue('machine-b')).toBe(remoteMachineHue('machine-b'))
    expect(remoteMachineHue('machine-b')).toBeGreaterThanOrEqual(0)
    expect(remoteMachineHue('machine-b')).toBeLessThan(360)
  })
})
