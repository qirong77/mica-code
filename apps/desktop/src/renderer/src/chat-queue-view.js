import { comparableText } from '@packages/mica-common/promptText.js'

/**
 * 排队 dock 与消息列表的对账。
 *
 * host 的 `mica/queue/dequeue` 到达时会把 `hostPending` 清空并推一份新的队列
 * 快照；但这条通知和本地乐观行之间没有事务：如果快照丢了、或者它先于
 * `step_start` 的对账到达，界面上就会出现「消息已经在对话里、dock 还写着排队中」。
 * 队列项的 id 就是客户端消息 id（`clientMessageId`），所以只要那条消息已经
 * 解除 queued 标记，队列项就不再是待发送的。
 */

/** 用户消息里已经送出去（queued 不为 true）的 id。 */
function sentMessageIds(messages) {
  const sent = new Set()
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message?.kind !== 'message' || message.role !== 'user') continue
    if (message.queued === true) continue
    if (message.id) sent.add(message.id)
  }
  return sent
}

/** 这些队列项其实已经送出：消息行已存在且不再排队。 */
export function staleQueueItemIds(items, messages) {
  const sent = sentMessageIds(messages)
  const stale = new Set()
  for (const item of Array.isArray(items) ? items : []) {
    if (item?.id && sent.has(item.id)) stale.add(item.id)
  }
  return stale
}

/** dock 只画真正还在排队的项；没有变化时返回原数组，避免多余渲染。 */
export function pruneSentQueueItems(items, messages) {
  const stale = staleQueueItemIds(items, messages)
  const rows = Array.isArray(messages) ? messages : []
  const lastUser = [...rows]
    .reverse()
    .find(
      (message) =>
        message?.kind === 'message' && message.role === 'user' && message.queued !== true
    )
  const lastText = comparableText(lastUser?.text)
  const kept = items.filter((item) => {
    if (item?.id && stale.has(item.id)) return false
    // 恢复/重载之后，那条消息已经换成历史行（id 是 history-...），队列项还带着
    // 原来的客户端 id。单槽 steer 的文本和最后一条已发送用户消息一致时，它已经
    // 被写进历史、模型也在回答它了，dock 不该再挂一条同样的「排队中」。
    if (item?.pending === true || item?.queueMode !== 'after_iteration') return true
    const hasQueuedRow = rows.some((message) => message?.id === item.id && message.queued === true)
    if (hasQueuedRow) return true
    const text = comparableText(item?.text)
    if (!text || text !== lastText) return true
    // 只比文本会把「上一轮也说过同样一句、这一轮又排了一次」误判成已发送。
    // 队列项带着创建时刻：最后一条用户消息必须在它之后送出，才可能是同一条。
    const queuedAt = Number(item?.queuedAt)
    const sentAt = Number(lastUser?.sentAt)
    return !Number.isFinite(queuedAt) || !Number.isFinite(sentAt) || sentAt < queuedAt
  })
  return kept.length === items.length ? items : kept
}
