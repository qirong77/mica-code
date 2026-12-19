import { expect, it, mock } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as electron from '../server/electron-shim.js'
import { acquireSessionTurnLease, SessionStore } from '@packages/mica-session/sessionStore.js'
import { closeLocalSessionDatabase } from '@packages/mica-session/localSqliteStore.js'
import { obfuscateMicaWire, MICA_WIRE_HEADER, MICA_WIRE_VERSION } from '@packages/mica-common/wireObfuscation.js'

mock.module('electron', () => electron)
const { registerStatsIpc, setStatsBroadcaster } = await import('./stats.js?running')
registerStatsIpc()

it('keeps fresh cloud leases in the warm list but out of the next startup cache', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mica-list-'))
  const cache = join(home, 'session-list-cache.json')
  const before = { ...process.env }
  const originalFetch = globalThis.fetch
  try {
    process.env.MICA_HOME = home
    process.env.MICA_DESKTOP_USER_DATA = home
    process.env.MICA_SESSION_SERVICE_URL = 'https://stats.example.test'
    const child = { id: 'child', parentSessionId: 'parent', title: 'child' }
    writeFileSync(cache, JSON.stringify({ rows: [child] }))
    let reads = 0
    const response = (data) => new Response(obfuscateMicaWire(Buffer.from(JSON.stringify({ ok: true, data }))), {
      headers: { [MICA_WIRE_HEADER]: MICA_WIRE_VERSION }
    })
    globalThis.fetch = async (url) => {
      if (url.pathname === '/v1/machines') return response({ machines: [] })
      if (url.pathname !== '/v1/sessions') throw new Error('unexpected request')
      reads++
      return response({ sessions: [{ ...child, running: true }] })
    }
    const built = Promise.withResolvers()
    setStatsBroadcaster((event, payload) => {
      if (event === 'stats:changed' && payload.reason === 'built') built.resolve()
    })
    const initial = await electron.invokeChannel('stats:list-sessions', {})
    expect(initial.sessions[0].remoteRunning).toBeUndefined()
    await built.promise
    const fresh = await electron.invokeChannel('stats:list-sessions', { cachedOnly: true })
    expect(fresh.sessions[0]).toMatchObject({ ...child, remoteRunning: true })
    expect(JSON.parse(readFileSync(cache, 'utf8')).rows[0].remoteRunning).toBeUndefined()
    expect(reads).toBe(1)
  } finally {
    setStatsBroadcaster(null)
    globalThis.fetch = originalFetch
    for (const key of ['MICA_HOME', 'MICA_DESKTOP_USER_DATA', 'MICA_SESSION_SERVICE_URL']) {
      if (before[key] === undefined) delete process.env[key]
      else process.env[key] = before[key]
    }
    rmSync(home, { recursive: true, force: true })
  }
})

it('answers a cloud lease poll from the directory read of the same sidebar tick', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mica-list-'))
  const before = { ...process.env }
  const originalFetch = globalThis.fetch
  try {
    process.env.MICA_HOME = home
    process.env.MICA_DESKTOP_USER_DATA = home
    process.env.MICA_SESSION_SERVICE_URL = 'https://stats-lease.example.test'
    let runningReads = 0
    const response = (data) => new Response(obfuscateMicaWire(Buffer.from(JSON.stringify({ ok: true, data }))), {
      headers: { [MICA_WIRE_HEADER]: MICA_WIRE_VERSION }
    })
    globalThis.fetch = async (url) => {
      if (url.pathname === '/v1/machines') return response({ machines: [] })
      if (url.pathname === '/v1/sessions/running') {
        runningReads++
        return response({ sessionIds: [] })
      }
      if (url.pathname !== '/v1/sessions') throw new Error('unexpected request')
      return response({
        version: 'v1',
        sessions: [{ id: 'lease-row', title: 'lease-row', updatedAt: 2, running: true, awaiting: true }]
      })
    }
    const refreshed = Promise.withResolvers()
    setStatsBroadcaster((event, payload) => {
      if (event === 'stats:changed' && payload.reason === 'built') refreshed.resolve()
    })
    const listing = await electron.invokeChannel('stats:list-sessions', {})
    expect(listing.sessions).toBeDefined()
    await refreshed.promise
    expect(await electron.invokeChannel('stats:running-sessions')).toEqual({
      supported: true,
      sessionIds: ['lease-row'],
      awaitingSessionIds: ['lease-row']
    })
    expect(runningReads).toBe(0)
  } finally {
    setStatsBroadcaster(null)
    globalThis.fetch = originalFetch
    for (const key of ['MICA_HOME', 'MICA_DESKTOP_USER_DATA', 'MICA_SESSION_SERVICE_URL']) {
      if (before[key] === undefined) delete process.env[key]
      else process.env[key] = before[key]
    }
    rmSync(home, { recursive: true, force: true })
  }
})

it('detects the first local child and drops a released lease even with a running checkpoint', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mica-list-'))
  const previousHome = process.env.MICA_HOME
  const previousService = process.env.MICA_SESSION_SERVICE_URL
  process.env.MICA_HOME = home
  process.env.MICA_SESSION_SERVICE_URL = ''
  const store = new SessionStore()
  const lease = acquireSessionTurnLease('child')
  try {
    const now = new Date().toISOString()
    store.save({
      version: 1, id: 'child', title: 'child', parentSessionId: 'parent', cwd: home,
      createdAt: now, updatedAt: now, turnState: 'running',
      snapshot: {
        messageFormat: 'pi-ai-v1', providerId: 'p', model: 'm', role: 'default',
        protocol: 'openai_responses', effort: 'medium', messages: [],
        conversationMessages: [], usageHistory: []
      }
    })
    const running = () => electron.invokeChannel('stats:running-sessions')
    expect(await running()).toEqual({ supported: true, sessionIds: ['child'] })
    lease.release()
    expect((await running()).sessionIds).toEqual([])
  } finally {
    lease?.release()
    closeLocalSessionDatabase(store.databasePath)
    if (previousHome === undefined) delete process.env.MICA_HOME
    else process.env.MICA_HOME = previousHome
    if (previousService === undefined) delete process.env.MICA_SESSION_SERVICE_URL
    else process.env.MICA_SESSION_SERVICE_URL = previousService
    rmSync(home, { recursive: true, force: true })
  }
})
