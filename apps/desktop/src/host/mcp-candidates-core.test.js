import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { reloadConfig } from '@packages/mica-config/configStore.js'
import { seedLocalSettings } from '@packages/mica-config/localSettings.js'
import { createControlMcpHandler } from './control-mcp.js'
import { listMcpCandidates } from './mcp-candidates-core.js'
import { clearMcpProbeCache, probeMcpServers } from './mcp-probe.js'

const previousHome = process.env.MICA_HOME
let base
let home

async function writeConfig(mcpServers) {
  // 配置是账号文档（这里落在隔离 home 的 settings.sqlite3），写完让内存快照重新装载。
  seedLocalSettings(home, { config: { providers: [], mcpServers } })
  await reloadConfig()
}

beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), 'mica-mcp-candidates-'))
  home = join(base, 'home')
  mkdirSync(home, { recursive: true })
  process.env.MICA_HOME = home
  // 每个测试从"没有任何用户 MCP server"开始：默认模板里那条 sequential-thinking 不该漏进来。
  seedLocalSettings(home, { config: { providers: [], mcpServers: {} } })
  await reloadConfig()
})

afterEach(() => {
  clearMcpProbeCache()
  if (previousHome === undefined) delete process.env.MICA_HOME
  else process.env.MICA_HOME = previousHome
  if (base && existsSync(base)) rmSync(base, { recursive: true, force: true })
})

describe('composer MCP candidates', () => {
  it('lists every configured server by name without connecting', async () => {
    await writeConfig({
      'mica-terminal': { type: 'http', url: 'http://127.0.0.1:1/mcp/terminal' },
      'sequential-thinking': { command: 'npx', args: ['-y', 'server'] }
    })

    // 纯 Web 宿主没有浏览器 / 终端 socket，所以这里只有配置里那两个
    expect(listMcpCandidates()).toEqual([
      {
        name: 'mica-terminal',
        type: 'http',
        url: 'http://127.0.0.1:1/mcp/terminal',
        tools: [],
        source: {
          kind: 'config',
          label: 'settings://config',
          detail: 'settings://config#mcpServers'
        }
      },
      {
        name: 'sequential-thinking',
        type: 'stdio',
        tools: [],
        source: {
          kind: 'config',
          label: 'settings://config',
          detail: 'settings://config#mcpServers'
        }
      }
    ])
  })

  it('lists the built-in control servers without any user config', async () => {
    const previous = {
      browser: process.env.MICA_BROWSER_SOCKET,
      terminal: process.env.MICA_TERMINAL_SOCKET,
      origin: process.env.MICA_DESKTOP_ORIGIN
    }
    process.env.MICA_BROWSER_SOCKET = '/tmp/mica-browser.sock'
    process.env.MICA_TERMINAL_SOCKET = '/tmp/mica-terminal.sock'
    process.env.MICA_DESKTOP_ORIGIN = 'http://127.0.0.1:8787'
    try {
      // 配置里没有 mcpServers 也要列出来：内置能力不该要求用户抄一份配置
      expect(listMcpCandidates()).toEqual([
        {
          name: 'mica-browser',
          type: 'http',
          tools: ['control'],
          source: { kind: 'builtin', label: 'browser' },
          url: 'http://127.0.0.1:8787/mcp/browser'
        },
        {
          name: 'mica-terminal',
          type: 'http',
          tools: ['control'],
          source: { kind: 'builtin', label: 'terminal' },
          url: 'http://127.0.0.1:8787/mcp/terminal'
        }
      ])

      // 用户自己抄一份同名的：内置的那份带 owner 头，仍然以它为准
      await writeConfig({ 'mica-browser': { type: 'http', url: 'http://127.0.0.1:1/mcp/x' } })
      expect(listMcpCandidates().filter((server) => server.name === 'mica-browser')).toHaveLength(1)
      expect(listMcpCandidates()[0].url).toBe('http://127.0.0.1:8787/mcp/browser')
    } finally {
      for (const [key, value] of [
        ['MICA_BROWSER_SOCKET', previous.browser],
        ['MICA_TERMINAL_SOCKET', previous.terminal],
        ['MICA_DESKTOP_ORIGIN', previous.origin]
      ]) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })

  it('returns nothing when the config document has no mcpServers', async () => {
    expect(listMcpCandidates()).toEqual([])

    seedLocalSettings(home, { config: { providers: [], mcpServers: [] } })
    await reloadConfig()
    expect(listMcpCandidates()).toEqual([])
  })

  it('carries the cached tool names once the same config has been probed', async () => {
    const handler = createControlMcpHandler({
      kind: 'mica-browser',
      title: '受控浏览器',
      usage: '驱动浏览器',
      socketPath: '/nonexistent.sock',
      label: '受控浏览器服务',
      loadCatalog: async () => ({
        endpoints: [
          {
            id: 'health',
            method: 'GET',
            path: '/browser/health',
            summary: '探活',
            params: [],
            returns: '{}'
          }
        ],
        guide: ''
      })
    })
    const server = createServer((req, res) => {
      if (req.url === '/mcp/browser') return void handler(req, res)
      res.writeHead(404).end()
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()
    const config = { type: 'http', url: `http://127.0.0.1:${port}/mcp/browser` }
    await writeConfig({ 'mica-browser': config })

    try {
      // 未探过：只有名字
      expect(listMcpCandidates()[0].tools).toEqual([])

      await probeMcpServers({ 'mica-browser': config })

      // 探过之后候选里带上真实工具名（输入框插入文本会用到）
      expect(listMcpCandidates()[0].tools).toEqual(['control'])
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })
})
