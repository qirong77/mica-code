import { readWorkspaces, saveWorkspace } from '@packages/mica-config/workspaces.js'

/**
 * 工作区（多目录 + 默认 prompt）的读写动作，不碰 electron。
 *
 * 事实在 `$MICA_HOME/workspaces.json`，CLI 拼提示词时读同一份——所以这里只做校验、落盘
 * 与广播，不在宿主内存里另存一份。列表坏了（手改 JSON、盘上被截断）时如实报错而不是回
 * 空表：界面回空表后用户再点一次保存，就把原来的工作区整份覆盖了。
 *
 * 返回值就是页面拿到的那份载荷：`ok` + 最新清单，失败时带一句人能读懂的原因。
 */
export function createWorkspaceHandlers({ broadcast = () => {} } = {}) {
  return {
    list: () => {
      try {
        return { ok: true, workspaces: readWorkspaces() }
      } catch (error) {
        return { ok: false, workspaces: [], error: messageOf(error) }
      }
    },
    save: (input) => {
      try {
        const { workspace, workspaces } = saveWorkspace(input ?? {})
        broadcast('workspaces:changed', { workspaces })
        return { ok: true, workspace, workspaces }
      } catch (error) {
        return { ok: false, error: messageOf(error) }
      }
    }
  }
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}
