import { expect, it } from 'vitest'
import { deviceCatalogError, deviceRows } from './device-list.js'

it('deduplicates and sorts registered devices by availability', () => {
  expect(deviceRows({ devices: [
    { deviceId: 'offline', name: '离线', online: false },
    { deviceId: 'online', name: '在线', online: true },
    { deviceId: 'online', name: '重复', online: false },
    { deviceId: '', name: '无效', online: true }
  ] })).toEqual([
    { deviceId: 'online', name: '在线', online: true, platform: '' },
    { deviceId: 'offline', name: '离线', online: false, platform: '' }
  ])
})

it('normalizes missing catalog errors', () => {
  expect(deviceCatalogError(null)).toBe('')
  expect(deviceCatalogError({ error: '连接失败' })).toBe('连接失败')
  expect(deviceCatalogError({ error: { message: '超时' } })).toBe('超时')
})
