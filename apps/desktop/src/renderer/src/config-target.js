/**
 * Build the capability context passed into the config page.
 *
 * A remote session's node and cwd belong to the machine that created it. The
 * desktop config host only validates local directories and probes local
 * sessions, so a remote row must not leak either value into that host.
 */
export function configTargetForSession({
  activeNode,
  activeSessionRow,
  activeSessionId,
  activeChatCwd
}) {
  const remote = Boolean(activeSessionRow?.remoteSource)
  return {
    actionCwd: remote ? undefined : activeChatCwd || undefined,
    capabilityTarget:
      activeNode && !remote ? { id: activeNode.id, sessionId: activeSessionId } : undefined
  }
}
