import { MicaTool } from './MicaTool.js';
import {
  registerMcpTools,
  unregisterMcpTools,
  registerRuntimeTool,
  unregisterRuntimeTool,
  unregisterRuntimeTools,
  setRuntimeToolFallback,
  getToolDefinitions,
  getToolCounts,
  getToolCatalog,
  getRegisteredToolSource,
  getToolIcon,
  getToolIcons,
  publishToolIcons,
  getToolCatalogProjection,
  publishToolCatalog,
  executeTool,
  getToolDisplayText,
  isToolReadOnly,
  isToolParallelSafe,
  isToolOverlappable,
  isToolPrimaryAgentOnly,
  getToolGateSkill,
  getToolAvailability,
  observeToolExecution,
} from './registry.js';
import { mcpToolNamePrefix, sanitizeToolNamePart } from './toolNames.js';

export const micaTools = {
  /** 将 MCP server 暴露的工具注册进统一工具 registry。 */
  registerMcp: registerMcpTools,
  /** 移除指定 MCP server 已注册的工具。 */
  unregisterMcp: unregisterMcpTools,
  /** 注册运行时工具，例如依赖应用上下文的 Agent 工具。 */
  registerRuntime: registerRuntimeTool,
  /** 移除指定运行时工具。 */
  unregisterRuntime: unregisterRuntimeTool,
  /** 移除所有运行时工具。 */
  unregisterAllRuntime: unregisterRuntimeTools,
  /** 装配过插件的宿主关掉静态兜底目录（配置页那套描述）。 */
  setRuntimeToolFallback,
  /** 获取当前可提供给模型的工具定义列表。 */
  getDefinitions: getToolDefinitions,
  /** 获取当前工具数量统计。 */
  getCounts: getToolCounts,
  /** 获取完整工具目录（含来源与所属 MCP server），供能力选择面板使用。 */
  getCatalog: getToolCatalog,
  /** 按名称查询实际注册工具的来源，不包含静态目录兜底。 */
  getRegisteredSource: getRegisteredToolSource,
  /** 工具行左侧的 emoji：工具自己声明的（`MicaTool.icon`），没声明时按名字推断。 */
  getIcon: getToolIcon,
  /** 当前注册表里所有非 MCP 工具的图标：{ 工具名: emoji }（没声明的按名字推断）。 */
  getIcons: getToolIcons,
  /** 把图标写成 `$MICA_HOME/tool-icons.json` 投影（桌面渲染层读它）。 */
  publishIcons: publishToolIcons,
  /** 当前注册表里插件工具的目录投影（只有装配过插件的宿主有内容）。 */
  getCatalogProjection: getToolCatalogProjection,
  /** 把插件工具目录写成 `$MICA_HOME/plugin-tools.json` 投影（配置页 / 设置页读它）。 */
  publishCatalog: publishToolCatalog,
  /** 按工具名执行工具，并返回序列化后的执行结果。 */
  execute: executeTool,
  /** 获取工具调用在 UI 日志中的展示文本。 */
  getDisplayText: getToolDisplayText,
  /** 判断工具是否声明为只读。 */
  isReadOnly: isToolReadOnly,
  /** 判断工具能否与同批里的独立调用并行执行（只读工具天然满足）。 */
  isParallelSafe: isToolParallelSafe,
  /** 按工具及输入判断调用是否可与同一条消息里其余调用重叠执行。 */
  isOverlappable: isToolOverlappable,
  /** 判断工具是否只允许顶层 agent 使用。 */
  isPrimaryAgentOnly: isToolPrimaryAgentOnly,
  /** 这条工具由哪条 skill 打开（`ctx.tools.register(tool, { skill })`）；没门控时为 undefined。 */
  getGateSkill: getToolGateSkill,
  /** 这条工具的会话条件（`ctx.tools.register(tool, { available })`）；没声明时为 undefined。 */
  getAvailability: getToolAvailability,
  /** 观察所有工具执行，用于审计、变更追踪等横切能力。 */
  observeExecution: observeToolExecution,
  sanitizeToolNamePart,
  mcpToolNamePrefix,
  MicaTool,
};

export { MicaTool } from './MicaTool.js';
export { TOOL_ICON_CATALOG_FILE, readToolIconCatalog, toolIconCatalogPath } from './toolIconCatalog.js';
export {
  TOOL_CATALOG_PROJECTION_FILE,
  readToolCatalogProjection,
  writeToolCatalogProjection,
  toolCatalogProjectionPath,
  type ToolCatalogProjection,
  type ToolCatalogProjectionEntry,
} from './toolCatalogProjection.js';
export type { ToolIconCatalog } from './toolIconCatalog.js';
export { createPluginTool } from './PluginTool.js';
export type { PluginToolDescriptor } from './PluginTool.js';
export { ToolRunShell } from './ToolRunShell.js';
export { ToolBackgroundTasks } from './ToolBackgroundTasks.js';
export { ToolWaitFor } from './ToolWaitFor.js';
export type { ToolExecuteCallbacks, ToolInput } from './MicaTool.js';
export type { ToolDisplayOptions, ToolOptions, ToolSafetyOptions, ToolScheduleOptions } from './MicaTool.js';
export type { RuntimeToolRegistrationOptions, ToolFilter } from './registry.js';
export type { ToolCatalogEntry, ToolGroupEntry, ToolParameterEntry } from './registry.js';
export type { ToolExecutionEvent, ToolExecutionObserver } from './registry.js';
export { toolResultToText } from './types.js';
export { mcpToolNamePrefix, sanitizeToolNamePart } from './toolNames.js';
export type {
  Tool,
  ToolImageMediaType,
  ToolResult,
  ToolResultBlock,
  ToolResultImageBlock,
  ToolResultTextBlock,
} from './types.js';
export {
  cleanBackgroundTaskOutput,
  getBackgroundTaskOutputSize,
  listBackgroundTasks,
  loadBackgroundTask,
  readBackgroundTaskOutput,
  killBackgroundTask,
  terminateCurrentBackgroundTasks,
} from './ToolRunShellBackground.js';
export type { BackgroundTaskMeta, BackgroundTaskStatus } from './ToolRunShellBackground.js';
export {
  assertShellPathAccess,
  assertWritablePath,
  findPathConflict,
  getPathOwnershipContext,
  normalizeOwnedPaths,
  parseOwnedPaths,
  pathIsWithin,
} from './utils/pathOwnership.js';
export type { PathOwnershipContext } from './utils/pathOwnership.js';
export { listActiveWaits, listWaitRecords, clearWaitRecords, isActiveWaitStatus } from './waitFor/registry.js';
export type { WaitRecord, WaitTaskStatus } from './waitFor/registry.js';
export type { NormalizedWaitCondition, WaitKind } from './waitFor/types.js';
