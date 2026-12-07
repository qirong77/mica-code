import { describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  availableControlKinds,
  buildControlMcpServers,
  cleanupGeneratedMcpConfigs,
  controlMcpConfigPath,
  controlMcpUrl,
  writeControlMcpConfig
} from './control-mcp-config.js'

describe('controlMcpUrl', () => {
  it('hangs the mcp endpoint off the runtime origin', () => {
    expect(controlMcpUrl('http://127.0.0.1:8787', 'browser')).toBe(
      'http://127.0.0.1:8787/mcp/browser'
    )
    expect(controlMcpUrl('http://127.0.0.1:8787///', 'terminal')).toBe(
      'http://127.0.0.1:8787/mcp/terminal'
    )
    expect(controlMcpUrl('', 'browser')).toBe('')
  })
})

describe('buildControlMcpServers', () => {
  it('registers one http server per available capability with the owner header', () => {
    const servers = buildControlMcpServers({
      origin: 'http://127.0.0.1:8787',
      owner: 'sess-1',
      kinds: ['browser', 'terminal']
    })
    expect(Object.keys(servers)).toEqual(['mica-browser', 'mica-terminal'])
    expect(servers['mica-browser']).toEqual({
      type: 'http',
      url: 'http://127.0.0.1:8787/mcp/browser',
      headers: { 'x-mica-owner': 'sess-1' }
    })
  })

  it('omits the header when there is no owner and skips unknown kinds', () => {
    const servers = buildControlMcpServers({
      origin: 'http://127.0.0.1:8787',
      owner: '',
      kinds: ['browser', 'nope']
    })
    expect(servers['mica-browser'].headers).toBeUndefined()
    expect(servers.nope).toBeUndefined()
  })
})

describe('availableControlKinds', () => {
  it('follows the sockets the Electron main process handed to the runtime', () => {
    expect(availableControlKinds({ MICA_BROWSER_SOCKET: '/tmp/a.sock' })).toEqual(['browser'])
    expect(
      availableControlKinds({
        MICA_BROWSER_SOCKET: '/tmp/a.sock',
        MICA_TERMINAL_SOCKET: '/tmp/b.sock'
      })
    ).toEqual(['browser', 'terminal'])
    // 纯 Web 宿主两个都没有：调用方因此不会传 --mcp-config
    expect(availableControlKinds({})).toEqual([])
  })
})

describe('writeControlMcpConfig', () => {
  it('writes one file per owner and returns its path', () => {
    const home = mkdtempSync(join(tmpdir(), 'mica-home-'))
    const path = writeControlMcpConfig({
      homeDir: home,
      origin: 'http://127.0.0.1:8787',
      owner: 'sess-1',
      kinds: ['browser']
    })
    expect(path).toBe(controlMcpConfigPath(home, 'sess-1'))
    expect(path.startsWith(home)).toBe(true)
    const written = JSON.parse(readFileSync(path, 'utf8'))
    expect(written.mcpServers['mica-browser'].headers).toEqual({ 'x-mica-owner': 'sess-1' })
  })

  // owner 里可能带 `/`（页签 id）：文件名必须安全，内容里仍是原值
  it('hashes unsafe owner ids but keeps the raw value in the header', () => {
    const home = mkdtempSync(join(tmpdir(), 'mica-home-'))
    const path = writeControlMcpConfig({
      homeDir: home,
      origin: 'http://127.0.0.1:8787',
      owner: 'draft/1 2',
      kinds: ['terminal']
    })
    expect(path.includes('draft')).toBe(false)
    const written = JSON.parse(readFileSync(path, 'utf8'))
    expect(written.mcpServers['mica-terminal'].headers['x-mica-owner']).toBe('draft/1 2')
  })

  it('writes nothing without an owner, an origin or any capability', () => {
    const home = mkdtempSync(join(tmpdir(), 'mica-home-'))
    expect(
      writeControlMcpConfig({
        homeDir: home,
        origin: 'http://127.0.0.1:8787',
        owner: '',
        kinds: ['browser']
      })
    ).toBe(null)
    expect(
      writeControlMcpConfig({ homeDir: home, origin: '', owner: 'sess-1', kinds: ['browser'] })
    ).toBe(null)
    expect(
      writeControlMcpConfig({
        homeDir: home,
        origin: 'http://127.0.0.1:8787',
        owner: 'sess-1',
        kinds: []
      })
    ).toBe(null)
  })

  it('keeps only recent generated configs and never touches unrelated files', () => {
    const home = mkdtempSync(join(tmpdir(), 'mica-home-'))
    const dir = join(home, 'desktop', 'mcp')
    mkdirSync(dir, { recursive: true })
    const old = new Date('2026-01-01T00:00:00Z')
    for (let index = 0; index < 80; index += 1) {
      const path = join(dir, `${index.toString(16).padStart(16, '0')}.json`)
      writeFileSync(path, '{}')
      utimesSync(path, old, old)
    }
    for (let index = 80; index < 90; index += 1) {
      writeFileSync(join(dir, `${index.toString(16).padStart(16, '0')}.json`), '{}')
    }
    writeFileSync(join(dir, 'keep-me.json'), '{}')
    const preserve = join(dir, '0000000000000000.json')

    expect(cleanupGeneratedMcpConfigs(dir, { preserve, now: Date.now(), keep: 8 })).toBe(81)
    expect(readdirSync(dir).filter((name) => /^[0-9a-f]{16}\.json$/.test(name))).toHaveLength(9)
    expect(readdirSync(dir)).toContain('keep-me.json')
    expect(readdirSync(dir)).toContain('0000000000000000.json')
  })
})
