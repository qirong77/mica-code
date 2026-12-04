const SESSION_ID_PATTERN = /^[a-zA-Z0-9_-]+$/

/** 会话 id 的形状校验；ID 进入数据协议层前必须已收窄。 */
export function isValidSessionId(sessionId) {
  return typeof sessionId === 'string' && SESSION_ID_PATTERN.test(sessionId)
}

/** 从侧栏手动排序里摘掉这个会话（每个 section 一份 id 列表）。 */
export function stripSessionFromSort(sort, sessionId) {
  const next = {}
  for (const [section, list] of Object.entries(sort || {}))
    next[section] = Array.isArray(list) ? list.filter((id) => id !== sessionId) : []
  return next
}
