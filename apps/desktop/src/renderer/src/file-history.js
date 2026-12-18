/**
 * 资源管理器的撤销 / 重做（纯逻辑）。
 *
 * 一次文件操作记成一条**可逆记录**，记录里只有绝对路径与目录名清单，不含闭包也不含
 * 树节点：撤销一条重命名时不要求那一行还挂在当前树上，也不依赖用户是否换过目录。
 * 真正的文件系统调用全部落在 `FilesView`（`files:rename` / `files:move` /
 * `files:create` / `files:delete` / `files:order-set`），这里只负责栈。
 *
 * 与编辑器自己的撤销是两件事：Monaco 的 ⌘Z 管正文，这一份管文件与排序。分工靠焦点
 * 判定——焦点在文件树里才轮到它（见 `FileExplorerTree` 的 keydown）。
 *
 * **删不了的操作要挡住它**：移到回收站、创建副本都没有程序化的反操作，但也不能让 ⌘Z
 * 越过它们去回退更早的一条（用户以为在撤销删除，实际改名了别的文件）。所以这两种操作
 * 只插一条 `blocked` 记录：撤销到这里就停下并解释原因，栈不再往下走。
 */

export const FILE_HISTORY_LIMIT = 50

const LABELS = {
  rename: '重命名',
  move: '移动',
  create: '新建',
  order: '排序',
  blocked: ''
}

/** 没有反操作、只能当屏障的操作。 */
export const BLOCKED_ACTIONS = {
  delete: '删除',
  duplicate: '创建副本'
}

/** 这条记录能不能真的撤销 / 重做（`blocked` 只能挡路并给一句解释）。 */
export function isUndoableEntry(entry) {
  return !!entry && entry.kind !== 'blocked'
}

export function emptyFileHistory() {
  return { past: [], future: [] }
}

/** 新操作入栈：重做栈作废，超过上限时丢掉最早的一条。 */
export function recordFileHistory(history, entry, limit = FILE_HISTORY_LIMIT) {
  if (!entry) return history
  const past = [...history.past, entry]
  return { past: past.slice(Math.max(0, past.length - limit)), future: [] }
}

/** 下一个要撤销 / 重做的记录；不改栈，没有就回 null。 */
export function peekFileHistory(history, direction) {
  return (direction === 'redo' ? history.future : history.past).at(-1) || null
}

/**
 * 撤销 / 重做**成功之后**把栈顶那条挪到另一侧（撤销进重做栈，重做回撤销栈），
 * 返回新的栈。空栈原样返回。
 */
export function stepFileHistory(history, direction, limit = FILE_HISTORY_LIMIT) {
  const entry = peekFileHistory(history, direction)
  if (!entry) return history
  if (direction === 'redo') {
    return { past: [...history.past, entry], future: history.future.slice(0, -1) }
  }
  return { past: history.past.slice(0, -1), future: [...history.future, entry].slice(-limit) }
}

/** 菜单文案用的动词（「撤销重命名」）；不认识的记录退到「操作」。 */
export function fileHistoryVerb(entry) {
  if (entry?.kind === 'blocked') return BLOCKED_ACTIONS[entry.action] || ''
  return (entry && LABELS[entry.kind]) || '操作'
}

/** 一次撤销 / 重做要做的文件操作：`{ from, to }` 是绝对路径，create 只有 `path`。 */
export function fileHistoryStep(entry, direction) {
  if (!entry) return null
  const back = direction === 'undo'
  if (entry.kind === 'rename' || entry.kind === 'move') {
    return {
      kind: entry.kind,
      from: back ? entry.to : entry.from,
      to: back ? entry.from : entry.to
    }
  }
  if (entry.kind === 'create') {
    return { kind: 'create', path: entry.path, type: entry.type, remove: back }
  }
  if (entry.kind === 'order') {
    return { kind: 'order', directory: entry.directory, names: back ? entry.before : entry.after }
  }
  if (entry.kind === 'blocked') return { kind: 'blocked', action: entry.action }
  return null
}
