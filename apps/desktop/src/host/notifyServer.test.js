import { afterEach, describe, expect, it } from 'bun:test'
import { createNotifyServer } from './notifyServer'

const servers = []

async function postEvent(server, terminalId, type, extra = {}) {
  const response = await fetch(`${server.baseUrl}/v1/terminals/${terminalId}/events`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${server.token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ type, ...extra })
  })
  expect(response.ok).toBe(true)
  return response.json()
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
})

describe('terminal process activity notifications', () => {
  it('uses running while terminal work is active without creating an unread reminder on completion', async () => {
    const server = await createNotifyServer()
    servers.push(server)

    const running = server.setProcessRunning('node:terminal', true)
    expect(running).toMatchObject({
      running: true,
      unread: false,
      processRunning: true,
      lastType: 'terminal.started'
    })

    const completed = server.setProcessRunning('node:terminal', false)
    expect(completed).toMatchObject({
      running: false,
      unread: false,
      processRunning: false,
      lastType: 'terminal.completed'
    })

    expect(server.markRead('node:terminal')).toMatchObject({ running: false, unread: false })
  })

  it('keeps the green running state when a Mica turn outlives the terminal process', async () => {
    const server = await createNotifyServer()
    servers.push(server)
    const terminalId = 'node:terminal'

    server.setProcessRunning(terminalId, true)
    await postEvent(server, terminalId, 'turn.started')

    const state = server.setProcessRunning(terminalId, false)
    expect(state).toMatchObject({ running: true, unread: false, agentRunning: true })
  })

  it('moves a Mica turn from green running to blue unread semantics', async () => {
    const server = await createNotifyServer()
    servers.push(server)
    const terminalId = 'node:mica'

    await postEvent(server, terminalId, 'turn.started')
    expect(server.get(terminalId)).toMatchObject({ running: true, unread: false })

    await postEvent(server, terminalId, 'turn.completed')
    expect(server.get(terminalId)).toMatchObject({ running: false, unread: true })
  })

  it('clears the unread of the exact PTY that produced it', async () => {
    const server = await createNotifyServer()
    servers.push(server)
    // 终端面板里的终端：mica 跑在 `<条目 id>:terminal` 这条 PTY 上
    const terminalId = 'rt-1:terminal'

    await postEvent(server, terminalId, 'turn.completed')
    expect(server.list()).toMatchObject([{ terminalId, unread: true }])

    // 打到条目名下另一条不存在的 PTY 上（按条目拼 `<条目 id>:mica`）什么都清不掉，
    // 未读会一直挂着——dock 徽标点不掉就是这么来的
    expect(server.markRead('rt-1:mica')).toMatchObject({ unread: false, lastType: null })
    expect(server.list()).toMatchObject([{ terminalId, unread: true }])

    expect(server.markRead(terminalId)).toMatchObject({ terminalId, unread: false })
    expect(server.list()).toMatchObject([{ terminalId, unread: false }])
  })

  it('ignores a stale completion that arrives after the next turn started', async () => {
    const server = await createNotifyServer()
    servers.push(server)
    const terminalId = 'node:mica'

    await postEvent(server, terminalId, 'turn.started', { ts: 2000 })
    // 迟到的旧 completed（排队连发时两条请求在路上换序）：不能把运行中的这轮压成未读
    const stale = await postEvent(server, terminalId, 'turn.completed', { ts: 1000 })
    expect(stale.stale).toBe(true)
    expect(server.get(terminalId)).toMatchObject({ running: true, unread: false, lastType: 'turn.started' })

    // 真正的完成 ts 在后，照常生效
    await postEvent(server, terminalId, 'turn.completed', { ts: 3000 })
    expect(server.get(terminalId)).toMatchObject({ running: false, unread: true })
  })

  it('completes silently when the event asks for no unread reminder', async () => {
    const server = await createNotifyServer()
    servers.push(server)
    const terminalId = 'node:mica'

    await postEvent(server, terminalId, 'turn.started')
    await postEvent(server, terminalId, 'turn.completed', { silent: true })
    expect(server.get(terminalId)).toMatchObject({ running: false, unread: false })
  })

  it('drops the whole state when the owner goes away (tab closed)', async () => {
    const server = await createNotifyServer()
    servers.push(server)
    const terminalId = 'node:mica'

    await postEvent(server, terminalId, 'turn.completed')
    expect(server.list()).toMatchObject([{ terminalId, unread: true }])

    expect(server.clear(terminalId)).toBe(true)
    expect(server.get(terminalId)).toBeNull()
    expect(server.list()).toEqual([])
    expect(server.clear(terminalId)).toBe(false)
  })
})
