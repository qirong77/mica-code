import { existsSync, readFileSync, statSync } from 'fs'
import { ensureMachineIdentity, readMachineIdentity, readMachineSelfIds } from '@packages/mica-config/index.js'
import { sessionFile } from './chat-session-read'
import { HEAD_BYTES, readTopLevelOriginMachineId } from './session-file-head'
import { normalizeMachineId } from './session-origin-id.js'
export { normalizeMachineId } from './session-origin-id.js'

/**
 * 会话归属：这条会话是本机创建的，还是别的电脑同步过来的只读副本。
 *
 * 同步会把另一台电脑写下的会话原样落到本机 `sessions/` 里。在别处「继续」它，等于用本机
 * 的 cwd、插件和 API key 续写一段本机没参与过的历史，两边随后各存一份、互相覆盖。
 * 归属只在这里判一次，运行入口统一问它。
 *
 * 规则：有归属且对本机身份 → 可跑；有归属但对不上 → 只读副本；有归属却读不出本机身份 →
 * 先补一个（`ensureMachineIdentity`）再比，仍无法核对就拒绝；没有归属（旧会话）→ 原路径。
 *
 * 「本机身份」是当前 id **加上这台电脑用过的旧 id**：换过数据目录之后，旧会话仍写着
 * 旧 id，不认它就等于把自己写的历史判成别人的只读副本。
 *
 * 判断只读文件头：它在每条消息的发送热路径上，不能为一次检查解析几十 MB。
 */

/** 拒绝理由的标记：页面据此把「只读副本 / 身份无法核对」和别的发送失败分开。 */
export const FOREIGN_SESSION_CODE = 'foreign-session'
export const UNVERIFIED_MACHINE_CODE = 'machine-identity-unverified'

/** 本机身份，只读不创建；读不到返回 null。 */
export function currentMachineId() {
  try {
    return normalizeMachineId(readMachineIdentity()?.id)
  } catch {
    return null
  }
}

/** 比对用的本机身份：缺失时补一个（生成或修复 `machine.json`），仍不行就是 null。 */
export function ensureCurrentMachineId() {
  const existing = currentMachineId()
  if (existing) return existing
  try {
    return normalizeMachineId(ensureMachineIdentity().id)
  } catch {
    return null
  }
}

/**
 * 会话文件里的 `originMachineId`；`undefined` 表示不知道（文件不存在、解析不了、或是
 * 本字段出现之前写的会话）。小文件整份解析，大文件只读文件头。
 */
export function readSessionOriginMachineId(sessionId) {
  const file = sessionFile(sessionId)
  if (!file || !existsSync(file)) return undefined
  let size
  try {
    size = statSync(file).size
  } catch {
    return undefined
  }
  if (size <= HEAD_BYTES) {
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8'))
      return normalizeMachineId(raw?.originMachineId) ?? undefined
    } catch {
      return undefined
    }
  }
  return normalizeMachineId(readTopLevelOriginMachineId(file)) ?? undefined
}

/**
 * 归属判定：`'local'` 本机 / `'foreign'` 别的电脑的副本 / `'unknown'` 没有归属信息 /
 * `'unverified'` 有归属但本机身份无法核对。
 */
export function resolveSessionOrigin(sessionId, options) {
  if (typeof sessionId !== 'string' || !sessionId.trim()) return 'unknown'
  return inspectOwnership(sessionId, options).state
}

/**
 * 不能在本机运行时返回 `{ ok: false, code, error }`，可以运行（含归属未知）时返回 null。
 *
 * 调用方把它直接当返回值交出去即可。文案要说清「为什么不行 + 该去哪里继续」。
 */
export function rejectForeignSession(sessionId, options) {
  if (typeof sessionId !== 'string' || !sessionId.trim()) return null
  const { origin, state } = inspectOwnership(sessionId, options)
  if (state === 'local' || state === 'unknown') return null
  if (state === 'unverified') {
    return {
      ok: false,
      code: UNVERIFIED_MACHINE_CODE,
      originMachineId: origin,
      error:
        `这条会话带着机器归属标记（${origin.slice(0, 8)}…），但本机身份（$MICA_HOME/machine.json）` +
        '读不出来也无法生成，无法核对它是否属于这台电脑，不能在本机继续。请修复这台机器的身份文件后再试，或回到原来那台电脑的工作区。'
    }
  }
  return {
    ok: false,
    code: FOREIGN_SESSION_CODE,
    originMachineId: origin,
    error: `这条会话是在另一台电脑（${origin.slice(0, 8)}…）上创建的，本机只同步到了它的只读副本，不能在这里继续。请回到原来那台电脑的工作区打开它。`
  }
}

function inspectOwnership(sessionId, options) {
  const origin = readSessionOriginMachineId(sessionId)
  if (!origin) return { origin: undefined, state: 'unknown' }
  // 显式给了 machineId（同步/测试）就只用它，不去碰本机的 machine.json。
  const explicit = options && typeof options === 'object' && 'machineId' in options
  const current = explicit ? normalizeMachineId(options.machineId) : ensureCurrentMachineId()
  if (!current) return { origin, state: 'unverified' }
  const previous = explicit
    ? (Array.isArray(options.previousMachineIds) ? options.previousMachineIds : [])
    : readMachineSelfIds()
  const self = new Set([current, ...previous.map((id) => normalizeMachineId(id)).filter(Boolean)])
  return { origin, state: self.has(origin) ? 'local' : 'foreign' }
}
