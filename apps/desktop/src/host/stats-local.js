import {
  parseSessionEvents,
  parseSessionText,
  summarizeLedgerEntries,
  summarizeStatsSession
} from './stats-core.js'
import { listLocalAccountUsage } from '@packages/mica-session/accountUsage.js'

const yieldToHost = () => new Promise((resolve) => setImmediate(resolve))

/** SQLite metadata is cheap; never read a session body to refresh the sidebar. */
export function createLocalStatsSource(getStore) {
  let meta = { key: '', rows: [] }
  let usage = { path: null, accountKey: '', entries: new Map(), owners: new Map(), rows: [] }
  let pending = null
  const textCache = new Map()

  return {
    list() {
      const rows = getStore().listMetadata().map((row) => ({
        id: row.id,
        title: row.title?.trim() || null,
        cwd: row.cwd?.trim() || null,
        model: row.model || null,
        updatedAtMs: Date.parse(row.updatedAt) || 0,
        createdAtMs: Date.parse(row.createdAt) || 0,
        turnState: row.turnState ?? 'completed',
        ...(row.parentSessionId ? { parentSessionId: row.parentSessionId } : {}),
        ...(row.forkedFromSessionId ? { forkedFromSessionId: row.forkedFromSessionId } : {}),
        ...(row.originMachineId ? { originMachineId: row.originMachineId } : {}),
        ...(row.awaitingInput ? { awaitingInput: row.awaitingInput } : {})
      }))
      const key = JSON.stringify(rows)
      if (key !== meta.key) meta = { key, rows }
      return meta.rows
    },

    async usage() {
      const store = getStore()
      if (pending?.path === store.databasePath) return pending.task
      const task = (async () => {
        const headers = store.listMetadata()
        const accountUsage = listLocalAccountUsage({ databasePath: store.databasePath })
        const accountKey = JSON.stringify(accountUsage)
        const previous = usage.path === store.databasePath ? usage.entries : new Map()
        const entries = new Map()
        let changed = previous.size !== headers.length
        let budget = Date.now()
        for (const { id, signature } of headers) {
          const hit = previous.get(id)
          if (hit?.signature === signature && hit.parsed) {
            entries.set(id, hit)
            continue
          }
          changed = true
          const session = store.load(id)
          const parsed = session ? parseSessionEvents(session) : null
          entries.set(id, { signature, parsed })
          if (Date.now() - budget >= 12) {
            await yieldToHost()
            budget = Date.now()
          }
        }
        if (!changed && usage.path === store.databasePath && usage.accountKey === accountKey) return usage
        // Keep duplicate receipts owned by the oldest session (including old forks
        // that copied usage), and use the same ownership when building details.
        const ordered = [...entries.values()].map(({ parsed }) => parsed).filter(Boolean)
          .sort((a, b) => a.session.createdAtMs - b.session.createdAtMs || a.session.id.localeCompare(b.session.id))
        const claimed = new Set()
        const owners = new Map()
        const rows = ordered.map(({ session, events }) => {
          const owned = new Set()
          const unique = events.filter(({ identity }) => {
            if (claimed.has(identity)) return false
            claimed.add(identity)
            owned.add(identity)
            return true
          })
          owners.set(session.id, owned)
          return summarizeStatsSession(session, unique)
        })
        rows.push(...summarizeLedgerEntries(accountUsage))
        return (usage = { path: store.databasePath, accountKey, entries, owners, rows })
      })()
      pending = { path: store.databasePath, task }
      try { return await task } finally { if (pending?.task === task) pending = null }
    },

    readText(id) {
      const store = getStore()
      const signature = store.statSignature(id)
      if (!signature) return null
      const cached = textCache.get(id)
      if (cached?.signature === signature) return cached.text
      const raw = store.load(id)
      const text = raw ? parseSessionText(raw) : null
      textCache.delete(id)
      textCache.set(id, { signature, text })
      if (textCache.size > 128) textCache.delete(textCache.keys().next().value)
      return text
    }
  }
}
