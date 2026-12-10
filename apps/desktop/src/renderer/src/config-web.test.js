import { afterEach, describe, expect, it } from 'bun:test'
import { createDesktopConfigWebClient } from './config-web.js'

const originalWindow = globalThis.window
afterEach(() => {
  if (originalWindow === undefined) delete globalThis.window
  else globalThis.window = originalWindow
})

describe('plugin action cwd transport', () => {
  it('forwards the supplied cwd, and does not invent one without context', async () => {
    const calls = []
    globalThis.window = {
      mica: {
        configWeb: {
          invoke: async (...args) => {
            calls.push(args)
            return { message: 'ok' }
          }
        }
      }
    }
    const client = createDesktopConfigWebClient()
    await client.runPluginAction('test-plugin', 'check', {}, '/repo/current')
    await client.runPluginAction('browser-control', 'install')
    expect(calls).toEqual([
      [
        'runPluginAction',
        { id: 'test-plugin', action: 'check', values: {}, cwd: '/repo/current' }
      ],
      ['runPluginAction', { id: 'browser-control', action: 'install', values: undefined, cwd: undefined }]
    ])
  })
})
