import { formatError } from './utils/formatError.js';
import type { ToolResult } from './types.js';

export interface ToolExecuteCallbacks {
  onChunk?: (chunk: string) => void;
  signal?: AbortSignal;
  context?: unknown;
  /**
   * Register a notification for an accepted after-iteration input.
   * 纯等待工具（`wait_for`、`subagent_wait`）订阅它：用户排队输入时提前返回占位结果，
   * 把当前迭代交出去；被等的任务不受影响。
   */
  onAfterIterationInputQueued?: (handler: () => void) => () => void;
}

export interface ValidationResult {
  valid: boolean;
  message?: string;
}

export type ToolInputSchema = {
  type?: string;
  properties?: Record<string, { type?: string | string[]; [key: string]: unknown }>;
  required?: string[];
  [key: string]: unknown;
};

export type ToolInput = Record<string, unknown>;
export type ToolSafetyOptions = {
  readOnly?: boolean;
  /** `mcp` 标出由 MCP server 提供的工具；其余一律按内置工具处理。 */
  source?: ToolSource;
  /** Original MCP server name when `source` is `mcp`. */
  mcpServer?: string;
};

/** 目录里只有「内置」与「MCP」两类：插件在会话期注册的工具同样是产品内置能力。 */
export type ToolSource = 'builtin' | 'mcp';

export type ToolScheduleOptions = {
  /**
   * 有副作用、但彼此独立，可以与同批里的相邻调用并行执行。典型例子是驱动不同的子会话：
   * 它们会改变任务状态，却不共享同一次文件写入。
   */
  parallelSafe?: boolean;
  /**
   * 执行期只是等待外部条件（后台任务、进程、端口、终端输出…）的工具。调度器会立刻
   * 启动它，让它与同一条消息里其余工具调用重叠，等其余调用全部完成后再回收结果——
   * 否则模型「一边等测试、一边改文档」会被整条消息的串行语义挡住。只给 `wait_for`
   * 这类纯等待工具声明。混合操作工具可重写 `canOverlap`，按输入判断。
   */
  overlappable?: boolean;
};

export type ToolDisplayOptions = {
  /**
   * 工具行左侧的 emoji，终端与桌面共用同一个（`toolIcon()` 只查这个声明）。
   *
   * 内置工具在自己的类里直接写 `icon = '📖'`；插件在 `ctx.tools.register(tool, { icon })`
   * 里给。不声明时界面会按工具名的词根推断一个（`list*` → 📂、`read*` → 📖），但那只
   * 是兜底；新增工具时仍然要一起加上真正能说明它做什么的那一个。
   */
  icon?: string;
};

export type ToolOptions = ToolSafetyOptions & ToolScheduleOptions & ToolDisplayOptions;

export abstract class MicaTool {
  name: string;
  description: string;
  input_schema: ToolInputSchema;
  readOnly: boolean;
  source: ToolSource;
  mcpServer?: string;
  overlappable: boolean;
  parallelSafe: boolean;
  /** 工具行左侧的 emoji：只有一处声明（工具自己或注册选项），界面不再另存一张表。 */
  icon?: string;

  constructor(
    name: string,
    description: string,
    input_schema: ToolInputSchema,
    options: ToolOptions = {},
  ) {
    this.name = name;
    this.description = description;
    this.input_schema = input_schema;
    this.readOnly = options.readOnly ?? false;
    this.source = options.source ?? 'builtin';
    this.mcpServer = options.mcpServer;
    this.overlappable = options.overlappable ?? false;
    this.parallelSafe = options.parallelSafe ?? false;
    this.icon = options.icon;
  }

  validateInput(input: unknown): ValidationResult {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return {
        valid: false,
        message: `工具输入应为 object 类型，实际为 ${Array.isArray(input) ? 'array' : typeof input}`,
      };
    }
    const record = input as Record<string, unknown>;
    const required = this.input_schema.required || [];
    for (const key of required) {
      if (!(key in record) || record[key] === undefined || record[key] === null) {
        return { valid: false, message: `缺少必需参数 ${key}` };
      }
    }
    const properties = this.input_schema.properties ?? {};
    for (const [key, value] of Object.entries(record)) {
      if (value === undefined || value === null) continue;
      const prop = properties[key];
      const expected = prop?.type;
      if (!expected) continue;
      if (!matchesJsonSchemaType(value, expected)) {
        return {
          valid: false,
          message: `参数 ${key} 应为 ${expected} 类型，实际为 ${Array.isArray(value) ? 'array' : typeof value}`,
        };
      }
    }
    return { valid: true };
  }

  abstract execute(input: ToolInput, callbacks?: ToolExecuteCallbacks): Promise<ToolResult>;
  abstract onToolUseDisplayText(input: ToolInput): string;

  /** 仅按输入判断调度方式；重写时保持同步、无副作用。 */
  canOverlap(_input: ToolInput): boolean {
    return this.overlappable;
  }

  async executeTimed(input: ToolInput, callbacks?: ToolExecuteCallbacks): Promise<ToolResult> {
    try {
      return await this.execute(input, callbacks);
    } catch (error) {
      return `工具 ${this.name} 执行失败：\n${formatError(error)}`;
    }
  }
}

function matchesJsonSchemaType(value: unknown, expected: string | string[]): boolean {
  const expectedTypes = Array.isArray(expected) ? expected : [expected];
  return expectedTypes.some((type) => {
    if (type === 'array') return Array.isArray(value);
    if (type === 'integer') return typeof value === 'number' && Number.isInteger(value);
    if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
    if (type === 'object') return Boolean(value && typeof value === 'object' && !Array.isArray(value));
    return typeof value === type;
  });
}
