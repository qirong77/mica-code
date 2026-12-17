import { isRecord } from '@packages/mica-common/guards.js'
import {
  emptyProjects,
  isProjectEntryId,
  normalizeNesting,
  normalizeProjects,
  PROJECTS_VERSION
} from './session-projects.js'

export const PROJECTS_SYNC_KEY = 'desktop/session-projects.json'

export function normalizeOrder(ids) {
  return Array.isArray(ids) ? [...new Set(ids.filter(isProjectEntryId))] : []
}

function groupOrder(groups) {
  const orders = new Map()
  for (const group of groups) {
    if (!orders.has(group.parentId)) orders.set(group.parentId, [])
    orders.get(group.parentId).push(group.id)
  }
  return orders
}

/** Canonical cloud projection of the existing Projects file and only the project rows of sort. */
export function encodeProjects(projects, sort) {
  const groups = new Map(projects.groups.map((group) => [group.id, group]))
  const childIds = groupOrder(projects.groups)
  const queue = [...(childIds.get(null) ?? [])].reverse()
  const ordered = []
  while (queue.length) {
    const id = queue.pop()
    ordered.push(groups.get(id))
    const children = childIds.get(id) ?? []
    for (let i = children.length - 1; i >= 0; i--) queue.push(children[i])
  }
  const assignments = Object.fromEntries(Object.keys(projects.assignments).sort().map((id) => [id, projects.assignments[id]]))
  const order = Object.fromEntries([...groups.keys()].sort().flatMap((id) => {
    const ids = normalizeOrder(sort[`project:${id}`]).filter((sessionId) => assignments[sessionId] === id)
    return ids.length ? [[id, ids]] : []
  }))
  // nesting：用户手动拖出来的普通嵌套（与 subagent 的固定 parentSessionId 无关）。
  const nesting = Object.fromEntries(
    Object.entries(projects.nesting || {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  )
  return Buffer.from(
    JSON.stringify({ version: PROJECTS_VERSION, groups: ordered, assignments, order, nesting })
  )
}

export function decodeProjects(bytes) {
  if (!bytes) return { ...emptyProjects(), order: {} }
  const raw = JSON.parse(bytes.toString('utf8'))
  if (raw?.version !== PROJECTS_VERSION || !Array.isArray(raw.groups) || !isRecord(raw.assignments) || !isRecord(raw.order)) {
    throw new Error('云端 Projects 数据格式无效或不再支持')
  }
  const projects = normalizeProjects(raw)
  if (projects.groups.length !== raw.groups.length || Object.keys(projects.assignments).length !== Object.keys(raw.assignments).length) {
    throw new Error('云端 Projects 分组或会话归属无效')
  }
  // nesting 是后加的字段：缺失当没有普通嵌套（同版本扩展，旧文档照常读入）。
  if (raw.nesting !== undefined && !isRecord(raw.nesting)) {
    throw new Error('云端 Projects 嵌套关系无效')
  }
  if (
    raw.nesting !== undefined &&
    Object.keys(projects.nesting).length !== Object.keys(raw.nesting).length
  ) {
    throw new Error('云端 Projects 嵌套关系无效')
  }
  const groups = new Set(projects.groups.map((group) => group.id))
  const order = Object.fromEntries(Object.entries(raw.order).map(([id, ids]) => {
    if (!groups.has(id) || !Array.isArray(ids) || ids.some((sessionId) => !isProjectEntryId(sessionId) || projects.assignments[sessionId] !== id)) {
      throw new Error('云端 Projects 会话顺序无效')
    }
    return [id, normalizeOrder(ids)]
  }))
  return { ...projects, order }
}

const sameOrder = (a, b) => a.length === b.length && a.every((id, index) => id === b[index])

/** Merge relative order as one field per sibling set; new rows from both sides are retained. */
function mergeOrder(base, local, remote, allowed, markConflict) {
  const l = local.filter((id) => allowed.has(id))
  const r = remote.filter((id) => allowed.has(id))
  const lSet = new Set(l)
  const rSet = new Set(r)
  const common = new Set(base.filter((id) => lSet.has(id) && rSet.has(id)))
  const prior = base.filter((id) => common.has(id))
  const left = l.filter((id) => common.has(id))
  const right = r.filter((id) => common.has(id))
  const localChanged = !sameOrder(left, prior)
  const remoteChanged = !sameOrder(right, prior)
  if (localChanged && remoteChanged && !sameOrder(left, right)) markConflict()
  // Prefer the only changed relative ordering. With no reorder, prefer the side that inserted rows.
  const useLocal = !remoteChanged && (localChanged || (sameOrder(r, prior) && !sameOrder(l, prior)))
  return [...new Set(useLocal ? [...l, ...r] : [...r, ...l])]
}

/** Three-way merge on stable IDs. Never infer membership from cwd, names, or local session availability. */
export function mergeProjects(base, local, remote) {
  if (!remote) {
    // A server tombstone cannot discard unsynced local work or a first-contact layout.
    return local && !base?.equals(local)
      ? { bytes: local, conflict: true }
      : { bytes: null, conflict: false }
  }
  const b = decodeProjects(base)
  const l = decodeProjects(local)
  const r = decodeProjects(remote)
  if (!local || base?.equals(local)) return { bytes: remote, conflict: false }
  if (base?.equals(remote)) return { bytes: local, conflict: false }

  let conflict = false
  const markConflict = () => { conflict = true }
  const choose = (original, left, right) => {
    if (left === right || right === original) return left
    if (left !== original) markConflict()
    return right
  }

  const bGroups = new Map(b.groups.map((group) => [group.id, group]))
  const lGroups = new Map(l.groups.map((group) => [group.id, group]))
  const rGroups = new Map(r.groups.map((group) => [group.id, group]))
  const groups = []
  for (const id of new Set([...rGroups.keys(), ...lGroups.keys()])) {
    const original = bGroups.get(id)
    const left = lGroups.get(id)
    const right = rGroups.get(id)
    if (!left || !right) {
      const survivor = left ?? right
      if (!original) groups.push(survivor)
      else if (survivor.name !== original.name || survivor.parentId !== original.parentId) markConflict()
      // A removed group stays removed; independent additions below it are re-rooted.
      continue
    }
    groups.push({
      id,
      name: choose(original?.name, left.name, right.name),
      parentId: choose(original?.parentId, left.parentId, right.parentId),
      createdAt: original?.createdAt ?? right.createdAt
    })
  }
  const assignments = {}
  for (const id of new Set([...Object.keys(l.assignments), ...Object.keys(r.assignments)])) {
    const groupId = choose(b.assignments[id], l.assignments[id], r.assignments[id])
    if (groupId) assignments[id] = groupId
  }
  const projects = normalizeProjects({ groups, assignments })
  if (projects.groups.some((group, i) => group.parentId !== groups[i].parentId) ||
    Object.keys(projects.assignments).length !== Object.keys(assignments).length) markConflict()

  const parentOrders = [b, l, r].map((item) => groupOrder(item.groups))
  const byId = new Map(projects.groups.map((group) => [group.id, group]))
  projects.groups = [...groupOrder(projects.groups)].flatMap(([parentId, ids]) => {
    const [before, left, right] = parentOrders.map((map) => map.get(parentId) ?? [])
    const order = mergeOrder(before, left, right, new Set(ids), markConflict)
    return [...new Set([...order, ...ids])].map((id) => byId.get(id))
  })
  const sessionsByGroup = new Map()
  for (const [id, groupId] of Object.entries(projects.assignments)) {
    if (!sessionsByGroup.has(groupId)) sessionsByGroup.set(groupId, new Set())
    sessionsByGroup.get(groupId).add(id)
  }
  const sort = {}
  for (const [id, sessions] of sessionsByGroup) {
    const [before, left, right] = [b, l, r].map((item) => item.order[id] ?? [])
    // A missing session in the file/index does not invalidate its assignment or order.
    sort[`project:${id}`] = mergeOrder(before, left, right, sessions, markConflict)
  }
  // 普通嵌套：每个会话一条“父级”字段，沿用同一套三方合并（改动一边取改动的一边，
  // 两边都改同一会话才记冲突并取远端）。
  const nesting = {}
  const bNesting = b.nesting || {}
  const lNesting = l.nesting || {}
  const rNesting = r.nesting || {}
  for (const id of new Set([...Object.keys(lNesting), ...Object.keys(rNesting)])) {
    const parent = choose(bNesting[id] ?? null, lNesting[id] ?? null, rNesting[id] ?? null)
    if (parent) nesting[id] = parent
  }
  const normalizedNesting = normalizeNesting(nesting)
  if (Object.keys(normalizedNesting).length !== Object.keys(nesting).length) markConflict()
  projects.nesting = normalizedNesting
  return { bytes: encodeProjects(projects, sort), conflict }
}
