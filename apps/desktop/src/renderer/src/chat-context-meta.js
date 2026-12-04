/** Maintenance can run under a sidebar host ID while this tab is showing the same session. */
export function ownsContextUpdate(event, sessionId) {
  return Boolean(sessionId && event?.type === 'session_context_updated' && event.sessionID === sessionId)
}

/**
 * A session mutation may be performed by a short-lived maintenance host rather
 * than by the host currently attached to this tab.  Host ids are therefore not
 * an ownership check for persisted session projections; the session id is.
 */
export function ownsSessionProjectionUpdate(event, sessionId) {
  return Boolean(
    sessionId &&
      (event?.type === 'session_context_updated' || event?.type === 'session_history_replaced') &&
      event.sessionID === sessionId
  )
}

/** A disk read can finish after a rewrite or after the first receipt of the next request. */
export function mergeSavedContext(previous, saved) {
  if (!saved || (saved.revision ?? 0) < (previous?.revision ?? 0)) return previous
  if (previous?.liveContext && (saved.revision ?? 0) === (previous.revision ?? 0) &&
      previous.lastUsage?.usageId !== saved.lastUsage?.usageId) return previous
  return { ...previous, ...saved, liveContext: false }
}

export function mergeRequestContext(previous, usage, event) {
  if (!usage?.totalTokens || (event.revision ?? 0) < (previous?.revision ?? 0)) return previous
  if (event.usageId && previous?.lastUsage?.usageId === event.usageId) return previous
  return {
    ...previous, liveContext: true, revision: event.revision ?? previous?.revision,
    lastUsage: { ...usage, usageId: event.usageId },
    contextUsage: { totalTokens: usage.totalTokens, estimated: false },
    contextWindowSize: event.tokenUsage?.model_context_window ?? null,
    cachedRate: usage.inputTokens > 0 ? usage.cachedInputTokens / usage.inputTokens : null
  }
}
