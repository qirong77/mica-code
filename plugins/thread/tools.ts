import { MicaTool, type ToolExecuteCallbacks, type ToolInput } from '@packages/mica-tools/index.js';
import { searchRecords } from './handoff.js';
import type { ThreadRepository } from './repository.js';
import { clip, threadMdFromFields, type Thread, type ThreadRecordInput } from './store.js';
import type { ThreadBinding } from './state.js';

export type ThreadToolDeps = {
  repo: ThreadRepository;
  /** 当前会话（或这次工具调用所属会话）绑定的 Thread。 */
  currentBinding(owner: unknown): ThreadBinding | undefined;
  /** 从工具回调上下文解析 owner（与 turn:after 的 owner 是同一个身份）。 */
  captureOwner(context: unknown): unknown;
  /** 标记本轮已经写过记录，`turn:after` 的自动补记据此跳过。 */
  markRecorded(owner: unknown): void;
  sessionIdOf(owner: unknown): string | undefined;
};

const UNBOUND = '当前会话未绑定 Thread。使用 /thread <名称>，或在输入框「+」菜单的 Thread 列表中选择。';

function text(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map((item) => (typeof item === 'string' ? item : '')).join('\n');
  return '';
}

export class ThreadCreateTool extends MicaTool {
  constructor(
    private readonly deps: ThreadToolDeps,
    private readonly bind: (id: string, owner: object) => Promise<{ ok: true } | { ok: false; message: string }>,
  ) {
    super(
      'thread_create',
      '创建可跨会话复用的 Thread。默认只创建。用户明确要求进入时才传 bind=true，本会话绑定后无法更换。',
      {
        type: 'object',
        properties: {
          name: { type: 'string', description: '单行名称，最多 60 个字符。' },
          goal: { type: 'string', description: '目标与完成标准。' },
          paths: { type: 'array', items: { type: 'string' }, description: '相关的项目或目录路径。' },
          constraints: { type: 'string', description: '约束、注意事项和验证方式。' },
          bind: { type: 'boolean', description: '创建后立即绑定当前会话，默认 false。' },
        },
        required: ['name'],
      },
      { readOnly: false },
    );
  }

  async execute(input: ToolInput, callbacks?: ToolExecuteCallbacks): Promise<string> {
    const owner = this.deps.captureOwner(callbacks?.context);
    if (!owner || typeof owner !== 'object') return '无法确认当前会话，未创建 Thread。';
    if (this.deps.currentBinding(owner)) return '当前会话的 Thread 已固定，请在新会话里创建。';
    let thread: Thread;
    try {
      const md = threadMdFromFields({
        name: text(input.name),
        goal: text(input.goal),
        paths: text(input.paths),
        constraints: text(input.constraints),
      });
      thread = await this.deps.repo.create(md);
    } catch (error) {
      return `新建 Thread 失败。${error instanceof Error ? error.message : String(error)}`;
    }
    const created = `已创建 Thread「${thread.name}」(${thread.id})`;
    if (input.bind !== true) return `${created}，未绑定当前会话。`;
    try {
      const bound = await this.bind(thread.id, owner);
      return bound.ok ? `${created}，已绑定当前会话。` : `${created}，未绑定。${bound.message}`;
    } catch (error) {
      return `${created}，绑定失败。${error instanceof Error ? error.message : String(error)}`;
    }
  }

  onToolUseDisplayText(input: ToolInput): string {
    return `创建 Thread ${clip(text(input.name), 60)}`;
  }
}

/** `thread_read`：按需读当前 Thread 里的文件（thread.md 默认、records/、docs/ 等），只读。 */
export class ThreadReadTool extends MicaTool {
  constructor(private readonly deps: ThreadToolDeps) {
    super(
      'thread_read',
      [
        '读取当前会话绑定的 Thread 里的一份文本文件（只读）。',
        '不传 path 读 thread.md；传 `records` / `records/` 列记录，传 `records/<文件名>.md` 读某条记录全文；子文档同理。',
        '接续任务可用 query 从最近 100 条记录中查关键词，按返回的路径读取相关证据和遗留。',
      ].join(''),
      {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Thread 目录内的相对路径；省略即 thread.md。目录会列出条目。' },
          query: { type: 'string', description: '按关键词检索历史正文，最多返回 5 条摘要和路径。与 path 二选一。' },
        },
        required: [],
      },
      { readOnly: true },
    );
  }

  async execute(input: ToolInput, callbacks?: ToolExecuteCallbacks): Promise<string> {
    const owner = this.deps.captureOwner(callbacks?.context);
    const binding = this.deps.currentBinding(owner);
    if (!binding) return UNBOUND;
    const path = typeof input.path === 'string' ? input.path.trim() : '';
    const query = typeof input.query === 'string' ? input.query.trim() : '';
    if (query && path) return '请单独提供 query 或 path。';
    if (query) {
      const thread = await this.deps.repo.load(binding.threadId);
      return thread ? searchRecords(thread, query) : '当前 Thread 不存在或已损坏。';
    }
    return await this.deps.repo.readPath(binding.threadId, path || 'thread.md');
  }

  onToolUseDisplayText(input: ToolInput): string {
    if (typeof input.query === 'string' && input.query.trim()) return `thread search ${clip(input.query.trim(), 32)}`;
    const path = typeof input.path === 'string' && input.path.trim() ? input.path.trim() : 'thread.md';
    return `thread read ${clip(path, 32)}`;
  }
}

/** `thread_record_write`：收尾时把本轮运行写成一条 record（写文件 + 更新 thread.md 索引 + meta）。 */
export class ThreadRecordWriteTool extends MicaTool {
  constructor(private readonly deps: ThreadToolDeps) {
    super(
      'thread_record_write',
      [
        '给当前会话绑定的 Thread 写一条运行记录。每轮结束前调用一次，把这次运行写下来供下一次运行接上。',
        '宿主会生成 `records/<时间>-<会话>.md`，并在 thread.md 的「最近记录」顶部插一行索引（只保留最近 5 条）。',
        '`summary` 是索引里的一句话概括；`done` 写做了什么；`evidence` 写结果与依据（能列数字就列数字）；`leftovers` 写遗留与没确认的部分；`artifacts` 可选，列产物路径。只写有证据的结论。',
      ].join(''),
      {
        type: 'object',
        properties: {
          summary: { type: 'string', description: '一句话概括本次运行（≤200 字），进 thread.md 索引。' },
          done: { type: 'string', description: '这次运行具体做了什么（改了什么、结论）。' },
          evidence: { type: 'string', description: '结果与依据：测量数字、测试结果、验证方式。' },
          leftovers: { type: 'string', description: '遗留与没确认的部分，下一次运行的起点。' },
          artifacts: {
            type: 'array',
            description: '可选：本轮产物路径或资源引用。',
            items: { type: 'string' },
          },
        },
        required: ['summary', 'done'],
      },
      { readOnly: false },
    );
  }

  async execute(input: ToolInput, callbacks?: ToolExecuteCallbacks): Promise<string> {
    const owner = this.deps.captureOwner(callbacks?.context);
    const binding = this.deps.currentBinding(owner);
    if (!binding) return UNBOUND;
    const record: ThreadRecordInput = {
      summary: text(input.summary),
      done: text(input.done),
      ...(typeof input.evidence === 'string' ? { evidence: input.evidence } : {}),
      ...(typeof input.leftovers === 'string' ? { leftovers: input.leftovers } : {}),
      ...(Array.isArray(input.artifacts) ? { artifacts: input.artifacts.map((item) => String(item)) } : {}),
    };
    try {
      const result = await this.deps.repo.appendRecord(binding.threadId, record, {
        sessionId: this.deps.sessionIdOf(owner),
      });
      this.deps.markRecorded(owner);
      return `已写入 ${result.file}，并更新 thread.md 的「最近记录」。\n摘要：${result.summary}`;
    } catch (error) {
      return `写入记录失败：${error instanceof Error ? error.message : String(error)}`;
    }
  }

  onToolUseDisplayText(input: ToolInput): string {
    const summary = typeof input.summary === 'string' && input.summary.trim() ? input.summary.trim() : '写记录';
    return `thread record ${clip(summary, 32)}`;
  }
}
