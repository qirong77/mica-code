import type { CommandRegistry } from '@packages/mica-commands/index.js';
import type { Disposable } from '@packages/mica-common/index.js';
import type { RuntimeEventBus, RuntimePluginQueue, SubmitOptions, SubmitResult } from '@packages/mica-runtime/index.js';
import type { MicaTool } from '@packages/mica-tools/index.js';
import type { PluginToolDescriptor } from '@packages/mica-tools/index.js';
import type { MicaUiConversationMessage } from '@packages/mica-ui/index.js';
import type { HookRegistry } from './HookRegistry.js';
import type { ServiceContainer } from './ServiceContainer.js';
import type {
  PluginAgentUsage,
  PluginIdleCompactOptions,
  PluginIdleCompactOutcome,
  PluginIterationRewriter,
  PluginMaintenanceWindow,
} from './PluginAgent.js';
import type { PluginBackgroundApi } from './PluginBackground.js';
import type { PluginPromptSection } from './PluginPrompt.js';
import type { PluginSessionStateApi } from './PluginSessionState.js';
import type { PluginDataApi } from './PluginData.js';
import type { PluginSessionSettingsApi } from './PluginSessionSettings.js';
import type { PluginSubagentApi } from './PluginSubagents.js';
import type { PluginModelsApi } from './PluginModels.js';
import type { PluginLlmApi } from './PluginLlm.js';
import type { PluginHealthStore } from './PluginHealth.js';
import type { PluginOperations } from './PluginOperations.js';
import type { PluginStatusFile } from './PluginStatus.js';
import type { PluginSettingIssue, PluginSettingValues } from './PluginSettings.js';
import type { PluginActionHandler } from './PluginActions.js';
import type { PluginAskApi } from './PluginAsk.js';
import type { PluginDesktopApi, PluginSkillsApi } from './PluginDesktop.js';
import type { PluginSessionMenuApi } from './PluginSessionMenu.js';
import type React from 'react';

export type PluginStatusItem = {
  id: string;
  component: React.ComponentType;
};

export type PluginToolRegistrationOptions = {
  icon?: string;
  primaryAgentOnly?: boolean;
  /**
   * 这条工具由哪条 skill 打开：会话里还没加载过那条 skill 时，工具不进工具列表。
   *
   * 给「不常用、但一用就要一串约定」的能力（受控浏览器、桌面操作、真实终端）用：每轮都
   * 带着一整份工具定义是纯开销。工具照常注册并出现在能力目录里。即使 skill 默认不进索引，
   * 按名加载后工具也会出现在接下来的请求里。
   */
  skill?: string;
  /**
   * 这条工具的会话条件：返回 false 时它不进本轮工具列表（工具照常注册、照常出现在能力目录里）。
   *
   * 判定在会话侧按当前会话求值，`owner` 与 `ctx.sessionState` 的 owner 同一口径（TUI 里就是
   * 当前 agent，app-server 里是唯一条会话）。给「选了某个模式 / 开了某项会话设置后才该让
   * 模型看到的工具」用——例如 Thread 的两个工具只在会话绑定了 Thread 后才注入。
   */
  available?: (owner?: unknown) => boolean;
  /** 宿主由 PluginManager 注入，插件无需声明。 */
  group?: { key: string; label: string };
};

export type PluginFileMentionItem = {
  path: string;
  label?: string;
  description?: string;
  labelHighlights?: number[];
};

export type PluginFileMentionProvider = (query: string) => Promise<PluginFileMentionItem[]>;

/** 插件看到的会话身份：改名要用到的三样东西。 */
export type PluginSessionInfo = {
  id: string;
  title: string;
  /** `manual` 表示用户手动改过标题，插件的自动改名不应覆盖它。 */
  titleSource?: 'derived' | 'auto' | 'manual';
  /**
   * 会话的工作目录（绝对路径）。
   *
   * 会话切目录（`/cd`、resume 到会话自己的目录）会改变它，所以插件应当每次读，
   * 不要缓存成进程启动时的 cwd。按工作区归档的插件（统计等）靠它区分项目。
   */
  cwd?: string;
  /**
   * 这条会话正在使用的角色名（`$MICA_HOME/role/<name>.md`，`default` 是内置的）。
   *
   * 需要在旁问里带上「主流程以谁的规则在回答」的插件读它，再自己取角色正文；
   * 与 `/role` 切换同步，不要在插件里缓存成启动时的值。
   */
  role?: string;
  /**
   * 派生它的那条会话 id（会话快照顶层 `parentSessionId`），空表示这是一条顶层会话。
   *
   * 子会话靠它知道自己是被派出来干活的，而不是用户直接开的那条；要回报「我挂在谁
   * 下面」或据此调整行为时读它，不要自己猜。
   */
  parentSessionId?: string;
  /**
   * 这条会话正在用的服务商 id 与模型。
   *
   * 与会话配置一样每轮可能变（`/model`、桌面端选择器），所以每次读，不要缓存。
   * 需要「把这条会话原样描述出来」的插件（导出、记录、排障）读它，不必自己去猜配置来源。
   */
  provider?: string;
  model?: string;
};

/**
 * 插件往会话里追加一条 notice。
 *
 * notice 只属于界面：它落在会话的对话消息里（跟着会话保存、resume 后还在），但
 * **不进 provider history**，模型看不到它。所以它是插件汇报长期结果的地方——
 * 不要用 `ui.showMessage`（那是一条几秒后消失的提示条）代替。
 */
export type PluginNoticeOptions = {
  /** 桌面回执的可选短结论；content 保存完整正文，TUI 直接显示正文。 */
  displayContent?: string;
  /** 普通回执的纯文本展示标题。不影响 command 的同槽更新。 */
  title?: string;
  /** 归到哪条命令下；同一个 `command` 的 running notice 会被下一条替换。 */
  command?: string;
  status?: 'running' | 'success' | 'warning' | 'error' | 'info';
  /**
   * `command_panel` 把内容固定在输入框上方（运行中的进度），收尾时发一条不带
   * surface 的同 `command` notice 就把它撤掉并落进对话。
   */
  surface?: 'conversation' | 'command_panel';
  variant?: 'commit' | 'config' | 'compact' | 'digest' | 'error';
  /** 写进哪条会话；不传就是当前会话。句柄来自 `ctx.session` 的 owner。 */
  owner?: unknown;
  /**
   * 同一个 `command` 只留最新这一条：写上它，之前那条会自动消失。
   *
   * 用于**状态**类 notice（「压缩到了多大」「同步到第几页」）——它描述的是「现在怎样」，
   * 不是「发生了什么」，留着一串旧结论只会把对话顶掉。记录事件、每次都要留痕的结果
   * （命令输出、提交结果）不要用它。
   */
  replace?: boolean;
};

export type PluginSessionRenameOptions = {
  /** `turn:after` 事件里的 owner；不给就是当前会话。 */
  owner?: unknown;
  /** 默认 `auto`。`manual` 只有用户显式操作（`/rename`、桌面重命名）才该用。 */
  source?: 'auto' | 'manual';
};

/**
 * A bounded, read-only view of a persisted session for plugins that need
 * cross-session context (for example, a workspace overview tool). The host decides
 * which sessions are eligible and never exposes provider messages here; this
 * is the same UI-facing conversation projection available on the current
 * session.
 */
export type PluginHistoricalSession = PluginSessionInfo & {
  createdAt: string;
  updatedAt: string;
  turnState: 'running' | 'completed' | 'aborted' | 'error';
  messages: MicaUiConversationMessage[];
  /**
   * 这条会话里跑过的工具调用（参数与结果都已按预算截断），按发生顺序。
   *
   * 与 `messages` 分开而不是塞进消息块：消息是 UI 视角的「谁说了什么」，工具调用是
   * 「它做了什么」——两件事的读者和截断预算都不一样。位置用 `afterUserMessages` 给出，
   * 读的一方据此把它折回对应的轮次（见 `plugins/session-inspect`）。
   *
   * 宿主可以不提供（老宿主、只为列表读元信息的路径），缺失表示这条会话没有可读的工具记录。
   */
  toolCalls?: PluginHistoricalToolCall[];
};

/** The metadata half of a persisted session. Listing children must not load every transcript. */
export type PluginHistoricalSessionInfo = Omit<PluginHistoricalSession, 'messages' | 'toolCalls'>;

/**
 * 一次工具调用：谁、带什么参数、拿到什么结果。
 *
 * 三个字段都是**已经截断过的文本**：参数是 JSON 字符串，结果是工具回给模型的那段正文。
 * 投影是只读的阅读面，不是给插件拿去做程序化处理的通道——要完整内容只能读产物本身。
 */
export type PluginHistoricalToolCall = {
  /**
   * 这次调用之前已经发生过几条用户消息（0 表示在第一句用户输入之前）。
   *
   * 用它而不是消息下标：UI 投影会合并连续的用户消息、丢掉没有正文的助手消息，
   * 下标对不上；「第几条用户消息之后」在两边是同一件事。
   */
  afterUserMessages: number;
  name: string;
  /** 入参（JSON 字符串，已截断）；工具没有入参时缺失。 */
  input?: string;
  /** 结果正文（已截断）；调用还没跑完、或结果被压缩删掉时缺失。 */
  result?: string;
  isError?: boolean;
  durationMs?: number;
};

export type PluginHistoricalSessionOptions = {
  /** Maximum number of persisted sessions to inspect. Hosts clamp this. */
  limit?: number;
  /** Only sessions updated at or after this Unix timestamp are returned. */
  updatedAfter?: number;
  /** Only sessions updated before this Unix timestamp are returned. */
  updatedBefore?: number;
};

export type PluginHistoricalSessionApi = {
  listRecent(options?: PluginHistoricalSessionOptions): PluginHistoricalSession[] | Promise<PluginHistoricalSession[]>;
  /** Project one persisted session without exposing a storage path. */
  get?(id: string): PluginHistoricalSession | null | Promise<PluginHistoricalSession | null>;
  /** Sessions whose persisted `parentSessionId` equals the supplied id, newest first. */
  listChildren?(
    parentSessionId: string,
    options?: Pick<PluginHistoricalSessionOptions, 'limit'>,
  ): PluginHistoricalSessionInfo[] | Promise<PluginHistoricalSessionInfo[]>;
};

/**
 * 会话访问面。
 *
 * 插件只拿得到「当前这一条会话」的只读视图和改名入口：写历史、改快照、跨会话都留
 * 在内核里，否则一个插件就能破坏 turn 的时序假设。
 */
export type PluginSessionApi = {
  /** 捕获当前会话或工具上下文所属的不透明 owner，供异步 notice 和会话隔离使用。 */
  captureOwner?(context?: unknown): unknown;
  describe(owner?: unknown): PluginSessionInfo | null;
  /** 已提交的对话消息（UI 视角，不含 notice 与工具消息）。 */
  messages(owner?: unknown): MicaUiConversationMessage[];
  /**
   * Read a bounded set of persisted sessions, newest first.
   *
   * This is intentionally a separate read-only projection: plugins must not
   * open session JSON files or mutate another session's history themselves.
   * Hosts without a persistent session store may omit it.
   */
  listRecent?(options?: PluginHistoricalSessionOptions): PluginHistoricalSession[] | Promise<PluginHistoricalSession[]>;
  /**
   * 改名。
   *
   * 返回 false 的情况：没有会话、标题为空、`source: 'auto'` 但用户已经手动改过标题。
   * 拒绝比抛错好——自动改名失败不该中断 turn。
   */
  rename(title: string, options?: PluginSessionRenameOptions): boolean;
};

export type PluginContext = {
  pluginId: string;
  /** Local metadata-only observations, bound to this plugin by the manager. */
  operations?: PluginOperations;
  /** 当前宿主内存中的装配快照；没有宿主身份与路径的一次性宿主不提供。 */
  pluginStatus?: () => PluginStatusFile;
  paths?: {
    home: string;
    config: string;
    plugins: string;
  };
  services: ServiceContainer;
  hooks: HookRegistry;
  commands: CommandRegistry;
  events: RuntimeEventBus;
  /**
   * 会话访问面。`exec` 的 headless 宿主也提供，只是没有 UI 侧的副作用。
   */
  session?: PluginSessionApi;
  /** Read-only access to bounded persisted session projections, including action-only hosts. */
  historicalSessions?: PluginHistoricalSessionApi;
  /**
   * 本插件在**当前会话**里的持久状态。
   *
   * 存在会话快照的 `pluginState[pluginId]` 里，因此跨 compact 存活、随 resume/fork
   * 带回、新会话清空。已经在 turn 中改动的内容会跟着本轮 checkpoint 落盘；在 turn
   * 之外（例如协议方法里）改动，需要调用方自己触发保存。
   */
  sessionState?: PluginSessionStateApi;
  /**
   * 本插件自有的跨宿主共享 JSON 数据，绑定当前 pluginId，由 paths.config 提供存储目录。
   * 页面、launcher 与 headless 共用数据、版本和跨进程锁；不是 sessionState，
   * 不随新会话清空或随 fork 复制。缺少存储路径的宿主不提供此能力。
   */
  data?: PluginDataApi;
  /**
   * 本插件的设置值，含**当前会话**的覆盖。
   *
   * `ctx.settings.get()` 读的是全局那一份；这里读的是「这个会话实际会用的值」——
   * 用户在会话设置里改过的项优先，其余跟随全局。要区分两者用 `overrides()`。
   *
   * 只有清单里标了 `perSession` 的字段能覆盖，所以两者在没标 `perSession` 的插件里
   * 永远相等。
   */
  sessionSettings?: PluginSessionSettingsApi;
  /**
   * 向 system prompt 贡献段落。每轮重新渲染，空串表示本轮不贡献。
   *
   * system prompt 的唯一插件扩展入口；清单需声明 requires: ["prompt"]。
   * 段落追加在 base prompt 之后，宿主统一包裹带 plugin / section 属性的 XML injection。
   * 正文可包含 XML；injection 是宿主保留标签，会被转义。按 order、注册顺序排列，
   * 变化内容放在末尾，避免前面稳定的前缀跟着 prompt cache 失效。
   */
  prompt?: {
    section(section: PluginPromptSection): Disposable;
  };
  /**
   * 注册 skill：插件自带的内置能力（正文随包分发，不在用户的 skills 目录里）。
   *
   * 注册的 skill 与磁盘 skill 共用提示词索引和注入开关。`defaultInject: false` 仅默认隐藏
   * 索引条目，`skill` 工具仍能加载，`/skills` 与配置页仍能看到。磁盘同名 skill 优先，
   * manager 将被遮蔽的条目记入健康状态并通过 `skipped` 返回。
   */
  skills: PluginSkillsApi;
  /**
   * desktop 宿主身份。只有桌面端的运行时（Electron 壳 / Web 运行时）往 app-server
   * 传了标记时才有值；CLI、TUI、`mica exec` 里为 undefined。
   *
   * 运行条件（清单 `desktop.checks`）由桌面端探测并渲染，这里只让插件判断「我是不是
   * 跑在能兑现这些条件的宿主里」——依赖它的插件用 `requires: ['desktop']` 声明，
   * 其它宿主会整插件跳过，而不是让插件在运行期踩空。
   */
  desktop?: PluginDesktopApi;
  /**
   * 会话菜单动作的注册口：宿主能把 `pluginId + action` 转发过来，插件在这里交出
   * 按 `action` 分派的处理器。
   *
   * 与 `desktop` 分开是因为**画菜单的不一定是桌面端**：桌面端画在会话右键里，远程会话
   * 宿主（`mica app-server --session-menu-host`）把同一批动作交给控制端的菜单。两处都
   * 只兑现「注册并运行一次动作」，不代表宿主有面板、桌面入口这些界面，所以只需要菜单
   * 的插件写 `requires: ['sessionMenu']` 就能在这些宿主里装上，而不必冒充整个桌面端。
   *
   * 清单没有声明 `desktop.sessionMenu` 时这个面不存在（没声明的动作没有入口可到达）。
   * 桌面端仍保留 `ctx.desktop.sessionMenu()`（同一份登记表），旧插件不需要改。
   */
  sessionMenu?: PluginSessionMenuApi;
  /**
   * 向用户提一个带选项的问题，等他在界面上点一下再继续。
   *
   * 用在模型判断不了的岔路口（两种方案都成立、要不要动线上）：宿主把问题画出来，工具
   * 拿到答案接着跑**同一次迭代**——不改历史、不发起新的模型请求，所以「选完直接进入
   * 下一轮」不需要任何投递机制。等待期间客户端在会话列表上标出「这条在等你选」。
   *
   * 只有能把问题画给人、并且收得到点选的宿主才提供（桌面端的 `mica app-server`）。
   * 依赖它的插件用 `requires: ['ask']` 声明，其它宿主整插件跳过——装载成功却没人回答
   * 比跳过更糟。
   */
  ask?: PluginAskApi;
  /**
   * 与模型请求交互的入口：在迭代边界重写「接下来要发送的历史」。
   *
   * 只在常驻会话的宿主里提供（TUI / app-server）。`mica exec` 这样的
   * 一次性运行不提供——那边任何改变成本或输出的策略都会污染基准测试。
   */
  agent?: {
    /** 宿主形态，与 `PluginIterationRewriter.mode` 同义：`one-shot` 没有下一轮。 */
    readonly mode: 'session' | 'one-shot';
    onIterationRewrite(handler: PluginIterationRewriter): Disposable;
    /** 这条会话上一次真实请求的用量；还没有请求过时为 null。 */
    lastUsage?(): PluginAgentUsage | null;
    /** 当前模型的上下文窗口；模型没声明时为 undefined。 */
    readonly contextWindowSize?: number;
    /**
     * 在轮次之外把**已经落盘的**会话历史压缩一次：`mode: 'quick'` 只在本地清理工具过程
     * （调用与结果聚合成一条占位调用、思考丢掉、媒体块换占位符，不调模型），
     * `mode: 'model'` 把用户与助手的对话交给模型写摘要。
     *
     * 一次调用只执行一种压缩。失败、被取消、`shouldApply` 回 false、或估算没变小，
     * 都整体放弃并回 `skipped`。
     *
     * 何时调用由插件自己决定（官方插件是会话右键菜单）；它改的是会话快照本身，所以
     * 调用之后紧接着发出的一轮请求会直接按压小的历史发送。
     *
     * 只在能独占写会话快照的常驻宿主里提供（`mica app-server`）。`skipped` 表示这一次
     * 没做（`busy`：会话正忙或另一个进程持有 turn lease；`empty`：历史里没有可压的
     * 内容；`changed`：决定要压的那份历史已经变了；`no-gain`：压完估算没变小），不是
     * 错误。
     *
     * 要在压缩结果旁边一并落盘的东西（notice）写在 `options.afterApply` 里：宿主会在
     * **落盘之前**调用它，期间发的 notice 只进通知日志，由那一次保存一起写下去（压缩
     * 失败就连它一起撤回）；等 `await` 返回后再写就晚了。
     */
    compactIdleHistory?(options?: PluginIdleCompactOptions): Promise<PluginIdleCompactOutcome>;
    /**
     * 在这段时间里**占住会话**：宿主通知客户端「别急着发」。
     *
     * 用户这几秒的发送留在客户端的输入框队列里（可见、可撤回），窗口结束后由客户端
     * 补发——既不会插进这次请求的历史，也不会混进正在写的摘要。窗口的 `reason` 是机器
     * 可读原因，`label` 是给人看的短名词（客户端拼成「<label>结束后发送」）。
     *
     * 适合需要在轮内执行数秒到数十秒模型摘要的插件：这段时间经它开一次窗口
     * （`reason: 'compaction'`）；本地快速压缩很快，不开窗口。
     *
     * 宿主不提供（TUI 的输入队列本来就拦着、`mica exec` 没有第二轮）时省略，插件照常
     * 自己执行 task，不能因为读不到就报错。
     */
    withMaintenance?<T>(window: PluginMaintenanceWindow, task: () => Promise<T>): Promise<T>;
  };
  /**
   * 委派子代理：注册子代理类型、前台/后台跑一个、管后台任务。
   *
   * 机制在宿主（建子代理、用量记账、路径租约、完成后回注通知），策略在插件
   * （有哪些类型、工具怎么描述、什么时候委派）。内核里不出现任何具体委派策略。
   */
  subagents?: PluginSubagentApi;
  /** Host-scoped helper model requests; usage is attributed to the calling plugin. */
  models?: PluginModelsApi;
  /**
   * 插件自己调模型时的配置 + 请求（清单 `llm` 声明的那一份）。
   *
   * 比 `ctx.models` 高一层：它把「用哪个地址/Key/协议/模型」也收进来，插件不必自己拼
   * 四个字段、也不必各写一遍「没配置就别发」。记账仍走 `ctx.models`。
   *
   * 配置的接口/模型用不了时自己降级为主配置（当前会话的 provider 与模型）再试一次，
   * 插件拿到的仍是成功结果；降级原因写进 `ctx.health`，改过配置后自动恢复。
   */
  llm?: PluginLlmApi;
  /**
   * 清单里声明的设置项的当前值（`$MICA_HOME/plugin-settings/<id>.json`）。
   * 配置页改完立刻生效：读的时候按文件 mtime 判断，不需要重开会话。
   */
  settings: {
    /** 设置文件路径；宿主没有 config 目录时为 null。 */
    readonly path: string | null;
    get(): PluginSettingValues;
    /**
     * 当前配置的校验结果（空数组表示可用）。
     *
     * 与配置页保存时的校验是同一份规则，所以不会出现「页面说已保存、插件说不能用」。
     * 插件应当用它决定「要不要跳过本轮工作」，并把原因上报到 `ctx.health`。
     */
    validate(): PluginSettingIssue[];
    /**
     * 改其中几项，其余保持原样（写盘前过同一份校验）。
     *
     * 插件自己拿到了值就该自己写回去——让用户复制粘贴一个口令，是最容易出错的一步。
     */
    set(values: Record<string, unknown>): PluginSettingValues;
  };
  /**
   * 配置页上的动作按钮。
   *
   * 宿主不认任何具体插件：页面上有哪个按钮来自清单 `actions`，点下去由这里注册的处理器
   * 执行。它不依赖会话，所以配置页能直接调用——「登记到外部服务、拿到访问链接」这类操作
   * 因此不必跳去对话。
   */
  actions?: {
    /** 只能注册清单里声明过的 key；重复注册会报错。 */
    register(key: string, handler: PluginActionHandler): Disposable;
  };
  /**
   * 插件自报状态（正常 / 需要配置 / 出错）。
   *
   * 插件最典型的坏法是**静默**的：配置没填、接口连不上、上一次失败，这些都不该让插件
   * 崩溃，但也不该只留在日志里。上报之后配置页能看到「这个插件现在什么状态」。
   */
  health: PluginHealthStore;
  runtime?: {
    submit(text: string, options?: SubmitOptions): Promise<SubmitResult>;
    queue?: RuntimePluginQueue;
  };
  tools?: {
    /**
     * 注册一个只在本次会话存在的工具。
     *
     * 收 `MicaTool` 实例或纯描述（`PluginToolDescriptor`）：随包插件能继承基类，用户插件
     * 没有仓库模块可导入，只能给 `{ name, description, input_schema, execute }`，宿主负责
     * 换成真正的工具实例。返回值按描述注册时与传入对象不是同一个东西，反注册用它。
     */
    register(tool: MicaTool | PluginToolDescriptor, options?: PluginToolRegistrationOptions): Disposable;
  };
  /**
   * 常驻工作（周期轮询、心跳、增量同步）。
   *
   * 由 manager 提供给每个插件，宿主无需接线。注册的循环活在插件生命周期里：插件停用
   * 或宿主退出时一起停，不会留下一个「插件关了却还在跑」的后台进程。
   */
  background?: PluginBackgroundApi;
  ui?: {
    submit(text: string, options?: { displayText?: string }): void;
    showMessage(text: string, ttl?: number): void;
    notice(content: string, options?: PluginNoticeOptions): void;
    status?: {
      upsert(item: PluginStatusItem): void;
      remove(id: string): boolean;
    };
    input?: {
      getText(): string;
      registerFileMentionProvider(provider: PluginFileMentionProvider): Disposable;
    };
    [key: string]: unknown;
  };
  git?: {
    text(args: string[], options?: { timeout?: number }): string;
    formatError(error: unknown): string;
  };
  logger: {
    info(event: string, data?: unknown): void;
    warn(event: string, data?: unknown): void;
    error(event: string, data?: unknown): void;
  };
  onDispose(dispose: () => void | Promise<void>): void;
};
