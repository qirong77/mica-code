import { contextUsageMeta } from '../../../../packages/mica-context/contextUsage.js'
import { applyTurnDurations } from './chat-turn-durations.js'
import { isSystemEventText } from '@packages/mica-common/systemEvent.js'
import { recordFileReceipt } from '../turn-files.js'

// 用户行与 provider 共用发送时刻。只有唯一的时刻及该轮最后一段文本都吻合时才挂回执。
// 云端轻量历史没有 provider 消息，沿用原先的读取，不为文件卡请求整份历史。
function attachFileReceipts(history, messages) {
  if (!Array.isArray(messages) || !messages.length) return
  const replies = new Map()
  let sentAt
  const seen = new Set()
  for (const row of history) {
    if (row.role === 'user') {
      sentAt = row.sentAt
      if (seen.has(sentAt)) {
        replies.delete(sentAt)
        sentAt = undefined
      }
      seen.add(row.sentAt)
    } else if (sentAt && row.role === 'assistant') replies.set(sentAt, row)
  }
  let reply
  let matched = false
  const files = new Map()
  const flush = () => {
    if (reply && matched && files.size) {
      reply.recordedFiles = Array.from(files, ([path, action]) => ({ path, action }))
    }
    files.clear()
    matched = false
  }
  for (const message of messages) {
    if (message?.role === 'user') {
      flush()
      reply = replies.get(message.timestamp)
    } else if (reply && message?.role === 'toolResult' && !message.isError && !message.is_error) {
      if (message.toolName !== 'write_file' && message.toolName !== 'apply_patch') continue
      const content = message.content
      const output = Array.isArray(content) ? content.find((part) => part?.type === 'text')?.text : content
      recordFileReceipt(files, message.toolName, output)
      matched = false
    } else if (reply && files.size && message?.role === 'assistant' && Array.isArray(message.content)) {
      const text = message.content.filter((part) => part?.type === 'text').map((part) => part.text).join('')
      if (text) matched = text === reply.text
    }
  }
  flush()
}

export function unavailableSession(error) {
  const missing = error?.code === 'ENOENT'
  return { history: [], meta: null, missing, error: missing ? '找不到这条会话记录' : '暂时无法读取会话记录' }
}

export function projectSession(raw) {
  const normalizedTurnState = (value) =>
    value === 'running' || value === 'completed' || value === 'aborted' || value === 'error'
      ? value
      : 'completed'
  const snapshot = raw?.snapshot
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return unavailableSession()
  const messages = snapshot?.conversationMessages
  const text = (content) => typeof content === 'string' ? content : Array.isArray(content)
    ? content.map((block) => block?.type === 'text' ? block.text : block?.type === 'image' ? '[图片]' : '').join('')
    : ''
  // 行上的时刻只认会话快照记下的那份（Unix ms）。旧记录、provider 没计时的回复、
  // 合成行都没有这个字段，界面就不显示时间——绝不拿文件 mtime 或当前时钟补一个。
  const recordedMs = (value) =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : undefined
  let history = []
  try { history = Array.isArray(messages) ? messages.map((message) => {
    const sentAt = message.role === 'user' ? recordedMs(message.sentAt) : undefined
    const finishedAt = message.role === 'assistant' ? recordedMs(message.finishedAt) : undefined
    const messageText = text(message.displayContent ?? message.content)
    const systemEvent = message.role === 'user' && isSystemEventText(messageText)
    return {
      role: systemEvent ? 'notice' : message.role, text: messageText,
      ...(message.role === 'notice' && message.displayContent != null && text(message.displayContent) !== text(message.content)
        ? { fullText: text(message.content) } : {}),
      variant: message.variant ?? null, command: message.command ?? null,
      status: message.status ?? null, usage: message.usage ?? null,
      ...(typeof message.title === 'string' && message.title.trim()
        ? { title: message.title.trim() } : {}),
      stop_reason: message.stop_reason ?? null,
      ...(typeof message.messageId === 'string' && message.messageId
        ? { messageId: message.messageId } : {}),
      ...(Number.isFinite(message.historySeq) && message.historySeq > 0
        ? { historySeq: Math.round(message.historySeq) } : {}),
      ...(typeof message.turnId === 'string' && message.turnId ? { turnId: message.turnId } : {}),
      ...(sentAt !== undefined ? { sentAt } : {}),
      ...(finishedAt !== undefined ? { finishedAt } : {})
    }
  }) : [] } catch {
    // 历史里混进读不动的形状时不要连整条会话一起读坏：留空历史，元信息照常取。
  }
  // 每轮耗时来自已落盘的 `turnTimings`，只挂在本轮最后一条有完成时刻的正文行上。
  history = applyTurnDurations(history, snapshot?.turnTimings)
  attachFileReceipts(history, snapshot.messages)
  for (const [thinking, active] of [
    [snapshot?.interruptedThinking, false],
    [snapshot?.activeThinking, true]
  ]) {
    if (
      thinking && thinking.protocol === snapshot?.protocol &&
      thinking.providerId === snapshot?.providerId && thinking.model === snapshot?.model &&
      typeof thinking.text === 'string' && thinking.text
    ) {
      history.push({
        role: 'assistant', kind: 'reasoning', text: thinking.text,
        providerId: thinking.providerId, protocol: thinking.protocol,
        model: thinking.model, apiBase: thinking.apiBase,
        ...(active ? { activeCheckpoint: true } : {})
      })
    }
  }
  let meta = null
  try { if (snapshot && typeof snapshot === 'object') {
    // Provider history contains tool calls omitted from conversationMessages.
    // pi-ai gives tool output its own toolResult role. Every user message starts
    // a new plan scope, including requests with images or other attachments.
    const calls = new Map()
    let todoInput = null
    const failed = (result, output) => {
      if (result?.is_error === true || result?.isError === true) return true
      const value = Array.isArray(output)
        ? output.map((block) => block?.text || '').join('\n')
        : output
      if (typeof value !== 'string' || !value.trim()) return false
      if (/^(?:工具执行失败[:：]|未知工具[:：]|工具\s+todo_write\s+(?:输入校验失败|不在当前 agent 的允许工具范围内))/i.test(value.trim())) return true
      try {
        const parsed = JSON.parse(value)
        return parsed?.ok === false || parsed?.success === false || parsed?.is_error === true ||
          ['error', 'failed', 'interrupted', 'aborted'].includes(parsed?.status)
      } catch { return false }
    }
    for (const message of Array.isArray(snapshot.messages) ? snapshot.messages : []) {
      const blocks = Array.isArray(message?.content) ? message.content : []
      if (message?.role === 'user') {
        calls.clear()
        todoInput = null
      }
      const remember = (id, name, input) => {
        if (!id || name !== 'todo_write') return
        try {
          const value = typeof input === 'string' ? JSON.parse(input) : input
          if (value && Array.isArray(value.todos)) calls.set(id, value)
        } catch {
          // 参数不是合法 JSON 就当这次 todo_write 没发生。
        }
      }
      for (const block of blocks) {
        if (block?.type === 'toolCall') remember(block.id, block.name, block.arguments)
      }
      const finish = (id, result, output) => { if (calls.has(id) && !failed(result, output)) todoInput = calls.get(id) }
      if (message?.role === 'toolResult') finish(message.toolCallId, message, message.content)
    }
    meta = {
      providerId: snapshot.providerId || null, model: snapshot.model || null,
      effort: snapshot.effort || null, role: snapshot.role || 'default',
      cwd: typeof raw.cwd === 'string' && raw.cwd.trim() ? raw.cwd.trim() : null,
      ...contextUsageMeta(snapshot), revision: raw.revision ?? 0,
      turnState: normalizedTurnState(raw.turnState), updatedAt: raw.updatedAt || null,
      todoInput: snapshot?.pluginState?.todo?.items ? snapshot.pluginState.todo.items : todoInput,
      ...(raw.turnState === 'running' && typeof raw.awaitingInput === 'string'
        ? { awaitingInput: raw.awaitingInput.slice(0, 120) } : {})
    }
  }
  } catch {
    // 快照读不出来就只交历史，元信息留空让页面按默认值渲染。
  }
  return { history, meta }
}
