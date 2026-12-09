import { configDocument } from '@packages/mica-config/configStore.js'
import { DESKTOP_ORIGIN_ENV } from './session-mcp-config.js'
import { readCachedMcpResult } from './mcp-probe.js'
import { pluginMcpCandidates } from './plugin-mcp-config.js'

/**
 * 输入框 `/` 浮层里的 MCP server 候选（纯扫描，IPC 装配层在 mcp-candidates.js）。
 *
 * 只读已装载的配置文档（`settings://config` 的 `mcpServers`），不发起连接：候选要跟着击键即时出，等一次 MCP 握手
 * （http 3s 超时、stdio 还要起进程）就来不及了。工具名只在「刚刚探测过同一个配置」时
 * 交给 `mcp-probe` 的缓存带出来，没探过就只报名字。
 *
 * 除了用户配置的那些，运行时还会把声明了 `mcp: true` 的随包插件挂成 server；
 * 它们按会话生成 `--mcp-config`，从不写进账号配置，所以这里直接按运行时发布的目录
 * 列出来。受控浏览器与终端是插件工具，不再占 MCP 候选。
 *
 * 与 `skills-core.listSkills` 相对：两者共同组成 `/` 的候选列表，都只负责「列出来」，
 * 选中后插什么文本由渲染层决定（见 chat-completions.js）。
 *
 * 每条候选带 `source`：插件（运行时挂的）与配置里的分开标，用户才知道要改去哪里。
 */

const MAX_TOOLS = 50

/** 按名字排序的候选；配置文档里没有 `mcpServers` 时只有插件那几项。 */
export function listMcpCandidates(document = configDocument()) {
  const pluginCandidates = pluginMcpCandidates(process.env[DESKTOP_ORIGIN_ENV])
  const pluginNames = new Set(pluginCandidates.map((server) => server.name))
  const configured = document.mcpServers ?? {}
  if (!configured || typeof configured !== 'object' || Array.isArray(configured)) return pluginCandidates.sort(byName)

  // 同名时插件提供的赢：运行时挂在会话上的那份和实际启停一致，用户手抄一份也不会更准。
  const configuredCandidates = Object.entries(configured)
    .filter(([name]) => !pluginNames.has(name))
    .map(([name, config]) => {
      const cached = readCachedMcpResult(name, config)
      const tools = (cached?.tools ?? [])
        .slice(0, MAX_TOOLS)
        .map((tool) => String(tool?.name ?? ''))
        .filter(Boolean)
      // http 的 server 有接口地址，输入框插入的链接就指向它；stdio 没有。
      const url = typeof config?.url === 'string' ? config.url : ''
      return {
        name,
        type: url ? 'http' : 'stdio',
        ...(url ? { url } : {}),
        tools,
        // 悬停时告诉用户这条 server 定义在哪：账号配置文档的 mcpServers 段。
        source: { kind: 'config', label: 'settings://config', detail: 'settings://config#mcpServers' }
      }
    })

  return [...pluginCandidates, ...configuredCandidates].sort(byName)
}

function byName(left, right) {
  return left.name.localeCompare(right.name)
}
