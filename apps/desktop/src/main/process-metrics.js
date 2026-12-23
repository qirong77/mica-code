// 进程和窗口不是一对一：共享 renderer 只算一次工作集，子视图也不一定是某个
// BrowserWindow 的主页面。仅记录数字身份和可见性，不读取标题、URL 或会话内容。
export function describeDesktopProcesses(metrics, windows) {
  const byType = {}
  const tabs = []
  for (const metric of metrics) {
    const mb = Math.round((metric.memory?.workingSetSize || 0) / 1024)
    byType[metric.type] = (byType[metric.type] || 0) + mb
    if (metric.type !== 'Tab') continue
    const cpu = metric.cpu?.percentCPUUsage
    tabs.push({
      pid: metric.pid,
      workingSetMB: mb,
      ...(Number.isFinite(cpu) ? { electronCpuPct: Math.round(cpu * 10) / 10 } : {})
    })
  }
  const top = tabs.sort((a, b) => b.workingSetMB - a.workingSetMB).slice(0, 3)
  const busiest = tabs.reduce(
    (best, tab) => (tab.electronCpuPct > (best?.electronCpuPct ?? 0) ? tab : best),
    null
  )
  if (busiest && !top.includes(busiest)) top.push(busiest)
  let visibleWindows = 0
  for (const win of windows) {
    try {
      const visible = win.isVisible()
      if (visible) visibleWindows++
      const pid = win.webContents.getOSProcessId()
      const tab = top.find((item) => item.pid === pid)
      if (!tab) continue
      tab.windows ??= []
      if (tab.windows.length < 4) tab.windows.push({ id: win.id, visible })
    } catch {
      // 取样时窗口可能正在销毁。
    }
  }
  return { windows: windows.length, visibleWindows, byType, tabCount: tabs.length, topTabs: top }
}
