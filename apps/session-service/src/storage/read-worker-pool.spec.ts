import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openUserDatabase } from './connection.js'
import { SessionReadWorkerPool, isLightRequest } from './read-worker-pool.js'
import { NotFoundError } from './types.js'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('session read worker pool', () => {
  it('classifies millisecond reads into the dedicated light lane and keeps heavy scans out of it', () => {
    // 侧栏/启动时每秒都会问的小读数：必须能绕过正在跑全量 sync / stats / 大正文的 worker。
    for (const method of [
      'liveLeaseSessions',
      'getSessionMeta',
      'settings.get',
      'machines.list',
      'objectState',
      'threads.list',
      'listChanges',
      'pluginData.get',
    ]) expect(isLightRequest(method, [])).toBe(true)
    expect(isLightRequest('listSessions', [{ limit: 100 }])).toBe(true)
    expect(isLightRequest('listSessions', [{ limit: 5000 }])).toBe(false)
    for (const method of [
      'syncSessionList',
      'accountStats',
      'getSessionContents',
      'getSessionHistoryContents',
      'searchContents',
      'listAccountUsage',
    ]) expect(isLightRequest(method, [])).toBe(false)
  })

  it('reads in worker processes and sees primary writes after cache invalidation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'session-read-workers-'))
    roots.push(root)
    const db = await openUserDatabase(root, 'user')
    const pool = await SessionReadWorkerPool.open(db.path, 'user', 2)
    try {
      // 2 个通用 worker + 1 个轻量读专用 worker。
      const lanes = (pool as unknown as { slots: Array<{ lane: string }> }).slots.map((slot) => slot.lane)
      expect(lanes.filter((lane) => lane === 'heavy')).toHaveLength(2)
      expect(lanes.filter((lane) => lane === 'light')).toHaveLength(1)
      db.sessions.createSession({ id: 'one', title: 'One' })
      db.sessions.acquireLease('one', 'writer', 60_000)
      pool.invalidateReadCaches()
      expect((await pool.listSessions({ limit: 10 })).map((row) => row.id)).toEqual(['one'])
      expect(await pool.liveLeaseSessions()).toEqual([
        expect.objectContaining({ id: 'one', title: 'One' }),
      ])

      const initial = await pool.syncSessionList()
      expect(initial.runningIds).toEqual(['one'])
      db.sessions.createSession({ id: 'two', title: 'Two' })
      expect(await pool.syncSessionList(initial.version)).toMatchObject({ delta: true, sessions: [{ id: 'two' }] })
      db.settings.putSetting('projects', { pinned: ['two'] })
      db.machines.register(
        {
          machineId: '11111111-1111-4111-8111-111111111111',
          machineName: 'Reader Mac',
          previousIds: [],
        },
        'reader mac',
      )
      db.pluginData.put('one', 'todo', 'state', { items: ['verify'] }, 0)
      pool.invalidateReadCaches()
      expect((await pool.listSessions({ limit: 10 })).map((row) => row.id).sort()).toEqual(['one', 'two'])
      expect((await pool.getSessionMeta('one')).title).toBe('One')
      expect(await pool.getSetting('projects')).toMatchObject({
        key: 'projects',
        value: { pinned: ['two'] },
      })
      expect(await pool.listMachines()).toEqual([
        {
          machineId: '11111111-1111-4111-8111-111111111111',
          machineName: 'Reader Mac',
          previousIds: [],
        },
      ])
      expect(await pool.getPluginData('one', 'todo', 'state')).toMatchObject({
        sessionId: 'one',
        pluginId: 'todo',
        value: { items: ['verify'] },
      })
      const concurrent = await Promise.all(
        Array.from({ length: 40 }, (_, index) =>
          index % 2 === 0
            ? pool.getSessionHistoryContents('one')
            : pool.listSessions({ limit: 10 }),
        ),
      )
      expect(concurrent).toHaveLength(40)
      await expect(pool.getSessionMeta('missing')).rejects.toBeInstanceOf(NotFoundError)
    } finally {
      await pool.close()
      db.close()
    }
  })
})
