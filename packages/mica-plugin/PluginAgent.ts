import type { Disposable } from '@packages/mica-common/index.js';

/**
 * 插件与「模型请求」之间的扩展面。
 *
 * 自动压缩是第一个需要它的插件，但它不是自动压缩专属的：任何想影响「这次请求要发什么
 * 历史」的插件（历史裁剪、按会话注入上下文、按成本降级）都走同一套入口，内核不需要再
 * 为每种策略各开一条通路。
 *
 * 边界刻意定得很窄：插件拿到的是一次模型请求所属的那个 agent 的**句柄**，而不是 agent
 * 本身。句柄只暴露「最近一次用量、本插件的会话状态、压缩这段历史」三件事，插件改不到
 * provider 配置、改不到别的插件状态、也拿不到会话读写面。
 */

export type PluginAgentUsage = {
  /** 这次请求发送的上下文 token 数。 */
  inputTokens: number;
  /** 产生这次用量的模型。 */
  model: string;
};

export type PluginCompactMode = 'quick' | 'model';

export type PluginCompactResult = {
  messages: unknown[];
  /** 这次压缩大约省下多少 token（估算值，仅用于展示与阈值判断）。 */
  savedTokens: number;
};

export type PluginCompactOptions = {
  mode: PluginCompactMode;
  preserveRecentMessages?: number;
  preserveRecentRounds?: number;
  preserveLatestUserMessage?: boolean;
  /**
   * 生成 checkpoint 摘要的那一次模型请求。
   *
   * 只有 `mode: 'model'` 会用到。插件传它 = 用自己配的模型写摘要（通常经 `ctx.llm`，
   * 于是「复用当前会话模型 / 独立接口 / 失败降级」那些规则由组件统一负责）；不传则
   * 走宿主默认的摘要子代理。
   */
  summarize?: (transcript: string, prompt: string) => Promise<string>;
};

/**
 * 一段「宿主（插件）正占着会话」的维护窗口。
 *
 * 开着的那几秒里客户端不该把用户的发送直接交给会话：它会被客户端收进输入框上方的
 * 排队行（可见、可撤回），窗口结束后再补发。所以窗口要有名字——客户端把 `label`
 * 拼成「自动压缩结束后发送」给用户看。
 */
export type PluginMaintenanceWindow = {
  /** Defer client sends across turns while allowing normal RPCs such as interrupt and recall. */
  scope?: 'input';
  /** 机器可读的原因；客户端按它区分同一类窗口。 */
  reason: string;
  /** 给人看的短名词，客户端拼成「<label>结束后发送」。 */
  label: string;
};

/**
 * 一次「轮次之外的压缩」的结果。
 *
 * `skipped` 不是错误，四种原因各自说的是不同的事：`busy` 是「现在不能写」（这一轮正在
 * 跑、另一个进程持有 turn lease、用户刚好按下发送），`empty` 是「历史里没有可压的内
 * 容」，`changed` 是「决定要压的那份历史在动手前后变了」（`shouldApply` 回了 false），
 * `no-gain` 是「压完估算没变小」。分开它们是为了让插件能给出能读的一句话，也为了不把
 * 「这次没做」说成「压了」——插件会拿 `afterTokens` 决定下一次还要不要压。
 */
export type PluginIdleCompactOutcome =
  | {
      status: 'applied';
      /** 这次压缩大约省下多少 token（估算值，仅用于展示）。 */
      savedTokens: number;
      /** 压缩前后的估算占用，用来在界面上写成「792.5K → 46.2K」而不是一个孤零零的节省量。 */
      beforeTokens: number;
      afterTokens: number;
      /** 这次实际压了哪几步，按执行顺序；宿主没报时省略。 */
      appliedModes?: PluginCompactKind[];
    }
  | { status: 'skipped'; reason: 'busy' | 'empty' | 'changed' | 'no-gain' };

/**
 * 压缩哪一种：`quick` 只在本地清理工具过程（调用与结果聚合成一条占位调用、思考丢掉、
 * 媒体块换占位符），`model` 把用户与助手的对话交给模型写一段 checkpoint 摘要。
 */
export type PluginCompactKind = 'quick' | 'model';

/**
 * `compactIdleHistory` 的选项。
 *
 * 一次调用只占一次租约、一个维护窗口、一次落盘：`modelAboveTokens` 让「先快速压缩、估算
 * 还高再模型压缩」这件事在宿主内部完成，插件不必连着调两次（那会开两次窗口、写两次盘，
 * 中间那次已经生效的快速压缩也没法跟着后面的失败一起回滚）。
 *
 * `afterApply` 是压缩真正应用之后、落盘之前的那一刻：插件在这里写会话状态、发 notice，
 * 宿主随后会把压缩结果与这些写入**一起**存下来。回调抛错会让宿主回滚这次压缩并不落盘。
 */
export type PluginIdleCompactOptions = {
  /** 第一步压哪一种；缺省 `quick`。 */
  mode?: PluginCompactKind;
  /** `quick` 的轻量入口只清空工具结果正文；不传则使用强力快速压缩的旧逻辑。 */
  clearToolResultsOnly?: boolean;
  /**
   * 快速压缩之后估算仍高于这个 token 数，就接着在**同一次提交**里做模型压缩。
   *
   * 口径与 `applied.afterTokens` 一致（历史估算 + 系统提示词与工具定义），可以直接拿
   * 界面上的 ctx 数字或 `lastUsage().inputTokens` 附近的值当门槛。不给就只压 `mode`
   * 那一步。两步都算完才写一次盘：模型那一步失败或取消时，快速那一步也不落地。
   */
  modelAboveTokens?: number;
  /**
   * `mode: 'model'` 的摘要请求。插件自己发（`ctx.llm`）就能选模型；不给则由宿主用
   * 会话模型起一个摘要子代理。
   */
  summarize?: (transcript: string, prompt: string) => Promise<string>;
  /**
   * 动手之前与最终提交之前的核对：返回 false 表示「这条历史已经不是我提议压缩的那份」，
   * 宿主整体放弃并回 `{ status: 'skipped', reason: 'changed' }`。
   *
   * 典型用法是拿会话里的消息条数 / 最后一条 id 与决定压缩时读到的那份比一比：模型压缩
   * 要跑几秒到几十秒，这期间用户完全可能又发了一轮。它会被调用**两次**——一次紧跟宿主
   * 对齐磁盘之后，一次在真正写盘之前——所以实现要是纯读的、便宜的。
   */
  shouldApply?: () => boolean;
  /**
   * 字段含义与最终结果一致，压缩结果随这条回调一起落盘。
   *
   * 这里发的 `ctx.ui.notice` 属于同一次提交：宿主只把它记进通知日志（不另开一次写、
   * 不单条推送），由这次压缩的保存带下去——成功后客户端按「历史被替换」重载就能看到。
   * 回调抛错会回滚这次压缩：会话状态退回去，这里发的 notice 也从日志里撤掉，对话里
   * 不会留下一条只属于这次失败的提示。
   */
  afterApply?: (result: {
    savedTokens: number;
    beforeTokens: number;
    afterTokens: number;
    appliedModes?: PluginCompactKind[];
  }) => void;
};

/** Emitted under a turn lease after refresh and before saving its input. */
export type PluginTurnPrepareEvent = {
  previous: { providerId: string; model: string; effort: string };
  current: { providerId: string; model: string; effort: string };
  inputSource: 'ui' | 'plugin' | 'command' | 'system';
  previousTurnState: 'running' | 'completed' | 'aborted' | 'error';
  /** Context before the new input, using the same baseline as the context badge. */
  contextTokens(): number;
  compactHistory(options?: {
    mode?: 'quick';
    /** quick 的轻量入口：只清理工具结果正文，保留工具调用与参数。 */
    clearToolResultsOnly?: boolean;
    /** 与 `compactIdleHistory` 的同名选项一致：提交前发现历史换了就整体放弃。 */
    shouldApply?: () => boolean;
  }): Promise<PluginIdleCompactOutcome>;
};

/** 一次模型请求所属 agent 的句柄。 */
export type PluginAgentHandle = {
  readonly sessionId: string | null;
  /**
   * 宿主形态。
   *
   * `one-shot` 是一次性运行（`mica exec`）：没有第二轮，任何「省下后续请求成本」的策略
   * 在那里都只会改变这一次运行的开销与结果，所以会改变成本或输出的插件应当只对
   * `session` 生效。
   */
  readonly mode: 'session' | 'one-shot';
  readonly contextWindowSize?: number;
  /** Opaque originating session owner, for settings and notices while another session is selected. */
  readonly owner?: unknown;
  /** Aborted when the originating turn is stopped or replaced. */
  readonly signal?: AbortSignal;
  lastUsage(): PluginAgentUsage | null;
  /** Estimated size of these messages plus the system prompt without creating a full session snapshot. */
  estimateTokens(messages: unknown[]): number;
  /** 本插件在这条会话里的状态；没写过返回 undefined。 */
  getState<T = unknown>(): T | undefined;
  setState(value: unknown): void;
  /**
   * 压缩这段 provider 消息。`quick` 只做本地清理（不调用模型），`model` 走摘要子代理。
   *
   * `summarize` 让插件自己发那一次摘要请求（用 `ctx.llm` 选的模型）：不传就是宿主默认
   * 的「会话模型 + 摘要子代理」。压缩怎么压仍归内核，换谁写摘要归插件——两者分开，
   * 插件才不会为了换一个便宜模型去重写整套分段与预算逻辑。
   *
   * 失败以异常的形态抛回给插件：压缩是插件的策略，失败要不要中断、要不要上报都由插件
   * 决定，内核不替它吞掉。
   */
  compact(messages: unknown[], options: PluginCompactOptions): Promise<PluginCompactResult>;
  /**
   * 在维护窗口里执行一段耗时的、不能被用户发送插进来的工作。
   *
   * 窗口开着时宿主通知客户端「别急着发」：用户这几秒的发送留在客户端的排队行里
   * （可见、可撤回），窗口结束后由客户端补发——不会被塞进这次请求的历史，也不会
   * 混进正在写的摘要。
   *
   * 宿主不提供这一段（TUI / `mica exec`）时省略；此时插件照常自己执行 task：
   * `agent.withMaintenance ? await agent.withMaintenance(window, task) : await task()`。
   */
  withMaintenance?<T>(window: PluginMaintenanceWindow, task: () => Promise<T>): Promise<T>;
};

/**
 * 每次模型请求前的历史重写。返回 `null` 表示「不改」，返回数组则替换接下来要发送的历史。
 */
export type PluginIterationRewriter = (
  messages: unknown[],
  agent: PluginAgentHandle,
) => Promise<unknown[] | null> | unknown[] | null;

/**
 * 内核持有的重写表。宿主提供，`PluginManager` 按插件绑定 id 后再交给插件——
 * 与 `promptSections` 同一套处理方式，插件无法注册到别人的名下。
 */
export type PluginAgentRegistry = {
  /** 宿主形态，原样交给 `ctx.agent.mode`。 */
  mode: 'session' | 'one-shot';
  onIterationRewrite(pluginId: string, handler: PluginIterationRewriter): Disposable;
  /**
   * 这条会话上一次真实请求的用量。
   *
   * 轮次之外也要能回答「现在上下文有多大」：要不要在请求之前先做点什么，取决于这个数。
   * 压缩保留它（Stats 对账口径），所以它描述的是**最近一次请求**的占用，而不是压缩后的
   * 估算值。
   */
  lastUsage?(): PluginAgentUsage | null;
  /** 当前模型的上下文窗口；模型没声明时为 undefined。 */
  contextWindowSize?(): number | undefined;
  /**
   * 在轮次之外对当前会话**已经存下来的**历史做一次压缩，并落盘。
   *
   * 与 `onIterationRewrite` 里的 `compact` 的区别是「改哪一份」：那里改的是一次请求
   * 即将发送的历史（不落盘），这里改的是会话快照本身——所以手动入口（会话右键的
   * 「快速压缩」/「模型压缩」）改的是用户看得见的那份历史，重开会话看到的已经是压缩后的。
   *
   * 宿主给不出这条通路时省略（`mica exec` 不落盘，TUI 由 `/compact` 负责）；插件必须
   * 把它当成可选能力，不能因为读不到就报错。
   */
  compactIdleHistory?(
    pluginId: string,
    options?: PluginIdleCompactOptions,
  ): Promise<PluginIdleCompactOutcome>;
  /**
   * 同一段维护窗口，插件 id 由 manager 绑定。
   *
   * 宿主给不出时省略（TUI 的输入队列本来就拦着发送，没必要再通知一次）；插件必须把
   * 它当成可选能力。
   */
  withMaintenance?<T>(window: PluginMaintenanceWindow, task: () => Promise<T>): Promise<T>;
};
