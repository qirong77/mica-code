/**
 * 远程会话在渲染层的适配器。
 *
 * 主窗口只认一个「会话」形状（ChatView）。本机会话由 `window.mica.chat` 提供，
 * 远程会话在另一台机器上跑，这里把插件 launcher 的 `remotePoll/remoteSend/
 * remoteAbort/remoteAnswer` 包成同一组方法：ChatView 不需要知道对面是谁。
 *
 * 对端给的是整份快照（`plugins/cloud-sync/remote-workspaces.js` 的 `view(chat)`），
 * 所以这里用「快照替换」而不是增量事件：每次轮询有变化就发一条
 * `session_history_replaced`，让 ChatView 用同一套历史渲染换掉消息列表。
 */

const POLL_MS = 700

const itemText = (item) => (typeof item?.text === 'string' ? item.text : '')

/** 一轮里的 item → ChatView 历史行（`historyMessages(rows)` 吃的那一族）。 */
export function remoteRows(events) {
  const rows = []
  for (const entry of Array.isArray(events) ? events : []) {
    const payload = entry?.payload || {}
    if (payload.kind === 'turn.local') {
      rows.push({ role: 'user', text: String(payload.text || '') })
      continue
    }
    if (payload.kind !== 'turn.events') continue
    for (const event of Array.isArray(payload.events) ? payload.events : []) {
      if (event?.type === 'turn.error') {
        rows.push({ role: 'notice', variant: 'error', text: String(event.error || event.message || '这一轮失败') })
        continue
      }
      const item = event?.item
      if (!item) continue
      if (item.type === 'agent_message') {
        const text = itemText(item)
        if (text) rows.push({ role: 'assistant', text })
      } else if (item.type === 'reasoning') {
        const text = itemText(item)
        if (text) rows.push({ role: 'assistant', kind: 'reasoning', text })
      } else if (item.type === 'command_execution' && item.command) {
        rows.push({ role: 'assistant', command: String(item.command), status: item.status, text: itemText(item) })
      }
    }
  }
  return rows
}

const historyPageOf = (snapshot) => ({
  rows: remoteRows(snapshot?.events),
  startCursor: null,
  nextBefore: null
})

/**
 * @param {object} options
 * @param {{deviceId: string, cwd: string, conversationId: string}} options.target
 * @param {(action: string, input?: object) => Promise<any>} options.request 走到 cloud-sync launcher
 * @param {string} options.nodeId 这一页的节点 id：ChatView 按它认领事件
 */
export function createRemoteChat({ target, request, nodeId }) {
  let snapshot = null
  let timer = null
  let sequence = 0
  const listeners = new Set()
  const emit = (event) => {
    for (const listener of listeners) {
      try {
        listener({ id: nodeId, sequence: sequence++, event })
      } catch {
        // 一个订阅者出错不该打断轮询
      }
    }
  }
  const poll = async () => {
    try {
      const next = await request('remotePoll', { ...target })
      if (!next) return
      const changed = !snapshot || JSON.stringify(snapshot.events) !== JSON.stringify(next.events)
      const askChanged = (snapshot?.ask?.id ?? null) !== (next.ask?.id ?? null)
      snapshot = next
      if (changed) {
        emit({
          type: 'session_history_replaced',
          sessionID: next.conversationId || target.conversationId,
          historyPage: historyPageOf(next)
        })
      }
      if (askChanged) emit({ type: 'ask_changed', ask: next.ask || null })
    } catch {
      // 对端暂时不可达：保持上一份快照，下一轮再来
    } finally {
      timer = setTimeout(poll, POLL_MS)
    }
  }
  const subscribe = (listener) => {
    listeners.add(listener)
    if (!timer) timer = setTimeout(poll, 0)
    return () => {
      listeners.delete(listener)
      if (listeners.size === 0 && timer) {
        clearTimeout(timer)
        timer = null
      }
    }
  }
  const state = () => ({
    sessionId: snapshot?.conversationId || target.conversationId,
    remoteRunning: snapshot?.pending != null,
    queuedItems: [],
    ask: snapshot?.ask || null
  })
  const meta = () => ({
    ...(snapshot?.title ? { title: snapshot.title } : {}),
    cwd: snapshot?.cwd || target.cwd
  })
  return {
    restore: async () => ({ page: historyPageOf(snapshot), meta: meta(), state: state() }),
    historyPage: async () => null,
    meta: async () => meta(),
    isRunning: async () => ({ sessionId: state().sessionId, running: state().remoteRunning }),
    start: async ({ prompt }) => {
      await request('remoteSend', { ...target, text: String(prompt || '') })
      return { ok: true }
    },
    abort: async () => {
      await request('remoteAbort', { ...target })
      return { ok: true }
    },
    answerAsk: async (_nodeId, payload) => {
      await request('remoteAnswer', { ...target, ...payload })
      return { ok: true }
    },
    askActivity: async () => ({ ok: true }),
    onEvent: subscribe,
    // 下面这些通道远程会话没有对应物：给一组空订阅，ChatView 的接线不用改。
    onAsk: () => () => {},
    onExit: () => () => {},
    onQueueState: () => () => {},
    onQueueError: () => () => {},
    onRunStarted: () => () => {},
    onCommitExit: () => () => {}
  }
}
