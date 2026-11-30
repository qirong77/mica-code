/**
 * 输入框上方「设备」弹层要用的纯函数：把 `remoteDevices` 的载荷整理成可点的行。
 *
 * 设备选择器只服务尚未绑定 session 的草稿。真实 session 一旦开始执行，外层会把它
 * 固定到创建机器，不能在另一台电脑之间改写归属。
 */

export function remoteDeviceRows(payload) {
  const rows = new Map()
  for (const device of Array.isArray(payload?.devices) ? payload.devices : []) {
    const id = device?.deviceId
    if (typeof id !== 'string' || !id || rows.has(id)) continue
    rows.set(id, {
      deviceId: id,
      name: device.name || id.slice(0, 8),
      online: device.online === true,
      workspaces: Array.isArray(device.workspaces)
        ? device.workspaces
            .filter((cwd) => typeof cwd === 'string' && cwd.trim())
            .map((cwd) => cwd.trim())
        : [],
    })
  }
  return [...rows.values()].sort((a, b) => Number(b.online) - Number(a.online))
}

/** `remoteDevices` 上带着的错误（多半是同步服务连不上）。 */
export function remoteCatalogError(payload) {
  const error = payload?.error
  if (!error) return ''
  return typeof error === 'string' ? error : String(error?.message ?? error)
}
