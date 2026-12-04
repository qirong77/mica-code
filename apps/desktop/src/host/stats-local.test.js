import { afterEach, beforeEach, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionStore } from '@packages/mica-session/sessionStore.js'
import { closeLocalSessionDatabase } from '@packages/mica-session/localSqliteStore.js'
import { recordLocalAccountUsage } from '@packages/mica-session/accountUsage.js'
import { createLocalStatsSource } from './stats-local.js'

let home, db, store, stats
const occurredAt = '2026-01-02T00:00:00Z'
const previousHome = process.env.MICA_HOME
const previousServiceUrl = process.env.MICA_SESSION_SERVICE_URL

function save(id, fields = {}) {
  store.save({
    id, version: 1, title: id, cwd: home, revision: 1,
    createdAt: '2026-01-01T00:00:00Z', updatedAt: occurredAt, turnState: 'completed', ...fields,
    snapshot: {
      messageFormat: 'pi-ai-v1', providerId: 'p', model: 'm', role: 'default',
      protocol: 'openai_responses', effort: 'medium', messages: [],
      conversationMessages: [{ role: 'user', content: `Searchable checkpoint ${id}` }],
      usageHistory: [{ usageId: 'shared-receipt', inputTokens: 71, outputTokens: 9, occurredAt }]
    }
  })
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mica-desktop-stats-sqlite-'))
  process.env.MICA_HOME = home
  process.env.MICA_SESSION_SERVICE_URL = ''
  db = join(home, 'session.sqlite3')
  store = new SessionStore(db)
  stats = createLocalStatsSource(() => store)
})

afterEach(() => {
  closeLocalSessionDatabase(db)
  rmSync(home, { recursive: true, force: true })
  if (previousHome === undefined) delete process.env.MICA_HOME
  else process.env.MICA_HOME = previousHome
  if (previousServiceUrl === undefined) delete process.env.MICA_SESSION_SERVICE_URL
  else process.env.MICA_SESSION_SERVICE_URL = previousServiceUrl
})

it('lists only SQLite sessions and returns stable sidebar rows across unchanged reloads', () => {
  expect(stats.list()).toEqual([])
  expect(existsSync(db)).toBe(false)
  save('parent')
  save('child', { parentSessionId: 'parent', turnState: 'running', awaitingInput: 'Choose an option' })

  const before = stats.list()
  expect(before).toMatchObject([
    { id: 'child', parentSessionId: 'parent', awaitingInput: 'Choose an option', turnState: 'running' },
    { id: 'parent', title: 'parent', cwd: home }
  ])
  expect(stats.list()).toBe(before)
  closeLocalSessionDatabase(db)
  store = new SessionStore(db)
  expect(stats.list()).toBe(before)

  store.patchAwaitingInput('child', null)
  expect(stats.list()).not.toBe(before)
  expect(stats.list()[0].awaitingInput).toBeUndefined()
})

it('searches SQLite history and deduplicates usage across checkpoint changes and deletes', async () => {
  save('original')
  save('fork', { createdAt: occurredAt })
  expect(stats.readText('original')).toMatchObject({ text: expect.stringContaining('Searchable checkpoint original') })
  const first = await stats.usage()
  expect(first.rows).toMatchObject([{ id: 'original', requests: 1, totalTokens: 80 }, { id: 'fork', requests: 0 }])
  expect(first.owners.get('fork')).toEqual(new Set())
  expect(await stats.usage()).toBe(first)

  expect(store.delete('original')).toBe(true)
  expect(stats.readText('original')).toBeNull()
  expect((await stats.usage()).rows).toMatchObject([{ id: 'fork', requests: 1, totalTokens: 80 }])
})

it('includes account-level plugin usage without inventing a session', async () => {
  recordLocalAccountUsage([{
    id: 'receipt',
    occurredAt,
    model: 'm',
    providerId: 'p',
    pluginId: 'commit',
    purpose: 'commit-message',
    cwd: '/tmp/one-shot',
    inputTokens: 10,
    cachedInputTokens: 2,
    outputTokens: 5,
    totalTokens: 15
  }], { databasePath: db })

  const rows = (await stats.usage()).rows
  expect(rows).toMatchObject([{
    id: null,
    ledger: true,
    cwd: '/tmp/one-shot',
    requests: 1,
    totalTokens: 15
  }])
})
