/**
 * 内置会话标签的云端同步。
 *
 * 标签现在是产品自带的能力（不再是插件），数据在 `$MICA_HOME/session-tags.json`；云端模式下
 * 它和项目分组一样是账号级的：整份文档放进会话服务的 `app_settings`（key `session-tags`，
 * 走通用设置接口与 revision/CAS，不需要改云端数据库的表或代码）。
 *
 * 两台机器可能各自改过标签（本机加了标签、另一台删了一个标签、各给不同会话打了标），
 * 所以首次见到远端文档与 409 冲突都做三方合并，而不是整份覆盖：
 * - options 按 id 合并（label / color 字段级三方合并，一边新增的保留，一边删除的生效）；
 * - assignments 按「会话 × 标签」的存在性做布尔三方合并（一边删、另一边加互不干扰）；
 * - 还没有共同祖先时：刚预置的默认标签让位于远端（新机器不会把 待办/稍后/参考 缝回去），
 *   其余情况取并集。
 */
import { createCloudDocumentSync } from './cloud-document-sync.js'
import {
  BUILTIN_TAGS_NAME,
  BUILTIN_TAGS_PROVIDER_ID,
  createBuiltinTagsDocument,
  notifyAnnotationsChanged
} from './session-annotations.js'
import {
  DEFAULT_TAGS_BYTES,
  decodeSessionTags,
  encodeSessionTags
} from './session-tags-codec.js'

/** app_settings 里这份文档的 key（符合服务端的 `[a-z][a-z0-9-]{0,63}`）。 */
export const CLOUD_SESSION_TAGS_KEY = 'session-tags'

const EMPTY = { version: 1, name: BUILTIN_TAGS_NAME, options: [], assignments: {} }

const sameOption = (a, b) => a.label === b.label && a.color === b.color

/** 字段级三方合并：一边没改跟另一边；两边改成不同值算冲突，取本机。 */
function pickField(base, local, remote, markConflict) {
  if (local === remote) return local
  if (local === base) return remote
  if (remote === base) return local
  markConflict()
  return local
}

function mergeOptions(base, local, remote, markConflict) {
  const b = new Map(base.options.map((option) => [option.id, option]))
  const l = new Map(local.options.map((option) => [option.id, option]))
  const r = new Map(remote.options.map((option) => [option.id, option]))
  const options = []
  for (const [id, lo] of l) {
    const bo = b.get(id)
    const ro = r.get(id)
    if (ro) {
      if (!bo) {
        // 两边都新增了同一 id：字段一致就一份，不一致算冲突、取本机
        if (!sameOption(lo, ro)) markConflict()
        options.push(lo)
      } else {
        options.push({
          id,
          label: pickField(bo.label, lo.label, ro.label, markConflict),
          color: pickField(bo.color, lo.color, ro.color, markConflict)
        })
      }
    } else if (!bo) {
      // 本机新增、远端没有
      options.push(lo)
    } else if (!sameOption(lo, bo)) {
      // 本机改过、远端删了：保留本机的修改（用户在这边刚改过它）
      markConflict()
      options.push(lo)
    }
    // 否则：远端删了、本机没动 → 跟随删除
  }
  for (const [id, ro] of r) {
    if (l.has(id)) continue
    const bo = b.get(id)
    if (!bo) {
      // 远端新增
      options.push(ro)
    } else if (!sameOption(ro, bo)) {
      // 本机删了、远端改了：以本机的删除为准，但记一笔冲突
      markConflict()
    }
  }
  return options
}

function mergeAssignments(base, local, remote, options, markConflict) {
  const orderIndex = new Map(options.map((option, index) => [option.id, index]))
  const localOptionIds = new Set(local.options.map((option) => option.id))
  const remoteOptionIds = new Set(remote.options.map((option) => option.id))
  const sessionIds = new Set([
    ...Object.keys(base.assignments),
    ...Object.keys(local.assignments),
    ...Object.keys(remote.assignments)
  ])
  const assignments = {}
  for (const sessionId of [...sessionIds].sort()) {
    const bl = base.assignments[sessionId] ?? []
    const ll = local.assignments[sessionId] ?? []
    const rl = remote.assignments[sessionId] ?? []
    const kept = []
    for (const id of new Set([...bl, ...ll, ...rl])) {
      if (!orderIndex.has(id)) continue
      const inBase = bl.includes(id)
      const inLocal = ll.includes(id)
      const inRemote = rl.includes(id)
      let present
      if (!localOptionIds.has(id) || !remoteOptionIds.has(id)) {
        // 这个标签只存在于合并后的一侧（单边新增 / 单边改了另一边删了）：跟那一侧
        present = localOptionIds.has(id) ? inLocal : inRemote
      } else if (inLocal === inRemote) {
        present = inLocal
      } else if (inLocal === inBase) {
        present = inRemote
      } else if (inRemote === inBase) {
        present = inLocal
      } else {
        markConflict()
        present = inLocal
      }
      if (present) kept.push(id)
    }
    kept.sort((a, b) => orderIndex.get(a) - orderIndex.get(b))
    if (kept.length > 0) assignments[sessionId] = kept
  }
  return assignments
}

function mergeThreeWay(base, local, remote) {
  let conflict = false
  const markConflict = () => {
    conflict = true
  }
  const options = mergeOptions(base, local, remote, markConflict)
  const assignments = mergeAssignments(base, local, remote, options, markConflict)
  const name = pickField(base.name, local.name, remote.name, markConflict)
  return { doc: { version: 1, name, options, assignments }, conflict }
}

/**
 * 三方合并两份规范字节的标签文档，返回 `{ bytes, conflict }`。
 *
 * `base` 为 null（还没有共同祖先）时：刚预置的默认标签让位于远端，远端还是默认标签则
 * 保留本机，否则按「空祖先」取并集。
 */
export function mergeSessionTags(base, local, remote) {
  if (!remote) {
    return local && !(base && base.equals(local))
      ? { bytes: local, conflict: true }
      : { bytes: null, conflict: false }
  }
  if (!local) return { bytes: remote, conflict: false }
  if (base && base.equals(local)) return { bytes: remote, conflict: false }
  if (base && base.equals(remote)) return { bytes: local, conflict: false }
  const l = decodeSessionTags(local)
  const r = decodeSessionTags(remote)
  let merged
  if (!base) {
    if (encodeSessionTags(l).equals(DEFAULT_TAGS_BYTES)) return { bytes: remote, conflict: false }
    if (encodeSessionTags(r).equals(DEFAULT_TAGS_BYTES)) return { bytes: local, conflict: false }
    merged = mergeThreeWay(EMPTY, l, r)
  } else {
    merged = mergeThreeWay(decodeSessionTags(base), l, r)
  }
  return { bytes: encodeSessionTags(merged.doc), conflict: merged.conflict }
}

/**
 * 桌面运行时在云端模式下创建并 `start()`：15s 拉一次、本地改完 800ms 后推一次。
 * 第一台有标签的机器在服务端还没有这份文档时会主动把本机这份推上去。
 */
export function createCloudSessionTagsSync(options = {}) {
  return createCloudDocumentSync({
    document: createBuiltinTagsDocument(),
    notify: () => notifyAnnotationsChanged(BUILTIN_TAGS_PROVIDER_ID),
    ...options,
    key: CLOUD_SESSION_TAGS_KEY,
    merge: mergeSessionTags,
    mergeOnFirstPull: true,
    pushWhenRemoteMissing: true
  })
}
