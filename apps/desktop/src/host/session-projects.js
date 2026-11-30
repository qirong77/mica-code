/**
 * 侧栏 Projects 分区的本地模型：可嵌套的分组 + 会话归属。
 *
 * 会话在侧栏只出现在一个分区（Pinned > Projects > Recent），所以归属是一份显式的
 * `assignments: { sessionId -> groupId }` 映射，而不是让每个分组自己持有会话列表——
 * 这样「拖到别处」永远是一次赋值，不会出现两个分区同时列出同一个会话。
 */
export const PROJECTS_VERSION = 1

export function emptyProjects() {
  return { version: PROJECTS_VERSION, groups: [], assignments: {} }
}

export function isProjectEntryId(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]+$/.test(id) && !Object.hasOwn(Object.prototype, id)
}

function cleanName(name) {
  const text = typeof name === 'string' ? name.trim() : ''
  return text.slice(0, 120)
}

/** 读出磁盘内容后一律过这里：非字符串 id 丢弃，悬空/成环的 parentId 收敛到根。 */
export function normalizeProjects(raw) {
  const groups = []
  const seen = new Set()
  const source = Array.isArray(raw?.groups) ? raw.groups : []
  for (const item of source) {
    if (!item || typeof item.id !== 'string') continue
    const id = item.id.trim()
    if (!isProjectEntryId(id) || seen.has(id)) continue
    seen.add(id)
    groups.push({
      id,
      name: cleanName(item.name) || '未命名分组',
      parentId:
        typeof item.parentId === 'string' && item.parentId.trim() ? item.parentId.trim() : null,
      createdAt: Number.isFinite(item.createdAt) ? item.createdAt : 0
    })
  }

  const byId = new Map(groups.map((group) => [group.id, group]))
  for (const group of groups) {
    if (group.parentId && !byId.has(group.parentId)) group.parentId = null
  }
  const settled = new Set()
  for (const group of groups) {
    const path = new Set()
    let current = group
    while (current?.parentId && !settled.has(current.id)) {
      path.add(current.id)
      if (path.has(current.parentId)) {
        current.parentId = null
        break
      }
      current = byId.get(current.parentId)
    }
    for (const id of path) settled.add(id)
  }

  const assignments = {}
  for (const [sessionId, groupId] of Object.entries(raw?.assignments || {})) {
    if (!isProjectEntryId(sessionId) || typeof groupId !== 'string') continue
    if (!byId.has(groupId)) continue
    assignments[sessionId] = groupId
  }

  return { version: PROJECTS_VERSION, groups, assignments }
}

export function childGroups(projects, parentId = null) {
  return (projects?.groups || []).filter((group) => (group.parentId || null) === (parentId || null))
}

/** 分组自身 + 全部后代分组 id。 */
export function groupSubtreeIds(projects, groupId) {
  const ids = new Set()
  if (typeof groupId !== 'string' || !groupId) return ids
  const childrenOf = new Map()
  let known = false
  for (const group of projects?.groups || []) {
    if (group.id === groupId) known = true
    const key = group.parentId || null
    if (!childrenOf.has(key)) childrenOf.set(key, [])
    childrenOf.get(key).push(group.id)
  }
  if (!known) return ids
  const walk = (id) => {
    if (ids.has(id)) return
    ids.add(id)
    for (const child of childrenOf.get(id) || []) walk(child)
  }
  walk(groupId)
  return ids
}

/** @param {{ id: string, name: string, parentId?: string | null, now?: number }} group */
export function createGroup(projects, group) {
  const { id, name, parentId = null, now = Date.now() } = group
  const current = normalizeProjects(projects)
  const groupId = typeof id === 'string' && id.trim() ? id.trim() : ''
  if (!isProjectEntryId(groupId) || current.groups.some((item) => item.id === groupId)) return current
  const parent = typeof parentId === 'string' && parentId.trim() ? parentId.trim() : null
  const known = new Set(current.groups.map((group) => group.id))
  current.groups.push({
    id: groupId,
    name: cleanName(name) || '新建分组',
    parentId: parent && known.has(parent) ? parent : null,
    createdAt: now
  })
  return current
}

export function renameGroup(projects, groupId, name) {
  const current = normalizeProjects(projects)
  const next = cleanName(name)
  if (!next) return current
  current.groups = current.groups.map((group) =>
    group.id === groupId ? { ...group, name: next } : group
  )
  return current
}

/**
 * 分组换父级（拖拽嵌套）：`parentId` 为 null 即移回根。
 * 目标是分组自己、或落在自己的子树里（会成环）时原样返回。
 */
export function moveGroup(projects, groupId, parentId = null, placement = null) {
  const current = normalizeProjects(projects)
  const group = current.groups.find((item) => item.id === groupId)
  if (!group) return current
  const parent = typeof parentId === 'string' && parentId.trim() ? parentId.trim() : null
  if (parent) {
    if (!current.groups.some((item) => item.id === parent)) return current
    if (groupSubtreeIds(current, groupId).has(parent)) return current
  }
  if (placement) {
    const { targetId, position } = placement
    const target = current.groups.find((item) => item.id === targetId)
    if (!target || !['before', 'after'].includes(position)) return current
    if ((target.parentId || null) !== parent) return current
    if (groupSubtreeIds(current, groupId).has(targetId)) return current
    current.groups = current.groups.filter((item) => item.id !== groupId)
    const index = current.groups.findIndex((item) => item.id === targetId)
    current.groups.splice(index + (position === 'after' ? 1 : 0), 0, group)
  }
  group.parentId = parent
  return current
}

/** 删除分组连同其子树；落在子树里的会话回到 Recent（即清掉归属）。 */
export function deleteGroup(projects, groupId) {
  const current = normalizeProjects(projects)
  const removed = groupSubtreeIds(current, groupId)
  if (removed.size === 0) return current
  current.groups = current.groups.filter((group) => !removed.has(group.id))
  for (const [sessionId, assigned] of Object.entries(current.assignments)) {
    if (removed.has(assigned)) delete current.assignments[sessionId]
  }
  return current
}

export function setAssignment(projects, sessionId, groupId) {
  const current = normalizeProjects(projects)
  if (!isProjectEntryId(sessionId)) return current
  const known = new Set(current.groups.map((group) => group.id))
  if (groupId && known.has(groupId)) current.assignments[sessionId] = groupId
  else delete current.assignments[sessionId]
  return current
}

export function assignmentOf(projects, sessionId) {
  const groupId = projects?.assignments?.[sessionId]
  if (!groupId) return null
  return (projects?.groups || []).some((group) => group.id === groupId) ? groupId : null
}
