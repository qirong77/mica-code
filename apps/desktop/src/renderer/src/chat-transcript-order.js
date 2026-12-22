import { comparableText } from '@packages/mica-common/promptText.js'

/**
 * Bind a live turn to the user row that started it.  History rows and live
 * rows use different ids, so the clientMessageId is preferred and the prompt
 * is only a fallback for host-initiated turns.
 */
export function bindTranscriptTurn(messages, { turnId, prompt = '', clientMessageId = null } = {}) {
  if (!turnId || !Array.isArray(messages)) return messages
  let index = clientMessageId
    ? messages.findIndex((message) => message?.id === clientMessageId)
    : -1
  if (index < 0) index = messages.findIndex((message) => message?.replayAnchor === true)
  if (index < 0 && prompt) {
    const key = comparableText(prompt)
    index = messages.findLastIndex(
      (message) => message?.role === 'user' && !message.queued && comparableText(message.text) === key
    )
  }
  if (index < 0) return messages
  const target = messages[index]
  if (target.turnId === turnId && target.replayAnchor !== true) return messages
  return messages.map((message, messageIndex) => {
    // Cached follow-ups may already carry this live id. Each one becomes an
    // anchor only when replay reaches its delivery event.
    if (
      target.replayAnchor && messageIndex > index &&
      message.role === 'user' && message.turnId === turnId
    ) {
      return { ...message, turnId: null }
    }
    if (messageIndex !== index) return message
    const { replayAnchor: _replayAnchor, ...rest } = message
    return { ...rest, turnId }
  })
}

function transcriptAnchor(messages, turnId) {
  if (turnId) {
    const index = messages.findLastIndex((row) => row?.turnId === turnId && !row.queued)
    if (index >= 0) return index
  }
  const start = messages.findIndex((row) => row?.replayAnchor === true)
  if (start < 0) return -1
  // A long turn can evict step_start. Append within the gap up to the next
  // unclaimed user row, so successive deltas don't reverse their order.
  let end = start
  while (end + 1 < messages.length && messages[end + 1].role !== 'user') end++
  return end
}

/**
 * Insert a live row after its turn's last known row instead of blindly
 * appending to the whole transcript.  This is the important distinction for a
 * restore: a late answer for turn A must not land after user rows from turns B
 * and C that were already present in the saved history.
 */
export function insertTranscriptRow(messages, row, { turnId = null } = {}) {
  if (!Array.isArray(messages) || !row) return messages
  const effectiveTurnId = turnId || row.turnId || null
  const anchor = transcriptAnchor(messages, effectiveTurnId)
  if (anchor < 0) return [...messages, row]

  const next = messages.slice()
  next.splice(anchor + 1, 0, effectiveTurnId ? { ...row, turnId: effectiveTurnId } : row)
  return next
}

/** A delivered steer splits two replies even though both share one turn id. */
export function deliverTranscriptInput(messages, { clientMessageId, text, timestamp }, turnId) {
  if (!clientMessageId || !text) return messages
  const local = messages.find(
    (row) => row.role === 'user' && (row.id === clientMessageId || row.clientMessageId === clientMessageId)
  )
  if (local && !local.queued && local.turnId === turnId && local.clientMessageId === clientMessageId) {
    return messages
  }
  const base = local ? messages.filter((row) => row !== local) : messages
  const anchor = transcriptAnchor(base, turnId)
  // A checkpoint can already contain this input under a history id. Only
  // claim the next row, never an earlier occurrence of the same prompt.
  const candidate = anchor >= 0 && !local?.clientMessageId ? base[anchor + 1] : null
  const saved =
    candidate?.role === 'user' && !candidate.queued && comparableText(candidate.text) === comparableText(text)
      ? candidate
      : null
  const row = {
    ...(saved || local || { id: clientMessageId, kind: 'message', role: 'user', text, done: true }),
    clientMessageId,
    queued: false,
    turnId,
    ...(!saved?.sentAt && timestamp ? { sentAt: timestamp } : {})
  }
  const next = base.slice()
  const index = anchor < 0 ? next.length : anchor + 1
  next.splice(index, saved ? 1 : 0, row)
  return !turnId && anchor >= 0 ? markReplayAnchor(next, index) : next
}

/** A partial replay must not reorder a fully matched saved conversation. */
export function restoreArchivedOrder(messages, archived) {
  const dialog = (row) => row.kind === 'message' && !row.queued
  const saved = archived.filter(dialog)
  const visual = messages.filter(dialog)
  if (visual.length !== saved.length) {
    return messages
  }
  // Only a permutation of the same rows is safe to repair. Match by role and
  // comparable text rather than role sequence alone: two complete user→answer
  // turns can be swapped while retaining the exact same role pattern.
  const unused = new Set(visual.keys())
  const ordered = []
  for (const savedRow of saved) {
    const match = [...unused].find((index) => {
      const row = visual[index]
      return row?.role === savedRow.role && comparableText(row.text) === comparableText(savedRow.text)
    })
    if (match === undefined) return messages
    unused.delete(match)
    ordered.push(visual[match])
  }
  if (ordered.every((row, index) => row === visual[index])) return messages
  let index = 0
  return messages.map((row) => (dialog(row) ? ordered[index++] : row))
}

/** Keep the replay anchor private to the restore pass, never to a final row. */
export function markReplayAnchor(messages, index) {
  if (!Array.isArray(messages) || index < 0 || index >= messages.length) return messages
  let changed = false
  const next = messages.map((message, messageIndex) => {
    if (messageIndex === index) {
      if (message.replayAnchor === true) return message
      changed = true
      const marked = { ...message }
      Object.defineProperty(marked, 'replayAnchor', { value: true, enumerable: false })
      return marked
    }
    if (!message?.replayAnchor) return message
    changed = true
    const { replayAnchor, ...rest } = message
    return rest
  })
  return changed ? next : messages
}

export function clearReplayAnchors(messages) {
  if (!Array.isArray(messages)) return messages
  let changed = false
  const next = messages.map((message) => {
    if (!message?.replayAnchor) return message
    changed = true
    const { replayAnchor, ...rest } = message
    return rest
  })
  return changed ? next : messages
}

export function maxEventSequence(records = []) {
  let max = 0
  for (const record of records) {
    const sequence = Number(record?.sequence) || 0
    if (sequence > max) max = sequence
  }
  return max
}

/** Remove the current system prompt if an older runtime accidentally exposed it as a user row. */
export function removePersistedSystemInput(messages, inputText, providerMessages = []) {
  if (!Array.isArray(messages) || !inputText || !Array.isArray(providerMessages)) return messages
  const providerUser = providerMessages.findLast((message) => message?.role === 'user')
  const providerText = typeof providerUser?.content === 'string' ? providerUser.content : ''
  if (!providerText || comparableText(providerText) !== comparableText(inputText)) return messages
  const index = messages.findLastIndex(
    (message) => message?.role === 'user' && comparableText(message.text) === comparableText(inputText)
  )
  if (index < 0) return messages
  return messages.filter((_message, messageIndex) => messageIndex !== index)
}

