import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { readMachineIdentity } from '@packages/mica-config/index.js'
import { writeTextFileAtomic } from '@packages/mica-config/atomicWrite.js'
import { normalizeMachineId } from './session-origin-id.js'

/** 云端机器清单的文档键：每台电脑只写自己那一行，合并按 id 去重。 */
export const MACHINES_SYNC_KEY = 'desktop/machines.json'
const LOCAL_FILE = 'desktop-machines.json'
const VERSION = 1

/**
 * 账号内的机器清单。
 *
 * 每台电脑把自己的身份（当前 id、用过的旧 id、名字、平台）发布成一行，云端合并成一份
 * 清单再回到每台电脑。有了它，别的电脑才认得「那个旧 id 其实是同一台机器」，
 * 侧栏也才能写「公司的 Mac」而不是一串 uuid。清单只是展示用的归属信息，
 * 不参与任何写入授权——权限仍按会话快照的 `originMachineId` 判定。
 */
export function createMachineRegistry({ directory, readLocal = readMachineIdentity }) {
  const file = () => join(directory(), LOCAL_FILE)

  function readRemote() {
    try {
      if (!existsSync(file())) return []
      const raw = JSON.parse(readFileSync(file(), 'utf8'))
      return normalizeRows(raw?.machines)
    } catch {
      return []
    }
  }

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

  /** 本机视角的整份清单：自己那一行总是最新的本机身份，其余来自同步到的那份。 */
  function rows() {
    const mine = localRow()
    const merged = new Map()
    for (const row of readRemote()) merged.set(row.id, row)
    if (mine) merged.set(mine.id, mine)
    return [...merged.values()].sort((a, b) => (a.id < b.id ? -1 : 1))
  }

  function encode(list) {
    // 永远给出一份可用的文档：返回 null 会被同步引擎当成「本机删掉了这份清单」，
    // 一台还没生成身份的机器就能把云端清单推成墓碑。
    return Buffer.from(`${JSON.stringify({ version: VERSION, machines: list }, null, 2)}\n`)
  }

  function writeRemote(list) {
    const mine = localRow()
    const others = list.filter((row) => row.id !== mine?.id)
    if (!others.length) {
      if (existsSync(file())) writeTextFileAtomic(file(), `${JSON.stringify({ version: VERSION, machines: [] })}\n`)
      return
    }
    writeTextFileAtomic(file(), `${JSON.stringify({ version: VERSION, machines: others }, null, 2)}\n`)
  }

  return {
    /** 交给宿主的同步引擎：`desktop/machines.json` 的本地表示。 */
    document: {
      read: () => encode(rows()),
      replace(bytes, expectedHash) {
        const current = encode(rows())
        const hash = current ? createHash('sha256').update(current).digest('hex') : null
        if (hash !== expectedHash) return false
        writeRemote(bytes === null ? [] : normalizeRows(JSON.parse(bytes.toString('utf8'))?.machines))
        return true
      },
      /**
       * 三路合并：按 id 取最新的一行，自己那一行永远以本机为准。
       * 两边同时发布各自的行时都不会丢——清单是「并集」而不是一份互相覆盖的文档。
       */
      merge(base, local, remote) {
        const mine = localRow()
        const merged = new Map()
        // 先旧后新：别人的行以云端最新为准，自己那一行最后覆盖。
        for (const bytes of [base, local, remote]) {
          for (const row of bytes ? normalizeRows(JSON.parse(bytes.toString('utf8'))?.machines) : [])
            merged.set(row.id, row)
        }
        if (mine) merged.set(mine.id, mine)
        const value = encode([...merged.values()].sort((a, b) => (a.id < b.id ? -1 : 1)))
        const conflict = Boolean(base && remote && local && !base.equals(remote) && !base.equals(local))
        return { bytes: value, conflict }
      }
    },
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

function normalizeIds(ids, self) {
  if (!Array.isArray(ids)) return []
  return [...new Set(ids.map((value) => normalizeMachineId(value)).filter((id) => Boolean(id) && id !== self))]
}

function normalizeRows(machines) {
  if (!Array.isArray(machines)) return []
  const rows = new Map()
  for (const row of machines) {
    const id = normalizeMachineId(row?.id)
    if (!id) continue
    rows.set(id, {
      id,
      name: typeof row?.name === 'string' && row.name.trim() ? row.name.trim() : id,
      platform: typeof row?.platform === 'string' ? row.platform : '',
      previousIds: normalizeIds(row?.previousIds, id),
      updatedAt: typeof row?.updatedAt === 'string' ? row.updatedAt : new Date(0).toISOString()
    })
  }
  return [...rows.values()]
}
