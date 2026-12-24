import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Message } from '@earendil-works/pi-ai';
import { piAssistant, piUser } from './piMessageFixtures.js';
import { micaContext, type CompactResult } from '@packages/mica-context/index.js';
import type { MicaUiConversationMessage } from '@packages/mica-ui/index.js';
import type { AgentRuntime, AgentRuntimeSnapshot } from './AgentRuntime.js';
import type { SessionController } from '../session/SessionController.js';
import { compactIdleSessionHistory } from './agentCompaction.js';

afterEach(() => vi.restoreAllMocks());

describe('compactIdleSessionHistory display history', () => {
  it.each(['quick', 'model'] as const)(
    'persists the current %s result instead of freezing the old display',
    async (mode) => {
      let snapshot: AgentRuntimeSnapshot = {
        providerId: 'test',
        protocol: 'openai_responses',
        model: 'm',
        effort: 'none',
        role: 'default',
        messageFormat: 'pi-ai-v1',
        messages: [piUser('original task'), piAssistant('original answer')],
        usageHistory: [],
        lastUsage: undefined,
      };
      const replacement = [piUser('compacted history')];
      vi.spyOn(micaContext.CompactionService.prototype, 'compact').mockResolvedValue({
        messages: replacement,
        beforeCount: 2,
        afterCount: 1,
        beforeTokenEstimate: 100,
        afterTokenEstimate: 10,
        savedTokenEstimate: 90,
      } as CompactResult);
      let persisted = display(snapshot.messages);
      const notice: MicaUiConversationMessage = { role: 'notice', content: 'compaction completed' };
      const notices: MicaUiConversationMessage[] = [];
      const agent = {
        getSnapshot: () => snapshot,
        loadSnapshot: (next: AgentRuntimeSnapshot) => {
          snapshot = next;
        },
        getSubagentUsageHistory: () => [],
        estimateRequestOverheadTokens: () => 0,
      } as unknown as AgentRuntime;
      const sessionController = {
        flushCompaction: vi.fn(),
        getConversationMessages: () => persisted,
        saveCurrent: (options: { conversationMessages?: MicaUiConversationMessage[] }) => {
          persisted = options.conversationMessages ?? display(snapshot.messages);
          return true;
        },
      } as unknown as SessionController;
      const compose = () => [...display(snapshot.messages), ...notices];

      await compactIdleSessionHistory({
        agent,
        sessionController,
        mode,
        summarize: async () => 'summary',
        conversationMessages: compose,
        afterApply: () => {
          notices.push(notice);
        },
      });

      expect(snapshot.messages).toEqual(replacement);
      expect(persisted).toEqual([...display(replacement), notice]);
      expect(compose()).toEqual(persisted);
      expect(persisted.some((message) => message.content === 'original answer')).toBe(false);
    },
  );

  it('leaves the save projection unset when no display composer is supplied', async () => {
    const snapshot = { messageFormat: 'pi-ai-v1', messages: [piUser('old'), piAssistant('answer')] };
    vi.spyOn(micaContext.CompactionService.prototype, 'compact').mockResolvedValue({
      messages: [piUser('summary')],
      beforeCount: 2,
      afterCount: 1,
      beforeTokenEstimate: 100,
      afterTokenEstimate: 10,
      savedTokenEstimate: 90,
    } as CompactResult);
    const saveCurrent = vi.fn((_options?: unknown) => true);
    await compactIdleSessionHistory({
      agent: {
        getSnapshot: () => snapshot,
        loadSnapshot: vi.fn(),
        getSubagentUsageHistory: () => [],
        estimateRequestOverheadTokens: () => 0,
      } as unknown as AgentRuntime,
      sessionController: { saveCurrent, flushCompaction: vi.fn() } as unknown as SessionController,
    });
    expect(saveCurrent.mock.calls[0]?.[0]).not.toHaveProperty('conversationMessages');
  });

  it('protects the latest request for idle model compaction', async () => {
    const snapshot = {
      messageFormat: 'pi-ai-v1',
      contextWindowSize: 100_000,
      messages: [piUser('old'), piAssistant('answer')],
    };
    const compact = vi.spyOn(micaContext.CompactionService.prototype, 'compact').mockImplementation(async (input) => {
      expect(input.options).toMatchObject({
        summaryInput: 'dialogue',
        preserveLatestUserMessage: true,
      });
      return {
        messages: [piUser('summary')],
        beforeCount: 2,
        afterCount: 1,
        beforeTokenEstimate: 100,
        afterTokenEstimate: 10,
        savedTokenEstimate: 90,
      } as CompactResult;
    });

    await compactIdleSessionHistory({
      agent: {
        getSnapshot: () => snapshot,
        loadSnapshot: vi.fn(),
        getSubagentUsageHistory: () => [],
        estimateRequestOverheadTokens: () => 0,
      } as unknown as AgentRuntime,
      sessionController: { saveCurrent: () => true, flushCompaction: vi.fn() } as unknown as SessionController,
      mode: 'model',
      summarize: async () => 'summary',
    });

    expect(compact).toHaveBeenCalledOnce();
  });

  it('refuses to report a compaction whose save was dropped', async () => {
    let snapshot: { messageFormat: string; messages: Message[] } = {
      messageFormat: 'pi-ai-v1',
      messages: [piUser('old'), piAssistant('answer')],
    };
    const before = snapshot.messages;
    vi.spyOn(micaContext.CompactionService.prototype, 'compact').mockResolvedValue({
      messages: [piUser('summary')],
      beforeCount: 2,
      afterCount: 1,
      beforeTokenEstimate: 100,
      afterTokenEstimate: 10,
      savedTokenEstimate: 90,
    } as CompactResult);
    const agent = {
      getSnapshot: () => snapshot,
      loadSnapshot: (next: typeof snapshot) => {
        snapshot = next;
      },
      getSubagentUsageHistory: () => [],
      estimateRequestOverheadTokens: () => 0,
    };

    // 宿主拒绝了这次写入：内存里已经是压过的历史，磁盘上还是旧的。报成功等于骗人——
    // 下一轮 refreshFromStore() 会把这份压缩结果整份丢掉。
    await expect(
      compactIdleSessionHistory({
        agent: agent as unknown as AgentRuntime,
        sessionController: { saveCurrent: () => false } as unknown as SessionController,
      }),
    ).rejects.toThrow('压缩结果没能写入会话快照');
    expect(snapshot.messages).toEqual(before);

    // 写盘自己抛错也一样：先退回压缩前那份，再把错误交出去。
    await expect(
      compactIdleSessionHistory({
        agent: agent as unknown as AgentRuntime,
        sessionController: {
          saveCurrent: () => {
            throw new Error('disk full');
          },
        } as unknown as SessionController,
      }),
    ).rejects.toThrow('disk full');
    expect(snapshot.messages).toEqual(before);
  });
});

function display(messages: Message[]): MicaUiConversationMessage[] {
  return messages.flatMap((message): MicaUiConversationMessage[] => {
    if (message.role !== 'user' && message.role !== 'assistant') return [];
    const content =
      typeof message.content === 'string'
        ? message.content
        : message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('');
    return [{ role: message.role, content }];
  });
}

/** 一次压缩的估算结果：只填调用方真正会读的那几个字段。 */
function estimate(messages: Message[], before: number, after: number): CompactResult {
  return {
    messages,
    summary: 'summary',
    mode: 'pruned',
    strategy: 'tool_results_only',
    beforeCount: 2,
    afterCount: messages.length,
    summarizedCount: 0,
    keptCount: messages.length,
    beforeTokenEstimate: before,
    afterTokenEstimate: after,
    savedTokenEstimate: Math.max(0, before - after),
    savedRatio: 0,
    boundaryIndex: -1,
    promptTooLongRetries: 0,
    forced: false,
    preview: false,
  } as CompactResult;
}

/**
 * 快速 + 可选模型压缩要在**一次**提交里完成：租约、维护窗口与写盘都只有一份，中途
 * 失败或不值得压时整体放弃，绝不留下「只压了一半」的历史。
 */
describe('compactIdleSessionHistory compaction modes', () => {
  function harness(options: { messages?: Message[] } = {}) {
    const original = options.messages ?? [piUser('task'), piAssistant('answer')];
    let snapshot: AgentRuntimeSnapshot = {
      providerId: 'test',
      protocol: 'openai_responses',
      model: 'm',
      effort: 'none',
      role: 'default',
      messageFormat: 'pi-ai-v1',
      messages: original,
      usageHistory: [],
      lastUsage: undefined,
    };
    // 桩照 `AgentRuntime` 的形态做：`getSnapshot()` 把活对象递出去、`setPluginState`
    // 就地改它，而 `loadSnapshot` 会归一化出一份新记录——「回滚能不能退掉插件写下的
    // 状态」正取决于这三者的关系。
    let pluginState: Record<string, unknown> = { 'session-notes': { text: 'before' } };
    const loadSnapshot = vi.fn((next: AgentRuntimeSnapshot) => {
      snapshot = next;
      pluginState = { ...(next.pluginState ?? {}) };
    });
    const saveCurrent = vi.fn(() => true);
    const setPluginState = vi.fn((pluginId: string, value: unknown) => {
      // 就地改：与 `AgentRuntime.setPluginState` 一样，入口那份快照里的引用会跟着变。
      pluginState[pluginId] = value;
    });
    const agent = {
      getSnapshot: () => ({ ...snapshot, pluginState }),
      loadSnapshot,
      setPluginState,
      getSubagentUsageHistory: () => [],
      estimateRequestOverheadTokens: () => 0,
    } as unknown as AgentRuntime;
    const sessionController = { saveCurrent, flushCompaction: vi.fn() } as unknown as SessionController;
    return {
      agent,
      sessionController,
      saveCurrent,
      loadSnapshot,
      setPluginState,
      pluginState: () => pluginState,
      snapshot: () => snapshot,
      original,
    };
  }

  it('runs only the model step when model compaction is requested', async () => {
    const h = harness({
      messages: [
        piUser('original context '.repeat(5000)),
        piAssistant('answer '.repeat(5000)),
      ],
    });
    const summarized = [piUser('checkpoint summary')];
    const compact = vi
      .spyOn(micaContext.CompactionService.prototype, 'compact')
      .mockResolvedValueOnce(estimate(summarized, 100_000, 5_000));

    const outcome = await compactIdleSessionHistory({
      agent: h.agent,
      sessionController: h.sessionController,
      mode: 'model',
      summarize: async () => 'summary',
    });

    expect(compact).toHaveBeenCalledOnce();
    expect(outcome).toMatchObject({ status: 'applied', appliedModes: ['model'] });
    if (outcome.status !== 'applied') throw new Error(`Expected compaction, got ${outcome.reason}`);
    expect(outcome.savedTokens).toBeGreaterThan(0);
    expect(outcome.afterTokens).toBeLessThan(outcome.beforeTokens);
    expect(h.sessionController.flushCompaction).toHaveBeenCalledWith('model');
    expect(h.snapshot().messages).toEqual(summarized);
    expect(h.saveCurrent).toHaveBeenCalledOnce();
  });

  it('先撤掉旧的过程回执，再写下这次压缩的回执', async () => {
    const h = harness();
    vi.spyOn(micaContext.CompactionService.prototype, 'compact').mockResolvedValueOnce(
      estimate([piUser('shortened')], 90_000, 500),
    );
    const order: string[] = [];

    await compactIdleSessionHistory({
      agent: h.agent,
      sessionController: h.sessionController,
      pruneNotices: () => order.push('prune'),
      afterApply: () => order.push('record'),
    });

    expect(order).toEqual(['prune', 'record']);
  });

  it('压不出东西时不动既有的过程回执', async () => {
    const h = harness();
    vi.spyOn(micaContext.CompactionService.prototype, 'compact').mockResolvedValueOnce(
      estimate([piUser('task'), piAssistant('answer')], 90_000, 90_000),
    );
    const pruneNotices = vi.fn();

    const outcome = await compactIdleSessionHistory({
      agent: h.agent,
      sessionController: h.sessionController,
      pruneNotices,
    });

    expect(outcome).toMatchObject({ status: 'skipped', reason: 'no-gain' });
    expect(pruneNotices).not.toHaveBeenCalled();
  });

  it('withdraws a staged notice and restores memory on a rejected cloud compaction', async () => {
    const h = harness();
    const rollback = vi.fn();
    vi.spyOn(micaContext.CompactionService.prototype, 'compact').mockResolvedValueOnce(
      estimate([piUser('shortened')], 90_000, 500),
    );
    vi.mocked(h.sessionController.flushCompaction).mockRejectedValueOnce(new Error('revision changed'));
    await expect(compactIdleSessionHistory({
      agent: h.agent, sessionController: h.sessionController, clearToolResultsOnly: true,
      withNoticeTransaction(commit) { commit(); return rollback; },
    })).rejects.toThrow('revision changed');
    expect(h.sessionController.flushCompaction).toHaveBeenCalledWith('clear');
    expect(rollback).toHaveBeenCalledOnce();
    expect(h.snapshot().messages).toEqual(h.original);
  });

  it('stops after the quick step when the estimate is already low enough', async () => {
    const h = harness();
    const quicked = [piUser('task'), piAssistant('answer')];
    const compact = vi
      .spyOn(micaContext.CompactionService.prototype, 'compact')
      .mockResolvedValueOnce(estimate(quicked, 100_000, 20_000));

    const outcome = await compactIdleSessionHistory({
      agent: h.agent,
      sessionController: h.sessionController,
      mode: 'quick',
    });

    expect(compact).toHaveBeenCalledOnce();
    expect(outcome).toMatchObject({ status: 'applied', appliedModes: ['quick'], savedTokens: 80_000 });
    expect(h.sessionController.flushCompaction).toHaveBeenCalledWith('strong');
    expect(h.saveCurrent).toHaveBeenCalledOnce();
  });

  it('writes nothing when model compaction fails', async () => {
    const h = harness();
    vi.spyOn(micaContext.CompactionService.prototype, 'compact')
      .mockRejectedValueOnce(new Error('摘要请求失败'));

    await expect(
      compactIdleSessionHistory({
        agent: h.agent,
        sessionController: h.sessionController,
        mode: 'model',
        summarize: async () => 'summary',
      }),
    ).rejects.toThrow('摘要请求失败');

    expect(h.loadSnapshot).not.toHaveBeenCalled();
    expect(h.snapshot().messages).toEqual(h.original);
    expect(h.saveCurrent).not.toHaveBeenCalled();
  });

  it('reports changed without touching anything when shouldApply refuses up front', async () => {
    const h = harness();
    const compact = vi.spyOn(micaContext.CompactionService.prototype, 'compact');

    const outcome = await compactIdleSessionHistory({
      agent: h.agent,
      sessionController: h.sessionController,
      shouldApply: () => false,
    });

    expect(outcome).toEqual({ status: 'skipped', reason: 'changed' });
    expect(compact).not.toHaveBeenCalled();
    expect(h.saveCurrent).not.toHaveBeenCalled();
  });

  it('drops the finished result when shouldApply refuses before the commit', async () => {
    const h = harness();
    vi.spyOn(micaContext.CompactionService.prototype, 'compact')
      .mockResolvedValueOnce(estimate([piUser('summary')], 100_000, 5_000));
    // 第一次（对齐磁盘后）同意，第二次（写盘前）发现历史已经被换掉。
    const shouldApply = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);

    const outcome = await compactIdleSessionHistory({
      agent: h.agent,
      sessionController: h.sessionController,
      mode: 'model',
      summarize: async () => 'summary',
      shouldApply,
    });

    expect(shouldApply).toHaveBeenCalledTimes(2);
    expect(outcome).toEqual({ status: 'skipped', reason: 'changed' });
    expect(h.loadSnapshot).not.toHaveBeenCalled();
    expect(h.snapshot().messages).toEqual(h.original);
    expect(h.saveCurrent).not.toHaveBeenCalled();
  });

  it('reports no-gain instead of pretending an unchanged history was compacted', async () => {
    const h = harness();
    vi.spyOn(micaContext.CompactionService.prototype, 'compact').mockResolvedValueOnce(
      estimate([piUser('task'), piAssistant('answer')], 100_000, 100_000),
    );

    const outcome = await compactIdleSessionHistory({
      agent: h.agent,
      sessionController: h.sessionController,
      mode: 'quick',
    });

    expect(outcome).toEqual({ status: 'skipped', reason: 'no-gain' });
    expect(h.saveCurrent).not.toHaveBeenCalled();
  });

  it('rolls the in-memory snapshot back when afterApply throws', async () => {
    const h = harness();
    vi.spyOn(micaContext.CompactionService.prototype, 'compact').mockResolvedValueOnce(
      estimate([piUser('summary')], 100_000, 10_000),
    );

    await expect(
      compactIdleSessionHistory({
        agent: h.agent,
        sessionController: h.sessionController,
        afterApply: () => {
          // 先写了几笔状态（插件的「压到第几步」），再在写 notice 时失败。
          h.setPluginState('session-compact', { phase: 'resume' });
          throw new Error('notice failed');
        },
      }),
    ).rejects.toThrow('notice failed');

    expect(h.snapshot().messages).toEqual(h.original);
    // 插件状态也要退回去：这次压缩整体没发生，不能留下「已经压过」的状态。
    expect(h.pluginState()).toEqual({ 'session-notes': { text: 'before' } });
    expect(h.saveCurrent).not.toHaveBeenCalled();
  });

  it('rolls back when the display projection throws instead of leaving a compacted memory', async () => {
    const h = harness();
    vi.spyOn(micaContext.CompactionService.prototype, 'compact').mockResolvedValueOnce(
      estimate([piUser('summary')], 100_000, 10_000),
    );

    // 展示记录（provider 投影 + notice）在提交窗口里组装失败：磁盘不会写，内存也不能
    // 留着那份压过的历史。
    await expect(
      compactIdleSessionHistory({
        agent: h.agent,
        sessionController: h.sessionController,
        conversationMessages: () => {
          throw new Error('projection failed');
        },
      }),
    ).rejects.toThrow('projection failed');

    expect(h.snapshot().messages).toEqual(h.original);
    expect(h.saveCurrent).not.toHaveBeenCalled();
  });
});
