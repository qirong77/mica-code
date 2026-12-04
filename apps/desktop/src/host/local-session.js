import { SessionStore, acquireSessionTurnLease, localSessionDatabasePath, readLocalTurnLease, readLocalLiveTurn, isProcessAlive } from '@packages/mica-session/sessionStore.js'

function turnLeaseBusyError() {
  const error = new Error('Session is busy')
  error.code = 'TURN_LEASE_BUSY'
  return error
}

export function localSessionStore() { return new SessionStore(localSessionDatabasePath()) }
export function withLocalSessionLease(id, run) {
  const lease = acquireSessionTurnLease(id)
  if (!lease) throw turnLeaseBusyError()
  try { return run() } finally { lease.release() }
}
export function changeLocalSession(id, update) {
  return withLocalSessionLease(id, () => {
    const store = localSessionStore()
    const session = store.load(id)
    if (!session) throw new Error('Session not found')
    const next = update(session)
    if (next) store.save({ ...next, revision: (session.revision ?? 0) + 1 })
    return next
  })
}
export function localSessionOwner(id) {
  const owner = readLocalTurnLease(id, localSessionDatabasePath())
  return owner && isProcessAlive(owner.pid) ? owner : null
}
export function localSessionLive(id) {
  const owner = localSessionOwner(id)
  const live = owner ? readLocalLiveTurn(id, localSessionDatabasePath()) : null
  return live && live.token === owner.token ? live : null
}

/** A running row is interrupted only when no live process still owns its SQLite lease. */
export function isInterruptedSession(row, hasLiveLease) {
  if (row?.turnState === 'error') return true
  if (row?.turnState !== 'running') return false
  return !hasLiveLease(row.id)
}
