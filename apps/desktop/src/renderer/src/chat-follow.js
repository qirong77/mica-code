export function externalTurnPhase(preview, runningToolNames) {
  if (runningToolNames.length) return 'working'
  if (preview?.text) return 'streaming'
  return preview?.activity.at(-1)?.kind === 'reasoning' ? 'thinking' : 'connecting'
}

// This is a *display* tail, not chat events. Feeding it to applyEvent would mark this page
// as the owner and enable Stop/steer. Keep it out of transcript caches and saved history.
export function externalDisplayRows(messages, frame) {
  const preview = frame?.preview
  if (!preview) return messages
  const turnId = frame.turn
  const rows = messages.filter((m) => !m.activeCheckpoint)
  for (const item of preview.activity) {
    const id = `external:${turnId}:${item.kind}:${item.id}`
    if (item.kind === 'reasoning') {
      rows.push({ id, turnId, kind: 'reasoning', role: 'assistant', startedAt: item.at, text: item.text })
    } else {
      rows.push({ id, turnId, kind: 'tool', role: 'tool', tool: {
        tool: item.name, callID: item.id, status: item.status, startedAt: item.at,
        finishedAt: item.finishedAt, summaryOnly: true
      } })
    }
  }
  // The archive may already include a tool iteration whose older live file still has
  // its text. Join by the writer's commit revision, never by comparing reply strings.
  if (preview.text && preview.savedRevision === frame.revision) {
    rows.push({ id: `external:${turnId}:reply:${preview.baseRevision}`, turnId,
      kind: 'message', role: 'assistant', done: false,
      text: (preview.textTruncated ? '…\n\n' : '') + preview.text })
  }
  return rows
}

/** One conditional read at a time. Hidden/unmounted consumers abort the request; a restore
 * or a newly prepended page invalidates the cursor as well as any outstanding response. */
export function startExternalFollow({ read, range, ready, apply, ended, failed,
  schedule = setTimeout, cancel = clearTimeout }) {
  const controller = new AbortController()
  let timer, since, base, live = false, failures = 0
  async function tick() {
    let delay = live ? 400 : 1800
    try {
      if (!ready()) return
      const current = range()
      const result = await read({ since: current === base ? since : null, from: current?.startCursor }, controller.signal)
      if (controller.signal.aborted || !ready() || range() !== current) return
      failures = 0
      if (result.status === 'ended') {
        since = null
        ended()
      } else if (result.status === 'following') {
        apply(result)
        base = range()
        since = result.cursor
        live = Boolean(result.preview)
        delay = live ? 400 : 1800
      } else if (result.status === 'retry') delay = 400
    } catch {
      if (!controller.signal.aborted && ready()) {
        failed()
        // Require a fresh frame to remove the disconnected state after recovery.
        since = null
        delay = Math.min(5000, 500 * 2 ** Math.min(++failures, 4))
      }
    } finally {
      if (!controller.signal.aborted) timer = schedule(tick, delay)
    }
  }
  void tick()
  return () => { controller.abort(); cancel(timer) }
}
