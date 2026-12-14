import { expect, it, mock } from 'bun:test'
import { resolveWorkspaceSnapshot, restoreSessionIndex } from './workspace-cache.js'
import { createSessionListVersions } from '../../host/session-list-versions.js'

it('只复用经过当前运行时确认的页签，草稿取最新值，密文损坏时重新完整读取', async () => {
  const storage = new Map()
  const written = Promise.withResolvers()
  const win = {
    crypto: globalThis.crypto,
    sessionStorage: {
      setItem(k, v) {
        storage.set(k, v)
        if (k === 'mica.workspace.id') written.resolve()
      },
      getItem: (k) => storage.get(k),
      removeItem: (k) => storage.delete(k)
    }
  }
  const workspace = { nodes: [{ id: 'one', text: '测试工作区', cwd: '/workspace' }] }
  const first = { version: 'v1', keys: { workspace, drafts: { one: '未发草稿' } } }
  const info = { id: crypto.randomUUID(), key: btoa('x'.repeat(32)) }
  const reload = mock(async () => first)
  expect(await resolveWorkspaceSnapshot(win, { ...first, workspaceCache: info }, reload)).toEqual(
    first
  )
  await written.promise
  expect(storage.size).toBe(2)
  for (const value of storage.values()) {
    expect(value).not.toContain('测试工作区')
    expect(value).not.toContain('未发草稿')
    expect(value).not.toContain(info.key)
  }
  const keys = { drafts: { one: '最新草稿' } }
  const hit = { version: 'v2', keys, workspaceCache: { ...info, reused: true } }
  expect(await resolveWorkspaceSnapshot(win, hit, reload)).toEqual({
    version: 'v2',
    keys: { ...keys, workspace }
  })
  expect(reload).not.toHaveBeenCalled()
  storage.set('mica.workspace.data', 'broken')
  expect(await resolveWorkspaceSnapshot(win, hit, reload)).toEqual(first)
  expect(storage.size).toBe(0)
  expect(reload).toHaveBeenCalledTimes(1)
})

it('恢复已确认的目录、合并移位和删除，损坏或宿主重启后只接受完整列表', async () => {
  const storage = new Map()
  let written = Promise.withResolvers()
  const win = {
    crypto: globalThis.crypto,
    setTimeout,
    sessionStorage: {
      setItem(k, v) {
        storage.set(k, v)
        if (k === 'mica.sessionIndex.id') written.resolve()
      },
      getItem: (k) => storage.get(k),
      removeItem: (k) => storage.delete(k)
    }
  }
  let list = createSessionListVersions()
  const options = { delta: true, compactOrder: true }
  let rows = Array.from({ length: 1000 }, (_, i) => ({ id: String(i), title: '对话标题' + i }))
  const wire = []
  const read = (request) => {
    const result = list(rows, request)
    wire.push(result.sessions.length)
    return result
  }
  const load = () => restoreSessionIndex(win, options, read)
  expect((await load()).sessions).toEqual(rows)
  await written.promise
  expect((await load()).sessions).toEqual(rows)
  written = Promise.withResolvers()
  rows = [{ id: '2', title: '位置改变' }, rows[1], ...rows.slice(3)]
  expect((await load()).sessions).toEqual(rows)
  await written.promise
  written = Promise.withResolvers()
  storage.set('mica.sessionIndex.data', 'corrupt')
  expect((await load()).sessions).toEqual(rows)
  await written.promise
  list = createSessionListVersions()
  expect((await load()).sessions).toEqual(rows)
  expect(wire).toEqual([1000, 0, 1, 0, 999, 999])
  const offline = mock(async () => {
    throw new Error('未授权')
  })
  await expect(restoreSessionIndex(win, options, offline)).rejects.toThrow('未授权')
  expect(offline).toHaveBeenCalledTimes(1)
})
