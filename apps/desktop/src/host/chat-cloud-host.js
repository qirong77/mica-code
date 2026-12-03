/** Positive capability negotiation: a local-only CLI must never receive a cloud write. */
export async function verifyCloudChatHost(request, notify) {
  const response = await request('initialize', {})
  if (response?.ok !== true) {
    throw new Error(`app-server 初始化失败：${response?.error || '没有收到有效响应'}`)
  }
  const { result } = response
  const protocolVersion = result?.capabilities?.protocolVersion
  if (protocolVersion !== 2) {
    throw new Error(`app-server 初始化失败：协议版本不匹配（${String(protocolVersion)}）`)
  }
  if (result.capabilities.sessionStorage !== 'cloud-sql-v1') throw new Error('未确认云会话存储，请检查 MICA_CLI_PATH')
  notify({ method: 'initialized' })
}
