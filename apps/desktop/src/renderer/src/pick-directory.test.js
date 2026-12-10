import { afterEach, describe, expect, test } from 'bun:test'
import { pickDirectory } from './pick-directory'

const originalWindow = globalThis.window

function withApi(api) {
  globalThis.window = { mica: { files: { pickDirectory: api } } }
}

afterEach(() => {
  globalThis.window = originalWindow
})

describe('pickDirectory', () => {
  test('桌面端拿到原生面板选中的目录', async () => {
    withApi(async (options) => {
      expect(options).toEqual({ title: '选择项目目录', defaultPath: '/repo' })
      return { canceled: false, path: '/repo/next' }
    })
    expect(await pickDirectory({ title: '选择项目目录', defaultPath: '/repo' })).toEqual({
      path: '/repo/next'
    })
  })

  test('用户点取消：不回 error，调用方什么都不该做', async () => {
    withApi(async () => ({ canceled: true }))
    expect(await pickDirectory({})).toEqual({ canceled: true })
  })

  test('没有原生面板（纯浏览器）：回 error 让调用方退回应用内浏览', async () => {
    withApi(async () => ({ canceled: true, error: '需要桌面应用' }))
    expect(await pickDirectory({})).toEqual({ canceled: true, error: '需要桌面应用' })
  })

  test('通道抛错也当成「这里没有原生面板」', async () => {
    withApi(async () => {
      throw new Error('socket 超时')
    })
    expect(await pickDirectory({})).toEqual({ canceled: true, error: 'socket 超时' })
  })

  test('页面压根没有这条通道时也不炸', async () => {
    globalThis.window = undefined
    expect(await pickDirectory({})).toEqual({ canceled: true, error: '需要桌面应用' })
  })
})
