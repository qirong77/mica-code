/**
 * Codex v2 App Server protocol subset implemented by `mica app-server`.
 *
 * The wire format matches OpenAI Codex's app-server protocol (JSON-RPC style
 * over stdio, one JSON object per line, no `jsonrpc: "2.0"` field):
 *
 *   client -> server:  {"id": 1, "method": "turn/start", "params": {...}}
 *                      {"method": "initialized"}
 *   server -> client:  {"id": 1, "result": {...}}
 *                      {"id": 1, "error": {...}}
 *                      {"method": "turn/started", "params": {...}, "emittedAtMs": 123}
 *
 * Only the subset needed to drive a resident session is implemented. Unknown
 * methods get a JSON-RPC method-not-found error so clients can negotiate.
 */

import type { RuntimePromptInspection } from '@packages/mica-common/promptControls.js';

export type CodexRequestId = number | string;

export type CodexJsonRpcMessage =
  | { id: CodexRequestId; method: string; params?: unknown; trace?: unknown }
  | { method: string; params?: unknown }
  | { id: CodexRequestId; result: unknown }
  | { id: CodexRequestId; error: { code: number; message: string; data?: unknown } };

export function parseCodexLine(line: string): CodexJsonRpcMessage | undefined {
  const value: unknown = JSON.parse(line);
  if (typeof value !== 'object' || value === null) return undefined;
  const message = value as Record<string, unknown>;
  const method = message.method;
  if (typeof method === 'string' && 'id' in message) {
    return {
      id: message.id as CodexRequestId,
      method,
      params: message.params as unknown,
      trace: message.trace as unknown,
    };
  }
  if (typeof method === 'string') {
    return { method, params: message.params as unknown };
  }
  if ('id' in message && 'result' in message) {
    return { id: message.id as CodexRequestId, result: message.result as unknown };
  }
  if ('id' in message && 'error' in message) {
    return {
      id: message.id as CodexRequestId,
      error: message.error as { code: number; message: string; data?: unknown },
    };
  }
  return undefined;
}

export function encodeCodexResponse(id: CodexRequestId, result: unknown): string {
  return `${JSON.stringify({ id, result })}\n`;
}

export function encodeCodexError(id: CodexRequestId, code: number, message: string, data?: unknown): string {
  const error: Record<string, unknown> = { code, message };
  if (data !== undefined) error.data = data;
  return `${JSON.stringify({ id, error })}\n`;
}

export function encodeCodexNotification(method: string, params: unknown, emittedAtMs = Date.now()): string {
  const notification: Record<string, unknown> = { method, params };
  notification.emittedAtMs = emittedAtMs;
  return `${JSON.stringify(notification)}\n`;
}

export const CODEX_ERROR_INVALID_REQUEST = -32600;
export const CODEX_ERROR_METHOD_NOT_FOUND = -32601;
export const CODEX_ERROR_INVALID_PARAMS = -32602;
export const CODEX_ERROR_INTERNAL = -32603;

/** Codex v2 method names this host implements. */
export const CODEX_METHODS = {
  initialize: 'initialize',
  threadStart: 'thread/start',
  threadResume: 'thread/resume',
  turnStart: 'turn/start',
  turnSteer: 'turn/steer',
  turnInterrupt: 'turn/interrupt',
  clientInitialized: 'initialized',
} as const;

/** Notification method names this host emits. */
export const CODEX_NOTIFICATIONS = {
  threadStarted: 'thread/started',
  threadStatusChanged: 'thread/status/changed',
  turnStarted: 'turn/started',
  turnCompleted: 'turn/completed',
  itemStarted: 'item/started',
  itemCompleted: 'item/completed',
  agentMessageDelta: 'item/agentMessage/delta',
  reasoningTextDelta: 'item/reasoning/textDelta',
  commandExecutionOutputDelta: 'item/commandExecution/outputDelta',
  threadTokenUsageUpdated: 'thread/tokenUsage/updated',
  error: 'error',
  warning: 'warning',
} as const;

/**
 * Mica extension notifications (incremental: Codex clients ignore unknown
 * notification method names). The Codex protocol has no queue event, so the
 * desktop app would otherwise never learn that a turn/steer input is waiting
 * at the host for its after_iteration boundary.
 */
export const MICA_QUEUE_NOTIFICATIONS = {
  queued: 'mica/queue/queued',
  dequeue: 'mica/queue/dequeue',
  changed: 'mica/queue/changed',
} as const;

export type MicaQueueItem = {
  id: string;
  text: string;
  /** Runtime origin; only UI inputs have an optimistic desktop message row. */
  source?: 'ui' | 'plugin' | 'command' | 'system';
  queueMode?: 'after_iteration' | 'after_turn' | null;
  /**
   * 这条输入在等什么。缺省是「等当前这一轮的迭代边界」/「等本轮结束」；
   * `compaction` 表示宿主在轮次之外占着会话（插件发起的压缩），压完就自动发出去。
   */
  waitingFor?: 'compaction' | null;
};

/**
 * Mica extension notifications for long-lived host state that outlives a single
 * turn: background shell tasks (`background_tasks` started ones) and
 * subagents (including `run_in_background: true` tasks still running after the
 * parent turn finished). The Codex protocol has no event for either, so the
 * desktop app would otherwise lose the input-above-composer status rows the
 * CLI shows. Both are snapshot pushes: the client replaces its whole list on
 * each update, and the host only emits when the serialized snapshot changed.
 */
export const MICA_TASK_NOTIFICATIONS = {
  backgroundTasksUpdated: 'mica/backgroundTasks/updated',
  subagentTasksUpdated: 'mica/subagentTasks/updated',
  waitTasksUpdated: 'mica/waitTasks/updated',
} as const;

/**
 * Mica extension notifications for persisted conversation display updates.
 * History replacements reload the session; notice updates carry the saved
 * display-only row directly so the client can upsert it without ending a stream.
 */
export const MICA_SESSION_NOTIFICATIONS = {
  historyReplaced: 'mica/sessionHistory/replaced',
  contextUpdated: 'mica/sessionContext/updated',
  /** Payload: { threadId, notice: { role: 'notice', content, displayContent?, title?, variant?, command?, status? }, replace: boolean, noticeIndex: number }. noticeIndex is the derived zero-based slot among composed notice rows, never persisted. */
  noticeUpdated: 'mica/notice/updated',
} as const;

/**
 * Mica extension notification: the host is waiting out the retry delay after a
 * request that did not finish normally, and will re-send the same request
 * (`REQUEST_MAX_RETRIES` in `@packages/mica-agent/core/retry`: 10 retries,
 * 2/4/8/16s then a 30s cap). The Codex protocol has no "retrying" state, and a
 * Codex `error` notification would end the run on the client, so without this
 * the desktop app sits silent during the delays and looks stuck — then only
 * reports the final failure.
 */
export const MICA_TURN_NOTIFICATIONS = {
  retrying: 'mica/turn/retrying',
  /**
   * 模型输出已经结束、宿主已经开始收尾（终态 checkpoint、释放/预热租约、turn:after
   * 插件钩子）。Codex 协议在 `turn/completed` 之前没有别的状态，桌面端靠这条把状态行
   * 从「正在回复」换成「保存结果」——不是终态，收到它时 run 仍然 running。
   */
  finalizing: 'mica/turn/finalizing',
  /**
   * 这一轮是**宿主内部**发起的（插件 `ctx.runtime.submit`），客户端没有为它插过乐观
   * 气泡。带上启动文本，桌面端才能把用户消息补进对话——否则运行中只看到回答，用户消息
   * 要等重新加载会话才出现。
   *
   * 客户端自己发起的轮次不发这条：那边已经有乐观行了。
   */
  input: 'mica/turn/input',
} as const;

/** `MICA_TURN_NOTIFICATIONS.input` payload. */
export type MicaTurnInput = {
  threadId: string | null;
  turnId: string | null;
  /** 展示给用户的那段文本（插件给的 `displayText` 优先）。 */
  text: string;
};

/**
 * Mica extension notification: the resident host changed this session's
 * capability selection. Other windows/tabs showing the same session refresh
 * their panel from it; the selection is per session, not per window.
 */
export const MICA_CAPABILITY_NOTIFICATIONS = {
  updated: 'mica/capabilities/updated',
} as const;

/**
 * Mica extension notification: the host is occupying the session for a maintenance
 * window — idle history compaction, or the model compaction a plugin runs at an
 * iteration boundary inside a turn. Either way the history the user is typing
 * against is being rewritten, so a send during that window would land in the
 * request that is being replaced (or, when compaction is synchronous, just sit in
 * the pipe with no feedback at all). The host therefore announces the window
 * first: the client holds those sends in its own queue (visible, recallable) and
 * replays them once the host reports `active: false`.
 */
export const MICA_HOST_NOTIFICATIONS = {
  maintenance: 'mica/host/maintenance',
} as const;

/** `MICA_HOST_NOTIFICATIONS.maintenance` payload. */
export type MicaHostMaintenance = {
  threadId: string | null;
  active: boolean;
  /** 宿主占着会话做什么：目前只有压缩（空闲压缩与轮内模型压缩同一个原因）。 */
  reason: string;
  /** 给人看的短名词（`active: true` 时才带），客户端拼成「<label>结束后发送」。 */
  label?: string;
};

/**
 * 某个插件的**会话级状态**被面板改写（`mica/sessionState/set`）。
 *
 * 状态存在会话快照的 `pluginState` 里，不进对话历史，压缩不会动它；同一会话的其他
 * 窗口据此刷新，免得一边改完另一边还显示旧内容。
 *
 * 模型在 turn 里写状态不发通知：客户端在本轮结束（`turn/completed`）后本来就会重读。
 */
export const MICA_SESSION_STATE_NOTIFICATIONS = {
  updated: 'mica/sessionState/updated',
} as const;

/** `MICA_SESSION_STATE_NOTIFICATIONS.updated` payload. */
export type MicaSessionStateSnapshot = {
  threadId: string | null;
  pluginId: string;
  value: unknown;
};

/**
 * 插件把一个问题抛给用户、等他点一个选项（`ctx.ask.request`）。
 *
 * 同一时刻一条会话最多只有一个待回答的问题，所以推的是**整份快照**（`ask: null` 表示
 * 已经没人等了），客户端整体替换即可，不必做增量合并。
 *
 * 它与 turn 生命周期无关、也不进 turn 事件缓冲：问题在一次迭代中间提出，答案回来之前
 * 这一轮就停在那里。中途附着上来的页签靠 `chat:is-running` 的 `ask` 字段补上，与任务
 * 快照是同一种做法。
 */
export const MICA_ASK_NOTIFICATIONS = {
  updated: 'mica/ask/updated',
} as const;

export type MicaAskOption = {
  id: string;
  label: string;
  description?: string;
};

/** 一个待回答的问题。 */
export type MicaAskPending = {
  /** 回答时带回来，用来核对「点的还是不是这一道」。 */
  id: string;
  pluginId: string;
  title: string;
  detail?: string;
  options: MicaAskOption[];
  multiple?: boolean;
  /** 提问统一画在输入框上方；保留字段以明确 wire payload 的呈现契约。 */
  presentation: 'dock';
  /**
   * 客户端该画哪几个元素。
   *
   * 由宿主按插件给出的开关与数据推导好，界面照着画就行——把「有没有说明」「要不要
   * 确认按钮」这类判断留在插件侧，界面才不会因为缺一个字段而多画一个空行。
   */
  display: MicaAskDisplay;
  /**
   * 不等答案的提问：插件发出去就继续跑，用户什么时候点都行。
   *
   * 界面据此换语气（「需要你确认」而不是「正在等你」），也不再宣称这一轮卡在这里。
   */
  passive?: boolean;
  /** 会话列表里那句提示（「等你选方案」）。 */
  summary: string;
  askedAt: string;
  /** 本次提问配置的总等待时长，供客户端展示倒计时。 */
  timeoutMs: number;
  /** 从 `timeoutUpdatedAt` 起尚未消耗的等待时长。 */
  timeoutRemainingMs: number;
  /** 用户正在编辑自由输入时暂停超时。 */
  timeoutPaused: boolean;
  /** `timeoutRemainingMs` 的时间基准。 */
  timeoutUpdatedAt: string;
};

export type MicaAskDisplay = {
  /** 左侧的问号徽标。 */
  icon: boolean;
  /** 标题右侧的「2 个方案 · 单选」。 */
  meta: boolean;
  /** 补充说明那一段。 */
  detail: boolean;
  /** 选项列表。单独一个选项也可以只当成一个确认按钮。 */
  options: boolean;
  /** 自由输入框。恒为 `true`：它没有开关，界面照着画即可。 */
  input: true;
  /** 底部「确定」。单选且点一下就提交时不需要它。 */
  confirm: boolean;
  /** 底部的「已选 A · 转账」与快捷键提示。 */
  hint: boolean;
  /** 右上角关闭（取消）。 */
  dismiss: boolean;
};

export type MicaAskSnapshot = {
  threadId: string | null;
  /** `null`：现在没有在等的问题（已回答 / 超时 / 被中止）。 */
  ask: MicaAskPending | null;
};

/** `MICA_METHODS.askAnswer` 的载荷。 */
export type MicaAskAnswerParams = {
  askId: string;
  optionIds?: string[];
  custom?: string;
  /**
   * 用户直接关掉这道题（没选任何东西）。
   *
   * 与「选了空」不同：阻塞中的工具会拿到 `cancelled` + `reason: 'cancelled'`，自己决定
   * 是停下来还是按推荐项继续；被动提问则只是把卡片收掉。
   */
  cancelled?: boolean;
};

/** 用户正在提问卡片的自由输入框里编辑。 */
export type MicaAskActivityParams = {
  askId: string;
  active: boolean;
};

export const MICA_PLUGIN_SETTINGS_NOTIFICATIONS = {
  updated: 'mica/pluginSettings/updated',
} as const;

/**
 * `mica/pluginSettings/get` 的载荷：一个插件的会话级设置。
 *
 * `fields` 只包含清单里标了 `perSession` 的项，`values` 是**生效值**（会话覆盖 >
 * 全局设置 > 字段默认值），`overrides` 只含本会话真正改过的键——界面据此显示
 * 「跟随默认 / 本会话已改」。
 */
export type MicaPluginSessionSettings = {
  pluginId: string;
  name: string;
  description?: string;
  fields: {
    key: string;
    label: string;
    type: 'text' | 'password' | 'textarea' | 'select' | 'number' | 'switch' | 'directories';
    description?: string;
    placeholder?: string;
    options?: { value: string; label: string }[];
    default?: string;
    required?: boolean;
    format?: 'url' | 'number';
    min?: number;
    max?: number;
    step?: number;
    unit?: string;
    pattern?: string;
    patternMessage?: string;
  }[];
  values: Record<string, string>;
  overrides: Record<string, string>;
  /** 这个插件在会话里有可打开的面板时给出标题；界面据此画「打开面板」。 */
  panel?: { label: string } | null;
};

/** `MICA_CAPABILITY_NOTIFICATIONS.updated` payload. */
export type MicaCapabilitiesSnapshot = {
  threadId: string | null;
  disabledSkills: string[];
  disabledTools: string[];
  disabledMcpServers: string[];
};

/** Plugin attribution from this session host's live registries and setup report. */
export type MicaRuntimePluginCapability = {
  id: string;
  name: string;
  status: string;
  error?: string;
  toolNames: string[];
  skillNames: string[];
  promptSectionIds: string[];
};

export type MicaRuntimeToolCapability = {
  name: string;
  description: string;
  readOnly: boolean;
  source: string;
  pluginId?: string;
  mcpServer?: string;
  parameters: { name: string; type: string; required: boolean; description: string }[];
  group: { key: string; label: string } | null;
  inputSchema: unknown;
};

/** Additional fields on the existing `mica/capabilities/get` response. */
export type MicaRuntimeCapabilityInspection = {
  prompt: RuntimePromptInspection;
  plugins: MicaRuntimePluginCapability[];
  mcpTools: MicaRuntimeToolCapability[];
};

/** `MICA_TURN_NOTIFICATIONS.retrying` payload. */
export type MicaTurnRetrying = {
  threadId?: string;
  turnId: string | null;
  /** 1-based number of the attempt that is about to start. */
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  /** Message of the failure that triggered this retry. */
  error: string;
};

/**
 * Mica extension requests (client -> host). The Codex protocol has no request
 * for these, so the desktop app needs Mica-specific ones:
 *
 * - `mica/turn/editMessage`: the Codex protocol can only append turns, so an
 *   "edit a message that was already sent" affordance (the desktop app's
 *   double-click editor) needs a way to truncate the conversation first. The
 *   message is located by its (whitespace-folded) text — persisted histories
 *   carry no per-message id — then truncated together with everything after it,
 *   saved, and rerun with the edited text.
 * - `mica/backgroundTasks/kill` / `mica/backgroundTasks/output`: long-lived
 *   background shell tasks are owned by the host process, so stopping one or
 *   reading its output can only go through it.
 * - `mica/subagentTasks/detail` / `mica/subagentTasks/kill`: subagent records
 *   (prompt, streamed timeline, result, usage) live in the host's
 *   `SubagentTaskManager` and are never persisted, so the desktop's detail modal
 *   reads them from the host.
 * - `mica/session/rename`: the resident host owns persisted session state and writes it
 *   from its in-memory snapshot, so renaming while a turn runs (or while the host
 *   is merely idle but still alive) has to go through it — a client-side
 *   read-modify-write would be overwritten by the host's next save.
 *
 * Codex clients never send them; the host answers unknown methods with
 * method-not-found, so a Codex driver is unaffected.
 */
export const MICA_METHODS = {
  editMessage: 'mica/turn/editMessage',
  /**
   * 用户在输入框里敲了字（不是提交）。客户端节流后发，宿主把它变成 `input:activity`
   * 运行期事件：插件据此判断「会话空闲了很久，这个人回来了」。
   *
   * 没有它，插件只能在一次模型请求里才知道用户又要说话了——那时候压缩已经来不及省下
   * 这一次请求的开销。
   */
  inputActivity: 'mica/input/activity',
  /**
   * 用户把焦点放回了输入框（还没开始敲字）。客户端在获得焦点时发，宿主把它变成
   * `input:focus` 运行期事件：需要「下一轮请求之前先做准备」的插件靠它提前一步，
   * 不必等第一个按键——用户点进来往往就是马上要说话。
   *
   * 轮次运行中不发（客户端知道自己没在跑才发）：那时候宿主忙着写会话，压缩没有间隙。
   */
  inputFocus: 'mica/input/focus',
  /** Pull a queued (after_iteration) input back out of the host's single slot
   * so the client can restore it to its composer — the CLI's shift + ←. */
  queueRecall: 'mica/queue/recall',
  /**
   * Freeze the queued input so an iteration boundary cannot inject it while the
   * client moves it back into the composer. Without it, clicking "re-edit" on a
   * queued message races the boundary and sends the text the user is editing.
   * `held: false` releases the hold (`params: { clientMessageId, held }`).
   */
  queueHold: 'mica/queue/hold',
  /**
   * Abort a turn that is blocked in a wait/background-task path, then start a
   * fresh turn only after the old turn has saved its interrupted history.
   * Unlike `turn/steer`, this never injects into an in-flight provider request.
   */
  interruptAndStart: 'mica/turn/interruptAndStart',
  killBackgroundTask: 'mica/backgroundTasks/kill',
  backgroundTaskOutput: 'mica/backgroundTasks/output',
  subagentTaskDetail: 'mica/subagentTasks/detail',
  killSubagentTask: 'mica/subagentTasks/kill',
  restartSubagentTask: 'mica/subagentTasks/restart',
  renameSession: 'mica/session/rename',
  /**
   * 切换本会话的工作目录（页面右下角那个项目路径）。宿主自己 `process.chdir` 并按新
   * 目录落盘，所以下一轮起的工具、prompt 里的 cwd 与磁盘上那份一起变。
   *
   * 不能由页面直接改会话快照：保存时 cwd 取自 `process.cwd()`，下一轮会把它覆盖回去。
   * 运行中（这一轮已经在旧目录里跑）拒绝，客户端如实告诉用户等这一轮结束。
   */
  sessionCwd: 'mica/session/cwd',
  /** Read the session's capability selection plus the full skill/tool/MCP catalog. */
  capabilitiesGet: 'mica/capabilities/get',
  /**
   * Replace the session's capability selection (skills / tools / MCP servers).
   * The resident host applies it and a `mica/capabilities/updated` notification
   * tells every client that has this session open.
   */
  capabilitiesSet: 'mica/capabilities/set',
  /**
   * 读某个插件在本会话里的状态（会话快照的 `pluginState[pluginId]`）。
   *
   * 通用入口：内核不理解具体插件，也不知道那份 JSON 的形状；插件的桌面卡片读写它，
   * 与插件自己的 `ctx.sessionState` 是同一份。
   */
  sessionStateGet: 'mica/sessionState/get',
  /**
   * 改写某个插件在本会话里的状态。运行中也可以写：它不影响在途请求。
   * 落盘后其他窗口经 `mica/sessionState/updated` 同步。
   */
  sessionStateSet: 'mica/sessionState/set',
  /**
   * 回答一个待回答的问题（`ctx.ask.request` 抛出、经 `mica/ask/updated` 推给页面）。
   *
   * 请求本身立刻回包：它只是把答案交给那个正在等的工具，工具随后在同一次迭代里继续，
   * 不发起新的 turn。`askId` 对不上（已经超时或被中止）时回 `{ ok: false }`，页面据此
   * 把那张卡片收掉——用户点的可能是一个已经没人等的问题。
   */
  askAnswer: 'mica/ask/answer',
  /** 暂停 / 恢复提问卡片的超时倒计时，不会开始新一轮。 */
  askActivity: 'mica/ask/activity',
  /**
   * 读本会话的插件设置：哪些插件声明了可按会话覆盖的项、每项的字段描述、
   * 全局默认值、本会话已覆盖的值。
   *
   * 通用入口：内核不理解具体插件，界面按返回的字段描述渲染。
   */
  pluginSettingsGet: 'mica/pluginSettings/get',
  /**
   * 覆盖本会话的某几个插件设置项（值为 null 表示退回跟随全局）。
   * 落盘后其他窗口经 `mica/pluginSettings/updated` 同步。
   */
  pluginSettingsSet: 'mica/pluginSettings/set',
  /**
   * 对话右侧的插件面板：读视图 / 转发一个动作。
   *
   * 页面是构建期打的包，用户插件没有前端模块，所以插件要往页面上放东西只能「插件给数据、
   * 宿主画出来」。视图与动作都落在插件自己的处理器里，宿主不认识任何具体插件。
   *
   * 两个方法都返回 `{ ok, pluginId, view }`：动作之后顺带回一份新视图，页面不需要再取一次。
   */
  pluginPanelView: 'mica/pluginPanel/view',
  pluginPanelAction: 'mica/pluginPanel/action',
  /**
   * 会话菜单里的插件动作（清单 `desktop.sessionMenu` + `ctx.sessionMenu.register()`）。
   *
   * 参数是 `{ pluginId, action, threadId? }`：`threadId` 指名要动哪条会话，带了就必须是
   * 宿主正在服务的那条；远程会话宿主（`app-server --session-menu-host`）必填——同一个
   * 客户端手里可能有好几条会话，不指名就可能压错一条。桌面端不传，就是当前页签那条。
   *
   * 返回 `{ ok, pluginId, outcome?, code?, copyText?, message? }`：`outcome` / `code` 是
   * 插件自己的 `OperationOutcome`，原样带回给调用方分派（远程客户端据此判断 `busy` 稍后
   * 再点、`declined` 换一条路）；`copyText` 由页面写进剪贴板——插件进程里没有剪贴板，
   * 也不该为三个平台各调一次系统命令。动作不在清单里时回 `{ ok: false, error }`。
   */
  pluginSessionMenuRun: 'mica/sessionMenu/run',
  /**
   * 本机控制通道上的「附着」：另一条进程（桌面运行时）连到这个宿主，接管它的显示与
   * 操作。只在本地 socket 上使用（stdio 客户端不需要）。
   *
   * 它不开始新会话、不重读会话、也不改变宿主的任何状态：只回当前线程快照、这一轮是否
   * 在跑、起始信息，以及当前这一轮的**通知重放**——后来的客户端因此能重建从本轮开始
   * 到现在的完整事件流，而不是从半截文字开始。
   */
  attachHost: 'mica/host/attach',
} as const;

/** `mica/host/attach` 响应里的一条通知（与宿主发出的同形，补上发出时刻）。 */
export type MicaHostAttachReplayEntry = {
  method: string;
  params: unknown;
  emittedAtMs: number;
};

/** `mica/host/attach` 的响应载荷（除 thread 快照外的字段见 `HostContext` 的说明）。 */
export type MicaHostAttachSnapshot = {
  sessionId: string | null;
  running: boolean;
  turnId: string | null;
  /** 这一轮展示给用户的输入文本（与 `mica/turn/input` / 会话里的用户行同源）。 */
  prompt: string | null;
  /** 这一轮的开始时刻（Unix ms，与 `turn/started` 的 emittedAtMs 一致）。 */
  startedAt: number | null;
  role?: string;
  cwd?: string;
  parentSessionId?: string;
  /** 本轮开始以来的通知重放；按顺序喂给同一套通知处理即可还原当前界面。 */
  replay: MicaHostAttachReplayEntry[];
};

export type MicaEditMessageParams = {
  /** Original text of the message being edited (matched against user messages). */
  prompt: string;
  /** Replacement text; runs as the new turn's input. */
  text: string;
  /**
   * 1-based index counting matching user messages from the end, for sessions
   * where the same text was sent more than once. Defaults to 1 (the newest).
   */
  occurrenceFromEnd?: number;
  model?: string;
  effort?: string;
};

export type MicaBackgroundTaskItem = {
  id: string;
  command: string;
  cwd: string;
  shell: string;
  status: 'starting' | 'running' | 'finished' | 'killed' | 'failed' | 'unknown_exited';
  startedAt: string;
  finishedAt?: string | null;
  exitCode?: number | null;
  signal?: string | null;
};

export type MicaSubagentTaskItem = {
  taskId: string;
  parentTaskId?: string | null;
  subagentType: string;
  description: string;
  status: 'running' | 'completed' | 'partial' | 'failed' | 'killed';
  /** 被中断收尾（点停止 / 宿主关闭 / 上一轮中止）：还留在列表里，可以重启。 */
  interrupted?: boolean;
  startedAt: string;
  finishedAt?: string | null;
  activities?: { id: string; summary: string; toolName?: string; startedAt: string }[];
};

/**
 * One `wait_for` call that is still waiting (see
 * `packages/mica-tools/waitFor/registry.ts`). The record lives in the host
 * process, so this snapshot is the only way the desktop app can show what a
 * turn is waiting on — a long wait otherwise looks like a frozen tool row.
 * A record only exists while a `wait_for` call is live, so the status is
 * always `waiting`.
 */
export type MicaWaitTaskItem = {
  id: string;
  kind: 'task' | 'process' | 'file' | 'command' | 'http' | 'port' | 'duration';
  /** Human-readable condition, e.g. `/tmp/out.txt changed`. */
  label: string;
  /**
   * Optional one-line reason for the wait (`wait_for`'s `reason`), shown on the
   * dock row ahead of `label` — a `duration` wait's label is just "等待 50s"
   * and says nothing about why the turn is waiting.
   */
  reason?: string;
  status: 'waiting';
  startedAt: string;
  /** Polls made so far; cheap progress signal for a long wait. */
  polls: number;
  /** Latest observation (or the latest poll error). */
  detail?: string;
};

export type MicaKillBackgroundTaskParams = {
  taskId: string;
  /** Milliseconds to wait before escalating to SIGKILL; the host defaults it. */
  forceAfterMs?: number;
};

export type MicaKillBackgroundTaskResult = {
  ok: boolean;
  message: string;
  stillRunning?: boolean;
};

export type MicaBackgroundTaskOutputParams = {
  taskId: string;
  /** Read the last N bytes instead of the head; the host clamps it to its own cap. */
  tailBytes?: number;
};

export type MicaBackgroundTaskOutputResult = {
  ok: boolean;
  message?: string;
  /** Cleaned output (Mica bookkeeping markers stripped, no ANSI). */
  content: string;
  /** Total size of the task's output file, so the client can show what it is not seeing. */
  size: number;
  start: number;
  end: number;
  /**
   * Current projection of the task. The periodic snapshot only carries running
   * tasks, so a client showing a task's output would otherwise lose the status
   * (and the exit code) the moment it finishes.
   */
  task?: MicaBackgroundTaskItem | null;
};

/** One streamed step of a subagent's own activity, in the order it happened. */
export type MicaSubagentTimelineEntry = {
  id: string;
  kind: 'thinking' | 'text' | 'tool' | 'tool_result';
  /** Thinking/text content, tool arguments, or the tool result. */
  text: string;
  toolName?: string;
  at: string;
};

export type MicaSubagentUsageSummary = {
  records: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  totalTokens: number;
};

/**
 * One subagent task as the desktop's detail modal needs it. The periodic
 * `mica/subagentTasks/updated` snapshot stays lean (no transcript); this is
 * fetched on demand while a detail modal is open.
 */
export type MicaSubagentTaskDetail = {
  taskId: string;
  parentTaskId?: string | null;
  subagentType: string;
  description: string;
  status: 'running' | 'completed' | 'partial' | 'failed' | 'killed';
  /** 被中断收尾（点停止 / 宿主关闭 / 上一轮中止）：还留在列表里，可以重启。 */
  interrupted?: boolean;
  startedAt: string;
  finishedAt?: string | null;
  model?: string;
  effort?: string;
  maxTurns?: number;
  contextMode?: string;
  writeMode?: string;
  ownedPaths?: string[];
  contextFiles?: string[];
  prompt?: string;
  result?: string;
  error?: string;
  usage?: MicaSubagentUsageSummary;
  timeline?: MicaSubagentTimelineEntry[];
  /** True once older timeline entries were dropped to bound the record. */
  timelineTruncated?: boolean;
};

export type MicaSubagentTaskDetailParams = {
  taskId: string;
};

export type MicaSubagentTaskDetailResult = {
  ok: boolean;
  message?: string;
  task?: MicaSubagentTaskDetail;
};

export type MicaKillSubagentTaskParams = {
  taskId: string;
};

export type MicaKillSubagentTaskResult = {
  ok: boolean;
  message: string;
};

export type CodexTurnStatus = 'completed' | 'interrupted' | 'failed' | 'inProgress';
export type CodexThreadStatus = 'notLoaded' | 'idle' | 'systemError' | { active: { activeFlags: string[] } };

export type CodexTurnError = {
  message: string;
  codexErrorInfo?: unknown;
  additionalDetails?: string | null;
};

export type CodexTurn = {
  id: string;
  items: CodexThreadItem[];
  itemsView: 'notLoaded' | 'summary' | 'full';
  status: CodexTurnStatus;
  error?: CodexTurnError | null;
  startedAt: number | null;
  completedAt: number | null;
  durationMs: number | null;
};

export type CodexThreadItem =
  | { type: 'userMessage'; id: string; clientId?: string | null; content: CodexUserInput[] }
  | { type: 'agentMessage'; id: string; text: string; phase?: string | null }
  | { type: 'reasoning'; id: string; summary?: string[]; content?: string[] }
  | {
      type: 'commandExecution';
      id: string;
      command: string;
      /** Mica tool display text (onToolUseDisplayText), so clients render the
       * same tool-call summary as the CLI instead of re-deriving it. */
      displayText?: string | null;
      cwd: string;
      status: 'pending' | 'inProgress' | 'completed' | 'error' | 'cancelled' | 'interrupted';
      aggregatedOutput?: string | null;
      exitCode?: number | null;
      durationMs?: number | null;
    }
  | { type: 'fileChange'; id: string; changes: unknown[]; status: string };

export type CodexUserInput =
  | { type: 'text'; text: string; textElements?: unknown[] }
  | { type: 'image'; url: string; detail?: string | null }
  | { type: 'localImage'; path: string; detail?: string | null };

export type CodexThread = {
  id: string;
  status: CodexThreadStatus;
  cwd: string;
  createdAt: number;
  updatedAt: number;
  recencyAt: number | null;
  path?: string | null;
  cliVersion: string;
  source: string;
  modelProvider: string;
  model?: string | null;
  name?: string | null;
  turns?: CodexTurn[];
};

export type CodexTokenUsageBreakdown = {
  total_tokens: number;
  input_tokens: number;
  cached_input_tokens: number;
  cache_write_input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens: number;
};

export type CodexThreadTokenUsage = {
  total: CodexTokenUsageBreakdown;
  last: CodexTokenUsageBreakdown;
  model_context_window: number | null;
};
