/**
 * 左侧提问导航用的纯函数：入参是一串用户消息在滚动坐标系里的位置
 * （`scrollTop` 同一口径），组件只负责量位置与滚动。「现在是第几条」的规则放在这里，
 * 可以被单测锁住，不要在组件里另写一份。
 */

/** 视口顶部与消息位置差几像素以内仍算「这一条已经滚到顶部」。 */
export const CONVERSATION_ANCHOR_TOLERANCE = 8

/**
 * 当前视图的锚点：视野顶部及上方最后一条用户消息的下标。
 * 上方一条都没有（还没滚过第一条）时返回 -1。
 */
export function conversationAnchorIndex(
  tops,
  scrollTop,
  tolerance = CONVERSATION_ANCHOR_TOLERANCE,
  readTop = (top) => top
) {
  // DOM callers only measure the rows probed by the search, even in a long history.
  let start = 0
  let end = tops.length
  while (start < end) {
    const middle = Math.floor((start + end) / 2)
    if (readTop(tops[middle]) <= scrollTop + tolerance) start = middle + 1
    else end = middle
  }
  return start - 1
}

/** Keep the rail's message identities stable across assistant text and tool deltas. */
export function timelineUserMessages(transcript, previous) {
  const next = transcript.filter((row) => row.role === 'user' && row.kind === 'message' && !row.queued && !row.compactNote)
  if (previous && previous.length === next.length && next.every((row, index) => row === previous[index])) return previous
  return next
}

/** 只在预览时取这一问之后的第一段公开回复，不把思考、工具或下一轮的回答串进来。 */
export function promptReplyExcerpt(transcript, prompt) {
  const start = transcript.indexOf(prompt)
  if (start < 0) return ''
  for (let index = start + 1; index < transcript.length; index++) {
    const row = transcript[index]
    if (row.kind !== 'message' || row.queued || row.compactNote) continue
    if (row.role === 'user') break
    if (row.role !== 'assistant' || !row.text?.trim()) continue
    // 预览只显示三行纯文本，不在指针移动时再渲染一次 Markdown。
    return row.text.trimStart().slice(0, 500)
      .replace(/^\s*(?:#{1,6}|>|[-*+])\s+/gm, '')
      .replace(/!?\[([^\]\n]*)\]\([^)]+\)/g, '$1')
      .replace(/\*\*|`/g, '')
      .replace(/\s+/g, ' ').trim()
  }
  return ''
}

// 桌面端每轮占满一格（包括两道横线之间的空白）。只挂载视口上下各多四格。
export const PROMPT_TICK_HEIGHT = 10

export function promptRailWindow(count, paneHeight, offset) {
  const available = Math.min(560, paneHeight * 0.7, paneHeight - 48)
  const size = Math.min(count, Math.max(1, Math.floor(available / PROMPT_TICK_HEIGHT)))
  const top = Math.max(0, Math.min(offset, (count - size) * PROMPT_TICK_HEIGHT))
  return {
    height: size * PROMPT_TICK_HEIGHT,
    start: Math.max(0, Math.floor(top / PROMPT_TICK_HEIGHT) - 4),
    end: Math.min(count, Math.ceil(top / PROMPT_TICK_HEIGHT) + size + 4),
    fadeTop: top > 0,
    fadeBottom: top < (count - size) * PROMPT_TICK_HEIGHT - 1
  }
}

/** 跨很多屏时只缓动最后半屏，不让整段历史高速飞过。 */
export function promptJumpPlan({ scrollTop, scrollHeight, clientHeight }, delta, smooth) {
  const top = Math.max(0, Math.min(scrollHeight - clientHeight, scrollTop + delta))
  const travel = smooth ? Math.min(280, clientHeight / 2) : 0
  const start = Math.max(top - travel, Math.min(top + travel, scrollTop))
  return { start, top }
}

/** 触屏用整枚手柄展开大行列表，不要求手指逐一命中 10px 的刻度。 */
export function timelineDotIndices(count, height, activeIndex = -1) {
  const space = height - 2 * (12 + 8)
  const capacity = height > 0 ? Math.max(2, Math.floor((space + 4) / 10)) : 5
  const dots = Math.min(count, 5, capacity)
  if (dots === count) return Array.from({ length: count }, (_, index) => index)
  const indices = Array.from({ length: dots }, (_, index) => Math.round(index * (count - 1) / (dots - 1)))
  if (dots >= 3 && activeIndex > 0 && activeIndex < count - 1 && !indices.includes(activeIndex)) {
    let closest = 1
    for (let index = 2; index < dots - 1; index++) {
      if (Math.abs(indices[index] - activeIndex) < Math.abs(indices[closest] - activeIndex)) closest = index
    }
    indices[closest] = activeIndex
  }
  return indices
}

