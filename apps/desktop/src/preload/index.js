// 沙箱 preload 只依赖 Electron，不导出 ipcRenderer 或任意 channel 调用。
const { contextBridge, ipcRenderer, webUtils } = require('electron')
const invoke = (operation, payload = {}) =>
  ipcRenderer.invoke('mica:client-context', operation, payload)

if (process.isMainFrame) {
  contextBridge.exposeInMainWorld('micaClient', {
    context: () => invoke('context'),
    readData: (pluginId) => invoke('read-data', { pluginId }),
    writeData: (pluginId, value, options) =>
      invoke('write-data', {
        pluginId,
        value,
        ...(options && Object.hasOwn(options, 'expectedVersion')
          ? { expectedVersion: options.expectedVersion }
          : {})
      }),
    probe: (address) => invoke('probe', { address }),
    open: (url) => invoke('open', { url }),
    openWindow: (url) => invoke('open-window', { url }),
    // 在**新窗口**里打开一个文件/文件夹（编辑器窗口）。浏览器宿主没有窗口，页面自己判空。
    openEditorWindow: (path) => ipcRenderer.invoke('mica:editor-window', { path }),
    local: () => invoke('local'),
    // 从访达拖进页面的文件：`File.path` 从 Electron 32 起已删除，只有渲染进程通过
    // `webUtils` 能把「手上这个 File」翻成真实路径。只翻页面已经拿到的那一个文件，
    // 不接受路径字符串，也不读内容；拿不到就回空串。
    filePath: (file) => {
      try {
        return webUtils.getPathForFile(file) || ''
      } catch {
        return ''
      }
    }
  })
}
