/**
 * Choose the role before an app-server process starts.
 *
 * Role gates the system prompt and plugin MCP configuration, so it is fixed for
 * the lifetime of a resident host. A panel/warm request with no role must use
 * the session's persisted role instead of silently starting a `default` host
 * that the first real turn immediately has to replace.
 */
export function resolveHostRole({ explicitRole, sessionRole, storedRole } = {}) {
  return (
    normalized(explicitRole) ||
    normalized(sessionRole) ||
    normalized(storedRole) ||
    'default'
  )
}

function normalized(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : ''
}

/**
 * 能力/面板读取要不要因为角色换掉活着的宿主？
 *
 * 只有**请求自己带了显式角色**、宿主空闲、且角色确实不同才换。工作区里读出来的
 * sessionRole（草稿会话是占位 'default'，已绑定会话是尚未覆盖的旧 meta）不是请求
 * 意图：角色在输入框里刚选、首轮还没发出去时，它会把新起的角色宿主当成「不匹配」
 * 拆掉，所有正在等握手的请求（包括 chat:start）就一起收到「chat host 已关闭」。
 * 正在跑的一轮也不能被面板读取打断。
 */
export function shouldReplaceHostForRole({ explicitRole, hostRole, running, starting } = {}) {
  const requested = normalized(explicitRole)
  // 正在握手（云端 initialize 还没回来）的宿主也不能换：拆掉它会让所有
  // 等待握手的请求（包括紧接着发出的 chat:start）一起变成「chat host 已关闭」。
  if (!requested || running || starting) return false
  return normalized(hostRole) !== requested
}
