import { isValidSessionId } from '../host/session-delete.js'

// 只对完整应用的顶层手机导航启用。缺少浏览器请求上下文时保留独立 API 读取。
export function mobileNavigation(req, url) {
  const headers = req.headers
  if (req.method !== 'GET' || url.pathname !== '/') return false
  if (headers['sec-fetch-mode'] !== 'navigate' || headers['sec-fetch-dest'] !== 'document')
    return false
  if (!['none', 'same-origin'].includes(headers['sec-fetch-site'])) return false
  if (headers['sec-purpose'] || headers.purpose) return false
  for (const name of url.searchParams.keys()) {
    if (!['layout', 'session', 'perf'].includes(name)) return false
  }
  const layout = url.searchParams.get('layout')
  if (layout) return layout === 'mobile'
  return (
    headers['sec-ch-ua-mobile'] === '?1' ||
    /Mobile|iPhone|Android/i.test(headers['user-agent'] || '')
  )
}

export function withStartupPreview(html, result) {
  // JSON 作为数据而非脚本，在解析 HTML 之前转义标签与实体。只嵌入受限的文本投影。
  const data = JSON.stringify(result).replaceAll('<', '\\u003c').replaceAll('&', '\\u0026')
  return html.replace(
    '<meta name="mica-preview" />',
    () => `<script type="application/json" id="mica-preview-data">${data}</script>`
  )
}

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
  const { preview } = await invoke('chat:restore', {
    sessionId,
    preview: true,
    ...(payload.cachedOnly ? { cachedOnly: true } : {})
  })
  // 让当前工作区的云端读取与 HTML 下行并行。浏览器之后发起的预览和
  // 正式恢复可复用这次读取。仅凭链接中的其他 id 不能触发后台预热。
  if (payload.warmCurrent && selectedSession(getKey) === sessionId) {
    void Promise.resolve()
      .then(() => invoke('chat:restore', { sessionId, preview: true }))
      .catch(() => {})
  }
  if (!preview?.length) return null
  if (!linked && selectedSession(getKey) !== sessionId) return null
  return { sessionId, preview }
}
