import { comparableText } from '@packages/mica-common/promptText.js'

export function forkSessionSnapshot(session, id, now = new Date().toISOString()) {
  if (!session || typeof session !== 'object' || !session.snapshot) {
    throw new Error('Invalid session')
  }
  if (!id || typeof id !== 'string') throw new Error('Invalid fork session id')
  const title =
    typeof session.title === 'string' && session.title.trim() ? session.title.trim() : 'Chat'
  // fork 一个 fork 不该叠出一串 `(fork) (fork)`：源标题末尾的那一层先摘掉再补一层，
  // 侧栏里永远是「同一个需求 + 一次分支」。
  const baseTitle = title.replace(/(?:\s*\(fork\))+$/i, '').trim() || 'Chat'
  const snapshot = structuredClone(session.snapshot)
  // fork 继承对话与上下文，但不继承用量记账：新会话的 token 统计从空开始，否则同一条
  // 请求会同时算在来源会话与 fork 上。`lastUsage` 例外——它描述继承来的上下文占用，
  // 聊天状态栏的 ctx / tokens 需要它。
  snapshot.usageHistory = []
  snapshot.subagentUsageHistory = []
  // 源会话运行中被 Fork 时，副本不能带走半截的运行态：activeTurn 是源轮次的
  // 进行中输入，activeThinking 是还没说完的思考，留下来会让副本一打开就像
  // 自己也卡在同一轮里。turnTimings 记录的是源会话跑过的轮次，Fork 同样清空。
  delete snapshot.activeTurn
  delete snapshot.activeThinking
  delete snapshot.interruptedThinking
  delete snapshot.turnTimings
  const fork = {
    ...session,
    id,
    title: `${baseTitle} (fork)`,
    titleSource: 'manual',
    revision: 1,
    createdAt: now,
    updatedAt: now,
    turnState: 'completed',
    snapshot
  }
  // 手动 Fork 只复制上下文。即使源会话是子会话，新会话也能独立拖动排序。
  delete fork.parentSessionId
  delete fork.awaitingInput
  return fork
}

function messageContentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => {
      if (!block || typeof block !== 'object') return ''
      if (block.type === 'text') return typeof block.text === 'string' ? block.text : ''
      if (block.type === 'image') return '[Image]'
      return ''
    })
    .join('')
}

function conversationContentText(row) {
  return messageContentText(row?.displayContent ?? row?.content)
}

function providerMessageText(message) {
  if (message?.role === 'user') return messageContentText(message.content)
  if (message?.role !== 'assistant') return ''
  if (typeof message.content === 'string') return message.content
  if (!Array.isArray(message.content)) return ''
  return message.content
    .map((part) => (part?.type === 'text' && typeof part.text === 'string' ? part.text : ''))
    .join('')
}

/** Align visible user/assistant rows with their provider records, skipping notices and UI-only rows. */
function providerRowMap(messages, conversationMessages) {
  const providerRows = []
  for (const [index, message] of messages.entries()) {
    if (message?.role !== 'user' && message?.role !== 'assistant') continue
    const content = providerMessageText(message)
    if (content) providerRows.push({ role: message.role, content, index })
  }
  const result = new Map()
  let cursor = 0
  for (const [index, row] of conversationMessages.entries()) {
    if (row?.role !== 'user' && row?.role !== 'assistant') continue
    const content = messageContentText(row.content)
    let match = cursor
    while (match < providerRows.length) {
      const candidate = providerRows[match]
      if (candidate.role === row.role && candidate.content === content) break
      match += 1
    }
    if (match >= providerRows.length) continue
    result.set(index, providerRows[match].index)
    cursor = match + 1
  }
  return result
}

/**
 * Fork a session at one assistant message node: copy the path from the root through that
 * message (provider history, visible transcript rows and prefix usage), drop everything
 * after it, and bind the new session to its source as a fixed `fork` child.
 */
export function forkSessionSnapshotAtMessage(session, id, target, now = new Date().toISOString()) {
  if (!session || typeof session !== 'object' || !session.snapshot) {
    throw new Error('Invalid session')
  }
  if (!id || typeof id !== 'string') throw new Error('Invalid fork session id')
  const targetText = comparableText(target?.text)
  if (!targetText) throw new Error('这条消息没有可定位的文本')
  const snapshot = structuredClone(session.snapshot)
  const conversationMessages = Array.isArray(snapshot.conversationMessages)
    ? snapshot.conversationMessages
    : []
  const providerMessages = Array.isArray(snapshot.messages) ? snapshot.messages : []

  const occurrence =
    Number.isInteger(target.occurrenceFromEnd) && target.occurrenceFromEnd > 0
      ? target.occurrenceFromEnd
      : 1
  let targetIndex = -1
  let seen = 0
  for (let index = conversationMessages.length - 1; index >= 0; index--) {
    const row = conversationMessages[index]
    if (row?.role !== 'assistant') continue
    if (comparableText(conversationContentText(row)) !== targetText) continue
    seen += 1
    if (seen === occurrence) {
      targetIndex = index
      break
    }
  }
  if (targetIndex < 0) throw new Error('找不到要分叉的消息：它可能还没有落盘，或历史已经变化')

  const mapping = providerRowMap(providerMessages, conversationMessages)
  let providerCutIndex = mapping.get(targetIndex)
  if (providerCutIndex === undefined) {
    providerCutIndex = -1
    for (const [rowIndex, messageIndex] of mapping) {
      if (rowIndex < targetIndex && messageIndex > providerCutIndex) providerCutIndex = messageIndex
    }
  }
  const messages = providerCutIndex < 0 ? [] : providerMessages.slice(0, providerCutIndex + 1)
  // A cut right after an assistant tool-call message would leave unmatched calls in the
  // provider history; the node's text is kept and the dangling calls are dropped.
  if (messages.length) {
    const last = messages[messages.length - 1]
    if (last?.role === 'assistant' && Array.isArray(last.content)) {
      const content = last.content.filter((part) => part?.type !== 'toolCall')
      if (content.length !== last.content.length) {
        messages[messages.length - 1] = {
          ...last,
          content,
          ...(last.stopReason === 'toolUse' ? { stopReason: 'stop' } : {})
        }
      }
    }
  }
  snapshot.conversationMessages = conversationMessages.slice(0, targetIndex + 1)
  snapshot.messages = messages

  const keptMessageCount = messages.length
  const usageHistory = Array.isArray(snapshot.usageHistory) ? snapshot.usageHistory : []
  const prefixUsage = usageHistory.filter(
    (usage) =>
      typeof usage?.messageCount !== 'number' || usage.messageCount <= keptMessageCount
  )
  snapshot.usageHistory = []
  snapshot.subagentUsageHistory = []
  snapshot.lastUsage = prefixUsage.at(-1)
  delete snapshot.turnTimings
  delete snapshot.interruptedThinking
  delete snapshot.activeThinking
  delete snapshot.activeTurn
  delete snapshot.displayUsage

  const title =
    typeof session.title === 'string' && session.title.trim() ? session.title.trim() : 'Chat'
  const baseTitle = title.replace(/(?:\s*\(fork\))+$/i, '').trim() || 'Chat'
  const fork = {
    ...session,
    id,
    title: `${baseTitle} (fork)`,
    titleSource: 'manual',
    revision: 1,
    createdAt: now,
    updatedAt: now,
    turnState: 'completed',
    parentSessionId: session.id,
    forkedFromSessionId: session.id,
    snapshot
  }
  delete fork.awaitingInput
  return fork
}
