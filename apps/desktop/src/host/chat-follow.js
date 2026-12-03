import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import { join } from 'node:path'
import { isValidSessionId } from './session-delete.js'
import { isPidAlive, readTurnLeaseOwner } from './session-lease.js'
import { localSessionStore } from './local-session.js'
import { readLocalLiveTurn, readLocalTurnLease, localSessionDatabasePath, isProcessAlive } from '@packages/mica-session/sessionStore.js'

const MAX_LIVE_BYTES = 512 * 1024

function stamp(file) {
  try {
    const s = lstatSync(file, { bigint: true, throwIfNoEntry: false })
    return s?.isFile() ? `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}` : ''
  } catch {
    return ''
  }
}

// Read one atomically published inode, and only the display fields. In particular, the
// lease token is for matching a local writer, not part of the renderer protocol.
function readPreview(file, sessionId, token) {
  let fd
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (!stat.isFile() || !stat.size || stat.size > MAX_LIVE_BYTES) return null
    const bytes = Buffer.alloc(stat.size)
    if (readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) return null
    const v = JSON.parse(bytes.toString('utf8'))
    if (!token || v?.version !== 1 || v.sessionId !== sessionId || v.token !== token ||
        !Number.isSafeInteger(v.sequence) || v.sequence < 1 ||
        !Number.isSafeInteger(v.baseRevision) || v.baseRevision < 0 ||
        !Number.isSafeInteger(v.savedRevision) || v.savedRevision < v.baseRevision ||
        typeof v.text !== 'string' || !Array.isArray(v.activity)) return null
    const activity = []
    for (const item of v.activity) {
      if (!item || typeof item.id !== 'string' || !Number.isFinite(item.at)) continue
      if (item.kind === 'reasoning' && typeof item.text === 'string') {
        activity.push({ id: item.id, kind: item.kind, at: item.at, text: item.text })
      } else if (item.kind === 'tool' && typeof item.name === 'string' &&
                 ['running', 'completed', 'error'].includes(item.status)) {
        activity.push({ id: item.id, kind: item.kind, at: item.at, name: item.name, status: item.status,
          ...(Number.isFinite(item.finishedAt) ? { finishedAt: item.finishedAt } : {}) })
      }
    }
    return { sequence: v.sequence, baseRevision: v.baseRevision, savedRevision: v.savedRevision,
      text: v.text, textTruncated: v.textTruncated === true, activity }
  } catch { return null }
  finally { if (fd !== undefined) closeSync(fd) }
}

/** Stateless conditional read, not a run or a subscription owned by a chat host.
 * Cursors are per reader. A change to only the tiny live file must never reparse the archive. */
export function createExternalTurnReader({ directory, isLocalRunning, readArchive, store,
  databasePath = localSessionDatabasePath() } = {}) {
  return async function readExternalTurn({ sessionId, since, from } = {}) {
    if (!isValidSessionId(sessionId)) throw new Error('无效的会话 ID')
    // SQLite local mode has no session files or .turn-locks directory. Keep the
    // file implementation below for focused legacy/cloud compatibility tests.
    if (!directory) return readSqliteTurn({ sessionId, since, from, isLocalRunning, readArchive, store: store ?? localSessionStore(), databasePath })
    const dir = directory()
    const lockDir = () => join(dir, '.turn-locks')
    const owner = () => {
      const value = readTurnLeaseOwner(sessionId, { lockDir })
      return value && isPidAlive(value.pid) && !isLocalRunning(sessionId, value.pid) ? value : null
    }
    const start = owner()
    if (!start) return { status: 'ended' }
    const turn = createHash('sha256').update(JSON.stringify([sessionId, start.pid, start.token, start.createdAt])).digest('hex')
    const historyFile = join(dir, `${sessionId}.json`)
    const liveFile = join(lockDir(), `${sessionId}.live`)
    const history = stamp(historyFile)
    const sameHistory = since?.turn === turn && since.history === history
    const archive = !sameHistory && history ? await readArchive(sessionId, from) : null
    // A slow history projection can span lease release, a new owner (even the same PID),
    // a local turn starting, or another checkpoint. Never advertise the old pair as current.
    if (archive && stamp(historyFile) !== history) return { status: 'retry' }
    const live = stamp(liveFile)
    const changed = !sameHistory || since.live !== live
    const preview = changed && live ? readPreview(liveFile, sessionId, start.token) : null
    const end = owner()
    if (!end) return { status: 'ended' }
    if (end.pid !== start.pid || end.token !== start.token || end.createdAt !== start.createdAt) return { status: 'retry' }
    if (!changed) return { status: 'unchanged' }
    return { status: 'following', cursor: { turn, history, live }, preview, ...(archive ? { archive } : {}) }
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
