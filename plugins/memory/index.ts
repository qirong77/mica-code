import { join } from 'node:path';
import { resolveMicaHome } from '@packages/mica-config/brand.js';
import type { PluginContext, PluginHistoricalSession } from '@packages/mica-plugin/index.js';
import { pluginLogPath } from '@packages/mica-plugin/index.js';
import {
  CURATOR_SYSTEM_PROMPT,
  applyCuratorOperations,
  buildCuratorUserPrompt,
  parseCuratorNotes,
  parseCuratorOutput,
  type CuratorConversationMessage,
  type CuratorOperation,
} from './curator.js';
import { requestCuratorCompletion } from './providers.js';
import { MemorySnapshotCache, formatMemorySection } from './section.js';
import { curatorReady, describeCurator, settingsFromValues, type MemorySettings } from './settings.js';
import { MEMORY_DIR_NAME, MemoryRepository } from './store.js';
import { contextScopes, resolveMemoryContext, scopeKey, type MemoryContext, type MemoryScope } from './scope.js';

/**
 * 记忆插件。
 *
 * 记忆插件对 Agent 只暴露一个能力：注入一小段用户背景到 system prompt。
 *
 * 背景只包括用户的泛化偏好，以及常用工作目录和它们的大致用途。整理在后台完成，
 * 不注册 memory 工具、不注册命令、不让其他 Agent 自己写入记忆；项目的命令、坑点、
 * 架构和细节都留在仓库的 Agent.md / AGENTS.md。
 */

const PLUGIN_ID = 'memory';
const CURATOR_SUBAGENT_TYPE = 'memory-curator';
const PROMPT_SECTION_ORDER = 900;
/**
 * 整理的最小输入：少于这么多条用户 / 助手消息就直接跳过。
 *
 * 「回复一句 ok」这种轮次没有可沉淀的内容，不该为它发一次模型请求。真实使用里
 * 一次有信息量的会话至少有四五个来回，取 8 条（约 4 轮）作为门槛。
 */
const MIN_CONVERSATION_MESSAGES = 8;
const HISTORY_SCAN_INTERVAL_MS = 3 * 60 * 60_000;
const HISTORY_SCAN_LIMIT = 12;

type MemoryReviewOutcome = { ok: boolean; message: string };

export default function setupMemory(ctx: PluginContext): void {
  const prompt = ctx.prompt;
  if (!prompt) throw new Error('memory 需要宿主提供 prompt 能力');

  const repository = new MemoryRepository({
    rootDir: join(ctx.paths?.config ?? resolveMicaHome(), MEMORY_DIR_NAME),
    resolveBudgets: () => readSettings(ctx).budgets,
  });

  /** 会话工作目录只用于让整理器判断当前目录是否值得记录。 */
  const contextFor = (owner?: unknown): MemoryContext => {
    const cwd = ctx.session?.describe(owner)?.cwd ?? null;
    return resolveMemoryContext(repository.root, cwd);
  };

  const snapshots = new MemorySnapshotCache();
  const sessionKey = () => ctx.session?.describe()?.id ?? 'no-session';
  /** 会话内冻结，避免记忆每轮变化打掉 prompt cache。 */
  const signatureOf = (_context: MemoryContext) => 'profile|directory';

  // 记忆只由后台整理器写入，不向 Agent 注册写入工具。
  let disposed = false;
  let active: AbortController | null = null;
  const memoryEnabled = () => !disposed && readSettings(ctx).enabled;
  ctx.onDispose(() => {
    disposed = true;
    active?.abort();
  });

  // order 900：保留在用户会话笔记之前；段落本身只注入用户背景。
  const section = prompt.section({
    id: 'memory',
    order: PROMPT_SECTION_ORDER,
    render: () => {
      if (!memoryEnabled()) return '';
      const context = contextFor();
      const scopes = contextScopes(context);
      return formatMemorySection(
        snapshots.get(sessionKey(), signatureOf(context), { load: (list) => repository.snapshots(list) }, scopes),
      );
    },
  });
  ctx.onDispose(() => section.dispose());

  const curatorType = ctx.subagents?.registerType({
    name: CURATOR_SUBAGENT_TYPE,
    description:
      'Extract durable cross-session facts from a finished session, choosing the narrowest memory scope. Read-only, single turn, no context inheritance.',
    systemPrompt: CURATOR_SYSTEM_PROMPT,
    // 回答结束后的自动整理不是用户发起的委派：它照常记账，但不该让子代理 dock 闪一下。
    activity: 'maintenance',
    allowedTools: [],
    writeMode: 'none',
    contextModeDefault: 'none',
    effort: false,
    maxTurns: 1,
  });
  if (curatorType) ctx.onDispose(() => curatorType.dispose());

  let running = false;

  const runCurator = async (options: { manual: boolean; owner?: unknown }): Promise<MemoryReviewOutcome> => {
    if (running) return { ok: false, message: '记忆整理正在进行中，稍后再试。' };
    running = true;
    const controller = new AbortController();
    active = controller;
    let release: (() => void) | null = null;
    let attempted: MemorySettings | null = null;
    try {
      const settings = readSettings(ctx, options.owner);
      if (disposed || !settings.enabled) return { ok: false, message: '记忆已关闭。' };
      // 一次性运行（`mica exec`）没有「下一次会话」：整理只会多花一次模型调用，
      // 而且写下的记忆这次也用不上。
      if (ctx.agent?.mode === 'one-shot') {
        return { ok: true, message: '一次性运行不整理记忆。' };
      }
      if (!options.manual && !settings.autoCapture) {
        return { ok: true, message: '自动整理未开启。' };
      }

      release = repository.acquireCuratorLock();
      if (!release) return { ok: false, message: '其他会话正在整理记忆，稍后再试。' };
      const state = repository.readState();
      if (!options.manual && withinInterval(state.lastRunAt, settings.minIntervalMinutes)) {
        return { ok: true, message: '距上次整理还不到间隔，跳过。' };
      }

      const messages = collectConversation(
        ctx,
        options.owner,
        Math.max(MIN_CONVERSATION_MESSAGES, settings.maxMessages),
      );
      if (messages.length < MIN_CONVERSATION_MESSAGES) {
        return { ok: true, message: '对话太短，跳过整理。' };
      }

      // 绑定发起时的上下文：等待模型期间 `/cd` 不能把结果写到另一个仓库。
      const source = contextFor(options.owner);
      const scopes = contextScopes(source);
      const ensureActive = () => {
        const current = readSettings(ctx, options.owner);
        if (disposed || !current.enabled || (!options.manual && !current.autoCapture)) controller.abort();
        controller.signal.throwIfAborted();
      };
      // 发起付费请求前保留节流基线；取消、进程退出也不能让下次自动整理立即重发。
      repository.writeState({
        lastRunAt: new Date().toISOString(),
        lastMode: settings.curatorMode,
        lastApplied: 0,
        lastError: null,
        processedSessions: state.processedSessions,
      });
      attempted = settings;
      const requested = await requestOperations(
        ctx,
        settings,
        source,
        repository.snapshots(scopes),
        messages.slice(-settings.maxMessages),
        { owner: options.owner, signal: controller.signal, ensureActive },
      );
      ensureActive();
      if (!requested.ok) {
        repository.writeState({
          lastRunAt: new Date().toISOString(),
          lastMode: settings.curatorMode,
          lastApplied: 0,
          lastError: requested.error,
          processedSessions: state.processedSessions,
        });
        ctx.health.report({
          level: 'warn',
          message: `记忆整理失败：${requested.error}`,
          hint:
            settings.curatorMode === 'direct'
              ? '检查插件设置里的整理接口地址 / Key / 模型是否可用。'
              : '检查当前模型配置是否可用；也可以改用独立 provider。',
        });
        return { ok: false, message: `记忆整理失败：${requested.error}` };
      }

      const outcome = applyCuratorOperations(repository, scopeResolver(source), requested.operations);
      const error = outcome.failures.map((failure) => `${failure.scope}: ${failure.message}`).join('；');
      repository.writeState({
        lastRunAt: new Date().toISOString(),
        lastMode: settings.curatorMode,
        lastApplied: outcome.applied,
        lastError: error || null,
        processedSessions: state.processedSessions,
      });

      if (error) {
        ctx.health.report({
          level: 'warn',
          message: `记忆整理有 ${outcome.failures.length} 项未能写入`,
          hint: `${error}（通常是 old_text 对不上或整层超出安全上限；下次整理会重新尝试）`,
        });
      } else if (outcome.applied > 0) {
        ctx.health.report({ level: 'ok', message: `记忆已更新：应用 ${outcome.applied} 条操作` });
      }

      const summary =
        outcome.applied > 0
          ? `记忆整理完成：应用 ${outcome.applied} 条操作${requested.skipped > 0 ? `（忽略 ${requested.skipped} 条非法操作）` : ''}。`
          : '记忆整理完成：这次没有值得保存的内容。';
      const detail = error ? `\n未能写入：${error}` : '';
      return { ok: !error, message: `${summary}${detail}` };
    } catch (error) {
      if (controller.signal.aborted) return { ok: true, message: '记忆整理已取消。' };
      const message = error instanceof Error ? error.message : String(error);
      if (attempted) {
        try {
          repository.writeState({
            lastRunAt: new Date().toISOString(),
            lastMode: attempted.curatorMode,
            lastApplied: 0,
            lastError: message,
            processedSessions: repository.readState().processedSessions,
          });
        } catch (stateError) {
          ctx.logger.warn('memory:state-write-failed', { error: String(stateError) });
        }
      }
      ctx.logger.warn('memory:curator-failed', { error: message });
      ctx.health.report({
        level: 'warn',
        message: `记忆整理出错：${message}`,
        hint: `查看插件日志（${pluginLogPath(ctx.pluginId)}）。`,
      });
      return { ok: false, message: `记忆整理出错：${message}` };
    } finally {
      release?.();
      active = null;
      running = false;
    }
  };

  const hasHistoricalSessionRead = () =>
    Boolean(ctx.historicalSessions?.listRecent || ctx.session?.listRecent);

  const historicalSessions = (settings: MemorySettings): PluginHistoricalSession[] => {
    const now = Date.now();
    const options = {
      limit: HISTORY_SCAN_LIMIT,
      updatedAfter: now - settings.lookbackDays * 24 * 60 * 60_000,
      updatedBefore: now - settings.idleHours * 60 * 60_000,
    };
    return (ctx.historicalSessions?.listRecent?.(options) ?? ctx.session?.listRecent?.(options) ?? [])
      .filter((session) => session.turnState === 'completed' && !session.parentSessionId)
      .filter((session) => session.id !== ctx.session?.describe()?.id);
  };

  const runHistoricalCurator = async (signal?: AbortSignal): Promise<MemoryReviewOutcome> => {
    if (!hasHistoricalSessionRead()) return { ok: true, message: '当前宿主没有历史会话读取能力。' };
    if (running) return { ok: true, message: '记忆整理已在其他任务中进行。' };
    running = true;
    const controller = new AbortController();
    const combinedSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    let release: (() => void) | null = null;
    try {
      const settings = readSettings(ctx);
      if (disposed || !settings.enabled || !settings.autoCapture) return { ok: true, message: '自动整理未开启。' };
      if (ctx.agent?.mode === 'one-shot') return { ok: true, message: '一次性运行不整理历史会话。' };

      release = repository.acquireCuratorLock();
      if (!release) return { ok: true, message: '其他会话正在整理记忆。' };
      const state = repository.readState();
      if (withinInterval(state.lastRunAt, settings.minIntervalMinutes)) {
        return { ok: true, message: '距上次整理还不到间隔，跳过。' };
      }

      const pending = historicalSessions(settings).filter(
        (session) => state.processedSessions[session.id] !== session.updatedAt,
      );
      if (pending.length === 0) return { ok: true, message: '没有新的、已闲置的历史会话。' };

      const owner = ctx.session?.captureOwner?.();
      const processedSessions = { ...state.processedSessions };
      const candidates: Array<{ session: PluginHistoricalSession; messages: CuratorConversationMessage[] }> = [];
      let applied = 0;
      let considered = 0;
      let failures = 0;
      // The rollout cap applies to sessions with enough material to curate, not
      // to the first N files. Short subagent/placeholder sessions are common in
      // the recent window; letting them consume the cap would make a real batch
      // look empty until the next background tick.
      for (const session of pending) {
        const messages = collectConversationMessages(
          session.messages,
          Math.max(MIN_CONVERSATION_MESSAGES, settings.maxMessages),
        );
        if (messages.length < MIN_CONVERSATION_MESSAGES) {
          processedSessions[session.id] = session.updatedAt;
          considered += 1;
          continue;
        }
        if (candidates.length < settings.maxRollouts) candidates.push({ session, messages });
      }

      if (candidates.length === 0) {
        repository.writeState({
          ...state,
          lastRunAt: new Date().toISOString(),
          lastMode: settings.curatorMode,
          lastApplied: 0,
          lastError: null,
          processedSessions,
        });
        return { ok: true, message: '没有新的、已闲置且内容足够的历史会话。' };
      }

      repository.writeState({
        ...state,
        lastRunAt: new Date().toISOString(),
        lastMode: settings.curatorMode,
        lastApplied: 0,
        lastError: null,
        processedSessions,
      });

      for (const candidate of candidates) {
        combinedSignal.throwIfAborted();
        const { session, messages } = candidate;

        const source = resolveMemoryContext(repository.root, session.cwd ?? null);
        const requested = await requestOperations(
          ctx,
          settings,
          source,
          repository.snapshots(contextScopes(source)),
          messages,
          {
            owner,
            signal: combinedSignal,
            ensureActive: () => {
              if (disposed || !readSettings(ctx).enabled) controller.abort();
              combinedSignal.throwIfAborted();
            },
          },
        );
        if (!requested.ok) {
          failures += 1;
          ctx.logger.warn('memory:historical-curator-failed', { sessionId: session.id, error: requested.error });
          continue;
        }

        const outcome = applyCuratorOperations(repository, scopeResolver(source), requested.operations);
        applied += outcome.applied;
        considered += 1;
        if (outcome.failures.length > 0) {
          failures += outcome.failures.length;
          ctx.logger.warn('memory:historical-apply-failed', {
            sessionId: session.id,
            failures: outcome.failures.map((failure) => failure.message),
          });
        } else {
          processedSessions[session.id] = session.updatedAt;
        }
        repository.writeState({
          ...state,
          lastRunAt: new Date().toISOString(),
          lastMode: settings.curatorMode,
          lastApplied: applied,
          lastError: failures > 0 ? `${failures} 项未完成` : null,
          processedSessions,
        });
      }

      repository.writeState({
        ...state,
        lastRunAt: new Date().toISOString(),
        lastMode: settings.curatorMode,
        lastApplied: applied,
        lastError: failures > 0 ? `${failures} 项未完成` : null,
        processedSessions,
      });
      if (failures > 0) {
        ctx.health.report({ level: 'warn', message: `历史记忆整理完成，但有 ${failures} 项未写入` });
      } else if (applied > 0) {
        ctx.health.report({ level: 'ok', message: `历史记忆已更新：整理 ${considered} 条会话，应用 ${applied} 条操作` });
      }
      return {
        ok: failures === 0,
        message: applied > 0
          ? `历史记忆整理完成：处理 ${considered} 条会话，应用 ${applied} 条操作。`
          : `历史记忆整理完成：处理 ${considered} 条会话，没有新增长期事实。`,
      };
    } catch (error) {
      if (combinedSignal.aborted) return { ok: true, message: '历史记忆整理已取消。' };
      const message = error instanceof Error ? error.message : String(error);
      ctx.logger.warn('memory:historical-curator-failed', { error: message });
      ctx.health.report({ level: 'warn', message: `历史记忆整理出错：${message}` });
      return { ok: false, message: `历史记忆整理出错：${message}` };
    } finally {
      release?.();
      running = false;
    }
  };

  const historicalBackground = ctx.background?.register({
    id: 'historical-curator',
    immediate: true,
    every: HISTORY_SCAN_INTERVAL_MS,
    run: async ({ signal }) => {
      await runHistoricalCurator(signal);
    },
  });
  if (historicalBackground) ctx.onDispose(() => historicalBackground.dispose());

  const hook = ctx.hooks.on(
    'turn:after',
    (event) => {
      const payload = event as { outcome?: string; owner?: unknown } | null;
      if (!payload || payload.outcome !== 'completed') return;
      if (disposed) return;
      // Persistent hosts curate historical sessions at startup. Keep the
      // current-session fallback for lightweight hosts that do not expose the
      // bounded history projection.
      if (hasHistoricalSessionRead()) return;
      const settings = readSettings(ctx, payload.owner);
      if (!settings.enabled) return;
      if (!settings.autoCapture) return;
      // 不 await：整理要发一次模型请求，不能把 turn:after 后面的队列启动、
      // 下一轮输入都拖住。`running` 标志保证同一时间只有一个整理在跑。
      void runCurator({ manual: false, owner: payload.owner });
    },
    { pluginId: PLUGIN_ID },
  );
  ctx.onDispose(() => hook.dispose());

  reportStartupHealth(ctx, repository, contextFor);
  ctx.logger.info('memory:ready', { root: repository.root });
}

type CuratorRequestOutcome =
  | { ok: true; operations: CuratorOperation[]; skipped: number; notes: string | null }
  | { ok: false; error: string };

/**
 * 把一份 prompt 变成操作。
 *
 * 解析失败时再问一次，而不是直接放弃：真实模型偶尔会退回自己熟悉的另一套 schema
 * （Codex 的 `op` / `path` / `value`），而记忆整理本身没有第二次机会——下一次整理
 * 要等间隔到期。重试只带一句「上一条输出不可用」和严格的 schema。
 */
async function requestOperations(
  ctx: PluginContext,
  settings: MemorySettings,
  context: MemoryContext,
  snapshotList: ReturnType<MemoryRepository['snapshots']>,
  messages: CuratorConversationMessage[],
  options: { owner?: unknown; signal: AbortSignal; ensureActive(): void },
): Promise<CuratorRequestOutcome> {
  const user = buildCuratorUserPrompt({ snapshots: snapshotList, context: describeContext(context), messages });
  options.ensureActive();
  const first = await runCuratorPrompt(ctx, settings, user, options);
  options.ensureActive();
  if (first.ok) return logNotes(ctx, first);
  if (!first.retryable) return { ok: false, error: first.error };

  ctx.logger.warn('memory:curator-retry', { error: first.error });
  const correction = [
    user,
    '',
    '<correction>',
    `上一条回复无法使用：${first.error}`,
    first.raw ? `收到的内容：${first.raw.slice(0, 500)}` : '',
    '只输出一个 JSON 对象，字段名只能是 scope / action / old_text / content。scope 只能是 profile 或 directory。',
    '</correction>',
  ].join('\n');
  const second = await runCuratorPrompt(ctx, settings, correction, options);
  return second.ok ? logNotes(ctx, second) : { ok: false, error: second.error };
}

/** `notes` 是「没写进去、但该让用户知道」的一句话（多半是「这属于你的画像，要我记住吗」），落进插件日志，不进对话。 */
function logNotes(
  ctx: PluginContext,
  outcome: { ok: true; operations: CuratorOperation[]; skipped: number; notes: string | null },
): CuratorRequestOutcome {
  if (outcome.notes) ctx.logger.info('memory:curator-notes', { notes: outcome.notes });
  return outcome;
}

type CuratorAttempt =
  | { ok: true; operations: CuratorOperation[]; skipped: number; notes: string | null }
  | { ok: false; error: string; retryable: boolean; raw?: string };

async function runCuratorPrompt(
  ctx: PluginContext,
  settings: MemorySettings,
  user: string,
  options: { owner?: unknown; signal: AbortSignal },
): Promise<CuratorAttempt> {
  const settle = (text: string): CuratorAttempt => {
    const parsed = parseCuratorOutput(text);
    return parsed.ok
      ? { ...parsed, notes: parseCuratorNotes(text) }
      : { ok: false, error: parsed.error, retryable: true, raw: parsed.raw };
  };

  if (settings.curatorMode === 'direct') {
    const llm = ctx.llm;
    if (!llm || !llm.configured(options.owner)) {
      return {
        ok: false,
        retryable: false,
        error:
          '整理接口未配置完整：需要接口地址与模型名（插件设置 → Memory）；Key 填 ${ENV_VAR} 时该环境变量需要在启动 Mica 的进程里可见',
      };
    }
    return settle(
      await requestCuratorCompletion(llm, {
        system: CURATOR_SYSTEM_PROMPT,
        user,
        signal: options.signal,
        owner: options.owner,
      }),
    );
  }

  if (!ctx.subagents) {
    return {
      ok: false,
      retryable: false,
      error: '当前宿主不提供子代理能力；请把整理模式改成「独立接口」并填写 provider 配置',
    };
  }

  const result = await ctx.subagents.run({
    type: CURATOR_SUBAGENT_TYPE,
    description: 'Consolidate session memory',
    prompt: user,
    contextMode: 'none',
    maxTurns: 1,
    signal: options.signal,
    caller: { owner: options.owner },
  });
  // partial 也接受：整理子代理没有工具，partial 通常只是最后一句被截断，
  // 只要拿到了可解析的 JSON 就没必要整次丢掉。
  const usable = result.status === 'completed' || (result.status === 'partial' && Boolean(result.output.trim()));
  if (!usable) {
    return {
      ok: false,
      retryable: false,
      error: `整理子代理未完成（${result.status}）${result.error ? `：${result.error}` : ''}`,
    };
  }
  return settle(result.output);
}

function scopeResolver(_context: MemoryContext) {
  return (operation: CuratorOperation): { ok: true; scope: MemoryScope } | { ok: false; error: string } => {
    if (operation.scope === 'profile') return { ok: true, scope: { kind: 'profile' } };
    if (operation.scope === 'directory') return { ok: true, scope: { kind: 'directory' } };
    return { ok: false, error: `不支持的记忆类型：${operation.scope}` };
  };
}

function describeContext(context: MemoryContext): string {
  return [
    context.cwd ? `当前工作目录：${context.cwd}` : '当前工作目录：未知',
    '记忆范围：只允许保存用户的泛化偏好，以及常用目录和宽泛用途；不保存项目技术细节。',
  ].join('\n');
}

/** 取最近若干条用户 / 助手消息；工具、notice、图片都不进整理输入。 */
function collectConversation(ctx: PluginContext, owner: unknown, maxMessages: number): CuratorConversationMessage[] {
  const raw = ctx.session?.messages(owner) ?? [];
  return collectConversationMessages(raw, maxMessages);
}

function collectConversationMessages(
  raw: CuratorConversationMessage[] | Array<{ role?: string; content?: unknown }>,
  maxMessages: number,
): CuratorConversationMessage[] {
  const messages: CuratorConversationMessage[] = [];
  for (let index = raw.length - 1; index >= 0 && messages.length < maxMessages; index -= 1) {
    const message = raw[index]!;
    if (message.role !== 'user' && message.role !== 'assistant') continue;
    const text = extractText(message.content);
    if (!text.trim()) continue;
    messages.push({ role: message.role, content: text });
  }
  return messages.reverse();
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (!part || typeof part !== 'object') return '';
      const block = part as { type?: unknown; text?: unknown };
      return block.type === 'text' && typeof block.text === 'string' ? block.text : '';
    })
    .filter(Boolean)
    .join('\n');
}

function withinInterval(lastRunAt: string | null, minutes: number): boolean {
  if (minutes <= 0) return false;
  const last = Date.parse(lastRunAt ?? '');
  if (!Number.isFinite(last)) return false;
  const elapsed = Date.now() - last;
  // 时钟回拨（elapsed < 0）不算在间隔内，否则会把整理永久停掉。
  return elapsed >= 0 && elapsed < minutes * 60_000;
}

function reportStartupHealth(ctx: PluginContext, repository: MemoryRepository, contextFor: () => MemoryContext): void {
  if (!readSettings(ctx).enabled) {
    ctx.health.report({ level: 'ok', message: '记忆已关闭：插件设置里的「启用记忆」关掉了' });
    return;
  }
  const issues = ctx.settings.validate();
  if (issues.length > 0) {
    ctx.health.report({
      level: 'warn',
      message: `配置不完整：${issues.map((issue) => `${issue.label} ${issue.message}`).join('；')}`,
      hint: '在配置页的 Plugins → Memory 里修正。',
    });
    return;
  }

  const settings = readSettings(ctx);
  const context = contextFor();
  const snapshots = repository.snapshots(contextScopes(context));
  const total = snapshots.reduce((sum, snapshot) => sum + snapshot.entries.length, 0);
  const usage = snapshots
    .map((snapshot) => `${scopeKey(snapshot.scope)} ${snapshot.chars}/${snapshot.budget}`)
    .join(' · ');

  if (settings.autoCapture && settings.curatorMode === 'direct' && !curatorReady(ctx.llm)) {
    ctx.health.report({
      level: 'warn',
      message: '自动整理已开启，但独立接口还没配置完整',
      hint: '填写接口地址、API Key 与模型名，或把整理模式改回「宿主子代理」。',
    });
    return;
  }

  ctx.health.report({
    level: 'ok',
    message: `用户背景已就绪：注入 ${snapshots.length} 类 · ${total} 条（${usage}）`,
    hint: describeCurator(settings, ctx.llm),
  });
}

/**
 * 生效设置按 owner 取：轮次结束触发的整理属于**发起它的那条会话**，
 * 期间用户切到别的会话不能改变这次整理用的模型或阈值。
 */
function readSettings(ctx: PluginContext, owner?: unknown): MemorySettings {
  const values = (ctx.sessionSettings?.get(owner) ?? ctx.settings.get()) as Record<string, string | undefined>;
  return settingsFromValues(values);
}
