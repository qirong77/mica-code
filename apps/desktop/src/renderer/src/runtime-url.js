export const REMOTE_MACHINE_PARAM = 'remoteMachine'

export function remoteMachineId(search = globalThis.location?.search || '') {
  return new URLSearchParams(search).get(REMOTE_MACHINE_PARAM)?.trim() || ''
}

export function runtimeUrl(path, search = globalThis.location?.search || '') {
  const machineId = remoteMachineId(search)
  if (!machineId) return path
  return `/remote-runtime/${encodeURIComponent(machineId)}${path.startsWith('/') ? path : `/${path}`}`
}
