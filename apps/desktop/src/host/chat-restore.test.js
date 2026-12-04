import { afterAll, afterEach, beforeEach, expect, it, mock } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { reloadConfig } from '@packages/mica-config/configStore.js'
import { seedLocalSettings } from '@packages/mica-config/localSettings.js'
import * as electron from '../server/electron-shim.js'
import * as sessionRead from './chat-session-read.js'
import * as localSession from './local-session.js'

const actualRead = { ...sessionRead }
const actualLocalSession = { ...localSession }
const readSession = mock()
const hasLiveTurnLease = mock()
mock.module('electron', () => electron)
mock.module('./chat-session-read.js', () => ({ ...actualRead, createChatSessionRead: () => readSession }))
mock.module('./local-session.js', () => ({
  ...actualLocalSession,
  localSessionOwner: (id) => {
    const result = hasLiveTurnLease(id)
    return result === true ? { pid: process.pid + 1 } : result === false ? null : result
  }
}))
const { registerChatIpc, disposeAllChatRuns } = await import('./chat.js')
registerChatIpc()

const invoke = electron.invokeChannel
const target = { id: 'node', sessionId: 'session' }
const provider = { id: 'provider', protocol: 'openai_responses', api_base: 'https://example.test/v1' }
const meta = { providerId: provider.id, model: 'model', turnState: 'completed' }
const rows = [{ role: 'user', text: 'hello' }, { role: 'assistant', text: 'world' }]
const idle = { running: false, remoteRunning: false, sessionId: null, events: [], snapshots: [], ask: null, queuedCount: 0, queuedItems: [] }

let home
const previousHome = process.env.MICA_HOME
const previousServiceUrl = process.env.MICA_SESSION_SERVICE_URL
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'mica-chat-restore-'))
  process.env.MICA_HOME = home
  process.env.MICA_SESSION_SERVICE_URL = ''
  // 宿主读配置走已装载的账号文档：测试里给它一份隔离 home 的本机配置。
  seedLocalSettings(home, { config: { providers: [provider], mcpServers: {} } })
  await reloadConfig()
  readSession.mockReset().mockResolvedValue({ history: rows, meta })
  hasLiveTurnLease.mockReset().mockReturnValue(false)
})

afterEach(() => {
  if (previousHome === undefined) delete process.env.MICA_HOME
  else process.env.MICA_HOME = previousHome
  if (previousServiceUrl === undefined) delete process.env.MICA_SESSION_SERVICE_URL
  else process.env.MICA_SESSION_SERVICE_URL = previousServiceUrl
  rmSync(home, { recursive: true, force: true })
})

afterAll(() => {
  disposeAllChatRuns()
  for (const name of ['restore', 'history-page', 'meta', 'is-running']) {
    electron.ipcMain.removeHandler(`chat:${name}`)
  }
  mock.module('./chat-session-read.js', () => actualRead)
  mock.module('./local-session.js', () => actualLocalSession)
})

it('projects one session snapshot with the same cursor and provider filter, then samples state', async () => {
  const initial = await invoke('chat:history-page', target)
  const payload = { ...target, from: initial.startCursor }
  const order = []
  let finishRead
  readSession.mockClear().mockImplementation(() => new Promise((resolve) => { finishRead = resolve }))
  hasLiveTurnLease.mockImplementation((sessionId) => {
    order.push('state')
    return sessionId === target.sessionId
  })
  const pending = invoke('chat:restore', payload)
  await Promise.resolve()
  expect(readSession.mock.calls).toEqual([[target.sessionId]])
  expect(hasLiveTurnLease).not.toHaveBeenCalled()

  const snapshot = {
    get history() {
      order.push('page')
      return [...rows, { role: 'assistant', kind: 'reasoning', providerId: provider.id,
        protocol: provider.protocol, apiBase: 'https://previous.example.test', text: 'old checkpoint' }]
    },
    meta: { ...meta, get model() { order.push('meta'); return meta.model } }
  }
  finishRead(snapshot)
  const result = await pending
  expect(order.slice(0, 2).sort()).toEqual(['meta', 'page'])
  expect(order.at(-1)).toBe('state')
  readSession.mockResolvedValue(snapshot)
  expect(result).toEqual({
    page: await invoke('chat:history-page', payload),
    meta: await invoke('chat:meta', target),
    state: await invoke('chat:is-running', target)
  })
  expect(result.page).toMatchObject({ rows, startCursor: initial.startCursor, reset: false })
  expect(result.meta).toMatchObject({ ...meta, protocol: provider.protocol, apiBase: provider.api_base })
  expect(result.state.remoteRunning).toBe(true)
})

it.each(['page', 'meta', 'state'])('keeps successful projections when %s fails', async (field) => {
  const fail = () => { throw new Error(`${field} failed`) }
  readSession.mockResolvedValue({
    get history() { return field === 'page' ? fail() : rows },
    meta: { ...meta, get model() { return field === 'meta' ? fail() : meta.model } }
  })
  if (field === 'state') hasLiveTurnLease.mockImplementation(fail)
  const result = await invoke('chat:restore', target)
  expect(result.errors).toEqual({ [field]: `${field} failed` })
  expect(result[field]).toBeNull()
  if (field !== 'page') expect(result.page.rows).toEqual(rows)
  if (field !== 'meta') expect(result.meta).toMatchObject(meta)
  if (field !== 'state') expect(result.state).toEqual(idle)
})

it('still samples state if the shared session read fails', async () => {
  readSession.mockRejectedValue(new Error('read failed'))
  expect(await invoke('chat:restore', target)).toEqual({
    page: null, meta: null, state: idle, errors: { page: 'read failed', meta: 'read failed' }
  })
  expect(readSession).toHaveBeenCalledTimes(1)
})

it('reports an unreadable file to both history entry points and accepts a genuinely empty session', async () => {
  readSession.mockResolvedValue({ error: '暂时无法读取会话记录', meta: null, history: [] })
  expect(await invoke('chat:restore', target)).toMatchObject({ page: null, errors: { page: '暂时无法读取会话记录' } })
  await expect(invoke('chat:history-page', target)).rejects.toThrow('暂时无法读取会话记录')
  readSession.mockResolvedValue({ meta, history: [] })
  expect(await invoke('chat:restore', target)).toMatchObject({ page: { rows: [], total: 0 }, state: idle })
})

it('keeps draft defaults without reading history', async () => {
  expect(await invoke('chat:restore', { id: 'draft', sessionId: null })).toEqual({
    page: null,
    meta: await invoke('chat:meta', { sessionId: null }),
    state: idle
  })
  expect(readSession).not.toHaveBeenCalled()
})

it('restores the live state of a bound turn awaiting its first disk checkpoint', async () => {
  hasLiveTurnLease.mockReturnValue(true)
  readSession.mockResolvedValue({ error: '找不到这条会话记录', missing: true, meta: null, history: [] })
  expect(await invoke('chat:restore', target)).toMatchObject({ page: { rows: [] }, state: { remoteRunning: true } })
  readSession.mockResolvedValue({ error: '暂时无法读取会话记录', missing: false, meta: null, history: [] })
  expect(await invoke('chat:restore', target)).toMatchObject({ page: null, errors: { page: '暂时无法读取会话记录' } })
})
