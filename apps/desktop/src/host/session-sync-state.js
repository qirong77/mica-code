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

  /**
   * 机器身份的归一化视图。
   *
   * 一台物理电脑可能换过 id（重装、换数据目录），云端历史文档仍记着旧 id；`machines`
   * 是本机身份 + 云端机器清单，把「旧 id → 现在这台机器」和「id → 机器名」都算出来，
   * 侧栏才不会把同一台电脑画成两种颜色，也不会只给用户看一串 uuid。
   */
  function machineView(machine) {
    const identity = typeof machine === 'string' ? { id: machine } : machine ?? {}
    const localId = normalizeMachineId(identity.id)
    const selfIds = new Set(
      [identity.id, ...(identity.previousIds ?? [])].map((id) => normalizeMachineId(id)).filter(Boolean)
    )
    const owner = new Map()
    const names = new Map()
    for (const row of identity.machines ?? []) {
      const canonical = normalizeMachineId(row?.id)
      if (!canonical) continue
      for (const id of [row.id, ...(row.previousIds ?? [])]) {
        const key = normalizeMachineId(id)
        if (key) owner.set(key, canonical)
      }
      if (typeof row?.name === 'string' && row.name.trim()) names.set(canonical, row.name.trim())
    }
    // 清单里认出本机自己时，它记下的旧 id 也算本机身份。
    const selfOwner = localId ? owner.get(localId) : undefined
    if (selfOwner) {
      for (const [id, canonical] of owner) if (canonical === selfOwner) selfIds.add(id)
    }
    return {
      selfIds,
      canonical: (id) => {
        const key = normalizeMachineId(id)
        return key ? owner.get(key) ?? key : null
      },
      name: (id) => names.get(id) ?? null
    }
  }

  function project(rows, machine) {
    const view = machineView(machine)
    const localMachineId = normalizeMachineId(typeof machine === 'string' ? machine : machine?.id)
    const machineKey = JSON.stringify([
      localMachineId,
      [...view.selfIds].sort(),
      (typeof machine === 'object' ? machine?.machines ?? [] : []).map((row) => [row?.id, row?.name, row?.previousIds])
    ])
    if (
      cache?.rows === rows &&
      cache.machineKey === machineKey &&
      cache.sources === combined
    ) {
      return cache.value
    }
    const remoteIds = new Set()
    // 读不出本机身份时不做任何归属投影：把别的电脑的会话标成「本机」比不标更危险。
    if (localMachineId) {
      for (const row of rows) {
        const id = view.canonical(row.originMachineId ?? combined.get(row.id))
        if (id && !view.selfIds.has(id)) remoteIds.add(id)
      }
    }
    if (remoteIds.size) {
      sourceHues ??= readHues?.() ?? {}
      const next = assignSourceHues(remoteIds, sourceHues, [...view.selfIds])
      if (next !== sourceHues) {
        sourceHues = next
        saveHues?.(next)
      }
    }
    const previous = cache?.rows === rows ? cache.value : rows
    const projected = !localMachineId ? rows : rows.map((row, index) => {
      const raw = row.originMachineId ?? combined.get(row.id)
      const machineId = view.canonical(raw)
      if (!machineId || view.selfIds.has(machineId)) return row
      const kind = row.originMachineId ? 'origin' : 'sync'
      const machineName = view.name(machineId)
      const old = previous[index]
      if (
        old.remoteSource?.machineId === machineId &&
        old.remoteSource.kind === kind &&
        old.remoteSource.machineName === machineName
      )
        return old
      return {
        ...row,
        remoteSource: {
          machineId,
          kind,
          hue: sourceHues[machineId],
          ...(machineName ? { machineName } : {})
        }
      }
    })
    const value = projected.every((row, i) => row === previous[i]) ? previous : projected
    cache = { rows, machineKey, sources: combined, value }
    return value
  }

  // Reconnect to the last published frame. An intermediate count may be
  // superseded before the next broadcast.
  return { bind, progress: () => published, project }
}
