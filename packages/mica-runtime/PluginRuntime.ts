import type { RuntimeInput } from './RuntimeInput.js';
import type { SubmitGate } from './SubmitResult.js';
import type { TurnPolicy } from '@packages/mica-common/index.js';

/** Opaque identity used to keep plugin operations scoped to the agent that produced an event. */
export type RuntimeOwner = object;

export type RuntimePluginQueue = {
  isBusy(owner: RuntimeOwner): boolean;
  enqueue(owner: RuntimeOwner, input: RuntimeInput): boolean;
  dequeue(owner: RuntimeOwner): RuntimeInput | null;
  list(owner: RuntimeOwner): RuntimeInput[];
};

export type RuntimeInputReceivedHookEvent = {
  input: RuntimeInput;
  isCommand: boolean;
  owner: RuntimeOwner;
  /**
   * 提交方的准入条件（`SubmitOptions.ifIdle` / `shouldSubmit`），原样交给 guard。
   *
   * guard 是异步的：插件看到「忙」之后不一定马上入队，而这条消息可能已经过期（用户发了
   * 新一轮、压缩改写了历史）。所以真正入队的那一方（message-queue）必须在同步入队前用
   * 它再问一次，`ifIdle` 的提交则根本不进队列。普通输入没有这个字段。
   */
  gate?: SubmitGate;
};

/** `turn:before`：用户输入已落进会话，模型请求还没发出。 */
export type RuntimeTurnBeforeHookEvent = {
  /** 触发这一轮的宿主（交互式 runtime 或 headless host）。 */
  runtime: unknown;
  /** 发起这一轮的会话；可能与用户当前选中的会话不同。 */
  owner?: RuntimeOwner;
  input: RuntimeInput;
  /** 已解析的多模态内容；未解析时为 undefined。 */
  content?: unknown;
  /** Claim this run's response checks. The returned interrupt only applies to this run. */
  control?: (policy: TurnPolicy) => () => void;
};

export type RuntimeTurnAfterHookEvent = {
  input: RuntimeInput;
  /** Still cancellable while a resident host waits for its finishing hooks. */
  signal?: AbortSignal;
  elapsedMs: number;
  hasError: boolean;
  outcome: TurnOutcome;
  owner: RuntimeOwner;
};

/**
 * `session:launch`：CLI / 宿主带着启动元数据开启一条会话时，交给插件认领。
 *
 * 内核只把用户指定的 Thread（名称或 id）放进事件，不解析 Thread 的存储形态：
 * Thread 插件用 guard 认领并绑定，返回 `{ action: 'handled' }`；没有插件认领时
 * 宿主报出可执行的错误，而不是静默忽略 `--thread`。
 */
export type RuntimeSessionLaunchHookEvent = {
  runtime: unknown;
  owner: RuntimeOwner;
  sessionId: string;
  thread?: string;
};

export type TurnOutcome = 'completed' | 'aborted' | 'error';
