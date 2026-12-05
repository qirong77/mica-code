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
