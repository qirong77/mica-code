import { describe, expect, it } from 'vitest'
import { createDeviceRegistry } from './devices.js'

describe('device registry', () => {
  it('registers, lists, refreshes and unregisters machines without storing session data', () => {
    let at = 1_000
    const registry = createDeviceRegistry({ now: () => at })
    registry.registerDevice('account', { machineId: 'home', name: '家里', platform: 'darwin', registrationId: 'r1' })
    registry.registerDevice('account', { machineId: 'office', name: '公司', platform: 'darwin', registrationId: 'r2' })
    expect(registry.listDevices('account')).toHaveLength(2)
    const home = registry.listDevices('account').find((device) => device.deviceId === 'home')
    expect(home).toMatchObject({ deviceId: 'home', name: '家里', online: true })
    expect(home).not.toHaveProperty('registrationId')
    expect(registry.touchDevice('account', 'office')).toBe(true)
    registry.unregisterDevice('account', 'home', 'wrong')
    expect(registry.listDevices('account')).toHaveLength(2)
    registry.unregisterDevice('account', 'home', 'r1')
    expect(registry.listDevices('account').map((device) => device.deviceId)).toEqual(['office'])
    at += 8 * 24 * 60 * 60 * 1000
    expect(registry.sweep()).toBe(1)
    expect(registry.listDevices('account')).toEqual([])
  })

  it('requires a registration id when replacing an active registration', () => {
    const registry = createDeviceRegistry()
    registry.registerDevice('account', { machineId: 'home', name: '家里', platform: 'darwin', registrationId: 'r1' })
    expect(() => registry.registerDevice('account', { machineId: 'home', name: '新名字', platform: 'darwin' })).toThrow('registrationId')
  })
})
