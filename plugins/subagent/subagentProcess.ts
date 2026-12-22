import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { SubagentTranscript } from './transcript.js';

/**
 * 一个子会话 = 一个常驻的 `mica app-server` 进程。
 *
 * 为什么不是 HTTP 或浏览器：`mica app-server` 是这个会话自己的宿主，事件是结构化的
 * Codex v2 JSONL（正文 delta、工具调用与结果、用量、轮次终态），一条连接就拿到全部进度；
 * 而驱动界面要点 UI、读 DOM，一次观测要几十个回合，界面一改就碎。桌面端能从侧栏看到
 * 这个会话，是因为它通过统一数据协议持久化——不需要任何界面操作。
 */

export type SubagentCliCommand = { command: string; prefixArgs: string[] };

/** 等一件事最多 ms，问的是「它发生了没有」，不是「拿它的值」。 */
function settledWithin(promise: Promise<void>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    void promise.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/**
 * 重新拼出「启动当前这个 CLI」的命令。
 *
 * 生产环境是单二进制（`process.execPath` 就是 mica）；dev / 测试下 `bun` 或 `node`
 * 跑的是入口脚本，此时必须把入口一起带上，否则子进程会去执行一个不存在的默认入口。
 */
export function resolveCliCommand(): SubagentCliCommand {
  // Desktop 的宿主不是 CLI 进程：`process.execPath` 此时是 Electron，argv[1] 也不是
  // app-server 入口。优先使用桌面启动时已经核验过的 CLI，避免子代理看似启动成功、
  // 实际启动了 Electron 或直接退出而没有执行第一句话。
  const explicit = process.env.MICA_CLI_PATH?.trim();
  if (explicit) return { command: explicit, prefixArgs: [] };
  const runtimeHost = /^(bun|node)(\.exe)?$/i.test(basename(process.execPath));
  const entry = process.argv[1] ?? '';
  // 只认「mica 自己这个入口」：dev 下是 `apps/cli/src/index.ts` 之类的 CLI 入口。
  // 以前这里只要 argv[1] 存在就带上，后果是——用 `bun temp/probe.mjs` 这类脚本当宿主时，
  // 子进程会去重跑那个探针脚本，于是无限自我派生。那时靠 `MICA_SUBAGENT_DEPTH` 兜着；
  // 现在深度不再设限，这个判据就得自己站得住。
  const looksLikeMicaEntry = /(^|[\\/])apps[\\/]cli[\\/].*\.(ts|js|mjs)$/i.test(entry);
  if (runtimeHost && looksLikeMicaEntry && !entry.startsWith('/$bunfs')) {
    return { command: process.execPath, prefixArgs: [entry] };
  }
  return { command: process.execPath, prefixArgs: [] };
}

const INITIAL_CWD = process.cwd();

function parentMcpCwd(argv: readonly string[]): string {
  let cwd = INITIAL_CWD;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === '--') break;
    if (arg !== '--dir' && !arg.startsWith('--dir=')) continue;
    const value = arg === '--dir' ? argv[++index] : arg.slice('--dir='.length);
    if (value) cwd = resolve(INITIAL_CWD, value);
  }
  return cwd;
}

export function inheritSessionMcpArgs(
  argv: readonly string[] = process.argv.slice(2),
  parentCwd = process.cwd(),
): string[] {
  const args: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === '--') break;
    if (arg === '--strict-mcp-config') {
      args.push(arg);
      continue;
    }
    const name = ['--mcp-config', '--mcp-init-timeout-ms'].find((name) => arg === name || arg.startsWith(`${name}=`));
    if (!name) continue;
    const value = arg === name ? argv[++index] : arg.slice(name.length + 1);
    if (!value) continue;
    // Keep the same config (and its owner), but anchor its path before the child changes cwd.
    args.push(name, name === '--mcp-config' ? resolve(parentCwd, value) : value);
  }
  return args;
}

export type SubagentProcessOptions = {
  /** 子会话的工作目录；缺省与父会话相同。 */
  cwd?: string;
  model?: string;
  effort?: string;
  role?: string;
  /** 父会话 id：写进持久化会话，侧栏据此把子会话嵌套在父会话下面。 */
  parentSessionId?: string;
  /**
   * 接管一个已经存在的会话（`subagent_drive` 传 `session_id`）。
   *
   * 与 `parentSessionId` 互斥：resume 的来历以持久化记录里的为准，用启动参数覆盖它
   * 会把一条老会话的父会话悄悄改掉。
   */
  resumeSessionId?: string;
  /** 显式指定启动命令（测试与探针用）；缺省按当前进程重建 CLI 命令。 */
  launch?: SubagentCliCommand;
  /** 协议请求的等待上限；缺省 30s。测试用它把「握手超时」压到几百毫秒。 */
  requestTimeoutMs?: number;
  /** 启动尚未完成时宿主可以取消握手并回收进程。 */
  signal?: AbortSignal;
};

/**
 * 把子会话的工作目录规范成绝对路径。
 *
 * **必须是绝对路径**：这个值同时用作子进程的 `cwd` 和 `--dir` 参数，而子进程启动之后
 * `--dir` 是相对**它自己**的 cwd 解析的。传相对路径会解析两次（`/repo` + `api` 变成
 * `/repo/api/api`），子会话直接 chdir 失败。
 */
export function resolveSessionCwd(cwd?: string, baseCwd = process.cwd()): string {
  const raw = cwd?.trim();
  if (!raw) return baseCwd;
  const expanded = raw === '~' ? homedir() : raw.startsWith('~/') ? join(homedir(), raw.slice(2)) : raw;
  return isAbsolute(expanded) ? resolve(expanded) : resolve(baseCwd, expanded);
}

/**
 * 在起进程之前就把「目录不能用」检出来。
 *
 * 不检的话 `spawn` 会失败在 cwd 上，而报出来的是 `ENOENT ... posix_spawn 'mica'`——
 * 一眼看过去像可执行文件不存在，实际是工作目录写错了。
 */
function assertUsableCwd(cwd: string): void {
  if (!existsSync(cwd)) throw new Error(`工作目录不存在：${cwd}`);
  if (!statSync(cwd).isDirectory()) throw new Error(`工作目录不是目录：${cwd}`);
}

type PendingRequest = {
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

/**
 * 请求超时。
 *
 * 与「服务端明确拒绝」不同：超时意味着**不知道**它收没收到，据此重发可能变成两条。
 */
class RequestTimeoutError extends Error {}

/** 协议请求的等待上限：initialize/thread/start 是本地握手，turn/start 只是入队。 */
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const STDERR_TAIL = 4_000;

export class SubagentProcess {
  readonly transcript = new SubagentTranscript();
  /** `thread/start` 之后才有：子会话的会话 id。 */
  sessionId: string | null = null;
  closed = false;

  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, PendingRequest>();
  private nextRequestId = 1;
  private stderrTail = '';
  private exitReason = '';
  private waiters = new Set<() => void>();
  /** 变化观察者：登记表用它们把「它自己的事」记成事件，不依赖有人正在等。 */
  private readonly listeners = new Set<() => void>();
  private exitWaiters = new Set<() => void>();
  private closing: Promise<void> | null = null;

  private constructor(
    child: ChildProcessWithoutNullStreams,
    private readonly options: SubagentProcessOptions,
    private readonly launched: string,
  ) {
    this.child = child;
    this.attach();
  }

  /** 起一个 app-server 进程并完成握手（initialize + thread/start）。 */
  static async start(
    options: SubagentProcessOptions,
    cli = options.launch ?? resolveCliCommand(),
  ): Promise<SubagentProcess> {
    options.signal?.throwIfAborted();
    // 解析成绝对路径再往下传：同一个值要用作子进程 cwd 和 --dir，相对路径会被解析两次。
    const parentCwd = process.cwd();
    const cwd = resolveSessionCwd(options.cwd, parentCwd);
    assertUsableCwd(cwd);
    const args = [
      ...cli.prefixArgs,
      'app-server',
      '--thinking',
      '--dir',
      cwd,
      ...inheritSessionMcpArgs(process.argv.slice(2), parentMcpCwd(process.argv.slice(2))),
    ];
    if (options.model) args.push('--model', options.model);
    if (options.effort) args.push('--variant', options.effort);
    if (options.role) args.push('--role', options.role);
    if (options.parentSessionId && !options.resumeSessionId) args.push('--parent', options.parentSessionId);

    const env: NodeJS.ProcessEnv = { ...process.env };
    // 子会话继承父会话的宿主身份：父会话跑在桌面宿主里时（`MICA_PLUGIN_DESKTOP_HOST=1`），
    // 子会话同样带桌面能力面（插件提问、面板、会话菜单），本机控制通道也让桌面运行时
    // 能把它当成自己的 run 来显示与操作；父会话在 TUI / exec 里时没有这个标记，子会话
    // 保持纯 headless 宿主，不假装提供没人能兑现的能力。

    const child = spawn(cli.command, args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const process_ = new SubagentProcess(child, { ...options, cwd }, [cli.command, ...args].join(' '));
    const cancel = () => {
      void process_.close(0);
    };
    options.signal?.addEventListener('abort', cancel, { once: true });
    try {
      await process_.handshake();
      options.signal?.throwIfAborted();
    } catch (error) {
      // 握手失败时子进程还活着，而调用方拿不到引用——它就成了没人收的进程：
      // 继续跑、继续吃内存，重试几次就是一份进程堆积。
      await process_.close(500);
      throw error;
    } finally {
      options.signal?.removeEventListener('abort', cancel);
    }
    return process_;
  }

  /** 给失败信息用的命令摘要：超时多半是启动命令不对，而不是子进程慢。 */
  private describeLaunched(): string {
    const stderr = this.stderrTail.trim();
    return `启动命令：${this.launched}；stderr：${stderr ? stderr.slice(-400) : '(空)'}`;
  }

  private attach(): void {
    const lines = createInterface({ input: this.child.stdout });
    lines.on('line', (line) => this.onLine(line));
    this.child.stderr.on('data', (chunk: Buffer) => {
      this.stderrTail = `${this.stderrTail}${chunk.toString('utf8')}`.slice(-STDERR_TAIL);
    });
    this.child.stdin.on('error', (error: Error) => {
      this.stderrTail = `${this.stderrTail}\nstdin: ${error.message}`.slice(-STDERR_TAIL);
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(error);
      }
      this.pending.clear();
      void this.close(0);
    });
    this.child.on('error', (error) => this.onExit(`无法启动 mica app-server：${error.message}`));
    this.child.on('close', (code, signal) => {
      this.onExit(`mica app-server 已退出（${signal || `code ${code}`}）`);
    });
  }

  private async handshake(): Promise<void> {
    await this.request('initialize', { clientInfo: { name: 'subagent', version: '1.0.0' } });
    this.write({ method: 'initialized', params: {} });
    // 接管已有会话：走 `thread/resume` 而不是 `thread/start`。
    //
    // 不用启动参数 `--resume`：那条路在会话不存在时会**静默退回新建一条**（见
    // runAppServer 的启动分支），而 attach 的全部意义是「接的就是那一条」，接不到
    // 必须报错。`thread/resume` 找不到会话时明确回一个错误。
    if (this.options.resumeSessionId) {
      const result = await this.request('thread/resume', {
        threadId: this.options.resumeSessionId,
        ...(this.options.cwd ? { cwd: this.options.cwd } : {}),
        ...(this.options.model ? { model: this.options.model } : {}),
        ...(this.options.effort ? { effort: this.options.effort } : {}),
      });
      const thread = result.thread;
      const id = thread && typeof thread === 'object' ? (thread as { id?: unknown }).id : undefined;
      this.sessionId = typeof id === 'string' && id ? id : this.options.resumeSessionId;
      return;
    }
    const result = await this.request('thread/start', {
      cwd: this.options.cwd,
      ...(this.options.model ? { model: this.options.model } : {}),
      ...(this.options.effort ? { effort: this.options.effort } : {}),
      ...(this.options.parentSessionId ? { parentSessionId: this.options.parentSessionId } : {}),
    });
    const thread = result.thread;
    if (thread && typeof thread === 'object' && typeof (thread as { id?: unknown }).id === 'string') {
      this.sessionId = (thread as { id: string }).id;
    }
  }

  get threadId(): string {
    return this.sessionId ?? '';
  }

  /** 规范成绝对路径之后的工作目录（`start` 里已经解析过）。 */
  get cwd(): string {
    return this.options.cwd ?? process.cwd();
  }

  /** 投一句新的话。宿主忙时会走 `turn/steer`（迭代边界注入），与用户按回车一致。 */
  async send(text: string): Promise<{ queued: boolean }> {
    if (this.closed) throw new Error('子会话已关闭');
    const prompt = text.trim();
    if (!prompt) throw new Error('消息内容为空');
    const input = [{ type: 'text', text: prompt }];
    const activeTurnId = this.transcript.activeTurnId;
    // 先记录再发：`turn/started` 可能比响应先到，事后补记会挂到下一轮去。
    const token = this.transcript.recordUserInput(prompt);
    try {
      if (activeTurnId) {
        await this.request('turn/steer', {
          threadId: this.threadId,
          expectedTurnId: activeTurnId,
          input,
        });
        return { queued: true };
      }
      await this.startTurnRequest(input);
      return { queued: false };
    } catch (error) {
      // 这一轮在发出去的瞬间结束了：steer 因 expectedTurnId 不匹配被拒，消息并没有
      // 投递成功。按「新的一轮」重发一次，否则用户以为话说出去了、其实丢了。
      //
      // 超时不算：那说明结果未知（见 RequestTimeoutError），重发可能变成两条。
      const staleTurn = activeTurnId !== null && this.transcript.activeTurnId !== activeTurnId;
      if (staleTurn && !(error instanceof RequestTimeoutError)) {
        try {
          await this.startTurnRequest(input);
          return { queued: false };
        } catch (retryError) {
          this.transcript.dropUserInput(token);
          throw retryError;
        }
      }
      this.transcript.dropUserInput(token);
      throw error;
    }
  }

  private startTurnRequest(input: Array<{ type: string; text: string }>): Promise<Record<string, unknown>> {
    return this.request('turn/start', {
      threadId: this.threadId,
      input,
      ...(this.options.cwd ? { cwd: this.options.cwd } : {}),
    });
  }

  /** 中断当前这一轮（不影响进程与会话，之后还能继续发）。 */
  async abort(): Promise<boolean> {
    if (this.closed) return false;
    const turnId = this.transcript.activeTurnId;
    if (!turnId) return false;
    await this.request('turn/interrupt', { threadId: this.threadId, turnId });
    return true;
  }

  /**
   * 改子会话自己的会话标题。
   *
   * 持久化会话归它自己的宿主写：父进程这边记的 `entry.title` 只影响 `subagent_inspect`，
   * 侧栏与列表读的是子会话的落盘标题。不改的话，它按第一条消息派生，而 issue 包装
   * 的第一行是 `<task>`，接着是整段任务——侧栏上就是「<task> <goal>…」这样的截断。
   */
  async rename(title: string): Promise<void> {
    if (this.closed) throw new Error('子会话已关闭');
    const name = title.trim();
    if (!name) return;
    await this.request('mica/session/rename', { title: name });
  }

  /**
   * 收起进程：先关 stdin（宿主据此正常退出并落盘），超时再杀。
   *
   * 不能一上来就 SIGTERM：那一轮的回答与 `completed` 状态会一起丢，用户看到的
   * 就是一条永远 running 的会话。
   *
   * **必须一路降到 SIGKILL**：只发 SIGTERM 就返回，等于把「它到底退了没有」交给
   * 下一个信号——而退出路径上没有下一个信号。父进程 process.exit 之后，一个不响应
   * SIGTERM 的子进程就成了没人收的孤儿，继续跑它那一轮、继续烧 token。
   */
  close(graceMs = 3_000): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.closing ??= this.closeProcess(graceMs);
    return this.closing;
  }

  private async closeProcess(graceMs: number): Promise<void> {
    const exited = new Promise<void>((resolve) => {
      if (this.closed) return resolve();
      this.exitWaiters.add(resolve);
    });
    try {
      this.child.stdin.end();
    } catch {
      // stdin 可能已经关了，下面等退出即可。
    }
    if (await settledWithin(exited, graceMs)) return;
    try {
      this.child.kill('SIGTERM');
    } catch {
      // 进程可能刚好已经退出。
    }
    if (await settledWithin(exited, 1_500)) return;
    try {
      this.child.kill('SIGKILL');
    } catch {
      // 同上。
    }
    // 等 close 事件跑完，否则 pid 还没回收，下一次判断仍会看到它在跑。
    await settledWithin(exited, 500);
  }

  /** 等一次可见变化（或超时）。等待类工具靠它避免忙轮询。 */
  waitForChange(timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
    if (this.closed || signal?.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      let settled = false;
      const done = (changed: boolean) => {
        if (settled) return;
        settled = true;
        this.waiters.delete(notify);
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        resolve(changed);
      };
      const notify = () => done(true);
      const cancel = () => done(false);
      const timer = setTimeout(() => done(false), Math.max(0, timeoutMs));
      this.waiters.add(notify);
      signal?.addEventListener('abort', cancel, { once: true });
    });
  }

  /**
   * 订阅可见变化，返回取消订阅的函数。
   *
   * 与 `waitForChange` 的分工：那个是「我在等一件事」，只醒一次；这个是「我要一直
   * 知道它发生了什么」，用来记后台事件（轮次结束、进程退出）。观察者抛错不能影响
   * 协议解析，所以下面逐个 try 掉。
   */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private request(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (this.closed) return Promise.reject(new Error(this.exitReason || '子会话已关闭'));
    const id = this.nextRequestId++;
    const timeoutMs = this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        // 把实际起的命令带上：这个超时最常见的原因不是慢，而是启动命令本身错了
        // （例如宿主进程的 argv[1] 不是 mica 入口），光说「无响应」查不出来。
        const detail = this.closed ? this.exitReason : this.describeLaunched();
        reject(new RequestTimeoutError(`${method} 超时（${timeoutMs}ms 无响应）—— ${detail}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.write({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private write(message: Record<string, unknown>): void {
    if (this.closed) throw new Error(this.exitReason || '子会话已关闭');
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private onLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(trimmed) as Record<string, unknown>;
      if (!message || typeof message !== 'object' || Array.isArray(message)) return;
    } catch {
      // stdout 只该有协议行；非 JSON 一律当诊断信息，留在 stderr 尾部类似的位置。
      this.stderrTail = `${this.stderrTail}\n${trimmed}`.slice(-STDERR_TAIL);
      return;
    }

    if (typeof message.id === 'number' && !('method' in message)) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      const error = message.error;
      if (error && typeof error === 'object') {
        const text = (error as { message?: unknown }).message;
        pending.reject(new Error(typeof text === 'string' && text ? text : 'app-server 返回错误'));
        return;
      }
      const result = message.result;
      pending.resolve(result && typeof result === 'object' ? (result as Record<string, unknown>) : {});
      return;
    }

    if (typeof message.method === 'string') {
      const changed = this.transcript.apply(message);
      if (changed) this.notify();
    }
  }

  private notify(): void {
    for (const waiter of [...this.waiters]) waiter();
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // 观察者自己的问题：不该让协议解析或别的观察者跟着失败。
      }
    }
  }

  private onExit(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.exitReason = reason;
    this.transcript.abort('interrupted', reason);
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      this.pending.delete(id);
      pending.reject(new Error(this.describeFailure(reason)));
    }
    for (const waiter of this.exitWaiters) waiter();
    this.exitWaiters.clear();
    this.notify();
  }

  /** 进程挂掉时的可读原因：stderr 的最后几行通常就是真正的失败原因。 */
  describeFailure(reason = this.exitReason): string {
    const tail = this.stderrTail.trim().split('\n').slice(-6).join('\n');
    return tail ? `${reason}\n${tail}` : reason;
  }
}
