import { resolve } from 'node:path';
import { recordSubagentTaskUsage } from '@packages/mica-agent/index.js';
import setupModelEffortContext from '@packages/mica-builtin-commands/startup/model-effort-context/index.js';
import { micaConfig } from '@packages/mica-config/index.js';
import { micaContext } from '@packages/mica-context/index.js';
import { AgentRuntime } from '../agent/AgentRuntime.js';
import { rewrittenContextUsage } from '@packages/mica-context/contextUsage.js';
import { compactContextResult } from '../agent/agentCompaction.js';
import { SessionController } from '../session/SessionController.js';
import type { RuntimeTurnLease } from '../session/SessionController.js';
import { toCompactedConversationDisplay } from '../plugins/commands/compactConversation.js';

export type CompactCliOptions = {
  sessionId: string;
  cwd?: string;
  force?: boolean;
  pruneOnly?: boolean;
  /**
   * 与交互式 `/compact` 同源：把工具调用与结果聚合成一条占位调用、丢掉思考、把媒体块
   * 换成占位符；不改动对话正文、不丢轮次、不调用模型（可重复执行）。
   */
  toolResultsOnly?: boolean;
  signal?: AbortSignal;
};

export type CompactCliResult = {
  ok: boolean;
  sessionId: string;
  code?: 'not_needed' | 'error';
  error?: string;
  mode?: string;
  strategy?: string;
  beforeCount?: number;
  afterCount?: number;
  summarizedCount?: number;
  keptCount?: number;
  beforeTokenEstimate?: number;
  afterTokenEstimate?: number;
  savedTokenEstimate?: number;
  savedRatio?: number;
  contextWindowSize?: number;
  contextUsageRatio?: number;
  summary?: string;
  /** tool-results-only 模式：被聚合成一条占位调用的工具调用数。 */
  toolCallsAggregated?: number;
  /** tool-results-only 模式：被聚合成占位调用的工具结果消息数。 */
  toolResultsReplaced?: number;
  /** tool-results-only 模式：被丢弃的思考条目数。 */
  reasoningItemsDropped?: number;
  /** tool-results-only 模式：被替换为占位符的媒体块数（图片/文档）。 */
  mediaItemsReplaced?: number;
};

const SUMMARIZE_INSTRUCTIONS = [
  'Summarize this conversation into a compact checkpoint for the next coding agent.',
  'Preserve concrete paths, commands, validation results, user constraints, and pending work.',
  'Return only the requested <analysis> and <summary> blocks.',
].join('\n');

export async function runCompact(options: CompactCliOptions): Promise<CompactCliResult> {
  if (options.cwd) process.chdir(resolve(options.cwd));
  const disposeModelEffortContext = setupModelEffortContext();
  let agent: AgentRuntime | null = null;
  let lease: RuntimeTurnLease | null = null;
  let release: (() => Promise<void>) | undefined;
  try {
    const needsModel = !options.pruneOnly && !options.toolResultsOnly;
    if (needsModel) await ensureCompactModelRule(micaConfig.get().model, options.signal);
    agent = new AgentRuntime({});
    let sessionCwd: string | null = null;
    const sessionController = new SessionController({
      agent,
      // Restore the session directly without updating shared runtime config.
      config: { apply() {} },
      ui: {
        restore() {
          // Headless compact has no interactive UI to restore.
        },
      },
    });
    lease = sessionController.cloud ? await sessionController.acquireRuntimeLease(options.sessionId, false) : sessionController.acquireTurnLease(options.sessionId);
    if (lease && sessionController.cloud) release = () => sessionController.releaseRuntimeLease(lease);
    if (!lease) return { ok: false, sessionId: options.sessionId, code: 'error', error: '会话正忙，请在本轮结束后压缩' };
    const resumed = sessionController.cloud ? await sessionController.resumeAsync(options.sessionId) : sessionController.resume(options.sessionId);
    if (!resumed.ok) {
      return { ok: false, sessionId: options.sessionId, code: 'error', error: resumed.message };
    }
    sessionCwd = resumed.session?.cwd ?? null;
    // 调用方未显式指定 --dir 时，把进程切回会话自己的工作目录，避免
    // saveCurrent 把无关的 process.cwd() 覆盖进会话文件。
    if (!options.cwd && sessionCwd) {
      try {
        process.chdir(resolve(sessionCwd));
      } catch {
        // Best-effort: an unreachable session cwd must not fail compact.
      }
    }
    if (needsModel) {
      await ensureCompactModelRule(agent.config.model, options.signal);
      agent.configureForRun(
        {
          providerId: agent.config.provider.id,
          model: agent.config.model,
          effort: agent.config.effort,
        },
        true,
      );
    }

    const snapshot = agent.getSnapshot();
    if (snapshot.messages.length < 2) {
      return {
        ok: false,
        sessionId: options.sessionId,
        code: 'not_needed',
        error: '当前会话内容较少，暂不需要 compact',
      };
    }

    const service = new micaContext.CompactionService();
    const compacted = await service.compact({
      messages: snapshot.messages,
      signal: options.signal,
      options: options.toolResultsOnly
        ? {
            toolResultsOnly: true,
            contextWindowSize:
              snapshot.contextWindowSize ??
              micaConfig.getModelRule(agent.config.model, agent.config.provider).contextSize,
          }
        : {
            force: options.pruneOnly === true || options.force === true,
            pruneOnly: options.pruneOnly === true,
            lightweightPrune: options.pruneOnly === true,
            contextWindowSize:
              snapshot.contextWindowSize ??
              micaConfig.getModelRule(agent.config.model, agent.config.provider).contextSize,
          },
      summarize: async (transcript, prompt) => {
        const owner = agent;
        if (!owner) throw new Error('Agent is not available for summarization');
        const subAgent = owner.createSubAgent(
          { systemPrompt: prompt },
          { helper: { kind: 'compaction', purpose: 'summarize' } },
        );
        const startedAt = new Date().toISOString();
        let status: 'completed' | 'failed' | 'killed' = 'failed';
        try {
          const summary = await subAgent.query([SUMMARIZE_INSTRUCTIONS, '', transcript].join('\n'), {
            signal: options.signal,
          });
          status = 'completed';
          return summary;
        } catch (error) {
          if (
            options.signal?.aborted ||
            (error instanceof Error && (error.name === 'AbortError' || error.name === 'AgentAbortError'))
          ) {
            status = 'killed';
          }
          throw error;
        } finally {
          // 摘要请求走子代理，不进主 usageHistory；它同样是本会话的模型开销，
          // 记进 subagentUsageHistory，否则 compact 的那次调用在 Stats 里不可见。
          const usageRecord = recordSubagentTaskUsage(owner, subAgent, {
            taskId: 'compact-summary',
            subagentType: 'compact',
            description: '生成 compact 摘要',
            model: owner.config.model,
            effort: 'none',
            status: options.signal?.aborted ? 'killed' : status,
            startedAt,
            finishedAt: new Date().toISOString(),
          });
          if (sessionController.cloud && usageRecord) {
            // Billing is independent of whether applying the summary succeeds.
            for (const request of usageRecord.requests) await sessionController.cloud.client.recordAccountReceipt({
              sessionId: options.sessionId, source:'helper', helperId:'compaction', idempotencyKey: request.usageId ?? `${startedAt}:${request.requestIndex}`,
              provider:request.provider, providerId:request.providerId, model:request.model, inputTokens:request.inputTokens,
              totalTokens:request.totalTokens,cachedInputTokens:request.cachedInputTokens,outputTokens:request.outputTokens,
              createdAt:Date.parse(request.occurredAt || startedAt), metadata:{task: {...usageRecord,requests:undefined},occurredAt:request.occurredAt},
            });
          }
        }
      },
    });
    options.signal?.throwIfAborted();

    const result = compactContextResult(snapshot, compacted);
    if (result.preview) {
      return {
        ok: true,
        sessionId: sessionController.getCurrentSessionId(),
        mode: result.mode,
        strategy: result.strategy,
        beforeCount: result.beforeCount,
        afterCount: result.afterCount,
        summarizedCount: result.summarizedCount,
        keptCount: result.keptCount,
        beforeTokenEstimate: result.beforeTokenEstimate,
        afterTokenEstimate: result.afterTokenEstimate,
        savedTokenEstimate: result.savedTokenEstimate,
        savedRatio: result.savedRatio,
        contextWindowSize: result.contextWindowSize,
        contextUsageRatio: result.contextUsageRatio,
        summary: result.summary,
        toolCallsAggregated: result.toolCallsAggregated,
        toolResultsReplaced: result.toolResultsReplaced,
        reasoningItemsDropped: result.reasoningItemsDropped,
        mediaItemsReplaced: result.mediaItemsReplaced,
      };
    }

    if (result.messages.length === 0) {
      return {
        ok: false,
        sessionId: sessionController.getCurrentSessionId(),
        code: 'error',
        error: 'Compact produced an empty model history; the original session was preserved',
      };
    }

    options.signal?.throwIfAborted();
    try {
      agent.loadSnapshot({
        ...snapshot,
        messages: result.messages,
        displayUsage: rewrittenContextUsage(result.afterTokenEstimate, result.messages.length, snapshot.lastUsage),
        // Keep usage statistics across compact so Stats stays continuous.
        usageHistory: snapshot.usageHistory,
        lastUsage: snapshot.lastUsage,
        // loadSnapshot 整组替换该字段：显式带上，别把摘要请求刚记的用量丢掉。
        subagentUsageHistory: agent.getSubagentUsageHistory(),
      });
    } catch (error) {
      agent.loadSnapshot(snapshot);
      throw error;
    }

    const conversationMessages = toCompactedConversationDisplay(agent.toConversationMessages());
    if (conversationMessages.length === 0) {
      agent.loadSnapshot(snapshot);
      return {
        ok: false,
        sessionId: sessionController.getCurrentSessionId(),
        code: 'error',
        error: 'Compact removed all usable conversation content; the original session was restored',
      };
    }

    options.signal?.throwIfAborted();
    try {
      if (!sessionController.saveCurrent({ preserveTitle: true, turnState: 'completed', conversationMessages })) {
        throw new Error('压缩结果没能写入会话文件');
      }
      if (sessionController.cloud) await sessionController.flushCloud();
    } catch (error) {
      agent.loadSnapshot(snapshot);
      throw error;
    }
    return {
      ok: true,
      sessionId: sessionController.getCurrentSessionId(),
      mode: result.mode,
      strategy: result.strategy,
      beforeCount: result.beforeCount,
      afterCount: result.afterCount,
      summarizedCount: result.summarizedCount,
      keptCount: result.keptCount,
      beforeTokenEstimate: result.beforeTokenEstimate,
      afterTokenEstimate: result.afterTokenEstimate,
      savedTokenEstimate: result.savedTokenEstimate,
      savedRatio: result.savedRatio,
      contextWindowSize: result.contextWindowSize,
      contextUsageRatio: result.contextUsageRatio,
      summary: result.summary,
      toolCallsAggregated: result.toolCallsAggregated,
      toolResultsReplaced: result.toolResultsReplaced,
      reasoningItemsDropped: result.reasoningItemsDropped,
      mediaItemsReplaced: result.mediaItemsReplaced,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const notNeeded =
      error instanceof micaContext.CompactionNotNeededError ||
      (typeof message === 'string' && message.includes('暂不需要 compact'));
    return {
      ok: false,
      sessionId: options.sessionId,
      code: notNeeded ? 'not_needed' : 'error',
      error: message,
    };
  } finally {
    if (release) await release();
    else lease?.release();
    disposeModelEffortContext();
  }
}

async function ensureCompactModelRule(model: string, signal?: AbortSignal): Promise<void> {
  try {
    await micaConfig.ensureModelRule(model, signal, micaConfig.providerForModel(model));
  } catch (error) {
    if (signal?.aborted) throw error;
    console.error(
      `Model metadata unavailable for ${model}; using generic defaults: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
