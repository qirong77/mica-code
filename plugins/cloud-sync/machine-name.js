import { hostname } from 'node:os'
import { ensureMachineIdentity, readMachineIdentity, writeMachineIdentity } from '@packages/mica-config/index.js'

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

/**
 * 把设置里的「本机昵称」落到 `machine.json` 的 `name` 上。
 *
 * 这一份名字同时被三处读：同步握手（服务端机器登记）、`desktop/machines.json`
 * 机器清单（侧栏提示）、远程工作区的设备登记（设备选择框）。所以只在这里改一处，
 * 三处就都跟着变；留空回落到主机名。只在真的变了时才写文件，每轮同步调用不会抖动。
 */
export function applyMachineNickname(value) {
  const identity = ensureMachineIdentity()
  const wanted = cleanMachineNickname(value) || hostName()
  if (wanted === identity.name) return identity.name
  return writeMachineIdentity({ id: identity.id, name: wanted, createdAt: identity.createdAt }).name
}

/** 当前生效的机器名（不写文件）：给只读场景用。 */
export function currentMachineName() {
  return cleanMachineNickname(readMachineIdentity()?.name) || hostName()
}
