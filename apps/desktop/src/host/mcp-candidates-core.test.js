import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { reloadConfig } from '@packages/mica-config/configStore.js'
import { seedLocalSettings } from '@packages/mica-config/localSettings.js'
import { listMcpCandidates } from './mcp-candidates-core.js'
import { clearMcpProbeCache } from './mcp-probe.js'
import { setPluginMcpCatalog } from './plugin-mcp-config.js'

const previousHome = process.env.MICA_HOME
const previousOrigin = process.env.MICA_DESKTOP_ORIGIN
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
  setPluginMcpCatalog(() => [])
})

afterEach(() => {
  clearMcpProbeCache()
  setPluginMcpCatalog(() => [])
  if (previousHome === undefined) delete process.env.MICA_HOME
  else process.env.MICA_HOME = previousHome
  if (previousOrigin === undefined) delete process.env.MICA_DESKTOP_ORIGIN
  else process.env.MICA_DESKTOP_ORIGIN = previousOrigin
  if (base && existsSync(base)) rmSync(base, { recursive: true, force: true })
})

describe('composer MCP candidates', () => {
  it('lists every configured server by name without connecting', async () => {
    await writeConfig({
      'demo-server': { type: 'http', url: 'http://127.0.0.1:1/mcp/demo' },
      'sequential-thinking': { command: 'npx', args: ['-y', 'server'] }
    })

    expect(listMcpCandidates()).toEqual([
      {
        name: 'demo-server',
        type: 'http',
        url: 'http://127.0.0.1:1/mcp/demo',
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

  it('lists plugin MCP servers from the runtime catalog without any user config', async () => {
    process.env.MICA_DESKTOP_ORIGIN = 'http://127.0.0.1:8787'
    setPluginMcpCatalog(() => [
      {
        id: 'demo',
        name: 'Demo',
        description: '示例插件',
        mcp: true
      }
    ])

    expect(listMcpCandidates()).toEqual([
      {
        name: 'mica-plugin-demo',
        type: 'http',
        url: 'http://127.0.0.1:8787/plugin/demo/mcp',
        description: '示例插件',
        tools: [],
        source: { kind: 'plugin', label: 'demo', detail: 'demo' }
      }
    ])
  })

  it('returns nothing when the config document has no mcpServers and no plugin MCP is available', async () => {
    expect(listMcpCandidates()).toEqual([])

    seedLocalSettings(home, { config: { providers: [], mcpServers: [] } })
    await reloadConfig()
    expect(listMcpCandidates()).toEqual([])
  })
})
