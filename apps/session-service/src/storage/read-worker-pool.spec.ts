import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openUserDatabase } from './connection.js'
import { SessionReadWorkerPool } from './read-worker-pool.js'
import { NotFoundError } from './types.js'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('session read worker pool', () => {
  it('reads in worker processes and sees primary writes after cache invalidation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'session-read-workers-'))
    roots.push(root)
    const db = await openUserDatabase(root, 'user')
    const pool = await SessionReadWorkerPool.open(db.path, 'user', 2)
    try {
      db.sessions.createSession({ id: 'one', title: 'One' })
      db.sessions.acquireLease('one', 'writer', 60_000)
      pool.invalidateReadCaches()
      expect((await pool.listSessions({ limit: 10 })).map((row) => row.id)).toEqual(['one'])
      expect(await pool.liveLeaseSessions()).toEqual([
        expect.objectContaining({ id: 'one', title: 'One' }),
      ])

      db.sessions.createSession({ id: 'two', title: 'Two' })
      pool.invalidateReadCaches()
      expect((await pool.listSessions({ limit: 10 })).map((row) => row.id).sort()).toEqual(['one', 'two'])
      expect((await pool.getSessionMeta('one')).title).toBe('One')
      await expect(pool.getSessionMeta('missing')).rejects.toBeInstanceOf(NotFoundError)
    } finally {
      await pool.close()
      db.close()
    }
  })
})
