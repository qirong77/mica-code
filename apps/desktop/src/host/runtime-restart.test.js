import { afterEach, describe, expect, test } from 'bun:test'
import { requestRuntimeRestart, setRuntimeRestartHandler } from './runtime-restart.js'

let dispose

afterEach(() => {
  dispose?.()
  dispose = null
})

describe('runtime restart hook', () => {
  test('forwards the reason to the registered desktop runtime handler', () => {
    const reasons = []
    dispose = setRuntimeRestartHandler((reason) => {
      reasons.push(reason)
      return true
    })

    expect(requestRuntimeRestart('mica-server 设置已更新')).toBe(true)
    expect(reasons).toEqual(['mica-server 设置已更新'])
  })

  test('does not report a restart when no desktop runtime is registered', () => {
    expect(requestRuntimeRestart('ignored')).toBe(false)
  })
})
