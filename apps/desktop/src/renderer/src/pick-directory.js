/**
 * 「选一个目录」的唯一入口：桌面端走系统原生面板，浏览器端明确回「这台机器上没有」。
 *
 * 桌面窗口里的页面其实是本地运行时用 HTTP 提供的（`window.mica.isWeb` 也为真），
 * 所以不能拿 `isWeb` 判断有没有原生面板——真正的判据是运行时那条
 * `files:pick-directory` 通道能不能通到 Electron 主进程。三种结果必须分开：
 *
 * - `{ path }`：用户选了目录（可能是深层目录，apply 前仍要自己校验一次）
 * - `{ canceled: true }`：用户点了取消，调用方什么都不该做
 * - `{ canceled: true, error }`：这里根本没有原生面板（纯浏览器 / 远程页面），
 *   由 CwdPicker 在面板里提示不可用，不再退回任何自绘目录选择器
 */
export async function pickDirectory({ title, defaultPath } = {}) {
  const pick = globalThis.window?.mica?.files?.pickDirectory
  if (typeof pick !== 'function') return { canceled: true, error: '需要桌面应用' }
  try {
    const result = await pick({
      ...(typeof title === 'string' && title ? { title } : {}),
      ...(typeof defaultPath === 'string' && defaultPath ? { defaultPath } : {})
    })
    if (typeof result?.path === 'string' && result.path) {
      return result.canceled === true ? { canceled: true } : { path: result.path }
    }
    return { canceled: true, ...(result?.error ? { error: result.error } : {}) }
  } catch (error) {
    return { canceled: true, error: error instanceof Error ? error.message : String(error) }
  }
}
