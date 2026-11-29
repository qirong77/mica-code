// 沙箱 preload 只依赖 Electron，不导出 ipcRenderer 或任意 channel 调用。
const { contextBridge, ipcRenderer } = require('electron')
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
  })
}
