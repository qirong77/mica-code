import { isValidSessionId } from '../host/session-delete.js'

function selectedSession(getKey) {
  if (getKey('layout')?.view === 'files') return null
  const workspace = getKey('workspace')
  if (!Array.isArray(workspace?.nodes)) return null
  return workspace.nodes.find((node) => node?.id === workspace.activeId)?.sessionId
}

// 只在完整工作区已授权的预览读取里调用。和正式恢复复用 chat:restore 的
// 只读投影与在途读取。摘取预览时工作区已切换，不能把上一个对话交给首页。
export async function startupPreview(payload, getKey, invoke) {
  const linked = payload.sessionId
  const sessionId = linked || selectedSession(getKey)
  if (!isValidSessionId(sessionId)) return null
  const { preview } = await invoke('chat:restore', { sessionId, preview: true })
  if (!linked && selectedSession(getKey) !== sessionId) return null
  return { sessionId, preview }
}
