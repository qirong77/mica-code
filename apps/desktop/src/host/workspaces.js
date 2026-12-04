import { ipcMain } from 'electron'
import { createWorkspaceHandlers } from './workspace-actions.js'

/**
 * 工作区（多目录 + 默认 prompt）的 IPC 入口。
 *
 * 动作本身在 `workspace-actions.js`（可在普通 Node/Bun 进程里单测），这里只负责把
 * 页面调用接到那张表上，并把「另一个窗口改完了」推给所有页面。
 */

let send = () => {}

/** 由运行时注入广播：另一个窗口改完工作区，这边的选择器立刻跟着变。 */
export function setWorkspaceBroadcaster(fn) {
  send = typeof fn === 'function' ? fn : () => {}
}

export function registerWorkspaceIpc() {
  const handlers = createWorkspaceHandlers({ broadcast: send })
  ipcMain.handle('workspaces:list', () => handlers.list())
  ipcMain.handle('workspaces:save', (_event, input) => handlers.save(input))
}
