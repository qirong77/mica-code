import { afterEach, describe, expect, it } from 'bun:test'
import { createDesktopConfigWebClient } from './config-web.js'

const originalWindow = globalThis.window
afterEach(() => {
  if (originalWindow === undefined) delete globalThis.window
  else globalThis.window = originalWindow
})

describe('plugin action workspace transport', () => {
  it('forwards the supplied workspace, and does not invent one without context', async () => {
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
    await client.runPluginAction('test-plugin', 'check', {}, '/workspace/current')
    await client.runPluginAction('browser-cookie-sync', 'connection')
    expect(calls).toEqual([
      [
        'runPluginAction',
        { id: 'test-plugin', action: 'check', values: {}, cwd: '/workspace/current' }
      ],
      ['runPluginAction', { id: 'browser-cookie-sync', action: 'connection', values: undefined, cwd: undefined }]
    ])
  })
})
