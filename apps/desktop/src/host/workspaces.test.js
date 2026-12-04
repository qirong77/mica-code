import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWorkspaceHandlers } from './workspace-actions.js'

// 不 mock electron：handler 工厂不碰 ipcMain，页面拿到的载荷就是这里的返回值。
let home = ''
let broadcasts = []
let handlers = null
const originalHome = process.env.MICA_HOME

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mica-host-workspaces-'))
  process.env.MICA_HOME = home
  broadcasts = []
  handlers = createWorkspaceHandlers({
    broadcast: (channel, payload) => broadcasts.push({ channel, payload })
  })
})

afterEach(() => {
  if (originalHome === undefined) delete process.env.MICA_HOME
  else process.env.MICA_HOME = originalHome
  rmSync(home, { recursive: true, force: true })
})

describe('workspace ipc handlers', () => {
  test('lists an empty store', () => {
    expect(handlers.list()).toEqual({ ok: true, workspaces: [] })
  })

  test('saves, lists and broadcasts', () => {
    const saved = handlers.save({ name: '两个仓库', paths: ['/a', '/b'] })
    expect(saved.ok).toBe(true)
    expect(saved.workspace.name).toBe('两个仓库')
    // 默认不读 AGENT.md
    expect(saved.workspace.readProjectInstructions).toBe(false)
    expect(broadcasts.map((item) => item.channel)).toEqual(['workspaces:changed'])
    expect(handlers.list().workspaces).toHaveLength(1)
  })

  test('reports validation errors without writing', () => {
    const result = handlers.save({ name: 'x', paths: [] })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('至少需要一个目录')
    expect(handlers.list().workspaces).toEqual([])
    expect(broadcasts).toEqual([])
  })

  test('reports a broken file instead of pretending it is empty', () => {
    const brokenHome = mkdtempSync(join(tmpdir(), 'mica-host-workspaces-broken-'))
    try {
      process.env.MICA_HOME = brokenHome
      writeFileSync(join(brokenHome, 'workspaces.json'), '{ nope')
      const result = handlers.list()
      expect(result.ok).toBe(false)
      expect(result.workspaces).toEqual([])
      expect(result.error).toContain('无法解析')
      expect(handlers.save({ name: 'x', paths: ['/a'] }).ok).toBe(false)
    } finally {
      rmSync(brokenHome, { recursive: true, force: true })
    }
  })
})
