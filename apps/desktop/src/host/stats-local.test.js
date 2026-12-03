import { afterEach, beforeEach, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionStore } from '@packages/mica-session/sessionStore.js'
import { closeLocalSessionDatabase } from '@packages/mica-session/localSqliteStore.js'
import { createLocalStatsSource } from './stats-local.js'

let home, db, store, stats
const occurredAt = '2026-01-02T00:00:00Z'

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
  db = join(home, 'session.sqlite3')
  store = new SessionStore(db)
  stats = createLocalStatsSource(() => store)
})

afterEach(() => {
  closeLocalSessionDatabase(db)
  rmSync(home, { recursive: true, force: true })
})

it('lists only SQLite sessions and returns stable sidebar rows across unchanged reloads', () => {
  expect(stats.list()).toEqual([])
  expect(existsSync(db)).toBe(false)
  mkdirSync(join(home, 'sessions'))
  writeFileSync(join(home, 'sessions', 'legacy.json'), '{"id":"legacy"}')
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
