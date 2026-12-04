import { createHash } from 'node:crypto'
import { isValidSessionId } from './session-delete.js'
import { localSessionStore } from './local-session.js'
import { readLocalLiveTurn, readLocalTurnLease, localSessionDatabasePath, isProcessAlive } from '@packages/mica-session/sessionStore.js'

/** Stateless conditional read, not a run or a subscription owned by a chat host.
 * Cursors are per reader. A change to only the tiny live file must never reparse the archive. */
export function createExternalTurnReader({ isLocalRunning, readArchive, store,
  databasePath = localSessionDatabasePath() } = {}) {
  return async function readExternalTurn({ sessionId, since, from } = {}) {
    if (!isValidSessionId(sessionId)) throw new Error('无效的会话 ID')
    return readSqliteTurn({
      sessionId,
      since,
      from,
      isLocalRunning,
      readArchive,
      store: store ?? localSessionStore(),
      databasePath
    })
  }
}

async function readSqliteTurn({ sessionId, since, from, isLocalRunning, readArchive, store, databasePath }) {
  const owner = () => {
    const value = readLocalTurnLease(sessionId, databasePath)
    return value && isProcessAlive(value.pid) && !isLocalRunning(sessionId, value.pid) ? value : null
  }
  const start = owner()
  if (!start) return { status: 'ended' }
  const turn = createHash('sha256').update(JSON.stringify([sessionId, start.pid, start.token, start.createdAt])).digest('hex')
  const history = store.statSignature(sessionId)
  const sameHistory = since?.turn === turn && since.history === history
  const archive = !sameHistory && history ? await readArchive(sessionId, from) : null
  if (archive && store.statSignature(sessionId) !== history) return { status: 'retry' }
  const live = readLocalLiveTurn(sessionId, databasePath)
  const liveCursor = live?.sequence ?? 0
  const changed = !sameHistory || since.live !== liveCursor
  const preview = changed && live && live.token === start.token ? live : null
  const end = owner()
  if (!end) return { status: 'ended' }
  if (end.pid !== start.pid || end.token !== start.token || end.createdAt !== start.createdAt) return { status: 'retry' }
  if (!changed) return { status: 'unchanged' }
  return { status: 'following', cursor: { turn, history, live: liveCursor }, preview, ...(archive ? { archive } : {}) }
}
