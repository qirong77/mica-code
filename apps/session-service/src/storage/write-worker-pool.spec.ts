import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { userDatabasePath } from './connection.js'
import { SessionReadWorkerPool } from './read-worker-pool.js'
import { SessionWriteWorker } from './write-worker-pool.js'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('session write worker', () => {
  it('keeps the only writable connection in a child and publishes writes to read workers', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mica-write-worker-'))
    roots.push(root)
    const writer = await SessionWriteWorker.open(root, 'user-1')
    const reads = await SessionReadWorkerPool.open(userDatabasePath(root, 'user-1'), 'user-1')
    try {
      await writer.request('createSession', { id: 'session-1', title: 'Worker session' })
      expect(await reads.listSessions({ limit: 10 })).toMatchObject([
        { id: 'session-1', title: 'Worker session' },
      ])
      await expect(writer.request('settings.put', 'config', { enabled: true })).resolves.toMatchObject({
        key: 'config',
        revision: 1,
        value: { enabled: true },
      })
      await expect(writer.request('settings.put', 'config', { enabled: false }, 0)).rejects.toMatchObject({
        status: 409,
        code: 'revision_conflict',
      })
      // NotFoundError 的 entity/id 必须过写进程边界：HTTP 层靠它说清缺的是会话还是消息。
      await expect(writer.request('forkSession', 'missing-session', {})).rejects.toMatchObject({
        name: 'NotFoundError',
        entity: 'session',
        id: 'missing-session',
      })
    } finally {
      await reads.close()
      await writer.close()
    }
  })
})
