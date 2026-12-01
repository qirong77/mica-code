/** Turn the device registry response into stable rows for the composer picker. */
export function deviceRows(payload) {
  const rows = new Map()
  for (const device of Array.isArray(payload?.devices) ? payload.devices : []) {
    const deviceId = typeof device?.deviceId === 'string' ? device.deviceId.trim() : ''
    if (!deviceId || rows.has(deviceId)) continue
    rows.set(deviceId, {
      deviceId,
      name: typeof device.name === 'string' && device.name.trim() ? device.name.trim() : deviceId.slice(0, 8),
      online: device.online === true,
      platform: typeof device.platform === 'string' ? device.platform : ''
    })
  }
  return [...rows.values()].sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name))
}

export function deviceCatalogError(payload) {
  const error = payload?.error
  if (!error) return ''
  if (typeof error === 'string') return error
  return String(error.message ?? error)
}
