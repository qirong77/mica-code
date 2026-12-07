// Both entry points probe from the same side that owns the connection list.
export async function probeConnection(api, address, { allowWeb = false } = {}) {
  const result = await (api.client ?? api).probe(address);
  if (result?.kind === 'web' && result.url && allowWeb) return result;
  if (!result?.ok) throw new Error(result?.error || '连接失败');
  if (result.kind !== 'runtime' || !result.url) throw new Error('目标地址不是 Mica 运行时');
  if (result.access === 'off') {
    throw new Error(`请在 ${result.url} 的 Connections 中开启「局域网/公网可访问」并设置口令，再重试。`);
  }
  return result;
}

export function openConnection(api, url) {
  return api.client ? api.client.openWindow(url) : api.open(url);
}
