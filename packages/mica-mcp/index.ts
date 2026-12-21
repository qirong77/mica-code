import { buildMcpCatalog } from './catalog.js';
import { mcpServersAtom } from './client.js';
import { expandMcpEnv, loadMcpConfig, normalizeMcpServers, readSessionMcpConfig } from './config.js';
import { initMcp, reconnectMcpServer, shutdownMcp } from './service.js';

export const micaMcp = {
  /** 初始化 MCP 服务连接，并把可用远端工具注册到工具系统。 */
  init: initMcp,
  /** 重新连接指定 MCP 服务，常用于配置变更或连接异常后的恢复。 */
  reconnectServer: reconnectMcpServer,
  /** 关闭所有 MCP 连接并清理已注册的远端工具。 */
  shutdown: shutdownMcp,
  /** 从已装载的设置文档读取 MCP server 定义。 */
  loadConfig: loadMcpConfig,
  /** 读取会话级 `--mcp-config` 临时文件（宿主生成的端点，不属于用户配置）。 */
  readSessionConfig: readSessionMcpConfig,
  /** 展开 MCP 配置里的 `${VAR}` / `${VAR:-默认值}`。 */
  expandEnv: expandMcpEnv,
  servers: mcpServersAtom,
  /** 会话能力目录里的 MCP 一栏（配置 + 会话级 `--mcp-config` + 连接状态）。 */
  catalog: buildMcpCatalog,
};

export type { McpServerStatus } from './client.js';
export { buildMcpCatalog } from './catalog.js';
export type { McpCatalogEntry, McpCatalogInput } from './catalog.js';
export type { InitMcpOptions } from './service.js';
export { normalizeMcpServers };
export type { McpServerConfig, McpHttpServerConfig, McpHttpTransport, McpOAuthServerConfig, McpStdioServerConfig } from './config.js';
