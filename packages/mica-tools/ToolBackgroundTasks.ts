import { spawn } from 'child_process';
import { appendFileSync, closeSync, openSync, writeFileSync } from 'fs';
import { MicaTool } from './MicaTool.js';
import type { ToolExecuteCallbacks } from './MicaTool.js';
import {
  MAX_BACKGROUND_OUTPUT_BYTES,
  backgroundHeader,
  cleanBackgroundTaskOutput,
  createBackgroundTaskMeta,
  ensureBackgroundTaskMonitor,
  getBackgroundTaskOutputSize,
  getTaskOutputPath,
  killBackgroundTask,
  listBackgroundTasks,
  loadBackgroundTask,
  markBackgroundTaskRunning,
  markBackgroundTaskSpawnFailed,
  readBackgroundTaskOutput,
  taskId,
  waitForBackgroundSpawn,
  type BackgroundTaskStatus,
} from './ToolRunShellBackground.js';
import { truncateDisplayText } from './utils/display.js';
import { clampNumber, formatSize } from './utils/outputLimits.js';
import { assertShellPathAccess } from './utils/pathOwnership.js';
import { defaultShell, readAgentTaskOwnerId, resolveCwd } from './utils/shell.js';

/**
 * `background_tasks`：后台任务的全部四个动作（启动 / 列表 / 读输出 / 终止）。
 *
 * 以前是四个工具（`background_tasks_start` / `_list` / `_read` / `_kill`），它们共享同一族
 * 数据、同一份 id、同一套状态——拆成四条只会让「这一件事」在工具列表里占四行、让模型每次
 * 猜该用哪一条。动作分成 `action` 之后，能力面没变，工具表少三行。
 */

const ACTIONS = ['start', 'list', 'read', 'kill'] as const;
type Action = (typeof ACTIONS)[number];

const DEFAULT_LIST_LIMIT = 50;
const HARD_LIST_LIMIT = 200;
const DEFAULT_MAX_BYTES = 20_000;
const HARD_MAX_BYTES = 200_000;
const DEFAULT_FORCE_AFTER_MS = 5_000;
const HARD_FORCE_AFTER_MS = 30_000;
const ALLOWED_SIGNALS = new Set<NodeJS.Signals>(['SIGTERM', 'SIGKILL', 'SIGINT']);

const DESCRIPTION = [
  '后台任务：启动一条 shell 命令、列任务、读输出、终止，四个动作合成一个工具。',
  '',
  '- `action: "start"`（`command`，可选 `cwd`）：在后台跑一条命令，立刻返回 task_id，不等待它结束。用于 dev server、watch 模式、几分钟以上的构建/测试这类不该占住当前回合的命令；几秒就结束的命令直接用 `run_shell` 更省事。',
  '- `action: "list"`（可选 `status` / `limit`）：id / 状态 / pid / 已运行时长 / 输出大小 / 命令。不知道 task_id 时先列一遍。',
  '- `action: "read"`（`task_id`，可选 `offset` / `max_bytes` / `tail_bytes`）：读输出与状态，默认取最新输出。默认取尾部；需要从中间续读时传 `offset`（配合上次返回的 `next_offset`），或直接给 `tail_bytes`。',
  `- \`action: "kill"\`（\`task_id\`，可选 \`signal\` / \`force_after_ms\`）：先发 SIGTERM，\`force_after_ms\`（默认 ${DEFAULT_FORCE_AFTER_MS}，最大 ${HARD_FORCE_AFTER_MS}）后仍不退出则升级为 SIGKILL；调用会阻塞到进程真正退出。`,
  '',
  '启动之后可以继续做别的事：`wait_for(kind="task", task_id)` 等它结束（可与同一条消息里的其他调用并发执行），`action: "read"` 看当前输出。',
].join('\n');

const INPUT_SCHEMA = {
  type: 'object' as const,
  properties: {
    action: {
      type: 'string',
      enum: [...ACTIONS],
      description: 'start = 后台启动 / list = 列任务 / read = 读输出 / kill = 终止。',
    },
    // start
    command: { type: 'string', description: 'action=start：要执行的命令。' },
    cwd: {
      type: 'string',
      description: 'action=start：命令工作目录。默认当前进程目录；相对路径会基于当前进程目录解析。',
    },
    // list
    status: {
      type: 'string',
      description: `action=list：过滤任务状态：starting、running、finished、killed、failed、unknown_exited 或 all。默认 all。`,
    },
    limit: {
      type: 'number',
      description: `action=list：最多返回任务数，默认 ${DEFAULT_LIST_LIMIT}，最大 ${HARD_LIST_LIMIT}。`,
    },
    // read / kill
    task_id: { type: 'string', description: 'action=read / kill：后台任务 ID。' },
    offset: { type: 'number', description: 'action=read：从输出文件的字节偏移开始读取。' },
    max_bytes: {
      type: 'number',
      description: `action=read：最多读取字节数，默认 ${DEFAULT_MAX_BYTES}，最大 ${HARD_MAX_BYTES}。`,
    },
    tail_bytes: {
      type: 'number',
      description: 'action=read：从输出末尾读取的字节数；传入后优先于 offset。',
    },
    // kill
    signal: { type: 'string', description: 'action=kill：终止信号：SIGTERM、SIGKILL 或 SIGINT。默认 SIGTERM。' },
    force_after_ms: {
      type: 'number',
      description: `action=kill：发送非 SIGKILL 信号后等待多久再强制 SIGKILL，默认 ${DEFAULT_FORCE_AFTER_MS}，最大 ${HARD_FORCE_AFTER_MS}。传 0 表示不自动强杀。`,
    },
  },
  required: ['action'],
};

export type BackgroundTasksInput = {
  action?: unknown;
  command?: unknown;
  cwd?: unknown;
  status?: unknown;
  limit?: unknown;
  task_id?: unknown;
  offset?: unknown;
  max_bytes?: unknown;
  tail_bytes?: unknown;
  signal?: unknown;
  force_after_ms?: unknown;
};

// The detached shell writes its own completion marker so the parent can drop ChildProcess listeners after spawn.
function backgroundCommand(command: string, id: string): string {
  if (process.platform === 'win32') return command;
  return [
    `__mica_task_id=${id}`,
    '__mica_status=0',
    '__mica_signal=null',
    '__mica_finish() {',
    '  __mica_status=$?',
    '  trap - EXIT INT TERM HUP',
    '  printf "\\n[mica background task exited]\\nid: %s\\nfinished_at: %s\\nexit_code: %s\\nsignal: %s\\n\\n" "$__mica_task_id" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$__mica_status" "$__mica_signal"',
    '  exit "$__mica_status"',
    '}',
    'trap __mica_finish EXIT',
    'trap "__mica_signal=SIGINT; exit 130" INT',
    'trap "__mica_signal=SIGTERM; exit 143" TERM',
    'trap "__mica_signal=SIGHUP; exit 129" HUP',
    command,
  ].join('\n');
}

export class ToolBackgroundTasks extends MicaTool {
  icon = '📋';

  constructor() {
    super('background_tasks', DESCRIPTION, INPUT_SCHEMA, {
      // 启动与终止都改运行时状态；`list` / `read` 只是读。工具层面的保守声明按「会改」算。
      readOnly: false,
    });
  }

  async execute(input: BackgroundTasksInput, callbacks?: ToolExecuteCallbacks): Promise<string> {
    const action = normalizeAction(input.action);
    switch (action) {
      case 'start':
        return startBackgroundTask(input, callbacks);
      case 'list':
        return listTaskRows(input);
      case 'read':
        return readTaskOutput(input);
      case 'kill':
        return killTask(input);
      default:
        return `action 只能是 ${ACTIONS.join(' / ')}`;
    }
  }

  onToolUseDisplayText(input: Record<string, unknown>): string {
    switch (normalizeAction(input.action)) {
      case 'start': {
        const cmd = typeof input.command === 'string' ? input.command : '';
        // "$ " 前缀 + " [后台]" 后缀 大约占 10 个额外字符
        return `$ ${truncateDisplayText(cmd.trim(), 10)} [后台]`;
      }
      case 'list': {
        const status = typeof input.status === 'string' ? input.status : 'all';
        return `background tasks (${status})`;
      }
      case 'read':
        return `read task ${truncateDisplayText(String(input.task_id ?? ''), 10)}`;
      case 'kill':
        return `kill task ${truncateDisplayText(String(input.task_id ?? ''), 10)}`;
      default:
        return 'background tasks';
    }
  }
}

function normalizeAction(value: unknown): Action | undefined {
  if (typeof value === 'string' && (ACTIONS as readonly string[]).includes(value)) return value as Action;
  return undefined;
}

async function startBackgroundTask(
  input: BackgroundTasksInput,
  callbacks?: ToolExecuteCallbacks,
): Promise<string> {
  const command = typeof input.command === 'string' ? input.command : '';
  if (!command.trim()) return '工具 background_tasks 输入校验失败：action=start 需要 command';
  const cwdResult = resolveCwd(typeof input.cwd === 'string' ? input.cwd : undefined);
  if (!cwdResult.ok) return `工具 background_tasks 输入校验失败：${cwdResult.message}`;
  try {
    assertShellPathAccess(cwdResult.cwd, callbacks?.context);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return `工具 background_tasks 输入校验失败：${message}`;
  }
  const id = taskId();
  const outputPath = getTaskOutputPath(id);
  const shell = defaultShell();

  createBackgroundTaskMeta({
    id,
    command,
    cwd: cwdResult.cwd,
    shell,
    outputPath,
    outputLimit: MAX_BACKGROUND_OUTPUT_BYTES,
    agentOwnerId: readAgentTaskOwnerId(callbacks?.context),
  });

  writeFileSync(
    outputPath,
    backgroundHeader({
      id,
      command,
      cwd: cwdResult.cwd,
      shell,
      pid: undefined,
      outputLimit: MAX_BACKGROUND_OUTPUT_BYTES,
    }),
    'utf-8',
  );
  const fd = openSync(outputPath, 'a');
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(backgroundCommand(command, id), {
      cwd: cwdResult.cwd,
      shell,
      detached: true,
      stdio: ['ignore', fd, fd],
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    markBackgroundTaskSpawnFailed(id, message);
    appendFileSync(outputPath, `\n[mica background task error]\nmessage: ${message}\n`, 'utf-8');
    return [`命令后台启动失败 (id: ${id})`, `cwd: ${cwdResult.cwd}`, `错误: ${message}`].join('\n');
  } finally {
    closeSync(fd);
  }

  const spawnResult = await waitForBackgroundSpawn(child);
  if (!spawnResult.ok) {
    markBackgroundTaskSpawnFailed(id, spawnResult.message);
    appendFileSync(outputPath, `\n[mica background task error]\nmessage: ${spawnResult.message}\n`, 'utf-8');
    return [`命令后台启动失败 (id: ${id})`, `cwd: ${cwdResult.cwd}`, `错误: ${spawnResult.message}`].join('\n');
  }

  markBackgroundTaskRunning(id, child.pid);
  appendFileSync(outputPath, `[mica background task spawned]\npid: ${child.pid ?? 'unknown'}\n\n`, 'utf-8');

  child.unref();
  ensureBackgroundTaskMonitor();

  return [
    `命令已在后台启动 (id: ${id})`,
    `pid: ${child.pid ?? 'unknown'}`,
    `cwd: ${cwdResult.cwd}`,
    `输出文件: ${outputPath}`,
    `输出上限: ${formatSize(MAX_BACKGROUND_OUTPUT_BYTES)}，超过后会自动终止进程。`,
    `查看输出: background_tasks(action: "read", task_id: "${id}")`,
    `等它结束: wait_for(kind="task", task_id: "${id}")`,
    `终止任务: background_tasks(action: "kill", task_id: "${id}")`,
  ].join('\n');
}

function listTaskRows(input: BackgroundTasksInput): string {
  const status = normalizeStatus(typeof input.status === 'string' ? input.status : undefined);
  if (!status) return `无效 status: ${String(input.status)}`;

  const limit = clampNumber(input.limit, DEFAULT_LIST_LIMIT, 1, HARD_LIST_LIMIT);
  const tasks = listBackgroundTasks({ status, limit });
  if (tasks.length === 0) return '没有后台任务。';

  const header = `${pad('id', 12)}  ${pad('status', 14)}  ${pad('pid', 7)}  ${pad('age', 8)}  ${pad('output', 9)}  command`;
  const rows = tasks.map((task) => {
    const outputSize = formatSize(getBackgroundTaskOutputSize(task));
    const pid = task.pid ? String(task.pid) : '-';
    return `${pad(task.id, 12)}  ${pad(task.status, 14)}  ${pad(pid, 7)}  ${pad(formatAge(task.started_at, task.finished_at), 8)}  ${pad(outputSize, 9)}  ${truncateDisplayText(task.command, 72)}`;
  });

  return [
    header,
    ...rows,
    '',
    '使用 background_tasks(action: "read", task_id: "...") 查看输出；使用 background_tasks(action: "kill", task_id: "...") 终止运行中的任务。',
  ].join('\n');
}

function readTaskOutput(input: BackgroundTasksInput): string {
  const taskIdValue = typeof input.task_id === 'string' ? input.task_id.trim() : '';
  if (!taskIdValue) return '工具 background_tasks 输入校验失败：action=read 需要 task_id';
  const meta = loadBackgroundTask(taskIdValue);
  if (!meta) return `未知后台任务: ${taskIdValue}`;

  const maxBytes = clampNumber(input.max_bytes, DEFAULT_MAX_BYTES, 1, HARD_MAX_BYTES);
  const tailBytes =
    input.tail_bytes === undefined ? maxBytes : clampNumber(input.tail_bytes, maxBytes, 1, HARD_MAX_BYTES);
  const offset = clampNumber(input.offset, 0, 0, Number.MAX_SAFE_INTEGER);
  const range = readBackgroundTaskOutput(meta, {
    offset,
    maxBytes,
    tailBytes: input.tail_bytes === undefined && input.offset !== undefined ? undefined : tailBytes,
  });

  const finished = meta.status !== 'starting' && meta.status !== 'running';
  const header = [
    `Task ${meta.id}`,
    `status: ${meta.status}`,
    `pid: ${meta.pid ?? 'unknown'}`,
    `command: ${meta.command}`,
    `output: ${meta.output_path}`,
    `bytes: ${range.start}-${range.end} of ${range.size}`,
    finished ? `exit_code: ${meta.exit_code ?? 'null'}` : undefined,
    finished ? `signal: ${meta.signal ?? 'null'}` : undefined,
    range.end < range.size ? `next_offset: ${range.end}` : undefined,
  ]
    .filter(Boolean)
    .join('\n');

  // 与 TUI / 桌面 / `wait_for(kind=task)` 保持同一份投影：任务簿记行
  // （spawned / kill requested / exited）不属于命令输出，不该喂给模型。
  const output = cleanBackgroundTaskOutput(range.content);
  return `${header}\n\n--- output ---\n${output || '(no output)'}`;
}

async function killTask(input: BackgroundTasksInput): Promise<string> {
  const taskIdValue = typeof input.task_id === 'string' ? input.task_id.trim() : '';
  if (!taskIdValue) return '工具 background_tasks 输入校验失败：action=kill 需要 task_id';
  const signal = normalizeSignal(typeof input.signal === 'string' ? input.signal : undefined);
  if (!signal) return `无效 signal: ${String(input.signal)}`;

  const forceAfterMs = clampNumber(input.force_after_ms, DEFAULT_FORCE_AFTER_MS, 0, HARD_FORCE_AFTER_MS);
  const result = await killBackgroundTask(taskIdValue, signal, forceAfterMs);
  const meta = result.meta;
  const details = meta
    ? [`id: ${meta.id}`, `status: ${meta.status}`, `pid: ${meta.pid ?? 'unknown'}`, `output: ${meta.output_path}`].join('\n')
    : '';
  return details ? `${result.message}\n${details}` : result.message;
}

function normalizeStatus(value: string | undefined): BackgroundTaskStatus | 'all' | undefined {
  if (value === undefined || value === '' || value === 'all') return 'all';
  if (
    value === 'starting' ||
    value === 'running' ||
    value === 'finished' ||
    value === 'killed' ||
    value === 'failed' ||
    value === 'unknown_exited'
  ) {
    return value;
  }
  return undefined;
}

function normalizeSignal(value: string | undefined): NodeJS.Signals | undefined {
  const signal = (value || 'SIGTERM') as NodeJS.Signals;
  return ALLOWED_SIGNALS.has(signal) ? signal : undefined;
}

/** started_at 到 finished_at（或现在）的耗时，`1m05s` / `3h12m` 这种读法。 */
function formatAge(startedAt: string, finishedAt?: string): string {
  const start = Date.parse(startedAt);
  if (Number.isNaN(start)) return 'unknown';
  const end = finishedAt ? Date.parse(finishedAt) : Date.now();
  const seconds = Math.max(0, Math.floor((end - start) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, '0')}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h${String(minutes % 60).padStart(2, '0')}m`;
}

function pad(text: string, width: number): string {
  return text.length >= width ? text : text + ' '.repeat(width - text.length);
}
