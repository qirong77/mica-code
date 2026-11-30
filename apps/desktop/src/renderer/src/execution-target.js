/**
 * 执行目标只属于尚未绑定真实 session 的草稿。
 * 一旦第一条消息送出，执行端会创建/续接真实 session，目标随 session 固定。
 */
export function normalizeExecutionTarget(value) {
  if (!value || typeof value !== 'object') return null
  const deviceId = typeof value.deviceId === 'string' ? value.deviceId.trim() : ''
  const cwd = typeof value.cwd === 'string' ? value.cwd.trim() : ''
  if (!deviceId || !cwd) return null
  const machineName = typeof value.machineName === 'string' ? value.machineName.trim() : ''
  const conversationId = typeof value.conversationId === 'string' ? value.conversationId.trim() : ''
  return {
    deviceId,
    cwd,
    ...(machineName ? { machineName } : {}),
    ...(conversationId ? { conversationId } : {})
  }
}

export function executionTargetLabel(target) {
  const normalized = normalizeExecutionTarget(target)
  if (!normalized) return '本机'
  return normalized.machineName || normalized.deviceId.slice(0, 8)
}

export function canChangeExecutionTarget({ sessionId, locked = false } = {}) {
  return !sessionId && !locked
}
