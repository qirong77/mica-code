/**
 * 侧栏分区的取数规则。归属（assignments）是唯一事实来源：
 * 一个会话要么在 Pinned、要么在某个分组、要么落在 Recent，绝不重复出现。
 * 纯函数，方便单测；渲染只负责把它画出来。
 */

function knownGroupIds(projects) {
  return new Set((projects?.groups || []).map((group) => group.id))
}

export function groupById(projects) {
  return new Map((projects?.groups || []).map((group) => [group.id, group]))
}

export function childGroups(projects, parentId = null) {
  return (projects?.groups || []).filter((group) => (group.parentId || null) === (parentId || null))
}

/** 分组自身 + 全部后代分组 id。 */
export function groupSubtreeIds(projects, groupId) {
  const ids = new Set()
  if (!groupId) return ids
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

/** 会话落在哪个分区：手动归属（Pinned > 分组），否则 Recent。 */
export function sessionSectionOf(sessionId, { pins, projects } = {}) {
  if (pins?.[sessionId]) return { section: 'pinned', groupId: null }
  const groupId = projects?.assignments?.[sessionId]
  if (groupId && knownGroupIds(projects).has(groupId)) return { section: 'project', groupId }
  return { section: 'recent', groupId: null }
}

/**
 * 侧栏操作落点即画出时的本地更新（宿主返回后再用落盘结果校正）。
 * 未变化时返回原对象，避免让整棵树白重渲染一次。
 */
export function setAssignment(projects, sessionId, groupId) {
  if (!projects || !sessionId) return projects
  const known = knownGroupIds(projects)
  const current = projects.assignments?.[sessionId] ?? null
  if (groupId && known.has(groupId)) {
    if (current === groupId) return projects
    return { ...projects, assignments: { ...(projects.assignments || {}), [sessionId]: groupId } }
  }
  if (!current) return projects
  const assignments = { ...(projects.assignments || {}) }
  delete assignments[sessionId]
  return { ...projects, assignments }
}

export function setPin(pins, sessionId, pinned, now = Date.now()) {
  if (!sessionId) return pins
  const current = pins || {}
  if (pinned ? Boolean(current[sessionId]) : !Object.hasOwn(current, sessionId)) return current
  const next = { ...current }
  if (pinned) next[sessionId] = now
  else delete next[sessionId]
  return next
}

/**
 * 普通嵌套的本地乐观更新：`nesting` 是布局文档里的 `{ sessionId -> parentSessionId }`，
 * 只表达用户手动拖出的层级；subagent 的固定关系在会话快照的 `parentSessionId` 上，不在这里。
 */
export function setSessionNest(projects, sessionId, parentId = null) {
  if (!projects || !sessionId) return projects
  const nesting = { ...(projects.nesting || {}) }
  const parent = typeof parentId === 'string' && parentId.trim() ? parentId.trim() : null
  if (parent === sessionId) return projects
  if ((nesting[sessionId] ?? null) === parent) return projects
  if (parent) {
    const seen = new Set([sessionId])
    for (let id = parent; id; id = nesting[id]) {
      if (seen.has(id)) return projects
      seen.add(id)
    }
    nesting[sessionId] = parent
  } else {
    delete nesting[sessionId]
  }
  return { ...projects, nesting }
}

/** 会话被拖到别的分区 / 分组：它的普通嵌套关系随之解除。 */
export function clearSessionNest(projects, sessionId) {
  if (!projects || !sessionId || !projects.nesting?.[sessionId]) return projects
  const nesting = { ...projects.nesting }
  delete nesting[sessionId]
  return { ...projects, nesting }
}

export function renameGroupLocally(projects, groupId, name) {
  if (!projects) return projects
  const nextName = typeof name === 'string' ? name.trim().slice(0, 120) : ''
  if (!nextName) return projects
  const group = (projects.groups || []).find((item) => item.id === groupId)
  if (!group || group.name === nextName) return projects
  return {
    ...projects,
    groups: projects.groups.map((item) =>
      item.id === groupId ? { ...item, name: nextName } : item
    )
  }
}

/** 分组的本地乐观改父级 / 同级排序（与宿主 `moveGroup` 同一口径）。 */
export function moveGroupLocally(projects, groupId, parentId = null, placement = null) {
  if (!projects) return projects
  const groups = projects.groups || []
  const group = groups.find((item) => item.id === groupId)
  if (!group) return projects
  const parent = typeof parentId === 'string' && parentId.trim() ? parentId.trim() : null
  if (parent) {
    if (!groups.some((item) => item.id === parent)) return projects
    if (groupSubtreeIds(projects, groupId).has(parent)) return projects
  }
  if (placement) {
    const { targetId, position } = placement
    const target = groups.find((item) => item.id === targetId)
    if (!target || !['before', 'after'].includes(position)) return projects
    if ((target.parentId || null) !== parent) return projects
    if (groupSubtreeIds(projects, groupId).has(targetId)) return projects
    const next = groups.filter((item) => item.id !== groupId)
    const index = next.findIndex((item) => item.id === targetId)
    next.splice(index + (position === 'after' ? 1 : 0), 0, { ...group, parentId: parent })
    return { ...projects, groups: next }
  }
  if ((group.parentId || null) === parent) return projects
  return {
    ...projects,
    groups: groups.map((item) => (item.id === groupId ? { ...item, parentId: parent } : item))
  }
}

/** A visible ancestor owns the section for its whole session tree. */
export function inheritedSessionSection(sessionId, roots, options) {
  return sessionSectionOf(roots.get(sessionId) || sessionId, options)
}

/** groupId -> 直接归属该分组的会话 id（不含后代分组）。 */
export function sessionsByGroup(projects) {
  const known = knownGroupIds(projects)
  const map = new Map()
  for (const [sessionId, groupId] of Object.entries(projects?.assignments || {})) {
    if (!known.has(groupId)) continue
    if (!map.has(groupId)) map.set(groupId, [])
    map.get(groupId).push(sessionId)
  }
  return map
}

/**
 * groupId -> 分组子树摘要：`{ count, latestAt }`。
 *
 * 收起的分组只留一行文件夹名，所以这一行得自己说清「里面有多少条、最近什么时候动过」
 * （分组区头也用它汇总）。两样来自同一趟递归，各算一遍会在大分组上多走几次子树。
 */
export function collectGroupDigests({ projects, sessionsByGroup: sessionsOf, draftsByGroup }) {
  const digests = new Map()
  const walk = (group) => {
    let count =
      (sessionsOf?.get(group.id)?.length || 0) + (draftsByGroup?.get(group.id)?.length || 0)
    let latestAt = 0
    for (const session of sessionsOf?.get(group.id) || []) {
      latestAt = Math.max(latestAt, Number(session.updatedAtMs) || 0)
    }
    for (const child of childGroups(projects, group.id)) {
      const nested = walk(child)
      count += nested.count
      latestAt = Math.max(latestAt, nested.latestAt)
    }
    const digest = { count, latestAt }
    digests.set(group.id, digest)
    return digest
  }
  for (const group of childGroups(projects, null)) walk(group)
  return digests
}

/**
 * 在某个分组里新建会话时用的默认工作目录：先看该分组子树里最近一条本机会话，
 * 没有再往上找父分组，最后交给调用方兜底。
 */
export function resolveGroupCwd(projects, sessions, groupId) {
  if (!groupId) return null
  const groups = groupById(projects)
  const sessionById = new Map((sessions || []).map((session) => [session.id, session]))
  const assignments = projects?.assignments || {}

  const cwdInScope = (ids) => {
    let best = null
    let bestAt = -1
    for (const [sessionId, assigned] of Object.entries(assignments)) {
      if (!ids.has(assigned)) continue
      const session = sessionById.get(sessionId)
      if (session?.remoteSource) continue // 分组共享，其他电脑的工作目录不能作为本机默认值
      const cwd = typeof session?.cwd === 'string' ? session.cwd.trim() : ''
      if (!cwd) continue
      const at = Number(session.updatedAtMs) || 0
      if (at > bestAt) {
        bestAt = at
        best = cwd
      }
    }
    return best
  }

  let current = groups.get(groupId)
  while (current) {
    const cwd = cwdInScope(groupSubtreeIds(projects, current.id))
    if (cwd) return cwd
    current = current.parentId ? groups.get(current.parentId) : null
  }
  return null
}
