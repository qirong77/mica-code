import { afterEach, beforeEach, expect, it, mock } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  SessionStore,
  acquireSessionTurnLease,
  localSessionDatabasePath
} from '../../../../packages/mica-session/sessionStore.ts'
import { createExternalTurnReader } from './chat-follow.js'

let root
let store
let read
let archive
let local
const previousHome = process.env.MICA_HOME
const previousServiceUrl = process.env.MICA_SESSION_SERVICE_URL

const display = {
  baseRevision: 0,
  savedRevision: 0,
  text: 'draft',
  activity: [
    { kind: 'reasoning', id: 'r1', text: 'summary', at: 100 },
    { kind: 'tool', id: 't1', name: 'read_file', status: 'running', at: 101 }
  ]
}

function session(updatedAt = '2026-12-04T00:00:00.000Z') {
  return {
    version: 1,
    id: 's',
    title: 'follow test',
    createdAt: '2026-12-04T00:00:00.000Z',
    updatedAt,
    cwd: root,
    turnState: 'running',
    snapshot: {
      messageFormat: 'pi-ai-v1',
      providerId: 'provider',
      protocol: 'openai_responses',
      model: 'model',
      effort: 'high',
      role: 'default',
      messages: [],
      conversationMessages: [],
      usageHistory: []
    }
  }
}

function lease() {
  return acquireSessionTurnLease('s', localSessionDatabasePath(root))
}

const request = (since, from) => read({ sessionId: 's', since, from })

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mica-follow-'))
  process.env.MICA_HOME = root
  process.env.MICA_SESSION_SERVICE_URL = ''
  const databasePath = localSessionDatabasePath(root)
  store = new SessionStore(databasePath)
  store.save(session())
  archive = mock(async (_id, from) => ({
    page: { rows: [store.load('s')], from },
    meta: { revision: 0 }
  }))
  local = false
  read = createExternalTurnReader({
    isLocalRunning: () => local,
    readArchive: archive,
    store,
    databasePath
  })
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  if (previousHome === undefined) delete process.env.MICA_HOME
  else process.env.MICA_HOME = previousHome
  if (previousServiceUrl === undefined) delete process.env.MICA_SESSION_SERVICE_URL
  else process.env.MICA_SESSION_SERVICE_URL = previousServiceUrl
})

it('follows live publication without rereading committed history', async () => {
  const active = lease()
  expect(active).toBeTruthy()
  active.publishLive(display)

  const first = await request(null, { index: 0 })
  expect(first).toMatchObject({
    status: 'following',
    preview: { ...display, sequence: 1 },
    archive: { page: { from: { index: 0 } } }
  })
  expect(await request(first.cursor)).toEqual({ status: 'unchanged' })

  active.publishLive({ ...display, text: 'draft grows' })
  const update = await request(first.cursor)
  expect(update).toMatchObject({ status: 'following', preview: { sequence: 2, text: 'draft grows' } })
  expect(update.archive).toBeUndefined()
  expect(archive).toHaveBeenCalledTimes(1)

  active.release()
  expect(await request(update.cursor)).toEqual({ status: 'ended' })
})

it('rereads committed history after a checkpoint and retries if the writer changes mid-read', async () => {
  const active = lease()
  const first = await request()
  expect(first.archive).toBeDefined()

  store.save(session('2026-12-04T00:00:01.000Z'))
  const checkpointed = await request(first.cursor)
  expect(checkpointed.archive.page.rows[0]).toMatchObject({ updatedAt: '2026-12-04T00:00:01.000Z' })
  expect(archive).toHaveBeenCalledTimes(2)

  active.release()
  const replacement = lease()
  archive.mockImplementationOnce(async () => {
    replacement.release()
    expect(lease()).toBeTruthy()
    return { page: 'stale' }
  })
  expect(await request()).toEqual({ status: 'retry' })

  local = true
  expect(await request()).toEqual({ status: 'ended' })
})

it('does not follow without a live writer and rejects an invalid session id', async () => {
  await expect(read({ sessionId: '../wrong' })).rejects.toThrow('无效')
  expect(await request()).toEqual({ status: 'ended' })
  expect(archive).not.toHaveBeenCalled()
})
