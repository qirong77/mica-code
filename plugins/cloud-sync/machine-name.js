import { readFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'
import {
  ensureMachineIdentity,
  machineIdentityPath,
  readMachineIdentity,
  writeMachineIdentity
} from '@packages/mica-config/index.js'

export const MACHINE_NAME_LIMIT = 32

/** 昵称是给人看的：折叠空白、去掉控制字符、按字符（不是字节）截断。 */
export function cleanMachineNickname(value) {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  if (!text) return ''
  return [...text].filter((char) => char >= ' ').slice(0, MACHINE_NAME_LIMIT).join('')
}

function hostName() {
  return hostname().replace(/\.local$/, '') || 'Mica machine'
}

function selfIds(identity) {
  return [identity?.id, ...(identity?.previousIds ?? [])]
    .map((value) => String(value ?? '').trim().toLowerCase())
    .filter(Boolean)
}

/**
 * 同步到本机的机器清单（`desktop/machines.json` 的落盘表示）。
 *
 * 只读：这份文件由宿主写，插件读它是为了知道「别的电脑叫什么名字」。
 * 读不到就当没有别的机器——没接入云的机器本来就无从判断。
 */
export function siblingMachines() {
  try {
    const raw = JSON.parse(readFileSync(join(dirname(machineIdentityPath()), 'desktop-machines.json'), 'utf8'))
    return Array.isArray(raw?.machines) ? raw.machines : []
  } catch {
    return []
  }
}

/**
 * 昵称在账号内必须唯一：设备选择框、侧栏提示和同步错误都只写名字，
 * 两台电脑同名之后用户无法从文案里分清是哪一台。大小写与空白归一后比较。
 *
 * 返回占用这个名字的机器（`{ id, name }`）；没人用时返回 null。
 * 自己（含 `previousIds`）的行不算冲突。
 */
export function machineNameOwner(name, machines, own = []) {
  const wanted = cleanMachineNickname(name).toLocaleLowerCase('en-US')
  if (!wanted) return null
  const mine = new Set((Array.isArray(own) ? own : [...own]).map((id) => String(id ?? '').toLowerCase()))
  for (const row of Array.isArray(machines) ? machines : []) {
    if (!row || typeof row !== 'object') continue
    const id = String(row.id ?? '').trim()
    if (id && mine.has(id.toLowerCase())) continue
    if (cleanMachineNickname(row.name).toLocaleLowerCase('en-US') === wanted) return { id, name: String(row.name) }
  }
  return null
}

/**
 * 设置里的昵称最后会变成什么：被别的电脑占用时保持原名，并告诉调用方是谁占了。
 * 只读，不写 `machine.json`；同步引擎每轮用 `applyMachineNickname` 落盘。
 */
export function machineNicknameStatus(value, options = {}) {
  const identity = ensureMachineIdentity()
  const wanted = cleanMachineNickname(value) || hostName()
  const owner =
    wanted === identity.name ? null : machineNameOwner(wanted, options.machines ?? siblingMachines(), selfIds(identity))
  return { wanted, applied: owner ? identity.name : wanted, owner: owner ?? null }
}

/**
 * 把设置里的「本机昵称」落到 `machine.json` 的 `name` 上。
 *
 * 这一份名字同时被三处读：同步握手（服务端机器登记）、`desktop/machines.json`
 * 机器清单（侧栏提示）、设备选择框里的设备登记。所以只在这里改一处，
 * 三处就都跟着变；留空回落到主机名。只在真的变了时才写文件，每轮同步调用不会抖动。
 *
 * 账号内重名时不写入：返回当前生效的名字，冲突由调用方报给用户（见 `machineNicknameStatus`）。
 */
export function applyMachineNickname(value, options = {}) {
  const identity = ensureMachineIdentity()
  const wanted = cleanMachineNickname(value) || hostName()
  if (wanted === identity.name) return identity.name
  const taken = machineNameOwner(wanted, options.machines ?? siblingMachines(), selfIds(identity))
  if (taken) return identity.name
  return writeMachineIdentity({ id: identity.id, name: wanted, createdAt: identity.createdAt }).name
}

/** 当前生效的机器名（不写文件）：给只读场景用。 */
export function currentMachineName() {
  return cleanMachineNickname(readMachineIdentity()?.name) || hostName()
}
