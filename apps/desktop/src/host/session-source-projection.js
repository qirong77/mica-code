import { normalizeMachineId } from './session-origin-id.js'
import { assignSourceHues } from './session-source-hues.js'

/**
 * 侧栏的机器来源投影，只用来给行补一台「创建机器」的提示（外加一个稳定的机器色相，
 * 行上目前不据此染色），从不用于授权写入。
 *
 * 机器的判定只看会话元数据里的**创建机器**（`originMachineId`）。曾经试过用同步基线里的
 * 「云端最后写入者」补位，结果一台电脑换过身份、或两台电脑共用过同一个身份时，整段历史
 * 都会被染成「别的电脑」——那只是谁先上传过，不是谁创建的。缺创建机器的老会话保持普通行。
 */
export function createSessionSourceProjection({
  onMetadataChanged,
  onChanged,
  readHues,
  saveHues,
  changeBatchMs = 1200
}) {
  let changeTimer = null
  let sourceHues = null
  let cache = null
  function bind() {
    let disposed = false
    return {
      api: {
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
        }
      },
      dispose() {
        disposed = true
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
    const hasMachineRegistry = typeof machine === 'object' && Array.isArray(identity.machines)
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
      known: (id) => !hasMachineRegistry || selfIds.has(id) || owner.has(id),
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
      cache.machineKey === machineKey
    ) {
      return cache.value
    }
    const remoteIds = new Set()
    // 读不出本机身份时不做任何归属投影：把别的电脑的会话标成「本机」比不标更危险。
    if (localMachineId) {
      for (const row of rows) {
        const id = view.canonical(row.originMachineId)
        if (id && (view.known(id) || row.originMachineName) && !view.selfIds.has(id))
          remoteIds.add(id)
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
      const machineId = view.canonical(row.originMachineId)
      if (
        !machineId ||
        (!view.known(machineId) && !row.originMachineName) ||
        view.selfIds.has(machineId)
      )
        return row
      const machineName = view.name(machineId) ?? row.originMachineName
      const old = previous[index]
      if (
        old.remoteSource?.machineId === machineId &&
        old.remoteSource.machineName === machineName
      )
        return old
      return {
        ...row,
        remoteSource: {
          machineId,
          hue: sourceHues[machineId],
          ...(machineName ? { machineName } : {})
        }
      }
    })
    const value = projected.every((row, i) => row === previous[i]) ? previous : projected
    cache = { rows, machineKey, value }
    return value
  }

  return { bind, project }
}
