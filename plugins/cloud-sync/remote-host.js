import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { machineIdentityPath, readMachineIdentity } from '@packages/mica-config/machineIdentity.js';
import { readWorkspaceSession } from './remote-history.js';

/** Each remote conversation owns one JSONL app-server at its bound cwd. Its client
 * handles Ask notifications and replies over stdio. Desktop-only surfaces stay with
 * desktop clients. Protocol, lifecycle and event shapes are documented in agent/headless.md.
 *
 * Two things travel outside a turn and are therefore owned here rather than by the
 * controller: `compact` (the plugin rewrites this session's history inside its own
 * resident host, so it must run on the same connection) and `commit` (a one-shot
 * `mica commit` in the bound workspace, using this machine's runtime and settings).
 * Both answer `{ ok, message, ... }` and never claim success on an unknown result.
 */

const HANDSHAKE_TIMEOUT_MS = 30_000;
const REQUEST_TIMEOUT_MS = 30_000;
/** `turn/start` 要等宿主的 MCP 就绪才回包，比本地请求慢得多，单独放宽。 */
const TURN_TIMEOUT_MS = 120_000;
/**
 * 会话菜单动作（压缩）的等待上限。
 *
 * 模型压缩要发一次摘要请求（插件自己给的是 120s），再加上重写历史与落盘，所以比普通
 * 请求宽得多；但它仍然是个**有上限**的等待：超时说明结果未知，不能当成功，也不能
 * 默默重发（重发可能把同一段历史压两遍）。交接压缩走的是提交一条排队消息，很快。
 */
const MENU_TIMEOUT_MS = 180_000;
/** `mica commit` 的等待上限（一次模型请求 + 一次 push，但按钮不能无限挂着）。 */
const COMMIT_TIMEOUT_MS = 300_000;
/** 提交结果是一行 JSON，但插件也会往 stdout 写进度；留够尾部再从中挑最后一行 JSON。 */
const COMMIT_OUTPUT_LIMIT = 256 * 1024;
const IDLE_MS = 10 * 60_000;
const STDERR_TAIL = 4_000;
/** SIGTERM 之后给 3s 优雅退出，然后补 SIGKILL：忽略退出信号的子进程不能留下来继续跑。 */
const KILL_ESCALATION_MS = 3_000;
/** 正文增量合并的窗口：一条回答几十上百个 delta，逐条过通道就是几十次请求。 */
const STREAM_FLUSH_MS = 80;

/** 会话压缩插件的 id：菜单动作由它注册，宿主只认 `pluginId + action`。 */
const SESSION_COMPACT_PLUGIN = 'session-compact';

/**
 * 这一版允许从远程触发的压缩动作。
 *
 * 与 `plugins/session-compact/index.ts` 的菜单分派一一对应（`tool-results` / `quick` /
 * `model`）。白名单在宿主这一侧再收一次：控制端传什么字符串都不能让宿主去跑一个
 * 插件没声明的动作，也不能借它把别的插件动作塞过来。
 */
const COMPACT_ACTIONS = new Set(['tool-results', 'quick', 'model']);

/** 压缩动作的中文名：结果里没有插件原话时用它兜底。 */
const COMPACT_LABELS = { 'tool-results': '快速压缩', quick: '快速压缩（强力）', model: '模型压缩' };

/** `mica commit` 的失败码 → 结果分类：用户接下来要做的事各不相同。 */
const COMMIT_FAILURES = {
  busy: 'busy',
  nothing_to_commit: 'skipped',
  nothing_staged: 'skipped',
  unmerged: 'conflict',
  worktree_changed: 'conflict',
};

/** 插件/宿主可能回报的结果分类（`OperationOutcome['outcome']`）。 */
const MENU_OUTCOMES = new Set([
  'success',
  'error',
  'cancelled',
  'timeout',
  'declined',
  'waiting',
  'conflict',
  'busy',
  'partial',
  'unknown',
  'skipped',
]);

export class RemoteHostError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RemoteHostError';
  }
}

/** 请求超时：与「宿主明确拒绝」不同，超时意味着**不知道**它收没收到，据此重发可能变成两条。 */
class RequestTimeoutError extends RemoteHostError {
  constructor(message) {
    super(message);
    this.name = 'RequestTimeoutError';
  }
}

function isExecutable(file, platform) {
  try {
    const stats = statSync(file);
    if (!stats.isFile()) return false;
    // Windows 没有可执行位，存在即视为可运行。
    return platform === 'win32' || (stats.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

/**
 * 找这台机器上的 Mica 运行时。
 *
 * 与桌面端 `apps/desktop/src/host/mica-cli.js` 的 `resolveMicaExecutable()` 同一套
 * 判据，但那边是宿主内部模块、插件加载不到，所以在这里留一份：位置变了要一起改。
 * `MICA_CLI_PATH` 优先，给「装在别处」的人一个出口。
 */
export function resolveRuntimeExecutable({ env = process.env, homeDirectory = homedir(), platform = process.platform } = {}) {
  const explicit = String(env.MICA_CLI_PATH ?? '').trim();
  if (explicit && isExecutable(explicit, platform)) return explicit;
  const names = platform === 'win32' ? ['mica.exe', 'mica.cmd', 'mica.bat', 'mica'] : ['mica'];
  const dirs = [join(homeDirectory, '.local', 'bin'), join(homeDirectory, '.local', 'lib', 'mica')];
  for (const name of names) {
    for (const dir of dirs) {
      const candidate = join(dir, name);
      if (isExecutable(candidate, platform)) return candidate;
    }
  }
  return null;
}

/**
 * 把控制端给的目录规范成绝对路径。
 *
 * 这个值同时用作子进程 `cwd` 和 `--dir`：相对路径会被解析两次（`/repo` + `api` 变成
 * `/repo/api/api`），所以必须先在这里定死；同一个 conversationId 的目录比较也用它的结果。
 */
export function resolveHostCwd(cwd, base = process.cwd()) {
  const raw = String(cwd ?? '').trim();
  const expanded = raw === '~' ? homedir() : raw.startsWith('~/') ? join(homedir(), raw.slice(2)) : raw;
  return isAbsolute(expanded) ? resolve(expanded) : resolve(base, expanded);
}

/** 本机机器 id。续接必须有它才能核对「这条会话是本机写的」。 */
export function localMachineId(machinePath = machineIdentityPath()) {
  let identity = null;
  try {
    identity = readMachineIdentity(machinePath);
  } catch {
    identity = null;
  }
  if (!identity?.id) {
    throw new RemoteHostError('这台电脑的机器身份（machine.json）读不出来，不能续接远程会话');
  }
  return identity.id;
}

/**
 * 续接前的核对：这条会话确实是**本机**在**这个目录**里写下的那一条。
 *
 * 判据直接复用 `remote-history.js` 的 `readWorkspaceSession`（`SessionStore.load` 读顶层字段，
 * 不自己解析会话文件、也不从正文里匹配字段）：`originMachineId` 必须明确等于本机 id，
 * `cwd` 必须精确命中。**没有 `originMachineId` 的旧会话只能查看、不能续写**——归属不明
 * 的会话可能是从别的机器同步来的，拿它续接等于把一段别处的历史接进这个项目。
 */
export function assertResumableSession({ sessionId, cwd, machineId, store } = {}) {
  const session = readWorkspaceSession({ machineId, cwd, sessionId, store });
  if (!session) {
    throw new RemoteHostError(
      `不能续接会话 ${String(sessionId ?? '')}：只接受本机（originMachineId 为本机）在 ${cwd} 里写下的会话`,
    );
  }
  return session;
}

const ITEM_TYPES = {
  agentMessage: 'agent_message',
  reasoning: 'reasoning',
  commandExecution: 'command_execution',
  fileChange: 'file_change',
  mcpToolCall: 'mcp_tool_call',
  webSearch: 'web_search',
};

/**
 * v2 通知 → 控制端认识的扁平事件（只做形状转换，不带状态）。
 *
 * 控制端渲染的是 `mica exec --json` 那一套（`item.completed` + `item.type:
 * 'agent_message'`），而 app-server 说的是 `item/completed` + `item.type:
 * 'agentMessage'`。这一层只做形状转换，不做取舍——要显示什么由控制端决定。
 *
 * 需要累积状态的两条不走这里：正文增量（`item/agentMessage/delta` 与
 * `mica/agentMessage/textRollback`）由 connection 按 itemId 自己合并、节流；提问快照
 * （`mica/ask/updated`）要同时更新 `connection.ask`。
 */
export function projectNotification(method, params) {
  const record = params && typeof params === 'object' ? params : {};
  if (method === 'turn/started') {
    const turn = record.turn;
    return [{ type: 'turn.started', turn_id: turn && typeof turn === 'object' ? turn.id : undefined }];
  }
  if (method === 'turn/completed') {
    const turn = record.turn && typeof record.turn === 'object' ? record.turn : {};
    const error = turn.error && typeof turn.error === 'object' ? turn.error : null;
    return [
      {
        type: 'turn.completed',
        turn: { status: turn.status, error: error ? { message: error.message } : undefined },
      },
    ];
  }
  if (method === 'item/started' || method === 'item/updated' || method === 'item/completed') {
    const source = record.item && typeof record.item === 'object' ? record.item : null;
    if (!source || !source.id) return [];
    const item = {
      id: source.id,
      type: ITEM_TYPES[source.type] ?? source.type,
      status: source.status,
    };
    if (typeof source.text === 'string') item.text = source.text;
    // reasoning 的正文是分段数组，控制端只画一段文字。
    if (Array.isArray(source.content)) item.text = source.content.filter((part) => typeof part === 'string').join('\n');
    if (typeof source.command === 'string') item.command = source.command;
    if (typeof source.aggregatedOutput === 'string') item.aggregated_output = source.aggregatedOutput;
    if (typeof source.exitCode === 'number') item.exit_code = source.exitCode;
    if (typeof source.message === 'string') item.message = source.message;
    return [{ type: method.replace('/', '.'), item }];
  }
  if (method === 'error') {
    const error = record.error && typeof record.error === 'object' ? record.error : {};
    return [{ type: 'error', message: typeof error.message === 'string' ? error.message : '执行端报错' }];
  }
  if (method === 'warning') {
    const warning = record.warning && typeof record.warning === 'object' ? record.warning : {};
    if (typeof warning.message !== 'string' || !warning.message) return [];
    return [{ type: 'warning', message: warning.message }];
  }
  if (method === 'mica/notice/updated' && typeof record.notice?.content === 'string') {
    return [{ type: 'item.updated', item: {
      id: `notice-${record.noticeIndex}`, type: 'notice', text: record.notice.displayContent || record.notice.content,
    } }];
  }
  if (method === 'mica/sessionHistory/replaced') {
    // 历史被整份换掉了（压缩落盘、编辑重发、会话工具改历史）：控制端手上的行已过期，
    // 必须重读会话文件。它也是压缩「真的生效了」的唯一信号——压缩不产生 Codex 事件。
    return [{
      type: 'history.replaced',
      threadId: typeof record.threadId === 'string' && record.threadId ? record.threadId : undefined,
    }];
  }
  if (method === 'mica/turn/input' && typeof record.text === 'string' && record.text) {
    // 插件提交的轮次（交接压缩的「继续」）：控制端没有为它插过乐观气泡，这一句只在
    // 这条通知里。它与 turn/started 一起到，上层据此把用户消息补进对话。
    return [{ type: 'turn.input', text: record.text }];
  }
  if (method === 'mica/host/maintenance' && typeof record.active === 'boolean') {
    // 宿主占着会话改写历史（空闲压缩 / 轮内模型压缩）：这段时间发出去的话会落进被替换
    // 的那次请求里，控制端要先把发送留在自己的队列里，`active: false` 再补发。
    return [{
      type: 'maintenance',
      active: record.active,
      label: typeof record.label === 'string' && record.label ? record.label : undefined,
    }];
  }
  // 其余通知（用量、队列、会话元信息、任务快照）这一版不往控制端搬：它们要么是执行端
  // 自己的界面在读，要么体积大而价值低，白白挤占一条只有 96 KiB 的通道。
  return [];
}

/**
 * 从 `mica commit --format json` 的输出里挑出结果行。
 *
 * CLI 往 stdout 最后一行写 `JSON.stringify(result)`（`apps/cli/src/index.ts`），而那里
 * 的 result 是 `runPluginCommand` 把插件的 `data` **摊平进顶层**得到的：
 * 成功 `{ ok:true, commitHash, subject, commitMessage, pushed, message }`，
 * 推送失败 `{ ok:false, code:'push_failed', commitHash, subject, commitMessage, pushed:false, error }`
 * ——没有外层 `data`。进度提示可能排在它前面，所以从尾部往上找第一条「有布尔 `ok` 的
 * JSON 对象」；找不到返回 null，调用方按「结果未知」处理。
 */
export function readCommitPayload(stdout) {
  const lines = String(stdout ?? '').split('\n');
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index].trim();
    if (!line.startsWith('{')) continue;
    let value;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    if (value && typeof value === 'object' && !Array.isArray(value) && typeof value.ok === 'boolean') return value;
  }
  return null;
}

/**
 * 把 `mica commit` 的退出码 + 输出变成一句能给用户看的结果。
 *
 * 三种失败必须分开说，因为用户接下来要做的事完全不同：
 * - 没读到结果行：**什么都不知道**（可能提交了、可能没有），先去 `git log` 看；
 * - `push_failed`：提交已经在本地了，只要修好远程再 `git push`，别重做提交；
 * - 其余（没有改动、有冲突、正在被别的 commit 占着）：什么都没提交，改完再点。
 */
function commitOutcome({ stdout, stderr, exitCode }) {
  const payload = readCommitPayload(stdout);
  const tail = String(stderr ?? '').trim().split('\n').slice(-6).join('\n');
  const detail = tail ? `；${tail}` : '';
  if (!payload) {
    return {
      ok: false,
      outcome: 'unknown',
      code: 'unknown_result',
      message: `没有读到 mica commit 的结果（退出码 ${exitCode ?? '未知'}）${detail}；请用 git log / git status 核对这次到底提交了没有`,
    };
  }
  const code = typeof payload.code === 'string' ? payload.code.trim() : '';
  const error = typeof payload.error === 'string' ? payload.error.trim() : '';
  const commitHash = typeof payload.commitHash === 'string' ? payload.commitHash.trim() : '';
  const subject = typeof payload.subject === 'string' ? payload.subject.trim() : '';
  const pushed = payload.pushed === true;
  const head = commitHash ? `\`${commitHash}\`` : '';
  const withSubject = (text) => (subject ? `${text}  ${subject}` : text);

  if (payload.ok === true) {
    // 成功但没有 hash 与「没读到结果」一样不可信：控制端必须能指着某一个提交说话。
    if (!commitHash) {
      return {
        ok: false,
        outcome: 'unknown',
        code: 'unknown_result',
        message: `mica commit 报告成功但没有给提交 hash${detail}；请用 git log 核对`,
      };
    }
    return {
      ok: true,
      outcome: 'success',
      code: code || 'ok',
      commitHash,
      pushed,
      subject,
      message: pushed ? withSubject(`已提交并推送 ${head}`) : withSubject(`已提交 ${head}（未推送）`),
    };
  }

  if (code === 'push_failed') {
    return {
      ok: false,
      outcome: 'error',
      code,
      commitHash,
      pushed: false,
      subject,
      message: withSubject(
        `已提交 ${head || '（宿主没有回报 hash）'}，但推送失败：${error || 'git push 没有成功'}。修好远程连接后直接重试 git push，不必重新提交`,
      ),
    };
  }

  return {
    ok: false,
    outcome: COMMIT_FAILURES[code] ?? 'error',
    code: code || 'error',
    message: error || `提交没有完成（${code || 'error'}）${detail}`,
  };
}

class HostConnection {
  constructor({ conversationId, cwd, child, handlers, streamIntervalMs, requestTimeoutMs }) {
    this.conversationId = conversationId;
    this.cwd = cwd;
    this.child = child;
    this.handlers = handlers;
    this.streamIntervalMs = streamIntervalMs;
    this.requestTimeoutMs = requestTimeoutMs;
    this.pending = new Map();
    this.nextId = 1;
    /** `thread/start` / `thread/resume` 之后才有：这条连接对应的会话 id。 */
    this.sessionId = '';
    /** 这一轮正在跑（`turn/started` 到 `turn/completed` 之间）；同时用来判断要不要 steer。 */
    this.activeTurnId = null;
    /**
     * 当前待回答的问题（`mica/ask/updated` 的整份快照，`null` = 没人等了）。
     *
     * 控制端重连时不必等下一次通知：`open()` 拿回同一个 connection，读这里就是权威状态。
     */
    this.ask = null;
    /** 用户正在编辑自由输入时暂停了超时的那个 askId；断线时必须放回去，否则这一轮永远挂着。 */
    this.askPausedAskId = null;
    /**
     * 正在跑的会话菜单动作（压缩）。
     *
     * 一个压缩任务可能跑几分钟，期间既没有轮次也没有提问：空闲回收只看这两项的话会
     * 把进程连同压缩一起收掉。所以这里留一个标记，回收跳过它，同一条连接上也不允许
     * 并发第二个压缩（那会把同一段历史压两遍）。
     */
    this.menuAction = null;
    /** 当前这条 agentMessage 的完整正文与它的 itemId（跨工具分段时换新 item，不接着上一条）。 */
    this.text = '';
    this.textItemId = null;
    this.textPending = '';
    this.textTimer = null;
    this.textTurnId = null;
    this.closed = false;
    /** 子进程真的退出了（收到 close / error），SIGKILL 兜底据此决定还要不要再打一枪。 */
    this.exited = false;
    this.killTimer = null;
    this.stderr = '';
    this.buffer = '';
    // stdout 是字节流，一个多字节字符可能跨两个 chunk：逐块 toString 会把它劈成 Replacement
    // Character。用解码器把边界接起来。
    this.decoder = new StringDecoder('utf8');
    this.lastUsed = Date.now();
    this.attach();
  }

  /** 通知上层。上层自己抛错不该让协议解析停在这里，所以逐个吞掉并记一条日志。 */
  emit(event) {
    try {
      this.handlers.onEvent(this, event);
    } catch (error) {
      this.handlers.logger?.warn?.('remote.host.eventFailed', {
        conversationId: this.conversationId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  attach() {
    this.child.stdout?.on('data', (chunk) => {
      this.buffer += this.decoder.write(chunk);
      const lines = this.buffer.split('\n');
      this.buffer = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let message;
        try {
          message = JSON.parse(trimmed);
        } catch {
          // stdout 只该有协议行；别的都当诊断信息留在 stderr 尾部附近。
          this.stderr = `${this.stderr}\n${trimmed}`.slice(-STDERR_TAIL);
          continue;
        }
        if (!message || typeof message !== 'object') continue;
        this.onMessage(message);
      }
    });
    this.child.stderr?.on('data', (chunk) => {
      this.stderr = `${this.stderr}${chunk.toString('utf8')}`.slice(-STDERR_TAIL);
    });
    this.child.stdin?.on('error', (error) => {
      this.close(`无法写入远程会话宿主：${error.message}`);
    });
    this.child.on('error', (error) => {
      this.onExit(`无法启动 Mica 运行时：${error.message}`);
    });
    this.child.on('close', (code, signal) => {
      this.onExit(`执行端的会话宿主已退出（${signal || `code ${code}`}）`);
    });
  }

  /** 进程真的没了：先摘掉 SIGKILL 兜底，再按退出处理。 */
  onExit(reason) {
    this.exited = true;
    if (this.killTimer) {
      clearTimeout(this.killTimer);
      this.killTimer = null;
    }
    this.fail(reason);
  }

  onMessage(message) {
    // 服务端发来的请求（这一版没有需要宿主回答的）。明确回一条「不支持」比让它干等好。
    if (typeof message.method === 'string' && message.id !== undefined && message.id !== null) {
      this.write({ id: message.id, error: { code: -32601, message: '远程会话不接受宿主发起的请求' } });
      return;
    }
    if (message.id !== undefined && message.id !== null) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) {
        const detail =
          message.error && typeof message.error === 'object' && typeof message.error.message === 'string'
            ? message.error.message
            : '请求失败';
        pending.reject(new RemoteHostError(detail));
      } else {
        pending.resolve(message.result && typeof message.result === 'object' ? message.result : {});
      }
      return;
    }
    if (typeof message.method !== 'string') return;
    const params = message.params && typeof message.params === 'object' ? message.params : {};
    // 一条连接只服务一条会话。带 threadId 的通知若不是这一条（宿主回放了别的会话、
    // 或者本来就是给别人的状态），连状态一起丢掉：提问、轮次、历史都不能串进来。
    const threadId = typeof params.threadId === 'string' ? params.threadId.trim() : '';
    if (threadId && this.sessionId && threadId !== this.sessionId) return;
    this.lastUsed = Date.now();

    if (message.method === 'thread/started') {
      const thread = params.thread;
      if (!this.sessionId && thread && typeof thread === 'object' && typeof thread.id === 'string') {
        this.sessionId = thread.id;
      }
    } else if (message.method === 'mica/ask/updated') {
      const ask = params.ask && typeof params.ask === 'object' ? params.ask : null;
      this.ask = ask;
      // 问题换了 / 结束了，宿主那边的暂停已经跟着结束：本地标记一起清掉，免得后面
      // 拿一个不存在的 askId 去恢复超时。
      if (!ask || this.askPausedAskId !== ask.id) this.askPausedAskId = null;
      this.emit({ type: 'ask.updated', ask });
      return;
    } else if (message.method === 'item/agentMessage/delta') {
      this.appendText(params);
      return;
    } else if (message.method === 'mica/agentMessage/textRollback') {
      this.rollbackText(params);
      return;
    } else if (message.method === 'item/started') {
      const item = params.item;
      // 模型在一段工具调用之后接着说话：这是**新的**一条 agentMessage，正文从空开始。
      if (item && item.type === 'agentMessage' && typeof item.id === 'string') this.startTextItem(item.id);
    } else if (message.method === 'turn/started') {
      const turn = params.turn;
      const turnId = turn && typeof turn === 'object' && typeof turn.id === 'string' ? turn.id : null;
      this.flushText();
      this.activeTurnId = turnId;
      this.startTextItem(null, turnId);
    } else if (message.method === 'turn/completed') {
      // 先把还没发出去的正文送出去，再报这一轮结束：否则最后一口增量会排在终态后面，
      // 控制端收到「跑完了」时正文还缺一截。
      this.flushText();
      this.activeTurnId = null;
    } else if (message.method === 'item/completed') {
      const item = params.item;
      if (item && item.type === 'agentMessage' && typeof item.text === 'string') {
        // completed 带的是这一条消息的全文，比 delta 拼接更可靠（断线补发、分段消息）。
        this.textPending = '';
        this.text = item.text;
        this.textItemId = typeof item.id === 'string' ? item.id : this.textItemId;
      }
    }

    for (const event of projectNotification(message.method, params)) {
      this.emit(event);
    }
  }

  /** 换一条 agentMessage：先把上一条还没发出去的增量送走，再从空正文开始。 */
  startTextItem(itemId, turnId) {
    this.flushText();
    this.text = '';
    this.textPending = '';
    this.textItemId = typeof itemId === 'string' && itemId ? itemId : null;
    if (turnId !== undefined) this.textTurnId = turnId ?? null;
  }

  appendText(params) {
    const delta = typeof params.delta === 'string' ? params.delta : '';
    if (!delta) return;
    const itemId = typeof params.itemId === 'string' ? params.itemId : '';
    if (itemId && this.textItemId !== itemId) this.startTextItem(itemId);
    if (typeof params.turnId === 'string') this.textTurnId = params.turnId;
    this.text += delta;
    this.textPending += delta;
    this.scheduleTextFlush();
  }

  scheduleTextFlush() {
    if (this.streamIntervalMs <= 0) {
      this.flushText();
      return;
    }
    if (this.textTimer) return;
    this.textTimer = setTimeout(() => {
      this.textTimer = null;
      this.flushText();
    }, this.streamIntervalMs);
    // 纯等待不该把控制端按在事件循环上退不出去。
    this.textTimer.unref?.();
  }

  flushText() {
    if (!this.textPending) return;
    const delta = this.textPending;
    this.textPending = '';
    this.emit({
      type: 'text.delta',
      turnId: this.textTurnId ?? this.activeTurnId,
      itemId: this.textItemId,
      delta,
      // 这一条 agentMessage 的完整正文：控制端按 itemId + text 整行覆盖，不必自己拼接。
      text: this.text,
    });
  }

  /** 重试把已经流出去的正文撤回一段：本地累积跟着缩短，控制端收到撤回后的完整正文。 */
  rollbackText(params) {
    const length = Number(params.length);
    if (!Number.isFinite(length) || length <= 0) return;
    const itemId = typeof params.itemId === 'string' ? params.itemId : '';
    // 撤回的是另一条消息：不是我们正在累积的这一条，本地不动。
    if (itemId && this.textItemId && itemId !== this.textItemId) return;
    this.text = this.text.slice(0, Math.max(0, this.text.length - length));
    // 还没发出去的增量属于被撤回的那一段，直接丢掉，别再当成新正文推上去。
    this.textPending = '';
    this.emit({
      type: 'text.rollback',
      turnId: this.textTurnId ?? this.activeTurnId,
      itemId: this.textItemId,
      length,
      text: this.text,
    });
  }

  write(message) {
    if (this.closed) return;
    try {
      this.child.stdin?.write(`${JSON.stringify(message)}\n`);
    } catch {
      /* 进程已经没了，close 事件会负责收尾 */
    }
  }

  request(method, params, timeoutMs = this.requestTimeoutMs) {
    if (this.closed) return Promise.reject(new RemoteHostError('执行端的会话宿主已关闭'));
    const id = this.nextId++;
    this.lastUsed = Date.now();
    return new Promise((resolve_, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        // 超时最常见的原因不是慢，而是宿主卡住或命令不对：把 stderr 尾部一起带上。
        reject(new RequestTimeoutError(`${method} 超时（${timeoutMs}ms 没有响应）${this.describeStderr()}`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve: resolve_, reject, timer });
      this.write({ id, method, params });
    });
  }

  describeStderr() {
    const tail = this.stderr.trim().split('\n').slice(-6).join('\n');
    return tail ? `；stderr：${tail}` : '';
  }

  /** 进程没了：还挂着的请求一律失败，别让控制端等一个永远不会来的结果。 */
  fail(reason) {
    if (this.closed) return;
    this.closed = true;
    if (this.textTimer) {
      clearTimeout(this.textTimer);
      this.textTimer = null;
    }
    const detail = `${reason}${this.describeStderr()}`;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new RemoteHostError(detail));
    }
    this.pending.clear();
    this.activeTurnId = null;
    this.ask = null;
    this.askPausedAskId = null;
    this.menuAction = null;
    try {
      this.handlers.onClose(this, detail);
    } catch (error) {
      this.handlers.logger?.warn?.('remote.host.closeHandlerFailed', {
        conversationId: this.conversationId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  close(reason = '执行端的会话宿主已关闭') {
    if (this.closed) return;
    try {
      // 先关 stdin：宿主据此正常退出并把会话落盘；一上来 SIGTERM 会把这一轮的回答
      // 与状态一起丢掉，用户看到的是一条永远 running 的会话。
      this.child.stdin?.end();
    } catch {
      /* 已经关了 */
    }
    try {
      this.child.kill('SIGTERM');
    } catch {
      /* 已经退出 */
    }
    // 不响应 SIGTERM 的进程不能留成孤儿：它还在跑那一轮、还在烧 token。这个兜底必须
    // 活到进程真的退出（`exited`），不能被下面的 fail 顺手清掉。
    if (!this.exited) {
      this.killTimer = setTimeout(() => {
        this.killTimer = null;
        if (this.exited) return;
        try {
          this.child.kill('SIGKILL');
        } catch {
          /* 已经退出 */
        }
      }, KILL_ESCALATION_MS);
      this.killTimer.unref?.();
    }
    this.fail(reason);
  }
}

/** 同一条连接的重复请求共用一个握手；参数不同才另起一条。 */
function sameOpenRequest(pending, cwd, resumeSessionId) {
  return pending.cwd === cwd && pending.resumeSessionId === resumeSessionId;
}

/**
 * 按 conversationId 养一批常驻宿主。
 *
 * 一条连接 = 一条进程 = 一条 Codex thread。控制端用它自己的会话 id 当键：断线重连按
 * 同一个键进来接回原进程；同一个目录里开第二条远程会话是另一条键，互不影响。
 *
 * 绑定是**固定**的：`conversationId` 一旦落到「某个目录 + 某条会话」，再拿别的目录 /
 * 别的 `resumeSessionId` 进来直接拒绝；进程被收掉后（空闲回收、崩溃）也只接受带
 * `resumeSessionId` 的续接，不会因为少传一个参数就悄悄新开一条。
 */
export function createRemoteHostPool(options) {
  const {
    executable,
    onEvent = () => {},
    onClose = () => {},
    idleMs = IDLE_MS,
    logger = null,
    /** 测试用：替换 `node:child_process` 的 spawn（假 stdio）。 */
    spawnImpl = spawn,
    /** 这个宿主有没有人能回答提问。关掉时子进程连「有提问通路」的标记都拿不到。 */
    ask = true,
    /** 控制端可通过 ctx.sessionMenu 注册的处理器操作当前会话。 */
    sessionMenuHost = true,
    streamIntervalMs = STREAM_FLUSH_MS,
    /** 普通协议请求的等待上限（`turn/start` 另有更宽的预算）。 */
    requestTimeoutMs = REQUEST_TIMEOUT_MS,
    /** 会话菜单动作（压缩）的等待上限；超时按「结果未知」处理，不重发。 */
    menuTimeoutMs = MENU_TIMEOUT_MS,
    /** `mica commit` 的等待上限。 */
    commitTimeoutMs = COMMIT_TIMEOUT_MS,
    /** 读会话快照的 `SessionStore`（缺省用 `remote-history.js` 那一份）。 */
    sessionStore = undefined,
    /** 机器身份文件位置；缺省 `$MICA_HOME/machine.json`。 */
    machinePath = machineIdentityPath(),
    /** 子进程环境；缺省继承当前进程。 */
    env = null,
  } = options ?? {};
  /** conversationId → HostConnection（活着的进程） */
  const connections = new Map();
  /** conversationId → { cwd, sessionId }：进程没了也要记住这次绑定，别让下一次 open 悄悄换掉。 */
  const bindings = new Map();
  /** conversationId → { promise, cwd, resumeSessionId }：并发握手只起一条进程。 */
  const pendingOpens = new Map();
  /** 握手期间被关掉的 conversationId：握完手就不能把它悄悄塞回池子里。 */
  const closingDuringOpen = new Set();

  function spawnConnection(conversationId, cwd) {
    const command = typeof executable === 'function' ? executable() : executable;
    if (!command) {
      throw new RemoteHostError('这台电脑上找不到 Mica 运行时，无法接受远程操作');
    }
    const childEnv = { ...(env ?? process.env) };
    // 远端这一轮没有可点的桌面界面：把「桌面端才有的能力面」摘掉，否则插件会以为
    // 面板 / 窗口 / 系统设置都有人看。提问与会话菜单是另外两件事，各有一个明确的开
    // 关：`--ask-host`（有人回答）与 `--session-menu-host`（有人点压缩）。
    delete childEnv.MICA_PLUGIN_DESKTOP_HOST;
    delete childEnv.MICA_PLUGIN_ASK_HOST;
    // 参数只授权此连接，插件派生的子进程需由自己的客户端提供交互能力。
    const args = [
      'app-server',
      '--thinking',
      '--dir',
      cwd,
      ...(ask ? ['--ask-host'] : []),
      ...(sessionMenuHost ? ['--session-menu-host'] : []),
    ];
    const child = spawnImpl(command, args, { cwd, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] });
    logger?.info?.('remote.host.spawn', { conversationId, cwd, command, ask, sessionMenuHost });
    return new HostConnection({
      conversationId,
      cwd,
      child,
      handlers: { onEvent, onClose, logger },
      streamIntervalMs,
      requestTimeoutMs,
    });
  }

  async function handshake(connection, resumedSession) {
    await connection.request(
      'initialize',
      { clientInfo: { name: 'mica-cloud', version: '1.0.0' } },
      HANDSHAKE_TIMEOUT_MS,
    );
    connection.write({ method: 'initialized', params: {} });
    if (resumedSession) {
      const result = await connection.request(
        'thread/resume',
        { threadId: resumedSession.sessionId, cwd: connection.cwd },
        HANDSHAKE_TIMEOUT_MS,
      );
      const thread = result.thread;
      const id = thread && typeof thread === 'object' && typeof thread.id === 'string' ? thread.id : '';
      // 回包必须就是那一条：没有 id 或换了 id 都算「没接上」，不能当成功。
      if (id !== resumedSession.sessionId) {
        throw new RemoteHostError(
          `续接会话失败：宿主没有接回 ${resumedSession.sessionId}${id ? `（回的是 ${id}）` : ''}`,
        );
      }
      connection.sessionId = id;
      return;
    }
    const result = await connection.request('thread/start', { cwd: connection.cwd }, HANDSHAKE_TIMEOUT_MS);
    const thread = result.thread;
    if (thread && typeof thread === 'object' && typeof thread.id === 'string' && thread.id) {
      connection.sessionId = thread.id;
      return;
    }
    // 没有会话 id 的连接什么也做不了：不能拿空 id 去发 turn/start。
    throw new RemoteHostError('会话宿主没有交出会话 id，无法开始远程会话');
  }

  /**
   * 把提问超时放回去。
   *
   * 用户在自由输入框里编辑时宿主会暂停倒计时（`mica/ask/activity { active: true }`）。
   * 控制端断线、页面关掉、这一轮被停掉之后，如果没人把 `active: false` 送回去，这一轮
   * 就永远卡在一道不会超时的问题上。所以这里在几条路径上主动释放：重连（`open` 复用
   * 同一条连接）、停止（`interrupt`）；进程被收掉时暂停随进程一起消失。
   */
  async function releaseAskPause(connection) {
    if (!connection || connection.closed) return false;
    const askId = connection.askPausedAskId;
    if (!askId) return false;
    connection.askPausedAskId = null;
    // 问题已经结束（换了 / 被撤了）：宿主那边的暂停也跟着结束了，不用再发。
    if (!connection.ask || connection.ask.id !== askId) return false;
    try {
      const result = await connection.request('mica/ask/activity', { askId, active: false });
      return result.ok === true;
    } catch (error) {
      logger?.warn?.('remote.host.askPauseReleaseFailed', {
        conversationId: connection.conversationId,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  async function open(request = {}) {
    const conversationId = String(request.conversationId ?? '').trim();
    if (!conversationId) {
      throw new RemoteHostError('缺少 conversationId：远程连接必须由控制端的会话 id 固定');
    }
    const cwd = resolveHostCwd(request.cwd);
    const requestedResume = String(request.resumeSessionId ?? '').trim();
    let usable = false;
    try {
      usable = statSync(cwd).isDirectory();
    } catch {
      usable = false;
    }
    if (!usable) throw new RemoteHostError(`工作目录不存在或不是目录：${cwd}`);

    const inFlight = pendingOpens.get(conversationId);
    if (inFlight) {
      if (sameOpenRequest(inFlight, cwd, requestedResume)) return inFlight.promise;
      // 同一条连接上同时来了两个不同的请求：等前一个握完手，再让下面的绑定检查拒掉它。
      await inFlight.promise.catch(() => {});
    }
    // 上一次握手被关掉留下的标记：这次是新的请求，标记作废。
    closingDuringOpen.delete(conversationId);

    // 绑定是固定的：目录与会话都不能换。任何一项对不上都在这里拒绝，绝不隐式改绑。
    const bound = bindings.get(conversationId);
    if (bound) {
      if (bound.cwd !== cwd) {
        throw new RemoteHostError(`会话 ${conversationId} 已经绑定在 ${bound.cwd}，不能换成 ${cwd}`);
      }
      if (requestedResume && requestedResume !== bound.sessionId) {
        throw new RemoteHostError(`会话 ${conversationId} 已经绑定到 ${bound.sessionId}，不能接 ${requestedResume}`);
      }
    }

    const live = connections.get(conversationId);
    if (live && !live.closed) {
      live.lastUsed = Date.now();
      // 复用 = 控制端重新接上来了：上一次编辑留下的暂停属于一个已经不在的页面。
      await releaseAskPause(live);
      return live;
    }
    if (live) connections.delete(conversationId);
    if (bound && !requestedResume) {
      // 进程没了、调用方又没说要接哪条会话：宁可报错，也不拿一条新会话顶替它。
      throw new RemoteHostError(
        `会话 ${conversationId} 之前的宿主已经退出，续接需要带上 resumeSessionId（${bound.sessionId}）`,
      );
    }

    // 续接前先核对：必须是本机、这个目录、并且还在磁盘上的那一条。
    const resumedSession = requestedResume
      ? assertResumableSession({
          sessionId: requestedResume,
          cwd,
          machineId: localMachineId(machinePath),
          store: sessionStore,
        })
      : null;

    const task = (async () => {
      const connection = spawnConnection(conversationId, cwd);
      connections.set(conversationId, connection);
      try {
        await handshake(connection, resumedSession);
      } catch (error) {
        if (connections.get(conversationId) === connection) connections.delete(conversationId);
        connection.close();
        // 被主动关掉的握手：原因说成「关闭」，而不是把子进程的退出码报给控制端。
        if (closingDuringOpen.delete(conversationId)) {
          throw new RemoteHostError('远程会话在握手过程中被关闭');
        }
        throw error instanceof RemoteHostError ? error : new RemoteHostError(String(error?.message ?? error));
      }
      // 握手期间被 close / disposeAll 关掉了：进程刚起好就要收，别把它留在池子里。
      if (closingDuringOpen.delete(conversationId)) {
        connections.delete(conversationId);
        connection.close();
        throw new RemoteHostError('远程会话在握手过程中被关闭');
      }
      bindings.set(conversationId, { cwd, sessionId: connection.sessionId });
      return connection;
    })();
    pendingOpens.set(conversationId, { promise: task, cwd, resumeSessionId: requestedResume });
    try {
      return await task;
    } finally {
      if (pendingOpens.get(conversationId)?.promise === task) pendingOpens.delete(conversationId);
    }
  }

  /**
   * 投一句话。宿主正忙时排队进当前这一轮（`turn/steer`），与本地按回车一致。
   *
   * 返回 `{ queued, turnId }`：`queued: true` 表示这句话排在当前这一轮的迭代边界上，
   * 不进新的一轮。`turnId` 是这条连接此刻的轮次 id（这一轮可能已经结束了，是 null）。
   */
  async function send(connection, text, { allowSteer = true } = {}) {
    if (!connection || connection.closed) throw new RemoteHostError('执行端的会话宿主已关闭');
    const prompt = typeof text === 'string' ? text : '';
    if (!prompt.trim()) throw new RemoteHostError('消息内容为空');
    if (!connection.sessionId) throw new RemoteHostError('这条连接还没有会话 id，不能投递消息');
    connection.lastUsed = Date.now();
    const input = [{ type: 'text', text: prompt }];
    const activeTurnId = connection.activeTurnId;
    if (activeTurnId && !allowSteer) throw new RemoteHostError('当前会话的另一轮已经开始，请等它结束后再发送');
    const startTurn = async () => {
      await connection.request(
        'turn/start',
        { threadId: connection.sessionId, cwd: connection.cwd, input, micaTextRollback: true },
        TURN_TIMEOUT_MS,
      );
      return { queued: false, turnId: connection.activeTurnId };
    };
    try {
      if (activeTurnId) {
        await connection.request('turn/steer', {
          threadId: connection.sessionId,
          expectedTurnId: activeTurnId,
          input,
        });
        return { queued: true, turnId: connection.activeTurnId };
      }
      return await startTurn();
    } catch (error) {
      // 发出去的瞬间这一轮结束了：steer 因 expectedTurnId 不匹配被拒，话并没有送出去。
      // 按「新的一轮」重发一次，否则用户以为说过了、其实丢了。
      //
      // 超时不算：那说明结果未知（可能已经排进去了），重发会变成两条。
      const staleTurn = activeTurnId !== null && connection.activeTurnId !== activeTurnId;
      if (staleTurn && !(error instanceof RequestTimeoutError)) return startTurn();
      throw error;
    }
  }

  /**
   * 停下当前这一轮（进程与会话都还在，之后还能接着发）。
   *
   * 返回 false 表示没有可停的轮次：要么本来空闲，要么这一轮刚好自己结束了（`turnId`
   * 对不上）。真正连不上的错误照旧抛出，不把「不知道停没停」当成「停好了」。
   */
  async function interrupt(connection) {
    if (!connection || connection.closed) return false;
    const turnId = connection.activeTurnId;
    if (!turnId) return false;
    connection.lastUsed = Date.now();
    // 不 await：停止要快。恢复超时的请求在 releaseAskPause 里同步写出去了，失败只记日志。
    void releaseAskPause(connection);
    try {
      // A handoff can leave a plugin input in the single-slot queue. Stop only the original
      // turn, and prevent that queued input from resuming on the next turn.
      await connection.request('mica/queue/recall', {}, 1_500).catch(() => {});
      if (connection.activeTurnId !== turnId) return false;
      await connection.request('turn/interrupt', { threadId: connection.sessionId, turnId });
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/expected active (turn|thread) id|turnId must not be empty/i.test(message)) {
        logger?.info?.('remote.host.interruptSkipped', { conversationId: connection.conversationId, error: message });
        return false;
      }
      throw error;
    }
  }

  /**
   * 回答宿主抛出来的问题。
   *
   * 回包是宿主的判定（`{ ok: false, error }` 表示「这道题已经不需要回答了」），不是
   * 传输错误：控制端据此把卡片收掉，而不是当成本地失败重试。
   */
  async function answer(connection, params = {}) {
    if (!connection || connection.closed) throw new RemoteHostError('执行端的会话宿主已关闭');
    const askId = typeof params.askId === 'string' ? params.askId.trim() : '';
    if (!askId) throw new RemoteHostError('缺少 askId');
    if (!connection.ask) return { ok: false, error: '这条会话现在没有在等回答的问题' };
    if (connection.ask.id && connection.ask.id !== askId) {
      return { ok: false, error: '回答的不是当前这个问题' };
    }
    const payload = {
      askId,
      optionIds: Array.isArray(params.optionIds) ? params.optionIds.filter((id) => typeof id === 'string') : [],
    };
    if (typeof params.custom === 'string' && params.custom.trim()) payload.custom = params.custom;
    if (params.cancelled === true) payload.cancelled = true;
    connection.lastUsed = Date.now();
    const result = await connection.request('mica/ask/answer', payload);
    if (result.ok === true) {
      connection.askPausedAskId = null;
      return { ok: true };
    }
    return {
      ok: false,
      error: typeof result.error === 'string' && result.error ? result.error : '这个问题已经不需要回答了',
    };
  }

  /**
   * 用户在自由输入框里编辑（`editing: true`）/ 离开（`editing: false`）。
   *
   * 协议里的字段是 `active`：编辑时暂停宿主的提问超时，停止编辑后恢复。控制端断了没人
   * 发 `editing: false` 时，`releaseAskPause` / 重连会补上这一步。
   */
  async function activity(connection, params = {}) {
    if (!connection || connection.closed) throw new RemoteHostError('执行端的会话宿主已关闭');
    const askId = typeof params.askId === 'string' ? params.askId.trim() : '';
    if (!askId) throw new RemoteHostError('缺少 askId');
    const editing =
      typeof params.editing === 'boolean' ? params.editing : typeof params.active === 'boolean' ? params.active : null;
    if (editing === null) throw new RemoteHostError('缺少 editing');
    if (!connection.ask) return { ok: false, error: '这条会话现在没有在等回答的问题' };
    if (connection.ask.id && connection.ask.id !== askId) {
      return { ok: false, error: '操作的不是当前这个问题' };
    }
    connection.lastUsed = Date.now();
    const result = await connection.request('mica/ask/activity', { askId, active: editing });
    if (result.ok === true) {
      if (editing) connection.askPausedAskId = askId;
      else if (connection.askPausedAskId === askId) connection.askPausedAskId = null;
    }
    return result.ok === true
      ? { ok: true }
      : { ok: false, error: typeof result.error === 'string' && result.error ? result.error : '这个问题已经不需要回答了' };
  }

  /**
   * 在**这条连接自己的常驻宿主**里跑一次会话压缩。
   *
   * 不另起 `mica compact` 进程：压缩改的是这条会话的历史，宿主内存里的上下文也要跟着
   * 换，换个进程写回文件就与本连接对不上了。所以走同一条连接的 `mica/sessionMenu/run`。
   *
   * 校验：`action` 只收 `quick/model/handoff`；`connection` 必须是池子里当前那一条；
   * `expectedSessionId` 非空且与之精确相等（差一个字就是另一条会话的历史）。
   *
   * 统一返回 `{ ok, message, outcome, code, action, sessionId }`、不抛错：控制端只有
   * 一行位置显示结果，`ok` 决定它算不算做完了。
   */
  async function compact(connection, action, expectedSessionId) {
    const requested = typeof action === 'string' ? action.trim() : '';
    const sessionId = typeof expectedSessionId === 'string' ? expectedSessionId.trim() : '';
    const label = COMPACT_LABELS[requested] ?? '压缩';
    const deny = (code, message, outcome = 'declined') => ({
      ok: false,
      outcome,
      code,
      message,
      action: requested,
      sessionId,
    });

    if (!COMPACT_ACTIONS.has(requested)) {
      return deny('unknown_action', `不支持的压缩动作：${requested || '（空）'}`);
    }
    if (!sessionId) {
      // 空 id 是最危险的一种：它看起来「没指定」，随便挑一条会话压掉就成了别人的历史。
      return deny('missing_session', '压缩必须指定要压的会话（缺少 sessionId）');
    }
    if (!connection || typeof connection !== 'object' || typeof connection.conversationId !== 'string') {
      return deny('unknown_connection', '这条会话不属于当前执行端，没有执行压缩');
    }
    if (connections.get(connection.conversationId) !== connection) {
      return deny('unknown_connection', '这条会话的宿主已经不是池子里那一条（已关闭或已重开），没有执行压缩');
    }
    if (connection.closed) {
      return deny('connection_closed', '这条会话的宿主已经关闭，没有执行压缩');
    }
    if (!connection.sessionId) {
      return deny('missing_session', '这条连接还没有会话 id，没有执行压缩');
    }
    if (connection.sessionId !== sessionId) {
      return deny(
        'session_mismatch',
        `会话对不上：请求压 ${sessionId}，这条连接是 ${connection.sessionId}，没有执行压缩`,
      );
    }
    if (connection.menuAction) {
      // 上一件事还在做：不排队、不并发。两个压缩同时写同一份历史只会互相覆盖。
      return deny(
        'session_busy',
        `这条会话已经有一个压缩任务在跑（${connection.menuAction.action}），等它结束再点`,
        'busy',
      );
    }

    connection.menuAction = { action: requested, startedAt: Date.now() };
    connection.lastUsed = Date.now();
    let result;
    try {
      result = await connection.request(
        'mica/sessionMenu/run',
        { threadId: connection.sessionId, pluginId: SESSION_COMPACT_PLUGIN, action: requested },
        menuTimeoutMs,
      );
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      // 连接没了（显式撤销、销毁、宿主崩溃）：压缩被中途打断，历史可能只写了一半。
      if (connection.closed) {
        return deny('connection_closed', `${label}被中断：执行端的会话宿主已关闭，请核对会话历史`, 'cancelled');
      }
      if (error instanceof RequestTimeoutError) {
        // 超时 = 不知道它收没收到 / 做没做完。此时**不能**报成功，也不能自动重发。
        return deny(
          'timeout',
          `${label}超时（${Math.round(menuTimeoutMs / 1000)}s 没有回话）：结果未知，先看会话历史是否已经压过，再决定要不要重试`,
          'unknown',
        );
      }
      return deny('menu_failed', `${label}请求失败：${detail}`, 'error');
    } finally {
      connection.menuAction = null;
      connection.lastUsed = Date.now();
    }

    const record = result && typeof result === 'object' ? result : null;
    if (!record || typeof record.ok !== 'boolean') {
      return deny('unknown_result', `${label}的结果无法识别（宿主没有回报 ok），没有按成功处理`, 'unknown');
    }
    const pluginMessage = typeof record.message === 'string' ? record.message.trim() : '';
    if (record.ok !== true) {
      const hostError = typeof record.error === 'string' ? record.error.trim() : '';
      return deny('host_declined', hostError || pluginMessage || `${label}没有执行（插件不可用或动作被拒）`, 'error');
    }

    // 结果分类由插件给、宿主原样带回。`busy` / `declined` / `skipped` 都**不是成功**；
    // 没有分类（旧宿主、被丢掉的回包）也不按消息文本猜——一律按结果未知处理。
    const outcome = typeof record.outcome === 'string' ? record.outcome.trim() : '';
    const code = typeof record.code === 'string' ? record.code.trim() : '';
    if (!MENU_OUTCOMES.has(outcome)) {
      return deny(
        'unknown_outcome',
        `${label}没有可识别结果${outcome ? `（宿主回了 ${outcome}）` : '（宿主没有回报 outcome）'}，不按成功处理`,
        'unknown',
      );
    }
    if (outcome !== 'success') {
      return {
        ok: false,
        outcome,
        code,
        message: pluginMessage || `${label}没有完成（${outcome}）`,
        action: requested,
        sessionId,
      };
    }
    return {
      ok: true,
      outcome,
      code,
      message: pluginMessage || `${label}完成`,
      action: requested,
      sessionId,
    };
  }

  /**
   * 在这台机器上跑一次 `mica commit`。
   *
   * 只用本机运行时（与常驻宿主同一个解析结果）；命令是固定 argv
   * `commit --format json --dir <cwd>` 且 `shell:false`，目录名不会被再解释；环境整份
   * 继承，B 的插件名单、模型与 push 配置原样生效。
   *
   * 成功消息带 hash 与是否已推送；`push_failed` 也带已落地的 hash（提交已经发生，只需
   * 修好远程再 push）。与 `compact` 一样返回 `{ ok, message, ... }` 而不抛错。
   */
  async function commit(cwd, { sessionId, signal } = {}) {
    const raw = typeof cwd === 'string' ? cwd.trim() : '';
    if (!raw) {
      // 空目录会被 `resolveHostCwd` 解析成**插件宿主自己的** cwd：那提交的是另一份仓库。
      return { ok: false, outcome: 'error', code: 'bad_directory', message: '缺少要提交的工作目录' };
    }
    const directory = resolveHostCwd(raw);
    let usable = false;
    try {
      usable = statSync(directory).isDirectory();
    } catch {
      usable = false;
    }
    if (!usable) {
      return { ok: false, outcome: 'error', code: 'bad_directory', message: `工作目录不存在或不是目录：${directory}` };
    }
    if (signal?.aborted) {
      return { ok: false, outcome: 'cancelled', code: 'aborted', message: '提交已取消（还没有开始）' };
    }
    // Git runs outside the session host. A cached menu can outlive a session move or deletion.
    if (sessionId) {
      const identity = readMachineIdentity(machinePath);
      if (!identity || !readWorkspaceSession({ sessionId, cwd: directory, machineId: identity.id, store: sessionStore })) {
        return {
          ok: false,
          outcome: 'error',
          code: 'session_unavailable',
          message: '执行端无法确认这条会话仍属于所选项目，请从「设备」重新选择。',
        };
      }
    }
    const command = typeof executable === 'function' ? executable() : executable;
    if (!command) {
      return {
        ok: false,
        outcome: 'error',
        code: 'no_runtime',
        message: '这台电脑上找不到 Mica 运行时，无法提交',
      };
    }
    const args = ['commit', '--format', 'json', '--dir', directory];
    let child;
    try {
      child = spawnImpl(command, args, {
        cwd: directory,
        // 原样继承这台机器的环境：插件名单、模型配置、push 开关都在里面。
        env: { ...(env ?? process.env) },
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return { ok: false, outcome: 'error', code: 'spawn_failed', message: `无法启动 Mica 运行时：${detail}` };
    }
    logger?.info?.('remote.host.commit', { cwd: directory, command });

    const result = await new Promise((resolveResult) => {
      // 输出是字节流：中文提交说明可能跨 chunk，逐块 toString 会劈成 Replacement Character。
      const decoder = new StringDecoder('utf8');
      const errDecoder = new StringDecoder('utf8');
      let stdout = '';
      let stderr = '';
      let settled = false;
      let timer = null;
      let killTimer = null;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        signal?.removeEventListener?.('abort', onAbort);
        resolveResult(value);
      };
      // SIGKILL 兜底要活到进程真的退出：结果已经报出去了，也不能留一个还在写提交的进程。
      const kill = () => {
        try {
          child.kill('SIGTERM');
        } catch {
          /* 已经退出了 */
        }
        if (killTimer) return;
        killTimer = setTimeout(() => {
          killTimer = null;
          try {
            child.kill('SIGKILL');
          } catch {
            /* 已经退出了 */
          }
        }, KILL_ESCALATION_MS);
        killTimer.unref?.();
      };
      function onAbort() {
        // 先落结果再停进程：`kill()` 可能同步触发 close，那会被当成「没读到结果」。
        finish({
          ok: false,
          outcome: 'cancelled',
          code: 'aborted',
          message: '提交已取消；如果已经开始写提交，请用 git status / git log 核对后再继续',
        });
        kill();
      }
      timer = setTimeout(() => {
        finish({
          ok: false,
          outcome: 'unknown',
          code: 'timeout',
          message: `提交超时（${Math.round(commitTimeoutMs / 1000)}s 没有结束）：结果未知，可能已经提交或只写了一部分，请先用 git log / git status 核对再重试`,
        });
        kill();
      }, commitTimeoutMs);
      timer.unref?.();
      child.stdout?.on('data', (chunk) => {
        stdout = `${stdout}${decoder.write(chunk)}`.slice(-COMMIT_OUTPUT_LIMIT);
      });
      child.stderr?.on('data', (chunk) => {
        stderr = `${stderr}${errDecoder.write(chunk)}`.slice(-STDERR_TAIL);
      });
      child.on('error', (error) => {
        finish({
          ok: false,
          outcome: 'error',
          code: 'spawn_failed',
          message: `无法启动 Mica 运行时：${error instanceof Error ? error.message : String(error)}`,
        });
      });
      child.on('close', (code) => {
        if (killTimer) {
          clearTimeout(killTimer);
          killTimer = null;
        }
        finish(commitOutcome({ stdout, stderr, exitCode: code }));
      });
      signal?.addEventListener?.('abort', onAbort, { once: true });
    });
    logger?.info?.('remote.host.commit.done', {
      cwd: directory,
      ok: result.ok,
      code: result.code,
      commitHash: result.commitHash,
    });
    return result;
  }

  /** 关掉一条连接（可以是 conversationId，也可以直接给 connection）；绑定一起清掉。 */
  function close(target) {
    const conversationId =
      typeof target === 'string' ? target : target && typeof target === 'object' ? target.conversationId : '';
    if (!conversationId) return;
    const pending = pendingOpens.get(conversationId);
    if (pending) {
      // 还在握手：记号留给它握完之后自己收尾（进程刚起好就丢，等于没人收）。
      closingDuringOpen.add(conversationId);
      pending.promise.catch(() => {});
    }
    const connection = connections.get(conversationId);
    // 传进来的 connection 已经被换掉了：别拿旧引用关掉新的那条。
    if (typeof target === 'object' && connection && target !== connection) return;
    bindings.delete(conversationId);
    if (!connection) return;
    connections.delete(conversationId);
    connection.close();
  }

  /**
   * 收掉空闲连接。正在跑的一轮、正在等回答的问题、正在跑的压缩都不算空闲。
   *
   * 压缩是这里最容易被误收的一种：它既没有 `activeTurnId`（压缩发生在轮次之外）也没有
   * `ask`（没人被问），跑一趟可能要好几分钟。按「最近活动时间」回收会在压缩中途把进程
   * 杀掉，历史只写一半。
   *
   * 绑定的会话 id 留着：下一次 `open` 必须带 `resumeSessionId` 接回它，不能因为
   * 进程被回收就变成一条新会话。
   */
  function reapIdle(now = Date.now()) {
    for (const [conversationId, connection] of connections) {
      if (connection.activeTurnId || connection.ask || connection.menuAction) continue;
      if (now - connection.lastUsed < idleMs) continue;
      connections.delete(conversationId);
      connection.close();
    }
  }

  function disposeAll() {
    for (const conversationId of pendingOpens.keys()) closingDuringOpen.add(conversationId);
    for (const connection of connections.values()) connection.close();
    connections.clear();
    bindings.clear();
    pendingOpens.clear();
  }

  return {
    open,
    send,
    interrupt,
    answer,
    activity,
    compact,
    commit,
    releaseAskPause,
    close,
    reapIdle,
    disposeAll,
    get(conversationId) {
      return connections.get(String(conversationId ?? '').trim()) ?? null;
    },
    get size() {
      return connections.size;
    },
    get sessionId() {
      return connections.size === 1 ? [...connections.values()][0].sessionId : '';
    },
  };
}
