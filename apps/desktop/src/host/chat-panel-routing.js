/**
 * Pick the resident host that should serve a plugin panel request.
 *
 * A panel can be opened from a page whose node id is different from the node
 * that already owns the same session. Reuse only a live host for that exact
 * session; a draft (or a missing/dead host) must keep the requesting node id
 * so the caller can preserve its existing spawn behavior.
 */
export function resolvePanelRunId(runs, nodeId, sessionId) {
  const targetSessionId = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (!targetSessionId || !runs?.[Symbol.iterator]) return nodeId

  for (const [id, run] of runs) {
    const runSessionId = run?.sessionId || run?.requestedSessionId || ''
    if (runSessionId !== targetSessionId) continue
    if (run?.child?.stdin?.writable === true) return id
  }

  return nodeId
}

/**
 * 会话右键菜单的插件动作该发给哪个宿主：只借**服务这条会话**的那条 run。
 *
 * 同一个工作区目录里可以同时开着两条真会话（父与子、fork 的两支），页面传来的页签 id 可能
 * 属于另一条——借它的宿主执行，模型压缩压掉的是用户没点的那条。返回空串表示「不能借用」，
 * 调用方另起一个进程（`session-menu:<sessionId>`）。
 *
 * 输入都是页面给的原始值：
 * - `liveForSession`：宿主里服务这条会话的活 run id（有就直接用，页签换过也压得对）；
 * - `requested`：页面说的页签 id；
 * - `hasRequestedRun` / `requestedRunSession`：那条页签的 run 是否在、它服务的会话是谁
 *   （草稿宿主是 null）。
 */
export function resolveSessionMenuRunId({
  requested = '',
  sessionId = '',
  liveForSession = '',
  hasRequestedRun = false,
  requestedRunSession = null
} = {}) {
  if (liveForSession) return liveForSession
  if (!requested) return ''
  // 请求没指名会话（草稿）：这个页签的宿主就是它自己的宿主。
  if (!sessionId) return requested
  // 页签还没有宿主：按页签 id 起一个，resume 的就是这条会话。
  if (!hasRequestedRun) return requested
  // 有宿主但服务的是另一条会话（或还没绑定会话）：不能借。
  return requestedRunSession === sessionId ? requested : ''
}
