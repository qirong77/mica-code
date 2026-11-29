import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  PluginContext,
  PluginIdleCompactOutcome,
  PluginTurnPrepareEvent,
  PluginAgentHandle,
} from '@packages/mica-plugin/index.js';
import type {
  RuntimeInputReceivedHookEvent,
  RuntimeTurnAfterHookEvent,
  RuntimeTurnBeforeHookEvent,
} from '@packages/mica-runtime/index.js';
import { formatTokenCount } from '@packages/mica-common/format.js';
import type { OperationOutcome } from '@packages/mica-diagnostics/operation.js';
import {
  MAX_FAILURES,
  RESUME_DELAY_MS,
  RESUME_DISPLAY_TEXT,
  buildHandoffPrompt,
  buildResumePrompt,
  compactThreshold,
  findHandoffReply,
  handoffDisplayText,
  isAutoInput,
  messageText,
  normalizeAutoCompactState,
  readAutoCompactSettings,
  shouldTrigger,
  type AutoCompactSettings,
  type AutoCompactState,
} from './autoCompact.js';

type CompactHistory = NonNullable<NonNullable<PluginContext['agent']>['compactIdleHistory']>;

/** 后台轮询的两档节奏：流水线在跑时 1s 一拍，空闲时慢一点别白唤醒。 */
const ACTIVE_TICK_MS = 1000;
const IDLE_TICK_MS = 15_000;
/** 交接轮迟迟不回来（消息丢了 / 被别的进程吃掉）就放弃这次流程。 */
const HANDOFF_TIMEOUT_MS = 30 * 60_000;

/**
 * 轮内提交交接请求用的排队方式：排进当前这一轮的排队槽，下一个迭代边界就插进来。
 *
 * 这是「插入快一点」的关键——`after_turn` 要等整轮跑完，而上下文到阈值时往往正是这
 * 一轮最忙的时候。
 */
const HANDOFF_QUEUE_MODE = 'after_iteration' as const;

/** 这一轮被中止（或宿主在准备期取消）：不算压缩失败，不该往对话里写红条。 */
function isCancellation(error: unknown): boolean {
  return error instanceof Error && ['AbortError', 'AgentAbortError'].includes(error.name);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 失败后的退避：5s → 15s → 45s → 120s。 */
function retryDelayMs(failures: number): number {
  return Math.min(120_000, 5_000 * 3 ** Math.max(0, failures));
}

/**
 * 会话压缩：右键菜单手动压缩 + 上下文到阈值后的自动交接压缩。
 *
 * - 快速压缩：把历史里的工具过程聚合成一条占位调用（思考丢掉、图片换占位符）。
 *   不调模型、不丢轮次、不改对话正文，所以随手就能点一次。
 * - 模型压缩：把用户与助手的对话（不带工具调用与结果）交给模型写一段 checkpoint
 *   摘要，旧历史折成这段摘要加最近几轮。
 * - 自动压缩：最近一次请求的输入到阈值（默认 400K）时，以插件身份发一条「暂停并写
 *   交接文档」；那一轮结束后先快速压缩，估算仍高于模型压缩阈值（默认 100K）再做一次
 *   模型压缩，最后发「继续」照着交接文档接着做。
 *
 * 手动两条入口与轮前 compactHistory 都将当前压缩结果落盘，展示记录同步变化；
 * 对话区完整展示当前持久化记录，不额外保留压缩前的原始展示历史。
 *
 * 摘要走清单里的 `llm`（默认可复用当前会话模型）：换模型是插件的事，分段、预算与
 * 截断仍归内核的 `CompactionService`。
 */
export default function setup(ctx: PluginContext): void {
  const compact = ctx.agent?.compactIdleHistory;
  // 菜单动作走 `ctx.sessionMenu`（而不是桌面专用的 `ctx.desktop.sessionMenu`）：桌面端与
  // 远程会话宿主（`mica app-server --session-menu-host`）都能注册，两边都只是「转发一次
  // pluginId + action」，压的是这条会话自己的历史。
  const menu = ctx.sessionMenu;
  if (!compact || !menu) {
    ctx.health.report({
      issueKey: 'dependency:host',
      level: 'warn',
      message: '宿主没有提供会话历史压缩或会话菜单能力，会话压缩不可用',
      hint: '需要带会话菜单的常驻宿主（桌面端或 mica app-server --session-menu-host）',
    });
    return;
  }

  /* ------------------------------------------------------------ 设置与状态 */

  const settings = (): AutoCompactSettings => readAutoCompactSettings(ctx.settings?.get?.() ?? {});

  type Flow = {
    sessionId: string | null | undefined;
    request: string;
    display: string;
    resumeText?: string;
    releaseInput?: () => void;
    reply?: string;
    beforeTokens?: number;
    history: string;
    manual: boolean;
    state: AutoCompactState;
    controller: AbortController;
  };
  // Approval belongs to this process and this session. A reopened session keeps its
  // cooldown and result, but an old checkpoint cannot authorize another message.
  let active: Flow | undefined;
  let skipThisTurn = false;
  const sessionId = () => ctx.session?.describe()?.id;
  const owns = (flow: Flow) => active === flow && sessionId() === flow.sessionId && !flow.controller.signal.aborted;
  const readState = (): AutoCompactState =>
    active?.state ?? {
      ...normalizeAutoCompactState(ctx.sessionState?.get()),
      phase: 'idle',
    };
  const writeState = (patch: Partial<AutoCompactState>) => {
    const next = { ...readState(), ...patch };
    ctx.sessionState?.set(next);
    if (active) active.state = next;
    return next;
  };
  const historyVersion = (flow: Flow, messages = ctx.session?.messages() ?? []) => {
    const hash = createHash('sha256');
    const session = ctx.session?.describe();
    hash.update(JSON.stringify([session?.provider, session?.model, session?.role, session?.cwd]));
    for (const message of messages) {
      if (message.role === 'notice') continue;
      // A later save can project the original prompt in place of its short label.
      let content = message.content;
      if (Array.isArray(content) && content.length === 1 && content[0]?.type === 'text') content = messageText(content);
      if (message.role === 'user' && content === flow.display) content = flow.request;
      hash.update(JSON.stringify([message.role, content]));
    }
    return hash.digest('hex');
  };
  const lastUsageTokens = (): number | null => {
    const usage = ctx.agent?.lastUsage?.();
    return usage && Number.isFinite(usage.inputTokens) && usage.inputTokens > 0 ? usage.inputTokens : null;
  };
  const windowSize = (): number | undefined => ctx.agent?.contextWindowSize;

  /** 宿主排队槽里已有的输入条数：有用户消息在排就先让它跑。 */
  const pendingQueued = (owner: object): number => ctx.runtime?.queue?.list(owner).length ?? 0;

  const owner = () => (ctx.session?.captureOwner?.() ?? {}) as object;
  const finish = (flow: Flow, reason: string) => {
    if (active !== flow) return;
    try {
      if (sessionId() === flow.sessionId) {
        const queue = ctx.runtime?.queue;
        const queued = queue?.list(owner())[0];
        if (queued?.source === 'plugin' && queued.text === flow.request) queue?.dequeue(owner());
        writeState({ phase: 'idle', lastResult: reason });
      }
    } finally {
      active = undefined;
      flow.releaseInput?.();
      flow.controller.abort();
    }
  };
  ctx.onDispose(() => {
    if (active) finish(active, '自动压缩已停止');
  });
  const notify = (content: string, status: 'info' | 'success' | 'warning' | 'error'): void => {
    ctx.ui?.notice(content, { status, variant: 'compact', command: 'auto-compact', replace: true });
  };

  const show = (tokens: number): string => formatTokenCount(tokens, { roundedThousands: true });

  /* ------------------------------------------------------------ 交接文档落盘 */

  /**
   * 把交接文档另存一份。
   *
   * 模型压缩会把对话正文折成摘要，交接文档本身就不在对话里了；用户要回看「当时到底交接
   * 了什么」只能靠这份文件。失败只记日志——存不下不该让压缩失败，也不该多一条红字。
   */
  const saveHandover = (reply: string, requestText: string, usageTokens: number | null): string | null => {
    const root = ctx.paths?.config;
    if (!root || !reply.trim()) return null;
    try {
      const directory = join(root, 'handovers');
      mkdirSync(directory, { recursive: true });
      const sessionId = ctx.session?.describe?.()?.id ?? 'session';
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const file = join(directory, `${sessionId.replace(/[\\/]/g, '_')}-${stamp}.md`);
      const model = ctx.session?.describe?.()?.model;
      writeFileSync(
        file,
        [
          '# 自动压缩交接',
          '',
          `- 会话：${sessionId}`,
          `- 时间：${new Date().toISOString()}`,
          `- 上下文：${usageTokens ? formatTokenCount(usageTokens) : '未知'} tokens`,
          ...(model ? [`- 模型：${model}`] : []),
          '',
          '---',
          '',
          '## 交接要求',
          '',
          requestText,
          '',
          '---',
          '',
          reply.trim(),
          '',
        ].join('\n'),
        'utf-8',
      );
      return file;
    } catch (error) {
      ctx.logger.warn('compact.auto-handover-file-failed', { message: errorMessage(error) });
      return null;
    }
  };

  /* ------------------------------------------------------------ 发起交接 */

  const confirmSend = async (flow: Flow, stage: 'handoff' | 'resume', signal?: AbortSignal) => {
    if (!ctx.ask) return false;
    const handoff = stage === 'handoff';
    const question = ctx.ask.post(
      {
        title: handoff ? '即将发送交接请求，开始自动压缩？' : '压缩已生效，发送“继续”接着做原任务？',
        detail: handoff
          ? `当前上下文约 ${show(lastUsageTokens() ?? 0)} tokens。确认后会先让模型写交接文档，再压缩历史。`
          : '选择“我自己处理”会保留已压缩的历史，由你决定下一条消息。',
        options: [
          { id: 'send', label: handoff ? '继续自动压缩' : '发送“继续”' },
          { id: 'manual', label: '我自己处理' },
        ],
        summary: handoff ? '等待确认自动压缩' : '等待确认继续任务',
        timeoutMs: 60_000,
      },
      { signal: signal ? AbortSignal.any([signal, flow.controller.signal]) : flow.controller.signal },
    );
    const answer = await question.answered;
    return (
      owns(flow) &&
      !signal?.aborted &&
      answer.reason === 'answered' &&
      !answer.cancelled &&
      !answer.custom?.trim() &&
      answer.optionIds.length === 1 &&
      answer.optionIds[0] === 'send'
    );
  };

  const startHandoff = async (
    options: { manual?: boolean; queueMode?: typeof HANDOFF_QUEUE_MODE; signal?: AbortSignal } = {},
  ): Promise<{ message: string } & OperationOutcome> => {
    const runtime = ctx.runtime;
    if (!runtime?.submit || !ctx.background || (!options.manual && !ctx.ask)) {
      return { outcome: 'declined', code: 'unavailable', message: '当前宿主无法启动交接压缩' };
    }
    if (active) return { outcome: 'busy', code: 'in_progress', message: '本次交接压缩仍在进行' };
    if (pendingQueued(owner())) return { outcome: 'busy', code: 'queue_full', message: '请等排队消息发送后再交接' };
    const usageTokens = lastUsageTokens();
    if (!usageTokens) return { outcome: 'declined', code: 'no_usage', message: '当前会话还没有可交接的上下文' };
    const threshold = compactThreshold(settings(), windowSize());
    const tag = `〔${randomUUID().slice(0, 13)}〕`;
    const flow: Flow = {
      request: buildHandoffPrompt({ usageTokens, thresholdTokens: threshold, contextWindowSize: windowSize() }) + tag,
      display: handoffDisplayText(usageTokens, threshold) + tag,
      sessionId: sessionId(),
      state: readState(),
      history: '',
      manual: options.manual === true,
      controller: new AbortController(),
    };
    active = flow;
    try {
      writeState({ phase: 'confirm', phaseAt: Date.now(), triggeredAt: Date.now(), attemptAt: undefined });
      flow.history = historyVersion(flow);
      const shouldSubmit = () =>
        owns(flow) &&
        !options.signal?.aborted &&
        !pendingQueued(owner()) &&
        (flow.manual ||
          (settings().enabled && (lastUsageTokens() ?? 0) >= compactThreshold(settings(), windowSize()))) &&
        historyVersion(flow) === flow.history;
      if ((!flow.manual && !(await confirmSend(flow, 'handoff', options.signal))) || !shouldSubmit()) {
        if (owns(flow)) skipThisTurn = true;
        finish(flow, '已跳过本次自动压缩');
        return { outcome: 'cancelled', code: 'cancelled', message: '已跳过本次自动压缩' };
      }
      writeState({ phase: 'handoff', phaseAt: Date.now() });
      if (ctx.agent?.withMaintenance) {
        const untilCommitted = new Promise<void>((resolve) => {
          flow.releaseInput = resolve;
        });
        void ctx.agent
          .withMaintenance({ reason: 'compaction', label: '交接压缩', scope: 'input' }, () => untilCommitted)
          .catch(() => finish(flow, '无法保留交接压缩的输入窗口'));
      }
      const result = await runtime.submit(flow.request, {
        source: 'plugin',
        displayText: flow.display,
        queueMode: options.queueMode,
        shouldSubmit,
      });
      if (!result.ok) {
        finish(flow, `交接请求未发送（${result.reason}）`);
        ctx.logger.warn('compact.auto-handoff-failed', { reason: result.reason });
        return {
          outcome: result.reason === 'busy' ? 'busy' : 'cancelled',
          code: 'submit_failed',
          message: '交接请求未发送',
        };
      }
      ctx.logger.info('compact.auto-handoff', { usageTokens, threshold, queued: result.queued === true });
      return { outcome: 'success', code: 'handoff_started', message: '已提交交接请求，收到本次交接文档后开始压缩' };
    } catch (error) {
      if (owns(flow)) skipThisTurn = true;
      finish(flow, '交接请求未发送');
      ctx.logger.warn('compact.auto-handoff-failed', { message: errorMessage(error) });
      return { outcome: 'error', code: 'submit_failed', message: `交接请求未发送（${errorMessage(error)}）` };
    }
  };

  const handoffDuringTurn = async (agent: PluginAgentHandle) => {
    if (active || skipThisTurn || !ctx.ask || agent.mode !== 'session' || agent.signal?.aborted) return;
    if (agent.owner !== undefined && agent.owner !== ctx.session?.captureOwner?.()) return;
    const decision = shouldTrigger({
      settings: settings(),
      state: readState(),
      usage: agent.lastUsage(),
      contextWindowSize: agent.contextWindowSize ?? windowSize(),
      queued: pendingQueued(owner()),
      now: Date.now(),
    });
    if (decision.trigger) await startHandoff({ queueMode: HANDOFF_QUEUE_MODE, signal: agent.signal });
  };

  /* ------------------------------------------------------------ 压缩两段 */

  const summarize = async (transcript: string, prompt: string, signal?: AbortSignal): Promise<string> => {
    if (!ctx.llm) throw new Error('当前宿主没有模型接口');
    const result = await ctx.llm.request({
      purpose: '会话压缩摘要',
      system: prompt,
      user: transcript,
      timeoutMs: 120_000,
      signal,
    });
    if (!result.text.trim()) throw new Error('摘要请求返回了空内容');
    return result.text;
  };

  const compactNow = async (flow: Flow, signal: AbortSignal) => {
    const state = flow.state;
    const current = settings();
    if (state.attemptAt !== undefined && Date.now() - state.attemptAt < retryDelayMs(state.failures ?? 0)) return;
    const shouldApply = () =>
      owns(flow) &&
      !signal.aborted &&
      (flow.manual || settings().enabled) &&
      !pendingQueued(owner()) &&
      historyVersion(flow) === flow.history;
    if (!shouldApply()) {
      finish(flow, '会话已改变，本次自动压缩已取消');
      return;
    }
    let result: PluginIdleCompactOutcome;
    try {
      result = await compact({
        mode: 'quick',
        modelAboveTokens: current.modelCompactThreshold,
        shouldApply,
        ...(ctx.llm?.configured()
          ? {
              summarize: (transcript, prompt) =>
                summarize(transcript, prompt, AbortSignal.any([signal, flow.controller.signal])),
            }
          : {}),
        afterApply: ({ beforeTokens, afterTokens, appliedModes }) => {
          // This checkpoint and the compacted provider history share the same save.
          const modes = (appliedModes ?? []).map((mode) => (mode === 'quick' ? '快速压缩' : '模型压缩'));
          const failures = afterTokens >= compactThreshold(current, windowSize()) ? (state.failures ?? 0) + 1 : 0;
          const paused = failures >= MAX_FAILURES;
          const resume = !paused && settings().autoResume && ctx.ask;
          const summary = `自动压缩完成：${show(beforeTokens)} → ${show(afterTokens)}${modes.length ? `（${modes.join(' + ')}）` : ''}`;
          writeState({
            phase: resume ? 'resume' : 'idle',
            phaseAt: Date.now(),
            compactedTokens: afterTokens,
            staleUsageTokens: lastUsageTokens() ?? undefined,
            runs: (state.runs ?? 0) + 1,
            failures,
            lastResult: summary,
            attemptAt: undefined,
          });
          const lines = [summary];
          if (paused) lines.push('多次压缩后仍超过阈值，自动压缩已暂停。');
          if (current.saveHandover && ctx.paths?.config)
            lines.push(`交接文档备份目录：${join(ctx.paths.config, 'handovers')}`);
          notify(lines.join('\n'), paused ? 'warning' : 'success');
        },
      });
    } catch (error) {
      if (!owns(flow)) return;
      // afterApply can precede a rejected save. Restore its local mirror as well.
      flow.state = state;
      flow.releaseInput?.();
      if (isCancellation(error) || signal.aborted) {
        finish(flow, '自动压缩已取消');
        return;
      }
      const failures = (state.failures ?? 0) + 1;
      writeState({ failures, attemptAt: Date.now() });
      ctx.logger.warn('compact.auto-failed', { failures, message: errorMessage(error) });
      if (failures >= MAX_FAILURES) finish(flow, '自动压缩连续失败，已暂停');
      notify(
        `自动压缩未生效（${errorMessage(error)}）。${failures >= MAX_FAILURES ? '已暂停。' : '稍后重试。'}`,
        'warning',
      );
      return;
    }
    if (!owns(flow)) return;
    if (result.status === 'skipped') {
      if (result.reason === 'busy') return;
      const reason = result.reason === 'changed' ? '会话已改变' : '历史没有可节省的内容';
      finish(flow, reason);
      notify(`已跳过自动压缩：${reason}。`, 'warning');
      return;
    }
    flow.releaseInput?.();
    flow.beforeTokens = result.beforeTokens;
    if (current.saveHandover && flow.reply) saveHandover(flow.reply, flow.request, result.beforeTokens);
    if (flow.state.phase === 'idle') finish(flow, flow.state.lastResult!);
    ctx.logger.info('compact.auto-applied', {
      before: result.beforeTokens,
      after: result.afterTokens,
      modes: result.appliedModes,
    });
    if (owns(flow)) flow.history = historyVersion(flow);
  };

  const sendResume = async (flow: Flow, signal: AbortSignal) => {
    if (Date.now() - (flow.state.phaseAt ?? 0) < RESUME_DELAY_MS) return;
    const shouldSubmit = () =>
      owns(flow) &&
      !signal.aborted &&
      settings().autoResume &&
      (flow.manual || settings().enabled) &&
      !pendingQueued(owner()) &&
      historyVersion(flow) === flow.history;
    if (!shouldSubmit() || !(await confirmSend(flow, 'resume', signal)) || !shouldSubmit()) {
      finish(flow, '压缩已生效，由用户继续');
      return;
    }
    const afterTokens = flow.state.compactedTokens!;
    flow.resumeText = buildResumePrompt({ beforeTokens: flow.beforeTokens ?? afterTokens, afterTokens });
    writeState({ phase: 'resuming', phaseAt: Date.now() });
    const result = await ctx.runtime!.submit(flow.resumeText, {
      source: 'plugin',
      displayText: RESUME_DISPLAY_TEXT,
      ifIdle: true,
      shouldSubmit,
    });
    if (!result.ok) finish(flow, `继续指令未发送（${result.reason}）`);
    else ctx.logger.info('compact.auto-resume', { afterTokens });
  };

  const background = ctx.background?.register({
    id: 'auto-compact',
    immediate: true,
    every: () => (active ? ACTIVE_TICK_MS : IDLE_TICK_MS),
    run: async ({ signal }) => {
      const flow = active;
      if (!flow) return;
      try {
        if (!owns(flow) || Date.now() - (flow.state.phaseAt ?? 0) > HANDOFF_TIMEOUT_MS) {
          finish(flow, '自动压缩等待已结束');
        } else if (flow.state.phase === 'compact') await compactNow(flow, signal);
        else if (flow.state.phase === 'resume') await sendResume(flow, signal);
      } catch (error) {
        finish(flow, '本次自动压缩流程已停止');
        ctx.logger.warn('compact.auto-tick-failed', { message: errorMessage(error) });
      }
    },
  });
  if (background) ctx.onDispose(() => background.dispose());

  const intervene = () => {
    if (!active) return;
    const phase = active.state.phase;
    finish(active, '用户已接管会话');
    skipThisTurn = true;
    ctx.logger.info('compact.auto-user-intervened', { phase });
  };
  const foreign = (input: RuntimeTurnBeforeHookEvent['input']) =>
    input.source !== 'plugin' || (input.text !== active?.request && input.text !== active?.resumeText);
  const received = ctx.hooks.on<RuntimeInputReceivedHookEvent>(
    'input:received',
    ({ input }) => {
      if (foreign(input)) intervene();
    },
    { priority: -200 },
  );
  ctx.onDispose(() => received.dispose());
  const events = ctx.events.on('event', (event) => {
    if (
      event.type === 'input:corrected' ||
      event.type === 'session:invalidated' ||
      event.type === 'session:cleared' ||
      event.type === 'session:disposed'
    )
      intervene();
  });
  ctx.onDispose(() => events.dispose());
  const before = ctx.hooks.on<RuntimeTurnBeforeHookEvent>('turn:before', ({ input }) => {
    skipThisTurn = false;
    if (foreign(input)) intervene();
  });
  ctx.onDispose(() => before.dispose());

  const after = ctx.hooks.on<RuntimeTurnAfterHookEvent>('turn:after', async (event) => {
    const flow = active;
    if (flow) {
      if (!owns(flow) || event.outcome !== 'completed') {
        finish(flow, `交接轮 ${event.outcome}`);
        if (sessionId() === flow.sessionId) notify('自动压缩已取消：本轮未正常完成。', 'warning');
      } else if (flow.state.phase === 'handoff') {
        if (ctx.runtime?.queue?.list(owner()).some((item) => item.source === 'plugin' && item.text === flow.request))
          return;
        const messages = ctx.session?.messages() ?? [];
        const reply = findHandoffReply(messages, flow.request, flow.display);
        if (!reply) {
          finish(flow, '缺少本次交接回复');
          notify('自动压缩已取消：未收到本次交接文档。', 'warning');
          return;
        }
        flow.reply = reply;
        flow.history = historyVersion(flow, messages);
        writeState({ phase: 'compact', phaseAt: Date.now() });
        notify('交接文档已写好。', 'info');
      } else if (flow.state.phase === 'resuming' && !foreign(event.input)) finish(flow, '继续轮已结束');
      return;
    }
    if (
      skipThisTurn ||
      isAutoInput(event.input) ||
      event.outcome !== 'completed' ||
      ctx.agent?.mode === 'one-shot' ||
      !ctx.ask
    )
      return;
    const usage = ctx.agent?.lastUsage?.() ?? null;
    if ((readState().failures ?? 0) > 0 && usage && usage.inputTokens < compactThreshold(settings(), windowSize())) {
      writeState({ failures: 0 });
    }
    const decision = shouldTrigger({
      settings: settings(),
      state: readState(),
      usage,
      contextWindowSize: windowSize(),
      queued: pendingQueued(event.owner),
      now: Date.now(),
    });
    if (decision.trigger && !event.signal?.aborted) await startHandoff({ signal: event.signal });
  });
  ctx.onDispose(() => after.dispose());

  /* ------------------------------------------------------------ 轮内触发 */

  const onIterationRewrite = ctx.agent?.onIterationRewrite?.(async (_messages, agent) => {
    try {
      await handoffDuringTurn(agent);
    } catch (error) {
      // 触发判断失败只影响这一次请求的「要不要开始交接」，绝不能把正在跑的 turn 弄挂。
      if (!isCancellation(error)) {
        ctx.logger.warn('compact.auto-handoff-in-turn-failed', { message: errorMessage(error) });
      }
    }
    return null;
  });
  if (onIterationRewrite) ctx.onDispose(() => onIterationRewrite.dispose());

  /* ------------------------------------------------------------ 轮前压缩 */

  const prepare = ctx.hooks.on<PluginTurnPrepareEvent>(
    'turn:prepare',
    async ({ previous, current, compactHistory }) => {
      if (previous.providerId === current.providerId && previous.model === current.model) return;
      try {
        const outcome = await compactHistory({ mode: 'quick' });
        // 轮前这条路没有菜单可以回话：跳过（干净的会话、纯对话会话）是常态，留一行日志就
        // 够，别往对话里塞噪音；压掉了多少也记在这里，事后能对上「这一轮为什么变小了」。
        ctx.logger.info('compact.turn-prepare', {
          status: outcome.status,
          ...(outcome.status === 'skipped' ? { reason: outcome.reason } : { savedTokens: outcome.savedTokens }),
        });
      } catch (error) {
        // 压缩失败只提示、不牵动这一轮（宿主的 failPolicy 也会吞掉异常，那样连原因都看不见）。
        // 中止属于这一轮自己的事，不是压缩失败。
        if (isCancellation(error)) return;
        const message = errorMessage(error);
        ctx.logger.warn('compact.turn-prepare-failed', { message });
        ctx.ui?.notice(`切换模型后的自动快速压缩没做成：${message}。这一轮照常发送。`, {
          status: 'warning',
          variant: 'compact',
        });
      }
    },
  );
  ctx.onDispose(() => prepare.dispose());

  /* ------------------------------------------------------------ 菜单 */

  menu.register({
    run({ action }) {
      if ((action === 'quick' || action === 'model') && active) intervene();
      if (action === 'quick') return quick(compact);
      if (action === 'model') return model(ctx, compact);
      if (action === 'handoff') return startHandoff({ manual: true });
      return { outcome: 'declined' as const, code: 'unknown_action', message: `未知动作：${action}` };
    },
  });

  const autoReady = Boolean(ctx.runtime?.submit && ctx.background && ctx.ask);
  ctx.health.report({
    issueKey: 'dependency:host',
    level: autoReady ? 'ok' : 'warn',
    message: autoReady
      ? '会话压缩已就绪：会话菜单里可压缩，上下文到阈值会在发送交接请求前询问你'
      : '手动压缩可用；自动压缩需要宿主支持发送确认、消息提交与后台调度',
    ...(autoReady ? {} : { hint: '自动压缩只在常驻会话宿主（桌面端 / mica app-server）里生效' }),
  });
}

function quick(compact: CompactHistory) {
  return report(() => compact({ mode: 'quick' }), '快速压缩', '没有可清理的工具结果');
}

async function model(ctx: PluginContext, compact: CompactHistory) {
  const llm = ctx.llm;
  if (!llm)
    return { outcome: 'declined' as const, code: 'unavailable', message: '当前宿主没有模型接口，模型压缩不可用' };
  if (!llm.configured())
    return {
      outcome: 'declined' as const,
      code: 'unconfigured',
      message: '压缩摘要模型未配置：在插件设置里复用当前会话模型，或填写接口地址与模型',
    };
  const summarize = async (transcript: string, prompt: string): Promise<string> => {
    const result = await llm.request({
      purpose: '会话压缩摘要',
      system: prompt,
      user: transcript,
      timeoutMs: 120_000,
    });
    if (!result.text.trim()) throw new Error('摘要请求返回了空内容');
    return result.text;
  };
  return report(
    () => compact({ mode: 'model', summarize }),
    '模型压缩',
    '当前没有可压缩的历史，或压缩后预计不会节省上下文',
  );
}

/** 菜单动作没有别的地方可以说结果，这里的一句话就是全部反馈。 */
async function report(
  run: () => ReturnType<CompactHistory>,
  label: string,
  emptyMessage: string,
): Promise<{ message: string } & OperationOutcome> {
  let outcome;
  try {
    outcome = await run();
  } catch (error) {
    const cancelled = isCancellation(error);
    return {
      outcome: cancelled ? 'cancelled' : 'error',
      code: cancelled ? 'aborted' : 'compact_failed',
      message: `${label}失败：${errorMessage(error)}`,
    };
  }
  if (outcome.status === 'skipped' && outcome.reason === 'no-gain')
    return { outcome: 'skipped', code: 'no_gain', message: '预计无法节省上下文，已保留原历史' };
  if (outcome.status === 'skipped' && outcome.reason === 'changed')
    return { outcome: 'skipped', code: 'changed', message: '会话已改变，本次压缩已取消' };
  if (outcome.status === 'skipped')
    return {
      outcome: outcome.reason === 'busy' ? 'busy' : 'skipped',
      code: outcome.reason === 'busy' ? 'session_busy' : 'empty',
      message: outcome.reason === 'busy' ? '这条会话正忙，等这一轮结束再压' : emptyMessage,
    };
  const show = (tokens: number) => formatTokenCount(tokens, { roundedThousands: true });
  // 压缩前的数字锚在会话上一次真实请求上，误差不到 1%；压缩后的余量只能从「清掉多少」反推，
  // 一次压掉七八成时它同时含固定开销（提示词 + 工具定义，每条会话 16k~40k）的估算偏差，
  // 所以标成「约」，把实测更稳的清掉量单独写出来。
  return {
    outcome: 'success',
    code: 'applied',
    message: `${label}完成：${show(outcome.beforeTokens)} → 约 ${show(outcome.afterTokens)}（清掉 ${show(outcome.savedTokens)}）`,
  };
}
