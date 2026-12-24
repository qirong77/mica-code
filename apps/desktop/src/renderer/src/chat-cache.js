/**
 * 右侧主区（`ChatView`）的组件缓存策略：切走的会话**不卸载**，只隐藏。
 *
 * 为什么需要它：`ChatView` 的思考内容、回合日志与 TODO 面板都只存在于**事件流**里
 * （磁盘上的会话历史只有 role/text，不含 tool/todo/reasoning），切走时会话组件被清空、
 * 再切回来只能靠 host 的事件缓冲重放重建——而那个缓冲有 500 条上限，长 turn 里早期的
 * TODO 项与思考早被挤掉了，于是回来看到的就是「状态在跑但思考是空的、TODO 卡住」。
 * 保留组件实例就没有「重建」这一步，状态天然还在。
 *
 * 只保留最近用过的若干个：每个实例都持有订阅、计时器与整段消息列表，全留下会一直涨。
 * 超出上限的按「最久没用过」淘汰，下次切回去走正常的 restore（与刷新页面同一条路径）。
 */

/** 最多同时挂着的会话数（含当前这个）：控制隐藏 ChatView 的 DOM/订阅开销。 */
export const CHAT_CACHE_LIMIT = 10

/** 仅直接父子之间表达方向。相邻列表行、兄弟节点、首次载入均原地切换。 */
export function sessionDirection(previous, current) {
  if (!previous?.id || !current?.id || previous.id === current.id) return null
  if (current.parent === previous.id) return 'in'
  if (previous.parent === current.id) return 'out'
  return null
}

/**
 * 把 `activeId` 记成「最近用过」并裁到上限。`previous` 视为按使用时间升序
 * （末尾最新）。返回新数组，或**原引用**（没有任何变化时，避免无谓重渲染）。
 */
export function nextChatCache(previous, activeId, limit = CHAT_CACHE_LIMIT) {
  const list = Array.isArray(previous) ? previous : []
  if (!activeId) return list
  // 已经在末尾就是「最近用过」，别为了移动它而重建数组（每次都换新引用会拖着重渲染）
  if (list[list.length - 1] === activeId) return list
  const next = [...list.filter((id) => id !== activeId), activeId]
  return next.length > limit ? next.slice(next.length - limit) : next
}

/**
 * 丢掉已经关掉的页签（节点没了就没人再切回来）。同样在没变化时返回原引用。
 * `aliveIds` 可以是数组或 Set。
 */
export function pruneChatCache(previous, aliveIds) {
  const list = Array.isArray(previous) ? previous : []
  const alive = aliveIds instanceof Set ? aliveIds : new Set(aliveIds || [])
  const next = list.filter((id) => alive.has(id))
  return next.length === list.length ? list : next
}

/**
 * 要渲染哪些会话组件，滤掉已经关掉的节点。调用方只负责接线。
 *
 * 顺序取**工作区里的节点顺序**，而不是缓存里的「最近用过」顺序：缓存会把刚用过的会话挪到
 * 末尾，照它渲染的话每切一次会话 React 就要把 `.chat-view` 节点在父容器里挪一次位置，
 * 而节点被移动会重建它的布局盒、把滚动容器的 `scrollTop` 清成 0（实测切回来时刚恢复好的
 * 位置会在 10ms 后被清掉）。按工作区顺序渲染时切会话只改 className，DOM 不动，滚动位置
 * 自己就守住了（见 chat-scroll.js）。缓存顺序仍然只用于淘汰。
 */
export function cachedChatNodes(cache, nodes) {
  const wanted = new Set(cache || [])
  if (!wanted.size) return []
  return (nodes || []).filter((node) => wanted.has(node.id))
}

// Unmounted views hand off their visual history, including reasoning/tools that are absent
// from persisted chat messages and may have fallen out of the host's bounded event replay.
/** 卸载后保留多少份会话快照：切换越多越需要它，一份只是一段消息数组（不是 DOM）。 */
export const TRANSCRIPT_CACHE_LIMIT = 64
/**
 * 这些快照是**整段消息数组**（含思考与工具行），不是索引，所以除了份数还要有
 * 两道预算：行数看碎行有多少（工具 / 通知 / 思考行），文本量看单条消息有多大
 * （一行超长工具输出按行数看不出来）。谁先超限就从最旧的开始丢。
 */
export const TRANSCRIPT_ROW_BUDGET = 60_000
/** 文本量按字符计（JS 字符串长度）：ASCII 纯文本约 16 MB，中文按 3 字节/字算更多。 */
export const TRANSCRIPT_CHAR_BUDGET = 16 * 1024 * 1024
const transcriptCache = new Map()
// nodeId -> { rows, chars }：与 transcriptCache 同增同减，用来做预算淘汰。
const transcriptWeights = new Map()
let transcriptRows = 0
let transcriptChars = 0

/** 估算一份快照的字符量：递归统计字符串与键名，对象只走一次（防环）。 */
function transcriptCharsOf(value) {
  let chars = 0
  const pending = [value]
  const seen = new Set()
  while (pending.length) {
    const item = pending.pop()
    if (typeof item === 'string') chars += item.length
    else if (Array.isArray(item)) {
      for (const child of item) pending.push(child)
    } else if (item && typeof item === 'object' && !seen.has(item)) {
      seen.add(item)
      for (const [key, child] of Object.entries(item)) {
        chars += key.length
        pending.push(child)
      }
    }
  }
  return chars
}

/** 忘掉一份快照并扣掉它占的预算；没有这一份时返回 null。 */
function forgetCachedTranscript(nodeId) {
  const entry = transcriptCache.get(nodeId)
  if (!entry) return null
  const weight = transcriptWeights.get(nodeId)
  transcriptRows -= weight?.rows ?? 0
  transcriptChars -= weight?.chars ?? 0
  transcriptWeights.delete(nodeId)
  transcriptCache.delete(nodeId)
  return entry
}

/** Keep the handoff available until async restore succeeds, including effect setup retries. */
export function readCachedTranscript(nodeId, sessionId) {
  const entry = transcriptCache.get(nodeId)
  const savedSession = entry?.activity?.sessionId
  if (sessionId !== undefined && savedSession && savedSession !== sessionId) return null
  return entry || null
}

// 只借用上次的画面。节点卸载后仍会收到运行通知，已结束或换轮的任务不能再亮起来。
export function previewChatActivity(entry, localRunAt, leaseActive) {
  const activity = entry?.activity
  if (!activity) return null
  if (activity.localRunAt !== localRunAt) return null
  if (activity.running && localRunAt === null && !leaseActive) return null
  if (activity.remoteRunning && !leaseActive) return null
  return activity
}

/** 同一节点因目录等参数重新恢复时，组件已是历史的所有者，清空状态前先交接它的候选。 */
export function readRestoreTranscript(
  nodeId,
  previousNodeId,
  messages,
  meta,
  historyPage,
  sessionId
) {
  if (nodeId === previousNodeId && Array.isArray(messages) && messages.length) {
    return { messages, meta, ...(historyPage ? { historyPage } : {}) }
  }
  return readCachedTranscript(nodeId, sessionId)
}

/** Once mounted, the component owns the transcript; don't retain its old snapshot as well. */
export function takeCachedTranscript(nodeId) {
  return forgetCachedTranscript(nodeId)
}

export function writeCachedTranscript(nodeId, messages, meta, historyPage, activity) {
  if (!nodeId || !Array.isArray(messages) || messages.length === 0) return
  forgetCachedTranscript(nodeId)
  const weight = { rows: messages.length, chars: transcriptCharsOf(messages) }
  transcriptCache.set(nodeId, { messages, meta, historyPage, activity })
  transcriptWeights.set(nodeId, weight)
  transcriptRows += weight.rows
  transcriptChars += weight.chars
  // 份数 / 行数 / 文本量任一项超限都从最旧的（map 头部）开始丢，但**刚写进来的
  // 这份永远留着**：它本身超预算时只把别的挤掉——否则超长会话写进来就把自己
  // 一起丢了，每次切回它都还是重新加载。
  while (
    transcriptCache.size > 1 &&
    (transcriptCache.size > TRANSCRIPT_CACHE_LIMIT ||
      transcriptRows > TRANSCRIPT_ROW_BUDGET ||
      transcriptChars > TRANSCRIPT_CHAR_BUDGET)
  ) {
    const oldest = transcriptCache.keys().next().value
    if (oldest === undefined || oldest === nodeId) break
    forgetCachedTranscript(oldest)
  }
}

/** Closed nodes have no mounted owner and shouldn't retain a whole conversation. */
export function pruneCachedTranscripts(aliveIds) {
  const alive = new Set(aliveIds)
  for (const id of [...transcriptCache.keys()]) {
    if (!alive.has(id)) forgetCachedTranscript(id)
  }
}

export function resetTranscriptCache() {
  transcriptCache.clear()
  transcriptWeights.clear()
  transcriptRows = 0
  transcriptChars = 0
}
