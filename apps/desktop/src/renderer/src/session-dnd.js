/**
 * 侧栏会话的排序与拖放决策。抽成纯函数是因为 HTML5 拖拽没法在自动化里驱动：
 * 这里能覆盖「同分区重排 / 跨分区移动 / 不合法 drop」的全部分支，组件只负责调用。
 */

import { groupSubtreeIds } from './session-projects'
import { sessionOrderTime } from './session-order-stability'

/**
 * 侧栏「最近」排序：按排序时刻倒序。运行中的会话由 session-order-stability.js
 * 冻结在开始那一拍（checkpoint 推进 updatedAtMs 不会让它来回跳），其余照旧读
 * updatedAtMs。
 */
export function byUpdatedDesc(a, b) {
  return sessionOrderTime(b) - sessionOrderTime(a)
}

/** 按手动顺序排序，未收录的新会话按 fallback 追加到末尾 */
export function orderSessions(items, order, fallback) {
  const byId = new Map(items.map((session) => [session.id, session]))
  const known = order.map((id) => byId.get(id)).filter(Boolean)
  const seen = new Set(known.map((session) => session.id))
  const rest = items.filter((session) => !seen.has(session.id)).sort(fallback)
  return [...known, ...rest]
}

/**
 * 分组换父级：落到分组行 = 挂进那个分组，落到 Projects 标题 = 回到根。
 * 自己、自己的子树、以及本来就在那个父级下的落点都返回 null（不产生变更）。
 */
function resolveGroupDrop({ drag, section, groupId, groups, position }) {
  if (section !== 'project') return null
  const source = groups.find((group) => group.id === drag.id)
  if (!source) return null
  if (position === 'before' || position === 'after') {
    const target = groups.find((group) => group.id === groupId)
    if (!target || groupSubtreeIds({ groups }, drag.id).has(target.id)) return null
    return {
      kind: 'move-group',
      groupId: drag.id,
      parentId: target.parentId ?? null,
      placement: { targetId: target.id, position }
    }
  }
  const parentId = groupId ?? null
  if (parentId && !groups.some((group) => group.id === parentId)) return null
  if (parentId === drag.id) return null
  if (parentId && groupSubtreeIds({ groups }, drag.id).has(parentId)) return null
  if ((source.parentId ?? null) === parentId) return null
  return { kind: 'move-group', groupId: drag.id, parentId }
}

/**
 * 一次 drop 该做什么：
 * - 拖的是一条 subagent 派生子会话（`parentSessionId`）= 什么都不做：派生关系固定，
 *   行上本来就 `draggable=false`，这里再当一道防线；
 * - 拖的是一条普通嵌套子行（`nestedParentSessionId`）= 可以改挂到别的会话下面，也可以
 *   拖到别的分区/分组（由宿主顺带解除嵌套）；同一分区里的上下排序不接，位置仍由父会话决定；
 * - 跨分区（或跨分组）= 移动，目标分区由落点决定（Pinned / 某个分组 / Recent 三选一）；
 * - 拖的是分组 = 换父级（嵌套），见 resolveGroupDrop；
 * - 落到会话行中间那条带子 = 成为它的子会话（`parentSessionId`）；
 * - 同分区 = 手动重排（Recent 按时间排序，不参与）；
 * - 其余情况返回 null，表示这次 drop 不产生任何变更。
 *
 * `descendantIds` 是被拖动会话自己的子树：拖进子树会把父子关系弄成环，
 * 所以那种落点一律拒绝（数据上不合法，不是界面偏好）。
 */
export function resolveDrop({
  drag,
  section,
  targetId,
  groupId = null,
  groups = [],
  items = [],
  order = [],
  position = null,
  descendantIds = null
}) {
  if (!drag) return null
  if (drag.kind === 'group') return resolveGroupDrop({ drag, section, groupId, groups, position })
  if (drag.parentSessionId) return null
  if (drag.id === targetId) return null
  // 落到会话行正中 = 拖进这个会话。草稿还没落盘，没有可以挂父级的会话快照。
  if (position === 'into') {
    if (drag.kind !== 'session') return null
    if (descendantIds instanceof Set && descendantIds.has(targetId)) return null
    return { kind: 'nest', parentId: targetId }
  }
  const sameTarget = drag.section === section && (drag.groupId ?? null) === (groupId ?? null)
  if (!sameTarget) return { kind: 'move', target: { section, groupId } }
  // 普通嵌套子行在同分区里同样不参与手动排序：它在侧栏的位置由父会话决定。
  if (drag.nestedParentSessionId) return null
  // Recent 按时间排，没有手动顺序可言；Pinned 与分组内则不看工作目录——
  // 侧栏是「我自己的清单」，跨目录的两个会话照样要能前后挪。
  if (drag.kind !== 'session' || section === 'recent') return null

  const ids = orderSessions(items, order, byUpdatedDesc).map((session) => session.id)
  const from = ids.indexOf(drag.id)
  if (from < 0) return null
  ids.splice(from, 1)
  const at = ids.indexOf(targetId)
  if (at < 0) return null
  ids.splice(position === 'before' ? at : at + 1, 0, drag.id)
  return { kind: 'reorder', ids }
}

/**
 * 拖到一行上时，光标在纵向的哪个位置、算哪种落点。
 *
 * 中间一半 = 嵌套 / 进入这一级，上下各四分之一 = 排到前面或后面。行高只有 24px，
 * 所以上下两条带子留得不宽：想把会话挂到另一条下面时，往行的中间放就行，不用按修饰键。
 *
 * `canNest` 由调用方判断（草稿没有会话快照、拖进自己的子树会成环、已经在里面了……），
 * 这里只管纵向位置这一层，分组行与会话行共用同一套规则。
 */
export function rowDropPosition({ ratio, canNest = true } = {}) {
  const value = Number.isFinite(ratio) ? ratio : 0.5
  if (canNest && value > 0.25 && value < 0.75) return 'into'
  return value < 0.5 ? 'before' : 'after'
}

export function sessionRowDropPosition({ ratio, drag, targetId, descendantIds, canNestInto = true }) {
  const canNest =
    canNestInto &&
    drag?.kind === 'session' &&
    !descendantIds?.has(targetId)
  return rowDropPosition({ ratio, canNest })
}

/**
 * 分组行上的落点。`rowDropPosition` 的「不能嵌套就按上下两半分档」在这里同样成立，
 * 否则拖到兄弟分组的中间什么都不发生（中间那一半被判成「已经在这个父级下」），
 * 上下两头又只有 6px，看起来就是「文件夹根本拖不动」。返回 null 表示这个落点不成立。
 */
export function groupRowDrop({ ratio, drag, groupId = null, groups = [] }) {
  if (!drag || drag.kind !== 'group') return null
  const canNest = !!resolveGroupDrop({
    drag,
    section: 'project',
    groupId,
    groups,
    position: 'into'
  })
  const position = rowDropPosition({ ratio, canNest })
  // 拖到自己当前所在的那个分组行上：中间是「已经在内」，上下两头排出去也只是把它从父级里
  // 拽出来——「往父级上放反而离开了父级」比不动更难理解，这一行干脆整行不接。
  if (position !== 'into' && groupId && groupId === (drag.groupId ?? null)) return null
  return resolveGroupDrop({ drag, section: 'project', groupId, groups, position }) ? position : null
}
