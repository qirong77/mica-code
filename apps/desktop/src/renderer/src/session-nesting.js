/**
 * 嵌套会话在侧栏里的渲染顺序。
 *
 * 层级有两个来源，都只记录「挂在哪条会话下面」，不记录兄弟顺序：
 * - `parentSessionId`：会话快照里 subagent 派生出来的固定父子关系，不能由侧栏改动；
 * - `nestedParentSessionId`：侧栏布局里的普通嵌套（用户把一条会话拖到另一条上面），
 *   由布局文档给出，可随时改/移出。
 *
 * 这里只做一次重排——父行后面紧跟它的子树，子树内部沿用输入列表自己的顺序
 * （Recent 按时间、分组按手动顺序）。
 *
 * 三种降级都必须能正常渲染，否则一条坏数据就会让整个侧栏空掉：
 * - 父会话不在这次列表里（例如被删除）→ 当顶层；
 * - 父指向自己 → 当顶层；
 * - 成环（A 的父是 B，B 的父是 A）→ 选环中最先出现的会话为根，保留其余行。
 */

/** 最大嵌套深度：再深的派生链按同一层渲染，避免一串缩进把标题挤没。 */
const MAX_DEPTH = 3

/**
 * 一条会话在侧栏树里的父级：固定 subagent 关系优先（派生关系不能被普通嵌套覆盖），
 * 其次才是布局里手动拖出来的普通嵌套。
 */
export function sessionTreeParentId(session) {
  const fixed = typeof session?.parentSessionId === 'string' ? session.parentSessionId.trim() : ''
  if (fixed) return fixed
  const nested =
    typeof session?.nestedParentSessionId === 'string' ? session.nestedParentSessionId.trim() : ''
  return nested || null
}

/** Resolve each visible parent chain to one stable root, including malformed cycles. */
export function sessionRoots(items) {
  const byId = new Map(items.map((item) => [item.id, item]))
  const index = new Map(items.map((item, i) => [item.id, i]))
  const roots = new Map()
  for (const item of items) {
    if (roots.has(item.id)) continue
    const path = []
    const positions = new Map()
    let current = item
    let root
    while (current) {
      if (roots.has(current.id)) {
        root = roots.get(current.id)
        break
      }
      if (positions.has(current.id)) {
        const cycle = path.slice(positions.get(current.id))
        root = cycle.reduce((first, id) => index.get(id) < index.get(first) ? id : first)
        break
      }
      positions.set(current.id, path.length)
      path.push(current.id)
      const parent = byId.get(sessionTreeParentId(current))
      if (!parent) {
        root = current.id
        break
      }
      current = parent
    }
    for (const id of path) roots.set(id, root)
  }
  return roots
}

/** Select whole trees by root count, retaining the input order. */
export function paginateSessionTrees(items, roots, limit) {
  const rootIds = items.filter((item) => roots.get(item.id) === item.id).map((item) => item.id)
  const visible = new Set(rootIds.slice(0, limit))
  return {
    items: items.filter((item) => visible.has(roots.get(item.id))),
    overflow: items.filter((item) => !visible.has(roots.get(item.id))),
    remainingRoots: Math.max(0, rootIds.length - limit)
  }
}

/**
 * 一条会话的全部后代 id，拖放时用来拒绝「把一条会话拖进它自己的子树」——
 * 那种数据只能靠 `sessionRoots` 断环，父会话会跑到顶层去。
 */
export function sessionDescendants(items, sessionId) {
  const ids = new Set()
  if (!sessionId) return ids
  const childrenOf = new Map()
  for (const item of items) {
    const parentId = sessionTreeParentId(item)
    if (!parentId) continue
    if (!childrenOf.has(parentId)) childrenOf.set(parentId, [])
    childrenOf.get(parentId).push(item.id)
  }
  const stack = [...(childrenOf.get(sessionId) || [])]
  while (stack.length > 0) {
    const id = stack.pop()
    if (ids.has(id)) continue
    ids.add(id)
    for (const child of childrenOf.get(id) || []) stack.push(child)
  }
  return ids
}

/**
 * @param {Array<{id: string, parentSessionId?: string|null}>} items 已按分区规则排好序的会话
 * @param {{ collapsed?: Set<string> }} [options] `collapsed` 里的会话不渲染其子树（折叠）
 * @returns {Array<{
 *   session: object,
 *   depth: number,
 *   childCount: number,
 *   collapsed: boolean,
 *   hidden: object[]
 * }>} `hidden` 是折叠起来、没有渲染出来的后代（父行据此代显它们的状态）
 */
export function nestSessions(items, { collapsed } = {}) {
  const byId = new Map(items.map((session) => [session.id, session]))
  const childrenOf = new Map()
  const roots = sessionRoots(items)
  const top = []
  for (const session of items) {
    const parentId = sessionTreeParentId(session)
    if (parentId && roots.get(session.id) !== session.id && byId.has(parentId)) {
      if (!childrenOf.has(parentId)) childrenOf.set(parentId, [])
      childrenOf.get(parentId).push(session)
    } else {
      top.push(session)
    }
  }

  const rows = []
  const visited = new Set()

  const collectDescendants = (session, seen) => {
    const found = []
    for (const child of childrenOf.get(session.id) || []) {
      if (seen.has(child.id)) continue
      seen.add(child.id)
      found.push(child, ...collectDescendants(child, seen))
    }
    return found
  }

  const walk = (session, depth) => {
    if (visited.has(session.id)) return
    visited.add(session.id)
    const children = childrenOf.get(session.id) || []
    const isCollapsed = children.length > 0 && collapsed instanceof Set && collapsed.has(session.id)
    const hidden = isCollapsed ? collectDescendants(session, new Set([session.id])) : []
    rows.push({
      session,
      depth: Math.min(depth, MAX_DEPTH),
      childCount: children.length,
      collapsed: isCollapsed,
      hidden
    })
    if (isCollapsed) {
      // 折叠的行也算「已渲染」：最后补漏那一步不能再把它们画成顶层。
      for (const child of hidden) visited.add(child.id)
      return
    }
    for (const child of children) walk(child, depth + 1)
  }

  for (const session of top) walk(session, 0)
  // 兜底补齐尚未访问的行，避免异常数据导致漏行。
  for (const session of items) walk(session, 0)
  return rows
}
