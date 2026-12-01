// 消息时间：脚注（`ChatView.jsx` 的 `MessageFooter`）与提问列表（`ChatPromptTimeline.jsx`）
// 共用这一份解析与格式化，两处的「没有时刻」判定和本地时区处理不会各写一套。

// ECMAScript 时间值的上限：再大的 Date 是 Invalid Date，`toISOString()` 会抛 RangeError。
// 一条坏数据（宿主的 recordedMs 只挡了 NaN / 负数）不能把整篇对话炸掉，所以在这里挡住。
const MAX_MESSAGE_TIME_MS = 8.64e15

/** 消息时间只认 Unix ms：用户行是宿主的 `sentAt`（发送时刻），助手行是 `finishedAt`
 *  （完成时刻）。旧历史里没有记录就是「不知道」——绝不用 `Date.now()` 补，那样每次重开
 *  会话时间都会变，而且会让人以为那条消息是刚发的。 */
export function messageTimeMs(value) {
  const number =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d+$/.test(value.trim())
        ? Number(value)
        : Number.NaN
  return Number.isFinite(number) && number > 0 && number <= MAX_MESSAGE_TIME_MS ? number : null
}

const pad = (number) => String(number).padStart(2, '0')

/** 脚注上那一行本地时间：`发送 11-29 16:05:10`（助手侧只报时刻）。
 *  脚注只放月日与时分秒，完整年份与「发送于 / 完成于」留给悬停与无障碍文本。 */
export function messageTimeLabel(value, kind = 'user') {
  const at = messageTimeMs(value)
  if (at == null) return null
  const date = new Date(at)
  const day = `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  // 脚注是常驻的一行：助手行前面已经有「已完成 · 8.4s」，再写一次「完成 …」就成了两句
  // 一样的「完成」。所以这里只给用户行留动词（「发送 11-29 16:05:10」），助手行只报时刻，
  // 「完成于 …」留在 title / aria 里。
  const verb = kind === 'assistant' ? '' : '发送 '
  return {
    at,
    chip: `${verb}${day} ${clock}`,
    full: `${kind === 'assistant' ? '完成' : '发送'}于 ${date.getFullYear()}-${day} ${clock}`,
    dateTime: date.toISOString()
  }
}

/** 提问列表用的是紧凑一档：今天的提问只给时分，更早的补上月日——一串提问常常跨天，
 *  只写 `20:38` 会让人以为都是今天。完整时刻仍留在 title 里。 */
export function promptTimeLabel(value, now = Date.now()) {
  const at = messageTimeMs(value)
  if (at == null) return null
  const date = new Date(at)
  const today = new Date(now)
  const sameDay =
    date.getFullYear() === today.getFullYear() &&
    date.getMonth() === today.getMonth() &&
    date.getDate() === today.getDate()
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`
  return {
    at,
    label: sameDay ? clock : `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${clock}`,
    full: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${clock}:${pad(date.getSeconds())}`
  }
}
