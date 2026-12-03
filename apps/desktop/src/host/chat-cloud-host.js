/** Positive capability negotiation: a local-only CLI must never receive a cloud write. */
export async function verifyCloudChatHost(request, notify) {
  const { result } = await request('initialize', {})
  if (result?.capabilities?.protocolVersion !== 2) throw new Error('app-server 初始化失败')
  if (result.capabilities.sessionStorage !== 'cloud-sql-v1') throw new Error('未确认云会话存储，请检查 MICA_CLI_PATH')
  notify({ method: 'initialized' })
}
