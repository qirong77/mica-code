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
  if (index < 0 && prompt) {
    const key = comparableText(prompt)
    index = messages.findLastIndex(
      (message) => message?.role === 'user' && comparableText(message.text) === key
    )
  }
  if (index < 0) index = messages.findLastIndex((message) => message?.replayAnchor === true)
  if (index < 0) return messages
  const target = messages[index]
  if (target.turnId === turnId && target.replayAnchor !== true) return messages
  return messages.map((message, messageIndex) => {
    if (messageIndex !== index) return message
    const { replayAnchor: _replayAnchor, ...rest } = message
    return { ...rest, turnId }
  })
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
  let anchor = effectiveTurnId
    ? messages.findLastIndex((message) => message?.turnId === effectiveTurnId)
    : -1
  if (anchor < 0) anchor = messages.findIndex((message) => message?.replayAnchor === true)
  if (anchor < 0) return [...messages, row]

  // Rows from a later turn do not carry this turnId yet. Stop before them; a
  // queued steer does carry the current turnId and therefore becomes the new
  // anchor naturally.
  const next = messages.slice()
  next.splice(anchor + 1, 0, effectiveTurnId ? { ...row, turnId: effectiveTurnId } : row)
  return next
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

