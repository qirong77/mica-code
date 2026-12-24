import { normalizeCwd } from './cwd-recents'

export function uid(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
}

/**
 * 空工作区里那个默认草稿页签的固定 id。工作区在运行时只有一份，两个窗口在运行时还没
 * 有任何工作区时同时打开会各造一个页签——固定 id 让它们收敛到同一个节点，而不是各造一个
 * 再互相把对方的页签换掉。
 */
export const COLD_START_NODE_ID = 'term-default'

/** Select the linked chat before mounting any ChatView. The sidebar index can arrive later. */
export function openInitialSession(workspace, sessionId) {
  if (!sessionId) return workspace
  const nodes = workspace?.nodes || []
  const existing = nodes.find((node) => node.type === 'terminal' && node.sessionId === sessionId)
  const node = existing || {
    ...createColdStartTerminal([], null), id: uid('term'), text: sessionId, sessionId
  }
  return { nodes: existing ? nodes : [...nodes, node], activeId: node.id, selectedId: node.id }
}

export function normalizeNodes(nodes = []) {
  const normalized = nodes.map((node) => {
    const type = node.type || (node.parent === '#' ? 'folder' : 'terminal')
    return {
      id: node.id,
      parent: node.parent || '#',
      text: node.text || '',
      type,
      cwd: node.cwd?.trim() ? node.cwd.trim() : null,
      sessionId: type === 'terminal' && node.sessionId?.trim() ? node.sessionId.trim() : null,
      command: type === 'terminal' && node.command?.trim() ? node.command.trim() : null,
      lastActiveAt:
        type === 'terminal' && Number.isFinite(node.lastActiveAt) ? node.lastActiveAt : 0,
      state: {
        opened: type === 'folder' ? node.state?.opened !== false : false,
        selected: !!node.state?.selected
      }
    }
  })
  return normalized.map((node) =>
    node.parent === 'folder-recent' ? { ...node, parent: '#' } : node
  )
}

/**
 * Open a fresh draft tab for an empty workspace (first run, or after every tab
 * was closed). The workspace itself is shared state owned by the runtime
 * (see host/ui-state.js), so a normal start restores the tabs that were open
 * instead of going through here — this only seeds the very first one, carrying
 * the last working directory over.
 */
export function createColdStartTerminal(nodes, activeId, now = Date.now()) {
  const previous =
    nodes.find((node) => node.id === activeId && node.type === 'terminal') ||
    nodes.find((node) => node.type === 'terminal')
  const cwd = previous?.cwd || resolveDefaultCwd(nodes, previous?.parent)

  return {
    id: COLD_START_NODE_ID,
    parent: '#',
    text: '新对话',
    type: 'terminal',
    cwd,
    sessionId: null,
    command: null,
    lastActiveAt: now,
    state: { opened: false, selected: true }
  }
}

/**
 * 挑一个可以复用的空草稿页签（没有就返回 null）。
 *
 * 「New Session」每点一下都新起一个页签，连点几次、或者反复关掉又重开，工作区里就会攒出
 * 一摞没绑定真实会话、也没输入过任何内容的空会话。空会话之间没有任何理由共存，所以已经
 * 有一个空的就直接切过去，不要再造一个。
 *
 * 判定条件一个都不能少：
 * - 没有未发送文本（`drafts` 是运行时的输入框草稿表）：留了半句话的草稿是用户正在写的，
 *   复用会把他从这里顶走；
 * - 工作目录一致：显式换目录开新会话（工作目录弹窗）时复用等于在错的目录里开口；
 * - 归属分组一致：分组里的「在此新建会话」不该把 Recent 里的空草稿认领过来（反之亦然）。
 *
 * 正在跑的草稿不算：绑定 sessionId 之后本来就会被第一条排除，`isRunning` 只是兜住
 * 「turn 已经在跑、会话 id 还没绑上」的那一瞬间。
 */
export function pickReusableDraft(
  nodes = [],
  { drafts = {}, cwd = null, groupId = null, draftGroups = {}, isRunning = null } = {}
) {
  const targetCwd = normalizeCwd(cwd)
  const targetGroup = typeof groupId === 'string' && groupId ? groupId : null
  for (const node of nodes) {
    if (node?.type !== 'terminal' || node.sessionId) continue
    if (String(drafts?.[node.id] ?? '').trim()) continue
    if (typeof isRunning === 'function' && isRunning(node.id)) continue
    if ((draftGroups?.[node.id] || null) !== targetGroup) continue
    if (normalizeCwd(node.cwd) !== targetCwd) continue
    return node
  }
  return null
}

export function childMap(nodes) {
  const children = new Map([['#', []]])
  for (const node of nodes) {
    if (!children.has(node.parent)) children.set(node.parent, [])
    if (!children.has(node.id)) children.set(node.id, [])
    children.get(node.parent).push(node)
  }
  return children
}

export function resolveDefaultCwd(nodes, folderId) {
  const byId = new Map(nodes.map((node) => [node.id, node]))
  let id = folderId
  while (id && id !== '#') {
    const node = byId.get(id)
    if (!node) break
    if (node.type === 'folder' && node.cwd) return node.cwd
    id = node.parent
  }
  return null
}

/**
 * 同一个会话只留一个页签。
 *
 * 工作区是运行时的共享状态：本页的改动要经一次广播才回到自己这里，所以「按会话找已有
 * 页签」可能落空——最典型的是打开分享链接的那一帧，于是又造出一个指向同一会话的新页签。
 * 两个页签指着同一条会话会互相挡住：一个在跑 turn，另一个发起时就被判成「会话正在别处
 * 运行」，而它自己又收不到那个 turn 的事件（事件按 node id 分发）。
 *
 * `prefer(id)` 用来挑留下的那个：正在跑的页签必须留下（turn 的事件挂在它身上），
 * 其余情况按原顺序保留第一个。返回被丢弃的页签 id → 留下的页签 id，调用方据此把
 * activeId/selectedId 挪过去。
 */
export function dedupeSessionNodes(nodes, { prefer } = {}) {
  const list = nodes || []
  const groups = new Map()
  for (const node of list) {
    const sessionId = node?.type === 'terminal' ? node.sessionId : null
    if (!sessionId) continue
    const ids = groups.get(sessionId)
    if (ids) ids.push(node.id)
    else groups.set(sessionId, [node.id])
  }
  const remap = new Map()
  for (const ids of groups.values()) {
    if (ids.length < 2) continue
    const kept = ids.find((id) => typeof prefer === 'function' && prefer(id)) || ids[0]
    for (const id of ids) if (id !== kept) remap.set(id, kept)
  }
  if (remap.size === 0) return { nodes: list, remap }
  return { nodes: list.filter((node) => !remap.has(node.id)), remap }
}

export function removeNode(nodes, id) {
  const children = childMap(nodes)
  const removed = new Set()
  const walk = (nodeId) => {
    removed.add(nodeId)
    for (const child of children.get(nodeId) || []) walk(child.id)
  }
  walk(id)
  return nodes.filter((node) => !removed.has(node.id))
}

