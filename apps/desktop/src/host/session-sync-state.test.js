import { expect, test } from 'bun:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createSessionSyncState } from './session-sync-state.js'
import { createSessionListVersions } from './session-list-versions.js'
import { applySessionListUpdate } from '../renderer/src/session-list-update.js'
import { sameSessionSnapshot } from '../renderer/src/session-state.js'
import { sessionSourceAppearance } from '../renderer/src/session-source.js'
import { preferredSourceHue } from './session-source-hues.js'
import { buildSessionSearchResults } from '../renderer/src/session-search.js'
import { nestSessions } from '../renderer/src/session-nesting.js'

const local = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const a = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const b = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

test('keeps origin authoritative, updates cached delta on same-ID fallback changes, and clears on dispose', () => {
  const state = createSessionSyncState({ onSources() {} })
  const plugin = state.bind()
  const rows = [
    { id: 'legacy' },
    { id: 'owned', originMachineId: a },
    { id: 'local', originMachineId: local },
    { id: 'unknown' }
  ]
  plugin.api.sources(rows.slice(0, 3).map(({ id }) => ({ sessionId: id, sourceMachineId: a })))
  const versions = createSessionListVersions()
  const original = state.project(rows, local)
  expect(state.project(rows, local)).toBe(original)
  expect(original.map((row) => row.remoteSource?.kind)).toEqual([
    'sync',
    'origin',
    undefined,
    undefined
  ])
  expect(sessionSourceAppearance(original[0].remoteSource).style).toEqual(
    sessionSourceAppearance(original[1].remoteSource).style
  )
  const start = versions(original)
  plugin.api.sources([
    { sessionId: 'legacy', sourceMachineId: b },
    { sessionId: 'owned', sourceMachineId: b }
  ])
  const delta = versions(state.project(rows, local), { since: start.etag, delta: true })
  expect(delta.sessions.map((row) => row.id)).toEqual(['legacy'])
  expect(delta.delta).toBe(true)
  const updated = applySessionListUpdate(original, delta, start.etag)
  expect(updated[0].remoteSource.machineId).toBe(b)
  expect(updated[1]).toBe(original[1])
  expect(sameSessionSnapshot(original, updated)).toBe(false)
  expect(sessionSourceAppearance(updated[0].remoteSource).style).not.toEqual(
    sessionSourceAppearance(original[0].remoteSource).style
  )
  plugin.dispose()
  plugin.api.sources([{ sessionId: 'legacy', sourceMachineId: a }])
  expect(state.project(rows, local)[0]).toBe(rows[0])
})

test('treats retired ids as the same computer and labels foreign rows with the machine name', () => {
  const old = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
  const saved = []
  const state = createSessionSyncState({
    onSources() {},
    readHues: () => ({ [old]: 350 }),
    saveHues: (hues) => saved.push(hues)
  })
  const plugin = state.bind()
  const rows = [{ id: 'mine-before-reset' }, { id: 'from-office' }, { id: 'unknown' }]
  plugin.api.sources([
    { sessionId: 'mine-before-reset', sourceMachineId: old },
    { sessionId: 'from-office', sourceMachineId: b }
  ])
  const projected = state.project(rows, {
    id: local,
    previousIds: [old],
    machines: [
      { id: local, name: '家里的 Mac', previousIds: [old] },
      { id: b, name: '公司的 Mac', previousIds: [] }
    ]
  })
  // 本机换过 id：旧 id 写下的会话仍是本机自己的，不染色、也不提示「别的电脑」。
  expect(projected[0]).toBe(rows[0])
  expect(projected[1].remoteSource).toMatchObject({ machineId: b, kind: 'sync', machineName: '公司的 Mac' })
  expect(sessionSourceAppearance(projected[1].remoteSource).label).toBe('已知同步来源：公司的 Mac')
  expect(projected[2]).toBe(rows[2])
  // 旧身份的色相在下次保存时被清掉，ui-state 不再留下一台已经不存在的机器。
  expect(saved.at(-1) ?? {}).not.toHaveProperty(old)
  expect(saved.at(-1)?.[b]).toBeNumber()
  plugin.dispose()
})

test('replaying a baseline restores display hints after restart and suppresses conflicting or unverifiable sources', async () => {
  const rows = [{ id: 'legacy' }, { id: 'local' }, { id: 'unknown' }]
  const hints = [
    { sessionId: 'legacy', sourceMachineId: a.toUpperCase() },
    { sessionId: 'local', sourceMachineId: local },
    { sessionId: 'unknown', sourceMachineId: 'invalid' }
  ]
  for (let restart = 0; restart < 2; restart++) {
    let notifications = 0
    const state = createSessionSyncState({
      batchMs: 5,
      onSources: () => {
        notifications++
      }
    })
    const owner = state.bind()
    expect(state.project(rows, local)).toBe(rows)
    owner.api.sources(hints)
    expect(state.project(rows, local).map((row) => row.remoteSource)).toEqual([
      { machineId: a, kind: 'sync', hue: preferredSourceHue(a) },
      undefined,
      undefined
    ])
    expect(state.project(rows, null)).toEqual(rows)
    const other = state.bind()
    other.api.sources([{ sessionId: 'legacy', sourceMachineId: b }])
    expect(state.project(rows, local)).toEqual(rows)
    other.dispose()
    expect(state.project(rows, local)[0].remoteSource.machineId).toBe(a)
    owner.api.sources([])
    expect(state.project(rows, local)).toEqual(rows)
    await delay(15)
    expect(notifications).toBe(1)
  }
})

test('separates real UUID collisions across tree, search and restart, keeping established hues', () => {
  const machine = (suffix) => `12345678-1234-4123-8123-${suffix.padStart(12, '0')}`
  const ids = ['4b4', '3b5', '183', '4a8', '17b'].map(machine)
  expect(ids.map(preferredSourceHue)).toEqual([196, 121, 350, 196, 197])
  const rows = ids.map((originMachineId, i) => ({ id: `session-${i}`, originMachineId }))
  let stored
  let reads = 0
  let writes = 0
  const open = () =>
    createSessionSyncState({
      readHues() {
        reads++
        return stored && JSON.parse(stored)
      },
      saveHues(hues) {
        writes++
        stored = JSON.stringify(hues)
      }
    })
  const host = open()
  expect(host.project(rows.slice(0, 3), local).map((row) => row.remoteSource.hue)).toEqual([
    196, 121, 350
  ])
  expect(host.project(rows.slice(0, 4), local)[3].remoteSource.hue).toBe(273)
  const sessions = host.project(rows, local)
  const colors = (items) =>
    Object.fromEntries(
      items.map(({ session }) => [
        session.id,
        sessionSourceAppearance(session.remoteSource).style['--session-source-hue']
      ])
    )
  const expected = {
    'session-0': 196,
    'session-1': 121,
    'session-2': 350,
    'session-3': 273,
    'session-4': 55.5
  }
  expect(colors(nestSessions(sessions))).toEqual(expected)
  expect(colors(buildSessionSearchResults({ sessions, tokens: ['session'] }))).toEqual(expected)
  expect([reads, writes]).toEqual([1, 3])

  // The colliding newcomer is seen first on reopening. Its assigned hue still wins over its hash.
  const reopened = open()
  expect(reopened.project([rows[3]], local)[0].remoteSource.hue).toBe(273)
  const reordered = reopened.project(rows.toReversed(), local)
  expect(colors(nestSessions(reordered))).toEqual(expected)
  expect(colors(buildSessionSearchResults({ sessions: reordered, tokens: ['session'] }))).toEqual(
    expected
  )
  expect([reads, writes]).toEqual([2, 3])
})

test('coalesces refreshes, publishes direction changes immediately, and clears idle', async () => {
  const statuses = []
  let changes = 0
  const state = createSessionSyncState({
    batchMs: 5,
    changeBatchMs: 5,
    onProgress: (progress) => statuses.push(progress),
    onChanged: () => {
      changes += 1
    }
  })
  const plugin = state.bind()
  plugin.api.progress({ direction: 'pull', count: 1 })
  plugin.api.progress({ direction: 'pull', count: 2 })
  plugin.api.progress({ direction: 'pull', count: 3 })
  plugin.api.changed()
  plugin.api.changed()
  expect(state.progress()).toEqual({ direction: 'pull', count: 1 })
  await delay(15)
  expect(state.progress()).toEqual({ direction: 'pull', count: 3 })
  plugin.api.progress({ direction: 'push', count: 0 })
  plugin.dispose()
  expect(changes).toBe(1)
  expect(statuses).toEqual([
    { direction: 'pull', count: 1 },
    { direction: 'pull', count: 3 },
    { direction: 'push', count: 0 },
    null
  ])
})
