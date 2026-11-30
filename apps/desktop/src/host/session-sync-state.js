import { isValidSessionId } from './session-delete.js'
import { normalizeMachineId } from './session-origin-id.js'
import { assignSourceHues } from './session-source-hues.js'

function sameMap(a, b) {
  if (a.size !== b.size) return false
  for (const [id, machine] of a) if (b.get(id) !== machine) return false
  return true
}

/** Host-owned display state only. Never used to authorize a session write. */
export function createSessionSyncState({
  onProgress,
  onSources,
  onMetadataChanged,
  onChanged,
  readHues,
  saveHues,
  batchMs = 180,
  changeBatchMs = 1200
}) {
  const active = new Map()
  const sources = new Map()
  let combined = new Map()
  let changeTimer = null
  let progressTimer = null
  let sourcesTimer = null
  let published = null
  let sourceHues = null
  let cache = null

  const latest = () => [...active.values()].at(-1) ?? null
  function emitProgress() {
    progressTimer = null
    const next = latest()
    if (published?.direction === next?.direction && published?.count === next?.count) return
    published = next
    onProgress(next)
  }
  function progressChanged() {
    // Start, direction transitions and idle must be visible immediately. Batch
    // repeated counts so a fast transfer doesn't flood the renderer with frames.
    const next = latest()
    if (published?.direction !== next?.direction) {
      clearTimeout(progressTimer)
      emitProgress()
    } else if (!progressTimer && published?.count !== next?.count) {
      progressTimer = setTimeout(emitProgress, batchMs)
      progressTimer.unref?.()
    }
  }
  function sourcesChanged() {
    const next = new Map()
    for (const rows of sources.values()) {
      for (const [id, machine] of rows) {
        if (!next.has(id)) next.set(id, machine)
        else if (next.get(id) !== machine) next.set(id, null)
      }
    }
    if (sameMap(combined, next)) return
    combined = next
    if (!sourcesTimer) {
      sourcesTimer = setTimeout(() => {
        sourcesTimer = null
        onSources()
      }, batchMs)
      sourcesTimer.unref?.()
    }
  }

  function bind() {
    const owner = {}
    let disposed = false
    return {
      api: {
        progress(snapshot) {
          if (disposed) return
          if (snapshot === null) {
            if (active.delete(owner)) progressChanged()
            return
          }
          if (
            !['pull', 'push'].includes(snapshot?.direction) ||
            !Number.isSafeInteger(snapshot.count) ||
            snapshot.count < 0
          )
            return
          const { direction, count } = snapshot
          const previous = active.get(owner)
          if (previous?.direction === direction && previous.count === count) return
          active.delete(owner)
          active.set(owner, { direction, count })
          progressChanged()
        },
        changed() {
          if (disposed || changeTimer) return
          changeTimer = setTimeout(() => {
            changeTimer = null
            onChanged()
          }, changeBatchMs)
          changeTimer.unref?.()
        },
        metadataChanged() {
          if (disposed) return
          onMetadataChanged?.()
        },
        sources(rows) {
          if (disposed || !Array.isArray(rows)) return
          const next = new Map()
          for (const row of rows) {
            const machine = normalizeMachineId(row?.sourceMachineId)
            if (!isValidSessionId(row?.sessionId) || !machine) continue
            if (!next.has(row.sessionId)) next.set(row.sessionId, machine)
            else if (next.get(row.sessionId) !== machine) next.set(row.sessionId, null)
          }
          if (sameMap(sources.get(owner) ?? new Map(), next)) return
          if (next.size) sources.set(owner, next)
          else sources.delete(owner)
          sourcesChanged()
        }
      },
      dispose() {
        disposed = true
        if (active.delete(owner)) progressChanged()
        if (sources.delete(owner)) sourcesChanged()
      }
    }
  }

  function project(rows, localMachineId) {
    if (
      cache?.rows === rows &&
      cache.localMachineId === localMachineId &&
      cache.sources === combined
    ) {
      return cache.value
    }
    const remoteIds = new Set()
    for (const row of rows) {
      const id = row.originMachineId ?? combined.get(row.id)
      if (localMachineId && id && id !== localMachineId) remoteIds.add(id)
    }
    if (remoteIds.size) {
      sourceHues ??= readHues?.() ?? {}
      const next = assignSourceHues(remoteIds, sourceHues)
      if (next !== sourceHues) {
        sourceHues = next
        saveHues?.(next)
      }
    }
    const previous = cache?.rows === rows ? cache.value : rows
    const projected = rows.map((row, index) => {
      const machineId = row.originMachineId ?? combined.get(row.id)
      if (!localMachineId || !machineId || machineId === localMachineId) return row
      const kind = row.originMachineId ? 'origin' : 'sync'
      const old = previous[index]
      if (old.remoteSource?.machineId === machineId && old.remoteSource.kind === kind) return old
      return { ...row, remoteSource: { machineId, kind, hue: sourceHues[machineId] } }
    })
    const value = projected.every((row, i) => row === previous[i]) ? previous : projected
    cache = { rows, localMachineId, sources: combined, value }
    return value
  }

  // Reconnect to the last published frame. An intermediate count may be
  // superseded before the next broadcast.
  return { bind, progress: () => published, project }
}
