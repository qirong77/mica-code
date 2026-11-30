/**
 * 远程会话的事件流 → 对话行（纯函数，无 React）。
 *
 * 执行端推回来的是**整份快照**：一条流式回答会在 `item.*` 之间换十几次正文，
 * 界面必须还是同一行；行的位置取第一次出现的顺序，打字机效果才不会让文字跳到末尾。
 * `seq` 由对端给，只用来认「这一行还是那一行」，不是序号。
 */

const TURN_TYPES = new Set([
  'turn.started',
  'turn.completed',
  'turn.failed',
  'turn.aborted',
  'error',
  'item.started',
  'item.updated',
  'item.completed',
  'message.delta',
  'agent.delta',
  'reasoning.delta',
  'token_count',
])

const ITEM_KINDS = new Map([
  ['agent_message', 'agent'],
  ['reasoning', 'reasoning'],
  ['command_execution', 'command'],
  ['mcp_tool_call', 'command'],
  ['error', 'error'],
])

/** 一份 `turn.*` 载荷里包着的事件：`turn.events` 是批量，`turn.event` 是单条。 */
function eventsOf(payload) {
  if (!payload || typeof payload !== 'object') return []
  if (payload.kind === 'turn.events') return Array.isArray(payload.events) ? payload.events : []
  if (payload.kind === 'turn.event') return payload.event ? [payload.event] : []
  return []
}

/** 事件里带的条目：`{ type: 'item.updated', item }` 与裸条目（扁平 `item.updated`）都认。 */
function itemOf(event) {
  if (!event || typeof event !== 'object') return null
  if (event.item && typeof event.item === 'object') return event.item
  const type = typeof event.type === 'string' ? event.type : ''
  if (typeof event.id === 'string' && event.id && !TURN_TYPES.has(type)) return event
  return null
}

function itemText(item) {
  if (typeof item.text === 'string') return item.text
  if (typeof item.message === 'string') return item.message
  if (typeof item.command === 'string') return item.command
  return ''
}

/** 一条条目 → 一行；没有可读内容的条目返回 null（空行只会让流看起来卡住了）。 */
function itemRow(item, key) {
  const status = typeof item.status === 'string' ? item.status : ''
  if (item.type === 'command_execution' || item.type === 'mcp_tool_call') {
    const label = typeof item.command === 'string' && item.command ? item.command : item.name || '（命令）'
    const parts = []
    if (status) parts.push(status)
    if (typeof item.exit_code === 'number') parts.push(`退出码 ${item.exit_code}`)
    if (item.error?.message) parts.push(String(item.error.message))
    const failed = status === 'failed' || Boolean(item.error)
    return {
      key,
      kind: failed ? 'error' : 'command',
      text: failed && !item.command ? String(item.error?.message || '命令失败') : String(label),
      sub: [parts.join(' · '), item.aggregated_output].filter(Boolean).join('\n'),
    }
  }
  const row = { key, kind: ITEM_KINDS.get(String(item.type)) ?? 'notice', text: itemText(item) }
  if (!row.text && item.error?.message) row.text = String(item.error.message)
  return row.text ? row : null
}

export function remoteRows(events) {
  const rows = []
  const index = new Map()
  const push = (row) => {
    if (!row) return
    if (index.has(row.key)) {
      Object.assign(index.get(row.key), row)
      return
    }
    index.set(row.key, row)
    rows.push(row)
  }
  const list = Array.isArray(events) ? events : []
  list.forEach((entry, position) => {
    const payload = entry?.payload
    if (!payload || typeof payload !== 'object') return
    const seq = typeof entry.seq === 'string' && entry.seq ? entry.seq : `row-${position}`
    const requestId = typeof payload.requestId === 'string' ? payload.requestId : ''
    if (payload.kind === 'turn.local') {
      push({ key: `user:${seq}`, kind: 'user', text: String(payload.text ?? '') })
      return
    }
    if (payload.kind === 'turn.done') {
      const status = typeof payload.status === 'string' ? payload.status : 'ok'
      const failed = status !== 'ok' && status !== 'aborted'
      push({
        key: `done:${seq}`,
        kind: failed ? 'error' : 'done',
        text:
          status === 'ok'
            ? '这一轮完成'
            : status === 'aborted'
              ? '已中止'
              : payload.error || payload.message || '这一轮失败',
      })
      return
    }
    eventsOf(payload).forEach((event, offset) => {
      if (!event || typeof event !== 'object') return
      const type = typeof event.type === 'string' ? event.type : ''
      if (type === 'warning') {
        push({ key: `warning:${seq}:${offset}`, kind: 'notice', text: String(event.message || '') })
        return
      }
      if (type === 'turn.failed' || type === 'error') {
        push({
          key: `error:${seq}:${offset}`,
          kind: 'error',
          text: String(event.message ?? event.error?.message ?? '执行端报错'),
        })
        return
      }
      const item = itemOf(event)
      if (!item) return
      const itemId = typeof item.id === 'string' && item.id ? item.id : `anonymous:${offset}`
      push(itemRow(item, `item:${requestId}:${itemId}`))
    })
  })
  return rows
}

/** 现在能不能往里说话；不能时给出那句该说的话。 */
export function remoteSendBlock(status) {
  if (!status) return '还没连上那台电脑'
  if (status.error) return String(status.error)
  if (status.peerOnline === false) return '那台电脑现在不在线'
  if (status.awaitingConfirmation === true) return '上一句还在等那台电脑确认'
  if (status.ready === false) return '那台电脑还在准备这条会话'
  if (status.pending) return '那一轮还在跑，等它结束或者先中止'
  return ''
}
