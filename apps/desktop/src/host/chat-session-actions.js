export function forkSessionSnapshot(session, id, now = new Date().toISOString()) {
  if (!session || typeof session !== 'object' || !session.snapshot) {
    throw new Error('Invalid session')
  }
  if (!id || typeof id !== 'string') throw new Error('Invalid fork session id')
  const title =
    typeof session.title === 'string' && session.title.trim() ? session.title.trim() : 'Chat'
  // fork 一个 fork 不该叠出一串 `(fork) (fork)`：源标题末尾的那一层先摘掉再补一层，
  // 侧栏里永远是「同一个需求 + 一次分支」。
  const baseTitle = title.replace(/(?:\s*\(fork\))+$/i, '').trim() || 'Chat'
  const snapshot = structuredClone(session.snapshot)
  // fork 继承对话与上下文，但不继承用量记账：新会话的 token 统计从空开始，否则同一条
  // 请求会同时算在来源会话与 fork 上。`lastUsage` 例外——它描述继承来的上下文占用，
  // 聊天状态栏的 ctx / tokens 需要它。
  snapshot.usageHistory = []
  snapshot.subagentUsageHistory = []
  const fork = {
    ...session,
    id,
    title: `${baseTitle} (fork)`,
    titleSource: 'manual',
    revision: 1,
    createdAt: now,
    updatedAt: now,
    turnState: 'completed',
    snapshot
  }
  // 手动 Fork 只复制上下文。即使源会话是子会话，新会话也能独立拖动排序。
  delete fork.parentSessionId
  return fork
}
