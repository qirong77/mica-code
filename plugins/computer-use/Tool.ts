import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { prepareImageForApi } from '@packages/mica-common/index.js';
import type { PluginAskApi, PluginAskQuestion } from '@packages/mica-plugin/index.js';
import type { PluginToolDescriptor } from '@packages/mica-tools/PluginTool.js';
import type { ToolExecuteCallbacks, ToolInput } from '@packages/mica-tools/index.js';
import type { ToolResult, ToolResultBlock } from '@packages/mica-tools/types.js';

/**
 * `computer_use`：模型操作 macOS 桌面的**唯一入口**。
 *
 * 为什么不是「让模型直接 shell 调 desktop.mjs」：那等于模型可以随时接管用户的鼠标和键盘，
 * 而用户看不到、也拦不住。这里把一次调用做成「一批步骤 + 一次确认」：
 *
 * 1. 只读命令（tree / find / text / 截图 / 列屏幕…）直接跑；
 * 2. 只要有一条规定要改屏幕/键盘/界面状态的命令，就先弹确认卡，用户点允许才继续；
 *    如果这批操作只针对同一个非敏感 App，卡上还可以选「本次会话允许」或「始终允许」，
 *    之后同类操作不再反复打断用户（始终允许的名单写在插件设置里，可随时删掉撤销）；
 * 3. 允许之后写一个**一次性许可文件**（内容是这次批准的具体命令，每条只能消费一次），
 *    再带着它去跑常驻的桌面运行时 —— 运行时那边同样会校验，所以绕过工具的 shell 调用会失败。
 *
 * 运行时是常驻进程（`node desktop.mjs serve`）：它内部再常驻一个 helper，元素快照的
 * `@id` 因此跨命令稳定，同批多步也不用每次重新启动 node + helper。截图在工具结果里
 * 直接作为图片块返回（和 read_image 一样），模型不用再多一轮去读文件。
 *
 * 许可文件不是安全边界（模型理论上能自己造一个），它的目标是让「没问过用户就动手」变成
 * 一条立刻失败的路径，而不是悄悄发生。
 */

export const COMPUTER_USE_TOOL_NAME = 'computer_use';

/** 一次调用最多几步：再多就不是「一次操作」，而是应该拆成几轮、每轮重新确认。 */
const MAX_STEPS = 20;
const MAX_OUTPUT = 12_000;
const STEP_TIMEOUT_MS = 120_000;
const KILL_GRACE_MS = 500;
/** 许可只在「刚批准的这一批」内有效，过期就重新问。 */
const PERMIT_TTL_MS = 120_000;
/** 确认卡不等人太久：等不到回答就当作没批准。 */
const ASK_TIMEOUT_MS = 120_000;
/** 一次调用最多附几张图：再多既撑大请求也没人看。 */
const MAX_IMAGES = 4;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

/** 始终允许的 App 名单（由插件设置管理，Tool 只读写文本行）。 */
export type TrustedAppsStore = {
  list(): string[];
  add(app: string): void;
};

type Step = { cmd: string; args: string[] };
type CommandSets = { write: Set<string>; read: Set<string> };

export type ComputerUseToolDeps = {
  /** 运行时目录（`scripts/desktop.mjs` 在里面）。 */
  runtimeDir: string;
  /** 没有它就拿不到用户确认，写操作一律拒绝（只读命令照旧）。 */
  ask?: PluginAskApi;
  /** 测试用：替换 `node` 可执行文件。 */
  nodeBin?: string;
  /** 始终允许的 App 名单；不提供时确认卡不会有「始终允许」选项。 */
  trustedApps?: TrustedAppsStore;
};

function nodeBin(deps: ComputerUseToolDeps): string {
  return deps.nodeBin || process.env.MICA_COMPUTER_USE_NODE || 'node';
}

function scriptPath(deps: ComputerUseToolDeps): string {
  return join(deps.runtimeDir, 'scripts', 'desktop.mjs');
}

/** 只针对这些 App 的写步骤可以记「本次会话 / 始终允许」。 */
const APP_SCOPED_COMMANDS = new Set(['tap', 'act', 'setval', 'focus-el', 'click-el', 'focus', 'launch']);
const APP_FLAG_COMMANDS = new Set(['type', 'paste', 'key', 'press', 'click', 'dclick', 'rclick']);

/** 这些 App 属于敏感应用：每次都要确认，且不提供「记住授权」。 */
const SENSITIVE_APPS = [
  '1password',
  'bitwarden',
  'keepass',
  'lastpass',
  'dashlane',
  'enpass',
  '钥匙串',
  'keychain',
  '密码',
  'passwords',
  '系统设置',
  'system settings',
  'system preferences',
  'authenticator',
  '身份验证器',
];

const normalizeApp = (app: string): string => app.trim().toLowerCase();
const isSensitiveApp = (app: string): boolean => {
  const low = app.toLowerCase();
  return SENSITIVE_APPS.some((name) => low.includes(name));
};

function flagValue(args: string[], flag: string): string | null {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag && args[i + 1] !== undefined) return args[i + 1];
    if (args[i].startsWith(`${flag}=`)) return args[i].slice(flag.length + 1);
  }
  return null;
}

/** 步骤操作的是哪个 App（拿不到就是 null：系统级键鼠、剪贴板等）。 */
export function stepAppTarget(step: Step): string | null {
  if (APP_SCOPED_COMMANDS.has(step.cmd)) {
    if (step.cmd === 'focus-el' || step.cmd === 'click-el' || step.cmd === 'act' || step.cmd === 'tap' || step.cmd === 'setval') {
      return step.args[0]?.trim() || null;
    }
    return step.args[0]?.trim() || null;
  }
  if (step.cmd === 'press') {
    // press 一名两用：1 个参数是组合键（受 --app 控制），2 个及以上是 AXPress <app> <target>
    const app = flagValue(step.args, '--app');
    if (app) return app.trim() || null;
    return step.args.length >= 2 ? step.args[0]?.trim() || null : null;
  }
  if (APP_FLAG_COMMANDS.has(step.cmd)) {
    const app = flagValue(step.args, '--app');
    return app ? app.trim() || null : null;
  }
  return null;
}

/** 这个写步骤会不会占用系统键鼠 / 焦点（否则只是后台 AX 或窗口定向事件）。 */
function usesSystemInput(step: Step): boolean {
  const app = flagValue(step.args, '--app');
  switch (step.cmd) {
    case 'move':
    case 'drag':
    case 'scroll':
    case 'focus':
      return true;
    case 'clip':
      return false;
    case 'click-el':
      return step.args.includes('--foreground');
    case 'tap':
    case 'act':
    case 'setval':
    case 'focus-el':
    case 'launch':
      return false;
    case 'type':
    case 'paste':
    case 'key':
    case 'press':
    case 'click':
    case 'dclick':
    case 'rclick':
      if (step.cmd === 'press' && step.args.length >= 2 && !app) return false; // AXPress
      return !app;
    default:
      return false;
  }
}

function touchesClipboard(step: Step): boolean {
  return step.cmd === 'clip' || step.cmd === 'paste';
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value);
}

function parseSteps(input: ToolInput): { steps: Step[]; error?: string } {
  const raw = input?.commands;
  if (!Array.isArray(raw) || raw.length === 0) {
    return {
      steps: [],
      error: '缺少 commands：给一个步骤数组，例如 [{ "cmd": "tree", "args": ["Calculator"] }]。',
    };
  }
  if (raw.length > MAX_STEPS) {
    return { steps: [], error: `一次最多 ${MAX_STEPS} 步（收到 ${raw.length} 步），拆成几次调用。` };
  }
  const steps: Step[] = [];
  for (const [index, entry] of raw.entries()) {
    if (!entry || typeof entry !== 'object') {
      return { steps: [], error: `第 ${index + 1} 步不是对象。` };
    }
    const cmd = asText((entry as Record<string, unknown>).cmd).trim();
    if (!cmd) return { steps: [], error: `第 ${index + 1} 步缺少 cmd。` };
    const rawArgs = (entry as Record<string, unknown>).args;
    if (rawArgs !== undefined && !Array.isArray(rawArgs)) {
      return { steps: [], error: `第 ${index + 1} 步的 args 必须是字符串数组。` };
    }
    const args = Array.isArray(rawArgs) ? rawArgs.map((value) => asText(value)) : [];
    steps.push({ cmd, args });
  }
  return { steps };
}

const short = (text: string, max = 40): string => (text.length <= max ? text : `${text.slice(0, max)}…`);

/** 确认卡上的那一步人话：用户要能一眼看出「它要在我屏幕上做什么」。 */
export function describeStep(step: Step): string {
  const [a, b, c, d, e] = step.args;
  const appFlag = flagValue(step.args, '--app');
  const target = (value: string | undefined) => (!value ? '?' : value.startsWith('@') ? value : `「${value}」`);
  switch (step.cmd) {
    case 'tree':
    case 'els':
      return `读取「${a ?? '?'}」的界面结构（只读）${step.args.includes('--full') ? '（完整树）' : ''}`;
    case 'tap':
      return `点击「${a ?? '?'}」里的 ${b ? target(b) : '?'}（后台 AXPress，不动鼠标）`;
    case 'act':
      return `对「${a ?? '?'}」里的 ${b ? target(b) : '?'} 执行动作 ${c ?? '?'}`;
    case 'click-el':
      return `点击「${a ?? '?'}」里的 ${b ? target(b) : '?'}${step.args.includes('--foreground') ? '（前台系统点击）' : '（后台窗口定向）'}`;
    case 'focus-el':
      return `把 AX 焦点设到「${a ?? '?'}」里的 ${b ? target(b) : '?'}（不切换前台应用）`;
    case 'setval':
      return `把「${a ?? '?'}」的 ${b ? target(b) : '?'} 写成 "${short(c ?? '')}"`;
    case 'type':
      return appFlag
        ? `向「${appFlag}」键入 "${short(step.args.filter((x) => x !== '--app' && x !== appFlag).join(' '))}"（后台）`
        : `键入 "${short(step.args.join(' '))}"`;
    case 'paste':
      return appFlag
        ? `向「${appFlag}」粘贴 "${short(step.args.filter((x) => x !== '--app' && x !== appFlag).join(' '))}"（会改剪贴板）`
        : `粘贴 "${short(step.args.join(' '))}"（会改剪贴板）`;
    case 'key':
      return appFlag ? `向「${appFlag}」按 ${step.args[0] ?? '?'} 键（后台）` : `按 ${a ?? '?'} 键`;
    case 'press':
      if (step.args.length >= 2 && !appFlag) return `对「${a ?? '?'}」的 ${target(b)} 执行 AXPress 点击`;
      return appFlag ? `向「${appFlag}」按组合键 ${step.args[0] ?? '?'}（后台）` : `按组合键 ${a ?? '?'}`;
    case 'move':
      return `把鼠标移到 ${a ?? '?'},${b ?? '?'}`;
    case 'click':
    case 'dclick':
    case 'rclick': {
      const name = step.cmd === 'dclick' ? '双击' : step.cmd === 'rclick' ? '右键点击' : '点击';
      const where = a === undefined ? '鼠标当前位置' : `${a},${b}`;
      return appFlag
        ? `${name}「${appFlag}」的 ${where}（后台定向）`
        : a === undefined
          ? `${name}${where}`
          : `${name} ${where}`;
    }
    case 'drag':
      return `从 ${a ?? '?'},${b ?? '?'} 拖到 ${c ?? '?'},${d ?? '?'}${e ? `（${e}ms）` : ''}`;
    case 'scroll':
      return `向 ${a ?? 'down'} 滚动 ${b ?? 3} 格`;
    case 'focus':
      return `把「${a ?? '?'}」切到前台（会抢焦点）`;
    case 'launch':
      return `启动「${a ?? '?'}」`;
    case 'clip':
      return `把一段文字写进剪贴板`;
    case 'wait-el':
      return `等「${a ?? '?'}」里的「${b ?? '?'}」出现（最多 ${c ?? 10000}ms，只读）`;
    case 'text':
    case 'read-el':
      return `读取「${a ?? '?'}」的文本（只读）`;
    case 'shot':
    case 'winshot':
      return `截图（只读）`;
    default:
      return `${step.cmd}${step.args.length ? ` ${step.args.join(' ')}` : ''}`;
  }
}

function approvalQuestion(
  goal: string,
  steps: Step[],
  options: { scopeApp: string | null; sensitive: boolean; canAlways: boolean },
): PluginAskQuestion {
  const lines = steps.map((step, index) => `${index + 1}. ${describeStep(step)}`);
  const systemInput = steps.some(usesSystemInput);
  const clipboard = steps.some(touchesClipboard);
  const notes: string[] = [
    systemInput
      ? '⚠ 其中包含系统级键鼠/焦点操作：会真实占用你的鼠标、键盘或应用焦点，可能打断你正在做的事。'
      : '这批步骤只走后台 AX / 后台窗口定向事件：不移动系统鼠标、不切换前台应用。',
  ];
  if (clipboard) notes.push('会改写系统剪贴板（结束后会尽量恢复原内容）。');
  if (options.scopeApp && options.sensitive) {
    notes.push(`⚠ 涉及敏感应用「${options.scopeApp}」：每次操作都会重新确认，不提供记住授权。`);
  }
  if (!options.scopeApp) {
    notes.push('包含未指定 App 的步骤（或涉及多个 App），无法记住授权，下一次还会询问。');
  }
  const choices: PluginAskQuestion['options'] = [{ id: 'allow', label: `允许这 ${steps.length} 步` }];
  if (options.scopeApp && !options.sensitive) {
    choices.push({
      id: 'allow_session',
      label: `本次会话允许「${options.scopeApp}」`,
      description: '之后同一会话里操作这个 App 不再弹确认卡',
    });
    if (options.canAlways) {
      choices.push({
        id: 'allow_always',
        label: `始终允许「${options.scopeApp}」`,
        description: '写入插件设置，可在插件设置里删掉这一行撤销',
      });
    }
  }
  choices.push({ id: 'deny', label: '不要执行' });
  return {
    title: goal ? `允许「${short(goal, 60)}」吗？` : '允许这次桌面操作吗？',
    detail: `将执行 ${steps.length} 步：\n${lines.join('\n')}\n\n${notes.join('\n')}`,
    options: choices,
    summary: '等你确认桌面操作',
    timeoutMs: ASK_TIMEOUT_MS,
    ui: { meta: false, dismiss: true },
  };
}

function writePermit(steps: Step[]): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'mica-computer-use-'));
  const path = join(dir, 'permit.json');
  const now = Date.now();
  writeFileSync(
    path,
    JSON.stringify({
      v: 1,
      createdAt: now,
      expiresAt: now + PERMIT_TTL_MS,
      entries: steps.map((step) => ({ key: JSON.stringify([step.cmd, ...step.args]), used: false })),
    }),
    { encoding: 'utf8', mode: 0o600 },
  );
  return { dir, path };
}

type StepRun = {
  status: number;
  stdout: string;
  stderr: string;
  images: string[];
  timedOut?: boolean;
  aborted?: boolean;
};

type RpcRequest = { id: number; resolve: (value: any) => void; reject: (error: Error) => void };

/** 常驻桌面运行时客户端：一个插件实例复用一个 `node desktop.mjs serve` 进程。 */
class RuntimeDaemon {
  private child: ChildProcessWithoutNullStreams | null = null;
  private buffer = '';
  private nextId = 1;
  private pending = new Map<number, RpcRequest>();
  private stderrTail = '';
  private commands: CommandSets | null = null;
  private disposed = false;

  constructor(private readonly deps: ComputerUseToolDeps) {}

  private isAlive(child: ChildProcessWithoutNullStreams | null): child is ChildProcessWithoutNullStreams {
    return !!child && child.exitCode === null && !child.killed;
  }

  private ensure(): ChildProcessWithoutNullStreams {
    if (this.isAlive(this.child)) return this.child;
    if (this.disposed) throw new Error('桌面运行时已释放');
    const env: NodeJS.ProcessEnv = { ...process.env, MICA_COMPUTER_USE_DIR: this.deps.runtimeDir };
    delete env.MICA_COMPUTER_USE_APPROVAL;
    const child = spawn(nodeBin(this.deps), [scriptPath(this.deps), 'serve'], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    }) as ChildProcessWithoutNullStreams;
    this.child = child;
    this.buffer = '';
    this.stderrTail = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.onStdout(child, chunk));
    child.stderr.on('data', (chunk: string) => {
      this.stderrTail = `${this.stderrTail}${chunk}`.slice(-2000);
    });
    child.stdin.on('error', () => {
      // 进程被杀时写入会 EPIPE：由 exit 事件统一报错
    });
    child.on('error', (error) => this.onExit(child, error));
    child.on('exit', (code, signal) => {
      const tail = this.stderrTail.trim();
      this.onExit(
        child,
        new Error(`桌面运行时已退出（${code !== null ? `code=${code}` : `signal=${signal}`}）${tail ? `：${tail}` : ''}`),
      );
    });
    return child;
  }

  private onStdout(child: ChildProcessWithoutNullStreams, chunk: string) {
    if (this.child !== child) return;
    this.buffer += chunk;
    let nl: number;
    while ((nl = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      if (!line.trim()) continue;
      let message: any;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      const pending = this.pending.get(Number(message?.id));
      if (!pending) continue;
      this.pending.delete(Number(message.id));
      pending.resolve(message);
    }
  }

  private onExit(child: ChildProcessWithoutNullStreams, error: Error) {
    if (this.child !== child) return;
    this.child = null;
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const item of pending) item.reject(error);
  }

  private killChild() {
    const child = this.child;
    this.child = null;
    if (!child) return;
    const pid = child.pid;
    const send = (signal: NodeJS.Signals) => {
      try {
        if (process.platform !== 'win32' && pid) process.kill(-pid, signal);
        else child.kill(signal);
      } catch {
        try {
          child.kill(signal);
        } catch {
          // already gone
        }
      }
    };
    send('SIGTERM');
    const timer = setTimeout(() => send('SIGKILL'), KILL_GRACE_MS);
    if (typeof timer.unref === 'function') timer.unref();
  }

  private request(payload: Record<string, unknown>, signal: AbortSignal | undefined, timeoutMs: number): Promise<any> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        const err = Object.assign(new Error('操作已中止'), { aborted: true });
        reject(err);
        return;
      }
      let child: ChildProcessWithoutNullStreams;
      try {
        child = this.ensure();
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      const id = this.nextId++;
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.pending.delete(id);
      };
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn();
      };
      const onAbort = () => {
        finish(() => reject(Object.assign(new Error('操作已中止'), { aborted: true })));
        this.killChild();
      };
      timer = setTimeout(() => {
        finish(() => reject(Object.assign(new Error(`操作超时（${timeoutMs}ms）`), { timedOut: true })));
        this.killChild();
      }, timeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, {
        id,
        resolve: (value) => finish(() => resolve(value)),
        reject: (error) => finish(() => reject(error)),
      });
      try {
        child.stdin.write(`${JSON.stringify({ ...payload, id })}\n`);
      } catch (error) {
        finish(() => reject(error instanceof Error ? error : new Error(String(error))));
      }
    });
  }

  async getCommands(signal?: AbortSignal): Promise<CommandSets> {
    if (this.commands) return this.commands;
    const resp = await this.request({ type: 'commands' }, signal, 20_000);
    if (!resp || resp.ok !== true || !Array.isArray(resp.write) || !Array.isArray(resp.read)) {
      throw new Error('运行时命令发现失败：返回内容不是命令表');
    }
    const sets = {
      write: new Set<string>(resp.write.map(String)),
      read: new Set<string>(resp.read.map(String)),
    };
    this.commands = sets;
    return sets;
  }

  async runStep(
    step: Step,
    options: { approval: string | null; batchStart: boolean; signal?: AbortSignal; timeoutMs: number },
  ): Promise<StepRun> {
    const resp = await this.request(
      { type: 'step', step, approval: options.approval, batchStart: options.batchStart },
      options.signal,
      options.timeoutMs,
    );
    if (!resp || resp.ok !== true) {
      throw new Error(String(resp?.stderr || '运行时没有返回结果'));
    }
    return {
      status: Number.isInteger(resp.status) ? Number(resp.status) : 0,
      stdout: typeof resp.stdout === 'string' ? resp.stdout : '',
      stderr: typeof resp.stderr === 'string' ? resp.stderr : '',
      images: Array.isArray(resp.images) ? resp.images.map(String) : [],
    };
  }

  dispose() {
    this.disposed = true;
    for (const item of this.pending.values()) {
      item.reject(Object.assign(new Error('桌面运行时已释放'), { aborted: true }));
    }
    this.pending.clear();
    this.killChild();
  }
}

const runtimes = new Map<string, RuntimeDaemon>();

function runtimeFor(deps: ComputerUseToolDeps): RuntimeDaemon {
  const key = `${scriptPath(deps)}|${nodeBin(deps)}`;
  let runtime = runtimes.get(key);
  if (!runtime) {
    runtime = new RuntimeDaemon(deps);
    runtimes.set(key, runtime);
  }
  return runtime;
}

/** 插件释放时调用：结束常驻进程（helper 随之退出），下次使用会重新启动。 */
export function disposeComputerUseRuntime(runtimeDir: string): void {
  const prefix = `${join(runtimeDir, 'scripts', 'desktop.mjs')}|`;
  for (const [key, runtime] of [...runtimes.entries()]) {
    if (key === prefix || key.startsWith(prefix)) {
      runtime.dispose();
      runtimes.delete(key);
    }
  }
}

export function disposeComputerUseRuntimes(): void {
  for (const runtime of runtimes.values()) runtime.dispose();
  runtimes.clear();
}

function reply(outcome: string, code: string, text: string, extra: object = {}): string {
  return JSON.stringify({ outcome, code, ...extra, text });
}

function errorReply(error: unknown, fallbackCode: string, signal?: AbortSignal): string {
  const detail = error as { code?: string; timedOut?: boolean; aborted?: boolean } | null;
  const message = error instanceof Error ? error.message : String(error);
  const cancelled = signal?.aborted || detail?.aborted;
  const busy = detail?.code === 'busy' || message === '已经有一个问题在等用户回答，同一个会话一次只能问一个';
  const outcome = cancelled ? 'cancelled' : busy ? 'busy' : detail?.code === 'conflict' ? 'conflict' : 'error';
  return reply(
    outcome,
    cancelled
      ? 'aborted'
      : busy
        ? 'busy'
        : detail?.code === 'conflict'
          ? 'conflict'
          : detail?.timedOut
            ? 'timeout'
            : fallbackCode,
    message,
    {
      error: message,
      ...(detail?.timedOut ? { timedOut: true } : {}),
    },
  );
}

function truncate(text: string): string {
  if (text.length <= MAX_OUTPUT) return text;
  return `${text.slice(0, MAX_OUTPUT)}\n…（输出已截断，共 ${text.length} 字符；用 tree --window / --limit 缩小范围，或分步读取）`;
}

/** 把运行时报告的截图路径准备成图片块；失败/超限只记一句说明，不影响文本结果。 */
async function collectImageBlocks(paths: string[]): Promise<{ blocks: ToolResultBlock[]; notes: string[] }> {
  const blocks: ToolResultBlock[] = [];
  const notes: string[] = [];
  const unique = [...new Set(paths.filter((p) => typeof p === 'string' && p))];
  let skipped = 0;
  for (const path of unique) {
    if (blocks.length >= MAX_IMAGES) {
      skipped += 1;
      continue;
    }
    try {
      const buffer = readFileSync(path);
      if (buffer.length > MAX_IMAGE_BYTES) {
        notes.push(`截图 ${path} 超过 20MB，未附上`);
        continue;
      }
      const processed = await prepareImageForApi(buffer);
      blocks.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: processed.mediaType,
          data: processed.buffer.toString('base64'),
        },
      });
      const dims = processed.width && processed.height ? ` ${processed.width}x${processed.height}` : '';
      if (processed.resized) notes.push(`截图已缩放到 ${processed.width}x${processed.height}px（原图见 ${path}）`);
      else notes.push(`已附截图 ${path}${dims}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      notes.push(`截图 ${path} 未能附上：${message}（可用 read_image 单独读）`);
    }
  }
  if (skipped > 0) notes.push(`另有 ${skipped} 张截图超过每次 ${MAX_IMAGES} 张上限，未附上（路径见输出，可用 read_image 读）`);
  return { blocks, notes };
}

export function createComputerUseTool(deps: ComputerUseToolDeps): PluginToolDescriptor {
  const sessionGrants = new Set<string>();
  const runtime = runtimeFor(deps);

  return {
    name: COMPUTER_USE_TOOL_NAME,
    description: [
      'Drive this Mac desktop: AX element tree (click a control by name or @id, read text, read web pages), CGEvent mouse/keyboard, and screenshots.',
      'Only use it when the user asks for desktop work in this turn ("点一下那个按钮", "帮我在浏览器里填表", "截图看看第二个屏幕"). Never reach for it on your own to look something up, and never as a shortcut for a task that the filesystem, a shell or a web fetch can answer.',
      'Preferred loop: `tree <app>` returns a compact numbered accessibility tree with stable @ids (a repeat call returns only the diff: + new, ~ changed, - removed). Act on those ids with tap/act/click-el/focus-el/setval. Screenshots from shot/winshot come back attached as images in the tool result.',
      'Prefer the least disruptive route: background AX (tap/act/setval/click-el/focus-el) > background app-targeted input (`type/key/press/click --app <app>`, no pointer move, no focus switch) > system input/focus (only when needed).',
      'Read-only commands run immediately. Any command that changes UI state, screen, keyboard or clipboard triggers a confirmation card first; if the user does not approve, nothing runs. When every write step targets one non-sensitive app, the card can grant this-session or always permission for that app. Directly calling desktop.mjs from a shell fails for those commands.',
      'One call = one short batch (max 20 steps). Stop at the first failure; do not blindly retry failed steps. On multiple displays run `screens` first; coordinates are global logical points across all displays. USER_ACTIVE means the user is still using mouse/keyboard — wait or ask; SESSION_LOCKED means unlock first; STALE_SNAPSHOT means re-run tree.',
    ].join(' '),
    input_schema: {
      type: 'object',
      properties: {
        goal: {
          type: 'string',
          description:
            'One line for the user: what this batch is for, e.g. "在计算器里算 123×456". It becomes the confirmation card title.',
        },
        commands: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_STEPS,
          description:
            `Steps to run in order. Stop at the first failure. Each step is \`{ cmd, args }\`, args all strings, exactly like the CLI: e.g. { "cmd": "tree", "args": ["Calculator", "--window", "0"] }, { "cmd": "tap", "args": ["Calculator", "@12"] }, { "cmd": "type", "args": ["123", "--app", "Calculator"] }, { "cmd": "winshot", "args": ["/tmp/calc.png", "Calculator"] }.`,
          items: {
            type: 'object',
            properties: {
              cmd: {
                type: 'string',
                description:
                  'Command name from `desktop.mjs help`: tree/els / find / read-el / text / wait-el / act / tap / click-el / focus-el / setval / type / paste / key / press / click / dclick / rclick / move / drag / scroll / focus / launch / clip / shot / winshot / apps / front / screens / windows / winlist / webtext / enable-ax / wait / find-app / size / pos / check / session-state.',
              },
              args: {
                type: 'array',
                items: { type: 'string' },
                description:
                  'Positional arguments, exactly like the CLI. Element commands accept an @id from the latest tree (e.g. @12) or a name query. `--app <app>` on type/key/press/click sends background app-targeted input; `--foreground` on click-el opts into a system click.',
              },
            },
            required: ['cmd'],
            additionalProperties: false,
          },
        },
      },
      required: ['commands'],
      additionalProperties: false,
    },
    readOnly: false,
    execute: async (input: ToolInput, callbacks?: ToolExecuteCallbacks): Promise<ToolResult> => {
      const parsed = parseSteps(input);
      if (parsed.error) return reply('error', 'invalid_input', parsed.error, { error: parsed.error });
      const { steps } = parsed;

      let sets: CommandSets;
      try {
        sets = await runtime.getCommands(callbacks?.signal);
      } catch (error) {
        return errorReply(error, 'runtime_unavailable', callbacks?.signal);
      }
      if (callbacks?.signal?.aborted) return reply('cancelled', 'aborted', '桌面操作已中止，后面的命令没有执行。');

      const unknown = steps.filter((step) => !sets.write.has(step.cmd) && !sets.read.has(step.cmd));
      if (unknown.length > 0) {
        return reply(
          'error',
          'unknown_command',
          `未知命令：${unknown.map((step) => step.cmd).join('、')}。可用命令见 \`desktop.mjs help\`（写操作需要用户确认）。`,
        );
      }

      const writeSteps = steps.filter((step) => sets.write.has(step.cmd));
      const needsApproval = writeSteps.length > 0;
      let approvedBy: 'trusted' | 'session' | 'user' | null = null;
      let userNote = '';
      if (needsApproval) {
        // 这批写步骤是不是都指向同一个 App（决定能不能记住授权 / 是否命中已记住的授权）
        const targets = writeSteps.map(stepAppTarget);
        const distinct = new Set(targets.map((t) => (t ? normalizeApp(t) : '')).filter(Boolean));
        const uniformApp = distinct.size === 1 && targets.every((t) => !!t && t.trim());
        const scopeApp = uniformApp ? (targets.find((t) => !!t) as string).trim() : null;
        const sensitive = scopeApp ? isSensitiveApp(scopeApp) : false;
        const key = scopeApp ? normalizeApp(scopeApp) : '';
        const trusted = new Set((deps.trustedApps?.list() ?? []).map((app) => normalizeApp(app)));
        const preApproved = scopeApp && !sensitive
          ? sessionGrants.has(key)
            ? 'session'
            : trusted.has(key)
              ? 'trusted'
              : null
          : null;

        if (preApproved) {
          approvedBy = preApproved;
        } else {
          if (!deps.ask) {
            return reply(
              'declined',
              'approval_unavailable',
              '当前宿主没法向用户确认，写操作被拒绝（只读命令可以照常调用）。' +
                '需要真的操作桌面请在 Mica 桌面端里发起。',
            );
          }
          const goal = asText(input?.goal).trim();
          let answer;
          try {
            answer = await deps.ask.request(
              approvalQuestion(goal, steps, {
                scopeApp,
                sensitive,
                canAlways: !!scopeApp && !sensitive && !!deps.trustedApps,
              }),
              { signal: callbacks?.signal },
            );
          } catch (error) {
            return errorReply(error, 'approval_failed', callbacks?.signal);
          }
          const chosen = new Set(answer.optionIds);
          const approved =
            !answer.cancelled && (chosen.has('allow') || chosen.has('allow_session') || chosen.has('allow_always'));
          if (!approved) {
            const why =
              answer.reason === 'timeout'
                ? '等了一会儿没有回应'
                : answer.reason === 'aborted'
                  ? '用户中止了这一轮'
                  : '用户没有批准';
            const custom = answer.custom?.trim();
            return reply(
              answer.reason === 'timeout' ? 'waiting' : answer.cancelled ? 'cancelled' : 'declined',
              answer.reason === 'timeout'
                ? 'approval_timeout'
                : answer.cancelled
                  ? 'approval_cancelled'
                  : 'approval_declined',
              `${why}，这次桌面操作没有执行，也没有发出任何鼠标或键盘事件。` +
                (custom ? `用户回复：${custom}。` : '') +
                '不要重试同一批命令：停下来问用户要怎么继续，或换一条不需要动键鼠的做法。',
            );
          }
          approvedBy = 'user';
          if (scopeApp && !sensitive) {
            if (chosen.has('allow_session')) {
              sessionGrants.add(key);
              approvedBy = 'session';
            }
            if (chosen.has('allow_always')) {
              sessionGrants.add(key);
              try {
                deps.trustedApps?.add(scopeApp);
              } catch {
                // 设置写失败不该让已经批准的这一步失败；本次会话授权仍生效
              }
              approvedBy = 'trusted';
            }
          }
          if (answer.custom?.trim()) userNote = `用户补充：${answer.custom.trim()}`;
        }
      }

      if (callbacks?.signal?.aborted) return reply('cancelled', 'aborted', '桌面操作已中止，后面的命令没有执行。');
      let permit: ReturnType<typeof writePermit> | null;
      try {
        permit = needsApproval ? writePermit(steps) : null;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return reply('error', 'permit_failed', message, { error: message });
      }
      const lines: string[] = [];
      const imagePaths: string[] = [];
      let lastExecutedWasWrite = false;
      let lastWriteCmd = '';
      let lastWriteApp: string | null = null;
      let terminal: {
        outcome: string;
        code: string;
        error?: string;
        exitCode?: number;
        timedOut?: boolean;
      } = { outcome: 'success', code: 'completed' };
      try {
        for (const [index, step] of steps.entries()) {
          if (callbacks?.signal?.aborted) {
            terminal = { outcome: 'cancelled', code: 'aborted' };
            lines.push(`第 ${index + 1} 步之前被中止（后面的命令没有执行）。`);
            break;
          }
          const head = `[${index + 1}/${steps.length}] ${step.cmd}${step.args.length ? ` ${step.args.join(' ')}` : ''}`;
          let result: StepRun;
          try {
            result = await runtime.runStep(step, {
              approval: permit?.path ?? null,
              batchStart: index === 0,
              signal: callbacks?.signal,
              timeoutMs: STEP_TIMEOUT_MS,
            });
          } catch (error) {
            const detail = error as { timedOut?: boolean; aborted?: boolean };
            const aborted = !!callbacks?.signal?.aborted || !!detail?.aborted;
            const timedOut = !!detail?.timedOut;
            const message = error instanceof Error ? error.message : String(error);
            terminal = {
              outcome: aborted ? 'cancelled' : 'error',
              code: aborted ? 'aborted' : timedOut ? 'timeout' : 'runtime_failed',
              timedOut,
              error: message,
            };
            lines.push(
              `${head} → ${aborted ? '被中止' : timedOut ? '超时' : '失败'}${message ? `（${message}）` : ''}`,
            );
            const rest = steps.length - index - 1;
            if (rest > 0) lines.push(`后面的 ${rest} 步没有执行。`);
            break;
          }
          const body = [result.stdout, result.stderr ? `stderr: ${result.stderr}` : ''].filter(Boolean).join('\n');
          if (result.status !== 0) {
            const text = `${result.stdout}\n${result.stderr}`;
            const code = result.stderr.includes('USER_ACTIVE')
              ? 'user_active'
              : result.stderr.includes('SESSION_LOCKED')
                ? 'session_locked'
                : result.stderr.includes('STALE_SNAPSHOT')
                  ? 'stale_snapshot'
                  : 'step_failed';
            terminal = {
              outcome: 'error',
              code,
              exitCode: result.status,
              error: result.stderr || `exit=${result.status}`,
            };
            lines.push(`${head} → 失败（exit=${result.status}）${body ? `\n${body}` : ''}`);
            if (code === 'user_active') {
              lines.push('提示：用户正在使用键鼠，本批没有发出任何输入。等用户停手后再重试，或先询问用户。');
            } else if (code === 'session_locked') {
              lines.push('提示：屏幕已锁定，请用户解锁后再继续。');
            } else if (code === 'stale_snapshot') {
              lines.push('提示：@id 已过期或来自旧快照，先重新执行 tree <app> 拿最新 @id 再操作。');
            } else if (/\b(?:SCREENSHOT_REQUIRED|WINDOW_NOT_FOUND)\b/.test(text)) {
              lines.push('提示：坐标/窗口可能变了，先重新 tree 或 screens 确认目标。');
            }
            const rest = steps.length - index - 1;
            if (rest > 0) lines.push(`后面的 ${rest} 步没有执行。`);
            break;
          }
          lines.push(`${head}\n${body}`);
          for (const path of result.images) imagePaths.push(path);
          lastExecutedWasWrite = sets.write.has(step.cmd);
          lastWriteCmd = step.cmd;
          lastWriteApp = stepAppTarget(step);
        }
      } finally {
        if (permit) {
          try {
            rmSync(permit.dir, { recursive: true, force: true });
          } catch {
            // 删不掉不影响正确性：许可文件已经过期，且每条命令只能消费一次
          }
        }
      }

      const { blocks, notes } = await collectImageBlocks(imagePaths);
      if (notes.length > 0) lines.push(notes.join('\n'));
      if (userNote) lines.push(userNote);
      if (
        terminal.outcome === 'success' &&
        lastExecutedWasWrite &&
        lastWriteCmd &&
        lastWriteApp
      ) {
        lines.push(`提示：界面已改变，可用 tree ${lastWriteApp} 读取 diff 验证（只读，无需确认）。`);
      }
      const extra: Record<string, unknown> = {};
      if (approvedBy && approvedBy !== 'user') extra.approvedBy = approvedBy;
      if (terminal.error) extra.error = terminal.error;
      if (terminal.exitCode !== undefined) extra.exitCode = terminal.exitCode;
      extra.timedOut = !!terminal.timedOut;
      const json = JSON.stringify({ ...terminal, ...extra, text: truncate(lines.join('\n\n')) });
      if (blocks.length === 0) return json;
      return [{ type: 'text', text: json }, ...blocks];
    },
    displayText: (input: ToolInput): string => {
      const goal = asText(input?.goal).trim();
      const count = Array.isArray(input?.commands) ? input.commands.length : 0;
      return goal ? `Desktop: ${goal}` : `Desktop: ${count} 步`;
    },
  };
}
