import { afterEach, beforeEach, expect, mock, test } from 'bun:test'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { tmpdir } from 'node:os'
import * as electron from '../server/electron-shim.js'

mock.module('electron', () => electron)

const previousHome = process.env.MICA_HOME
const previousServiceUrl = process.env.MICA_SESSION_SERVICE_URL
let home

beforeEach(() => {
  home = fs.mkdtempSync(path.join(tmpdir(), 'mica-desktop-config-web-'))
  process.env.MICA_HOME = home
  process.env.MICA_SESSION_SERVICE_URL = ''
})

afterEach(() => {
  if (previousHome === undefined) delete process.env.MICA_HOME
  else process.env.MICA_HOME = previousHome
  if (previousServiceUrl === undefined) delete process.env.MICA_SESSION_SERVICE_URL
  else process.env.MICA_SESSION_SERVICE_URL = previousServiceUrl
  fs.rmSync(home, { recursive: true, force: true })
})

test('extends the shared config action table and keeps native actions addressable', async () => {
  const { configWebActions } = await import('./configWebData.js')
  for (const action of [
    'readConfigFile',
    'readSessionsDetails',
    'writeRole',
    'readPluginsDetails',
    'readDesktopChecks',
    'readBrowserControlDetails',
    'takeHeapSnapshot'
  ]) {
    expect(typeof configWebActions[action]).toBe('function')
  }
  expect(configWebActions.readSessionsDetails({})).toEqual({
    root: path.join(home, 'session.sqlite3'),
    sessions: []
  })
})

test('dispatches only registered configuration actions over IPC', async () => {
  const { registerConfigWebIpc } = await import('./configWeb.js')
  registerConfigWebIpc()
  try {
    const invoke = (action) => electron.invokeChannel('config-web:invoke', { action })
    expect(invoke('readSessionsDetails')).toEqual({
      root: path.join(home, 'session.sqlite3'),
      sessions: []
    })
    expect(() => invoke('toString')).toThrow('未知的配置操作')
  } finally {
    electron.ipcMain.removeHandler('config-web:invoke')
  }
})
