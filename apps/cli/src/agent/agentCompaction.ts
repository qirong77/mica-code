import { recordSubagentTaskUsage } from '@packages/mica-agent/index.js';
import type { Message } from '@earendil-works/pi-ai';
import { micaContext } from '@packages/mica-context/index.js';
import type { CompactResult } from '@packages/mica-context/index.js';
import type { MicaUiConversationMessage } from '@packages/mica-ui/index.js';
import { activeDisplayUsage, currentContextUsage, hasContextReceipt, recordedOverheadTokens, rewrittenContextUsage } from '@packages/mica-context/contextUsage.js';
import type { AgentRuntime, AgentRuntimeSnapshot } from './AgentRuntime.js';
import type { SessionController } from '../session/SessionController.js';

/**
 * 把「这段 provider 历史压小」这件事本身做成内核能力。
 *
 * 策略（什么时候压、压哪一种、压几次）归插件；这里只回答「怎么压」：`quick` 走本地
 * 清理，`model` 走摘要子代理。放在内核的理由是它是所有压缩入口共用的实现细节——
 * `/compact llm`、模型压缩、将来别的插件要用的是同一份 CompactionService 与同一套
 * 用量记账，各写一份迟早会在「摘要请求算不算用量」这种问题上分叉。
 */

export type CompactMessagesMode = 'quick' | 'model';

export type CompactMessagesResult = {
  messages: Message[];
  savedTokens: number;
};

export async function compactAgentMessages(
  agent: AgentRuntime,
  messages: unknown[],
  options: {
    mode: CompactMessagesMode;
    summarize?: (transcript: string, prompt: string) => Promise<string>;
    signal?: AbortSignal;
    preserveRecentMessages?: number;
    preserveRecentRounds?: number;
    preserveLatestUserMessage?: boolean;
  },
): Promise<CompactMessagesResult> {
  const { mode, summarize } = options;
  options.signal?.throwIfAborted();
  const service = new micaContext.CompactionService();
  const budget = {
    contextWindowSize: agent.config.provider.contextWindowSize,
    preserveRecentMessages: options.preserveRecentMessages,
    preserveRecentRounds: options.preserveRecentRounds,
    preserveLatestUserMessage: options.preserveLatestUserMessage,
  };
  if (mode === 'quick') {
    const result = await service.compact({
      messages: messages as Message[],
      options: { toolResultsOnly: true, ...budget },
    });
    return { messages: result.messages, savedTokens: Math.max(0, result.savedTokenEstimate) };
  }

  const result = await service.compact({
    messages: messages as Message[],
    signal: options.signal,
    // 插件给了自己的摘要请求就用它：换模型是插件的策略，分段、预算与重试仍归内核。
    summarize: summarize ?? ((transcript, prompt) => summarizeWithSubAgent(agent, transcript, prompt, options.signal)),
    options: budget,
  });
  options.signal?.throwIfAborted();
  return { messages: result.messages, savedTokens: Math.max(0, result.savedTokenEstimate) };
}

/**
 * 用子代理写一段压缩摘要。
 *
 * 摘要请求走子代理、禁用工具：它共享父代理的工具注册表，`session_*` 之类的工具会去改
 * 正在被压缩的会话本身。所有压缩入口（`/compact llm`、插件触发的模型压缩）共用这一份，
 * 用量记账与失败状态才不会各写各的。
 */
export async function summarizeWithSubAgent(
  agent: AgentRuntime,
  transcript: string,
  prompt: string,
  signal?: AbortSignal,
  pluginId?: string,
): Promise<string> {
  const subAgent = agent.createSubAgent(
    { systemPrompt: prompt, tools: false },
    {
      helper: { kind: 'compaction', purpose: 'summarize', ...(pluginId ? { pluginId } : {}) },
    },
  );
  const startedAt = new Date().toISOString();
  let status: 'completed' | 'failed' | 'aborted' = 'failed';
  try {
    const summary = await subAgent.query(
      [
        'Summarize this conversation into a compact checkpoint for the next coding agent.',
        'Preserve concrete paths, commands, validation results, user constraints, and pending work.',
        'Return only the requested <analysis> and <summary> blocks.',
        '',
        transcript,
      ].join('\n'),
      { signal },
    );
    status = 'completed';
    return summary;
  } finally {
    // 摘要请求不进主 usageHistory（那会污染 ctx 与 lastUsage），但要记进
    // subagentUsageHistory，否则这次开销在 Stats 里不可见。
    recordSubagentTaskUsage(agent, subAgent, {
      taskId: 'compact-summary',
      subagentType: 'compact',
      description: '模型压缩摘要',
      model: agent.config.model,
      effort: 'none',
      // 插件经 `ctx.agent.compactIdleHistory` 发起、又没配自己的摘要模型时，这笔钱是插件
      // 花出去的：记在插件名下，统计页才看得见「谁在压」。内核自己压的（/compact、
      // mica compact）没有插件可归属，仍落成 helper。
      ...(pluginId ? { origin: 'plugin' as const, pluginId } : {}),
      status: signal?.aborted ? 'killed' : status,
      startedAt,
      finishedAt: new Date().toISOString(),
    });
  }
}

/** 「没有可清理内容」与真正的失败要分开：前者不是错误，只是这次没压出东西。 */
export function isNothingToCompact(error: unknown): boolean {
  return micaContext.isCompactionNotNeededError(error);
}

/**
 * 轮次之外那一次压缩的结论。
 *
 * `skipped` 都不是错误：`busy` 由宿主在拿不到租约时给，`empty` 是「没有可压的东西」，
 * `changed` 是「决定要压的那份历史已经变了」（`shouldApply` 回 false），`no-gain` 是
 * 「压完估算没变小」——后两种都不能报成功：调用方会拿 `afterTokens` 去判断下一次要不要
 * 再压，报一个假数字比什么都不做更糟。
 */
export type IdleCompactOutcome =
  | {
      status: 'applied';
      savedTokens: number;
      beforeTokens: number;
      afterTokens: number;
      /** 这次实际压了哪几步，按执行顺序：`['quick']` / `['model']` / `['quick','model']`。 */
      appliedModes: CompactMessagesMode[];
    }
  | { status: 'skipped'; reason: 'empty' | 'changed' | 'no-gain' };

/** Only calibrate fixed overhead against the input prefix covered by the receipt. */
function compactionBudget(snapshot: AgentRuntimeSnapshot, beforeMessageTokens: number) {
  const usage = snapshot.lastUsage;
  const display = activeDisplayUsage(snapshot.displayUsage, usage);
  const matched = !display && usage && hasContextReceipt(snapshot, usage);
  const estimated = recordedOverheadTokens(snapshot);
  const overhead = micaContext.resolveRequestOverhead({
    estimated,
    measured: matched ? usage.inputTokens - micaContext.estimateContextTokens(snapshot.messages.slice(0, usage.messageCount)) : undefined,
  });
  const beforeTokens = currentContextUsage(snapshot, beforeMessageTokens).totalTokens;
  return { overhead, beforeTokens };
}

/** Translate message-only service estimates into the occupancy shown to users. */
export function compactContextResult(snapshot: AgentRuntimeSnapshot, result: CompactResult): CompactResult {
  const { overhead, beforeTokens } = compactionBudget(snapshot, result.beforeTokenEstimate);
  const afterTokens = result.afterTokenEstimate + overhead;
  const saved = Math.max(0, beforeTokens - afterTokens);
  const window = snapshot.contextWindowSize;
  return {
    ...result,
    beforeTokenEstimate: beforeTokens,
    afterTokenEstimate: afterTokens,
    savedTokenEstimate: saved,
    savedRatio: beforeTokens > 0 ? saved / beforeTokens : 0,
    contextWindowSize: window,
    contextUsageRatio: window ? afterTokens / window : undefined,
  };
}

/**
 * 把当前会话**已经存下来的**历史压缩一次，并落盘。
 *
 * 与 `compactAgentMessages('quick')` 的区别是改哪一份：那个改的是一次请求即将发送的
 * 历史（不落盘、随请求结束消失），这个改的是会话快照本身——所以它能在用户还没按下
 * 发送时就把上下文降下来，下一轮请求不必再为膨胀的历史付费。
 *
 * `quick` 只做本地清理（工具过程聚合成一条占位调用、思考与媒体清掉），不调用模型、
 * 不改对话正文；`model` 把用户与助手的对话交给模型写成一段 checkpoint 摘要，工具调用
 * 与结果不进摘要输入（它们只让摘要请求变长，不进结论）。
 *
 * 一次调用最多两步、只写一次盘：给了 `modelAboveTokens` 时先暂存快速压缩的结果，估算
 * 仍高于那个数才接着做模型压缩，两次都在内存里算完，最后 `loadSnapshot` + `saveCurrent`
 * 各一次。中途任何一步失败、被取消、或 `shouldApply` 说不该动手，整体放弃——会话快照
 * 与内存快照都保持原样，调用方不会拿到「压了一半」的历史。
 *
 * 调用方必须已经独占这条会话（持有 turn lease）：这里会直接覆盖会话快照。
 */
export async function compactIdleSessionHistory(input: {
  agent: AgentRuntime;
  sessionController: SessionController;
  /** Stage notices only during the synchronous commit, after any model request has settled. */
  withNoticeTransaction?: (commit: () => void) => void;
  /** 触发这次压缩的插件 id（插件经 `ctx.agent.compactIdleHistory` 调用时由宿主传入）。 */
  pluginId?: string;
  /** 压哪一种；缺省 `quick`。给了 `modelAboveTokens` 时这是第一步压哪一种。 */
  mode?: CompactMessagesMode;
  /** 默认快速压缩只清空工具结果；不传则使用强力快速压缩的旧逻辑。 */
  clearToolResultsOnly?: boolean;
  /**
   * 快速压缩之后估算仍高于这个 token 数，就在同一次提交里接着做模型压缩。
   *
   * 口径与结果里的 `afterTokens` 一致（历史估算 + 系统提示词与工具定义），所以插件可以
   * 直接拿界面上的 ctx 数字当门槛。只有 `mode: 'quick'` 会用到它：`mode: 'model'` 已经
   * 是最后一步，没有「再看一眼要不要压」的余地。
   */
  modelAboveTokens?: number;
  /** `mode: 'model'` 的摘要请求；不给就用宿主的摘要子代理（会话模型）。 */
  summarize?: (transcript: string, prompt: string) => Promise<string>;
  /** 落盘时要写回的对话记录（含 notice）；不给就退回 agent 自己的投影。 */
  conversationMessages?: () => MicaUiConversationMessage[] | undefined;
  /**
   * 动手之前与最终提交之前的两次核对：返回 false 表示「这条历史已经不是我提议压缩的
   * 那一份了」，宿主整体放弃并回 `skipped: 'changed'`。
   *
   * 第一次核对紧跟在调用方对齐磁盘之后（宿主拿 lease 时会 `refreshFromStore()`），挡住
   * 「决定要压之后、终于轮到写之前」被别人写过一版的情况；第二次在模型压缩那几秒之后、
   * 真正 `loadSnapshot` 之前——那段时间足够另一个窗口改到这条会话。
   */
  shouldApply?: () => boolean;
  /**
   * 压缩已应用到内存、还没落盘的那一刻。插件在这里写会话状态与 notice，随后它们
   * 会和压缩结果一起被存下去——晚于落盘再写只能等下一轮，用户可能已经关了页面。
   *
   * 抛错会回滚这次压缩并不落盘。
   */
  afterApply?: (result: {
    savedTokens: number;
    beforeTokens: number;
    afterTokens: number;
    appliedModes?: CompactMessagesMode[];
  }) => void;
}): Promise<IdleCompactOutcome> {
  const { agent, sessionController } = input;
  const mode = input.mode ?? 'quick';
  const snapshot = agent.getSnapshot();
  if (snapshot.messages.length < 2) return { status: 'skipped', reason: 'empty' };
  // 对齐磁盘之后的第一道核对：插件是在「读到那份历史」时决定要压的，中间可能已经有
  // 一轮（或另一个进程）把它换掉了。这里回掉的话，连本地清理都不必跑。
  if (input.shouldApply?.() === false) return { status: 'skipped', reason: 'changed' };

  const service = new micaContext.CompactionService();
  const contextWindowSize = snapshot.contextWindowSize;
  const appliedModes: CompactMessagesMode[] = [];

  // 第一步：快速压缩只在内存里做。压过的历史先拿着，不落盘——后面模型压缩失败、被
  // 取消、或者核对说不该动手时，这份中间结果跟着一起丢掉，磁盘与内存都不用回滚。
  let messages = snapshot.messages;
  let quick: CompactResult | null = null;
  if (mode === 'quick') {
    try {
      // 两档都不改对话正文。强力档与原 `/compact` 本地清理同源，普通档只动工具输出。
      quick = await service.compact({
        messages,
        options: {
          ...(input.clearToolResultsOnly ? { clearToolResultsOnly: true } : { toolResultsOnly: true }),
          contextWindowSize,
        },
      });
    } catch (error) {
      // 「没有可清理的内容」是常态（干净的会话每次都会走到这里），不是故障：这一步没
      // 压出东西，但下面「估算还高不高」的判断照旧成立。
      if (!isNothingToCompact(error)) throw error;
    }
    if (quick) {
      messages = quick.messages;
      appliedModes.push('quick');
    }
  }

  // 估算只覆盖消息；真实请求还带系统提示词与工具定义。加回这块固定开销之后，notice 与
  // ctx 徽标才和 provider 的 inputTokens 同一口径（压缩不改它，所以节省量不变），门槛
  // 判断也才能和插件拿到的 `lastUsage` 直接比。
  const beforeEstimate = quick ? quick.beforeTokenEstimate : micaContext.estimateContextTokens(snapshot.messages);
  const { overhead, beforeTokens } = compactionBudget(snapshot, beforeEstimate);
  const afterQuickEstimate = quick ? quick.afterTokenEstimate : beforeEstimate;
  const needsModel =
    mode === 'model' ||
    (input.modelAboveTokens !== undefined && afterQuickEstimate + overhead > input.modelAboveTokens);

  // 第二步：估算仍高于门槛才值得再让模型写一次摘要。内容少到不值得压时 `compact` 会报
  // not-needed——那是「这一步没做」，不是失败，第一步的结果照旧成立。
  let model: CompactResult | null = null;
  if (needsModel) {
    try {
      model = await service.compact({
        messages,
        // 插件给了自己的摘要请求就用它（换模型是插件的策略），否则走会话模型的摘要子代理。
        summarize:
          input.summarize ??
          ((transcript, prompt) => summarizeWithSubAgent(agent, transcript, prompt, undefined, input.pluginId)),
        // 手动模型压缩即使只有一轮，也应能整理一段很长的请求/回复；最新用户请求
        // 原样保留，避免摘要把用户刚说的约束、图片或精确措辞一起改写掉。
        options: { summaryInput: 'dialogue', contextWindowSize, preserveLatestUserMessage: true },
      });
    } catch (error) {
      // 摘要失败（请求报错、用户取消、摘要为空）就整体放弃：既然这一步是插件要的，
      // 只把快速压缩那半段落盘，等于悄悄换了一个它没同意的结果。
      if (!isNothingToCompact(error)) throw error;
    }
    if (model) {
      messages = model.messages;
      appliedModes.push('model');
    }
  }
  if (appliedModes.length === 0 || messages.length === 0) return { status: 'skipped', reason: 'empty' };

  const afterEstimate = model ? model.afterTokenEstimate : afterQuickEstimate;
  const afterTokens = Math.max(0, afterEstimate + overhead);
  const savedTokens = Math.max(0, beforeTokens - afterTokens);
  const summary = { savedTokens, beforeTokens, afterTokens, appliedModes };

  // 最终提交前的第二道核对。放在写盘之前：此刻放弃，会话快照与内存快照都还是原来的，
  // 调用方拿到的是一句老实话（`changed`），而不是「压了但压错了版本」。
  if (input.shouldApply?.() === false) return { status: 'skipped', reason: 'changed' };
  // 估算没变小就别写盘：报「压过了」会让插件的阈值判断按一个假的 afterTokens 往下走，
  // 用户也会看到一次没有效果的压缩。
  if (savedTokens <= 0) return { status: 'skipped', reason: 'no-gain' };

  const commit = () => {
    try {
      agent.loadSnapshot({
        ...snapshot, messages, displayUsage: rewrittenContextUsage(afterTokens, messages.length, snapshot.lastUsage),
        subagentUsageHistory: agent.getSubagentUsageHistory(),
      });
      input.afterApply?.(summary);
      const conversationMessages = input.conversationMessages?.();
      const saved = sessionController.saveCurrent({
        preserveTitle: true,
        ...(conversationMessages ? { conversationMessages } : {}),
      });
      if (!saved) throw new Error('压缩结果没能写入会话快照，已保留原历史');
    } catch (error) {
      agent.loadSnapshot(snapshot);
      throw error;
    }
  };
  if (input.withNoticeTransaction) input.withNoticeTransaction(commit);
  else commit();
  try {
    await sessionController.compactStagedCloudToolResults?.();
  } catch (error) {
    sessionController.discardStagedCloudRewrite?.();
    agent.loadSnapshot(snapshot);
    throw error;
  }
  return { status: 'applied', ...summary };
}
