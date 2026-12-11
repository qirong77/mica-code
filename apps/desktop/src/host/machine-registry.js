import { rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { readMachineIdentity } from '@packages/mica-config/index.js'
import { normalizeMachineId } from './session-origin-id.js'

/**
 * 账号内的机器清单。
 *
 * 云模式的权威清单来自 Session Service 的 machines 表；这里只读取本机身份。
 * 不再维护第二份 `desktop-machines.json`，避免旧 ID 和旧名字在两台电脑上分叉。
 */
export function createMachineRegistry({ directory, readLocal = readMachineIdentity }) {
  // The old cloud-document copy is no longer read. Remove it once so a stale
  // identity cannot confuse diagnostics or a future fallback.
  rmSync(join(directory(), 'desktop-machines.json'), { force: true })

  function localRow() {
    const identity = readLocal()
    const id = normalizeMachineId(identity?.id)
    if (!id) return null
    let updatedAt = identity.createdAt ?? new Date(0).toISOString()
    try {
      updatedAt = new Date(statSync(join(directory(), 'machine.json')).mtimeMs).toISOString()
    } catch {
      // machine.json 读不到 mtime 时用创建时间：同内容同时间，不会让清单反复变动。
    }
    return {
      id,
      name: String(identity.name || id).trim(),
      platform: process.platform,
      previousIds: normalizeIds(identity.previousIds, id),
      updatedAt
    }
  }

  /** 本地模式只有本机这一行；云模式由调用方合并 Session Service 清单。 */
  function rows() {
    const mine = localRow()
    return mine ? [mine] : []
  }

  return {
    /** 侧栏投影用的机器视图。 */
    view: () => {
      const identity = readLocal()
      const id = normalizeMachineId(identity?.id)
      const machines = rows().sort((left, right) => {
        if (left.id === id) return -1
        if (right.id === id) return 1
        return left.name.localeCompare(right.name, 'zh-CN')
      })
      return {
        id,
        previousIds: normalizeIds(identity?.previousIds, id),
        machines
      }
    },
    list: rows
  }
}

/** Server registration is authoritative for cloud session provenance labels. */
export function applyServerMachineRows(base, payload) {
  const rows = Array.isArray(payload?.machines) ? payload.machines : []
  if (!rows.length) return base
  const local = rows.find((row) => row?.machineId === base.id)
  return {
    id: base.id,
    previousIds: Array.isArray(local?.previousIds) ? local.previousIds : base.previousIds,
    machines: rows.map((row) => ({
      id: row.machineId,
      name: row.machineName || row.machineId,
      previousIds: Array.isArray(row.previousIds) ? row.previousIds : []
    }))
  }
}

function normalizeIds(ids, self) {
  if (!Array.isArray(ids)) return []
  return [...new Set(ids.map((value) => normalizeMachineId(value)).filter((id) => Boolean(id) && id !== self))]
}
