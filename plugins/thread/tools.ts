import { MicaTool, type ToolExecuteCallbacks, type ToolInput } from '@packages/mica-tools/index.js';
import type { ThreadRepository } from './repository.js';
import { clip, type ThreadRecordInput } from './store.js';
import type { ThreadBinding } from './state.js';

export type ThreadToolDeps = {
  repo: ThreadRepository;
  /** 当前会话（或这次工具调用所属会话）绑定的 Thread。 */
  currentBinding(owner: unknown): ThreadBinding | undefined;
  /** 从工具回调上下文解析 owner（与 turn:after 的 owner 是同一个身份）。 */
  captureOwner(context: unknown): unknown;
  /** 标记本轮已经写过记录，`turn:after` 的自动兜底据此跳过。 */
  markRecorded(owner: unknown): void;
  sessionIdOf(owner: unknown): string | undefined;
};

const UNBOUND = '当前会话没有绑定 Thread。用 /thread <名字>，或在输入框「+」菜单的 Thread 面板里选择一个。';

function text(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map((item) => (typeof item === 'string' ? item : '')).join('\n');
  return '';
}

/** `thread_read`：按需读当前 Thread 里的文件（thread.md 默认、records/、docs/ 等），只读。 */
export class ThreadReadTool extends MicaTool {
  constructor(private readonly deps: ThreadToolDeps) {
    super(
      'thread_read',
      [
        '读取当前会话绑定的 Thread 里的一份文本文件（只读）。',
        '不传 path 读 thread.md；传 `records` / `records/` 列记录，传 `records/<文件名>.md` 读某条记录全文；子文档同理。',
        'thread.md 的快照已经在本轮提示词里；只有需要更细的子文档或过去的记录时才调用。',
      ].join(''),
      {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Thread 目录内的相对路径；省略即 thread.md。目录会列出条目。' },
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
    return await this.deps.repo.readPath(binding.threadId, path || 'thread.md');
  }

  onToolUseDisplayText(input: ToolInput): string {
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
        '宿主会生成 `records/<时间>-<会话>.md`，并在 thread.md 的「最近做了些什么」顶部插一行索引（只保留最近 5 条）。',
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
      return `已写入 ${result.file}，并更新 thread.md 的「最近做了些什么」。\n摘要：${result.summary}`;
    } catch (error) {
      return `写入记录失败：${error instanceof Error ? error.message : String(error)}`;
    }
  }

  onToolUseDisplayText(input: ToolInput): string {
    const summary = typeof input.summary === 'string' && input.summary.trim() ? input.summary.trim() : '写记录';
    return `thread record ${clip(summary, 32)}`;
  }
}
