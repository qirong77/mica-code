/**
 * 输入框上方「设备」弹层要用的纯函数：把 `remoteDevices` 的载荷整理成可点的行。
 *
 * 页面已经删掉了——选设备不再跳转，只在控制台留下这次选择。真正的「在当前对话里
 * 切到另一台机器执行」还没实现，见 plugins/cloud-sync/README.md。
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
