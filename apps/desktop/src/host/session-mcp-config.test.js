import { describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  cleanupGeneratedMcpConfigs,
  sessionMcpConfigPath,
  writeSessionMcpConfig
} from './session-mcp-config.js'

describe('writeSessionMcpConfig', () => {
  it('writes the extra plugin servers and returns the per-owner path', () => {
    const home = mkdtempSync(join(tmpdir(), 'mica-home-'))
    const path = writeSessionMcpConfig({
      homeDir: home,
      owner: 'sess-1',
      extraServers: {
        'mica-plugin-demo': { type: 'http', url: 'http://127.0.0.1:8787/plugin/demo/mcp' }
      }
    })
    expect(path).toBe(sessionMcpConfigPath(home, 'sess-1'))
    expect(path.startsWith(home)).toBe(true)
    const written = JSON.parse(readFileSync(path, 'utf8'))
    expect(written.mcpServers['mica-plugin-demo'].url).toBe('http://127.0.0.1:8787/plugin/demo/mcp')
  })

  // owner 里可能带 `/`（页签 id）：文件名必须安全
  it('hashes unsafe owner ids', () => {
    const home = mkdtempSync(join(tmpdir(), 'mica-home-'))
    const path = writeSessionMcpConfig({
      homeDir: home,
      owner: 'draft/1 2',
      extraServers: { demo: { type: 'http', url: 'http://127.0.0.1:8787/plugin/demo/mcp' } }
    })
    expect(path.includes('draft')).toBe(false)
  })

  it('writes nothing without an owner or any plugin server', () => {
    const home = mkdtempSync(join(tmpdir(), 'mica-home-'))
    expect(
      writeSessionMcpConfig({
        homeDir: home,
        owner: '',
        extraServers: { demo: { type: 'http', url: 'http://127.0.0.1:8787/plugin/demo/mcp' } }
      })
    ).toBe(null)
    expect(writeSessionMcpConfig({ homeDir: home, owner: 'sess-1', extraServers: {} })).toBe(null)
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
