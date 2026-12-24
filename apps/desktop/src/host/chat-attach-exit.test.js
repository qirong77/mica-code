import { afterAll, afterEach, beforeEach, expect, it, mock } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serveLocalHostControl } from '../../../../packages/mica-session/localHostControl.ts'
import { reloadConfig } from '../../../../packages/mica-config/configStore.ts'
import { seedLocalSettings } from '../../../../packages/mica-config/localSettings.ts'
import * as electron from '../server/electron-shim.js'

/**
 * 附着的控制通道收起时，桌面怎么判这一轮跑完了没有。
 *
 * 通道只在一轮进行中存在（宿主 `onIdle` 收起 socket、指针文件随之删除），所以「连接关了」
 * 不能当成中断的证据。这里用真的 `serveLocalHostControl` 当对面那个宿主，覆盖三种收尾：
 * - 握手期间先到 `turn/completed`：快照与重放都不能把这一轮标回运行中；
 * - 通道先收起、最后一帧没赶上：按正常收尾，不报「连接中断」；
 * - 只有观察连接断了、通道还发布着：这一轮确实还在跑，照常报中断。
 */

mock.module('electron', () => electron)
// 带查询串拿一份自己的 chat.js 实例：共用的那份可能已经被别的测试文件（带着它们自己的
// mock）先导入过了，`mock.module` 只影响之后导入的模块。
const { registerChatIpc, disposeAllChatRuns } = await import('./chat.js?attach-exit')
registerChatIpc()

const invoke = electron.invokeChannel
const provider = { id: 'provider', protocol: 'openai_responses', api_base: 'https://example.test/v1' }

let home
let servers
const previousHome = process.env.MICA_HOME
const previousServiceUrl = process.env.MICA_SESSION_SERVICE_URL

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'mica-chat-attach-exit-'))
  process.env.MICA_HOME = home
  process.env.MICA_SESSION_SERVICE_URL = ''
  // 宿主读 provider 走已装载的账号文档：给隔离 home 一份本机配置。
  seedLocalSettings(home, { config: { providers: [provider], mcpServers: {} } })
  await reloadConfig()
  servers = []
})

afterEach(() => {
  for (const server of servers) server.close()
  servers = []
  if (previousHome === undefined) delete process.env.MICA_HOME
  else process.env.MICA_HOME = previousHome
  if (previousServiceUrl === undefined) delete process.env.MICA_SESSION_SERVICE_URL
  else process.env.MICA_SESSION_SERVICE_URL = previousServiceUrl
  rmSync(home, { recursive: true, force: true })
})

afterAll(() => {
  disposeAllChatRuns()
  for (const name of ['restore', 'is-running']) electron.ipcMain.removeHandler(`chat:${name}`)
})

/** 起一个只会应答 `mica/host/attach` 的「宿主」，返回它和最近一条观察连接。 */
function startHost(sessionId, onAttach) {
  let peer = null
  const server = serveLocalHostControl(sessionId, {
    onPeer: (next) => {
      peer = next
    },
    onLine: (next, line) => {
      let message
      try {
        message = JSON.parse(line)
      } catch {
        return
      }
      if (message.method !== 'mica/host/attach') return
      onAttach(next, message)
    }
  })
  servers.push(server)
  return { server, peer: () => peer }
}

const notify = (peer, method, params) => {
  const emittedAtMs = Date.now()
  peer.send(JSON.stringify({ method, params, emittedAtMs }))
}

const reply = (peer, id, result) => peer.send(JSON.stringify({ id, result }))

/** 等到桌面把这条 run 收完（`chat:is-running` 从 `completedRuns` 里答出来）。 */
async function waitForExit(id, sessionId) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const state = await invoke('chat:is-running', { id, sessionId })
    if (!state.running && state.exit) return state
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('run 没有收尾')
}

it('握手期间先到的 turn/completed 不会被快照盖回运行中', async () => {
  const sessionId = 'attach-handshake-settled'
  const id = 'node-handshake-settled'
  const host = startHost(sessionId, (peer, request) => {
    // 宿主正处在收尾：这一轮的 turn/completed 先写出去，attach 的应答排在后面（应答要
    // 等轮次收尾的写者让路）。桌面这时先拿到的就是「这一轮已经结束」。
    notify(peer, 'turn/completed', {
      threadId: sessionId,
      turn: { id: 'turn-1', status: 'completed', items: [] }
    })
    reply(peer, request.id, {
      sessionId,
      running: true,
      turnId: 'turn-1',
      prompt: '审一下',
      replay: [
        {
          method: 'turn/started',
          params: { threadId: sessionId, turn: { id: 'turn-1' } },
          emittedAtMs: Date.now() - 10
        }
      ]
    })
  })
  await host.server.ready

  const restored = await invoke('chat:restore', { id, sessionId })
  expect(restored.state.running).toBe(false)

  host.server.close()
  const finished = await waitForExit(id, sessionId)
  expect(finished.exit.error).toBeUndefined()
  expect(finished.exit.exitCode).toBe(0)
})

it('通道先收起、最后一帧没赶上时按正常收尾，不报连接中断', async () => {
  const sessionId = 'attach-quiet-close'
  const id = 'node-quiet-close'
  const host = startHost(sessionId, (peer, request) => {
    reply(peer, request.id, { sessionId, running: true, turnId: 'turn-2', prompt: '跑一下', replay: [] })
  })
  await host.server.ready

  const restored = await invoke('chat:restore', { id, sessionId })
  expect(restored.state.running).toBe(true)

  // 轮次收尾：宿主收起控制通道（先断连接，再删指针文件），这一帧 turn/completed 没赶上。
  host.server.close()
  const finished = await waitForExit(id, sessionId)
  expect(finished.exit.error).toBeUndefined()
})

it('通道还发布着、只有观察连接断了才报连接中断', async () => {
  const sessionId = 'attach-still-running'
  const id = 'node-still-running'
  const host = startHost(sessionId, (peer, request) => {
    reply(peer, request.id, { sessionId, running: true, turnId: 'turn-3', prompt: '跑一下', replay: [] })
  })
  await host.server.ready

  const restored = await invoke('chat:restore', { id, sessionId })
  expect(restored.state.running).toBe(true)

  // 只断这一条观察连接：宿主还在跑这一轮（控制通道仍然发布着）。
  host.peer().close()
  const finished = await waitForExit(id, sessionId)
  expect(finished.exit.error).toContain('本机会话宿主的连接中断了')
})
