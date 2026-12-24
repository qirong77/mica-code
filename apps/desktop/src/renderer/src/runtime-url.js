export const REMOTE_MACHINE_PARAM = 'remoteMachine'
export const REMOTE_MACHINE_NAME_PARAM = 'remoteMachineName'

export function remoteMachineId(search = globalThis.location?.search || '') {
  return new URLSearchParams(search).get(REMOTE_MACHINE_PARAM)?.trim() || ''
}

/**
 * 这台窗口连的是哪台电脑。`remoteMachineName` 只是打开窗口时带上的显示名——
 * 它不参与任何权限判定，缺了就用 id 前 8 位，页面随后还会用会话归属里的机器名补。
 */
export function remoteWindowInfo(search = globalThis.location?.search || '') {
  const params = new URLSearchParams(search)
  const id = (params.get(REMOTE_MACHINE_PARAM) || '').trim()
  if (!id) return null
  const name = (params.get(REMOTE_MACHINE_NAME_PARAM) || '').trim()
  return { id, name, hue: remoteMachineHue(id) }
}

/**
 * 同一台电脑永远得到同一个色相，不同电脑尽量分开：稳定哈希铺到 360° 上，
 * 只用于窗口标识，不参与会话归属的那套 hue 分配。
 */
export function remoteMachineHue(id) {
  let hash = 0
  for (const char of String(id || '')) hash = (hash * 31 + char.codePointAt(0)) % 360000
  return (hash * 137.508) % 360
}

export function runtimeUrl(path, search = globalThis.location?.search || '') {
  const machineId = remoteMachineId(search)
  if (!machineId) return path
  return `/remote-runtime/${encodeURIComponent(machineId)}${path.startsWith('/') ? path : `/${path}`}`
}
