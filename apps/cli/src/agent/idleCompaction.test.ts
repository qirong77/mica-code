import { describe, expect, it, vi } from 'vitest';
import type { Message } from '@earendil-works/pi-ai';
import type { IMicaConfig } from '@packages/mica-config/index.js';
import { micaContext } from '@packages/mica-context/index.js';
import { assistant, toolBatch, user } from '@packages/mica-context/testFixtures.js';
import { micaSession } from '@packages/mica-session/index.js';
import type { AgentRuntimeSnapshot } from './AgentRuntime.js';

const testConfig: IMicaConfig = {
  provider: 'test-provider',
  model: 'test-model',
  effort: 'none',
  contextWindowSize: 1000,
  providers: [
    {
      id: 'test-provider',
      api_base: 'https://example.com/v1',
      api_key: 'test-key',
      protocol: 'openai_chat_completions',
      models: ['test-model', 'other-model'],
      supportsEffort: false,
    },
  ],
};

vi.mock('@packages/mica-config/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@packages/mica-config/index.js')>();
  return {
    ...actual,
    micaConfig: {
      ...actual.micaConfig,
      get: () => testConfig,
      update: () => testConfig,
      resetSessionModelDefaults: () => testConfig,
      prepareSessionModelDefaults: async () => testConfig,
      assertValid: () => {},
      getModelRule: () => ({ contextSize: 400_000 }),
    },
  };
});

/** 一条像真的会话：若干轮「用户请求 + 两批工具调用 + 一条回答」。 */
function history(rounds: number): Message[] {
  return Array.from({ length: rounds }, (_, index) => index + 1).flatMap((turn) => [
    user(`task ${turn}`),
    ...toolBatch(`read${turn}`),
    ...toolBatch(`shell${turn}`, 'run_shell'),
    assistant(`answer ${turn}`),
  ]);
}

/** 只有对话、没有工具过程的历史：快速压缩动不了它，模型压缩才有得压。 */
function dialogue(rounds: number): Message[] {
  return Array.from({ length: rounds }, (_, index) => index + 1).flatMap((turn) => [
    user(`task ${turn} ${'request '.repeat(200)}`),
    assistant(`answer ${turn} ${'finding '.repeat(200)}`),
  ]);
}

/** 工具过程与长对话各占一半：快速压缩与模型压缩都能真压出东西。 */
function mixed(rounds: number): Message[] {
  return Array.from({ length: rounds }, (_, index) => index + 1).flatMap((turn) => [
    user(`task ${turn} ${'request '.repeat(200)}`),
    ...toolBatch(`read${turn}`),
    ...toolBatch(`shell${turn}`, 'run_shell'),
    assistant(`answer ${turn} ${'finding '.repeat(200)}`),
  ]);
}

/** 真实会话：CompactionService + AgentRuntime + 落盘 store，摘要请求由用例自己钉住。 */
async function mountSession(input: { messages: Message[]; contextWindowSize?: number }) {
  const { AgentRuntime } = await import('./AgentRuntime.js');
  const { SessionController } = await import('../session/SessionController.js');

  const agent = new AgentRuntime();
  const snapshot: AgentRuntimeSnapshot = {
    providerId: 'test-provider',
    protocol: 'openai_chat_completions',
    model: 'test-model',
    effort: 'none',
    role: 'default',
    messageFormat: 'pi-ai-v1',
    messages: input.messages,
    usageHistory: [],
    lastUsage: undefined,
    contextWindowSize: input.contextWindowSize ?? 400_000,
  };
  agent.loadSnapshot(snapshot);

  const controller = new SessionController({
    agent: agent as never,
    store: micaSession.createStore(),
    config: { apply: () => undefined },
    ui: { restore: vi.fn() },
  });
  const sessionId = controller.getCurrentSessionId();
  expect(controller.saveCurrent({ allowEmpty: true })).toBe(true);
  const saveCurrent = vi.spyOn(controller, 'saveCurrent');
  return {
    agent,
    controller,
    saveCurrent,
    persisted: () => controller.load(sessionId)?.snapshot.messages ?? [],
    persistedUsage: () => controller.load(sessionId)?.snapshot.displayUsage,
  };
}

/**
 * 轮次之外的压缩：要看的是「租约之外的一次调用到底写了什么、写了几次」。
 */
async function compactIdle(input: {
  messages: Message[];
  contextWindowSize?: number;
  modelAboveTokens?: number;
  shouldApply?: () => boolean;
}) {
  const { compactIdleSessionHistory } = await import('./agentCompaction.js');
  const session = await mountSession(input);
  const summarize = vi.fn(async () => 'checkpoint summary');
  const outcome = await compactIdleSessionHistory({
    agent: session.agent,
    sessionController: session.controller,
    mode: 'quick',
    ...(input.modelAboveTokens !== undefined ? { modelAboveTokens: input.modelAboveTokens } : {}),
    ...(input.shouldApply ? { shouldApply: input.shouldApply } : {}),
    summarize,
  });

  return {
    outcome,
    summarize,
    saveCurrent: session.saveCurrent,
    messages: session.agent.getSnapshot().messages,
    persisted: session.persisted(),
    persistedUsage: session.persistedUsage(),
  };
}

describe('idle compaction on a real session', () => {
  it('stages quick, then lets the model fold the dialogue, and saves once', async () => {
    const original = mixed(8);
    const run = await compactIdle({ messages: original, contextWindowSize: 4_000, modelAboveTokens: 1 });

    // 两步都真的压出了东西：工具过程先被聚合，对话再折成 checkpoint 摘要。
    expect(run.outcome).toMatchObject({ status: 'applied', appliedModes: ['quick', 'model'] });
    expect(run.summarize).toHaveBeenCalledOnce();
    expect(JSON.stringify(run.messages)).toContain(micaContext.COMPACT_SUMMARY_PREFIX);
    expect(JSON.stringify(run.messages)).not.toContain('shell1');
    expect(JSON.stringify(run.messages)).not.toContain('task 1 ');
    // 内存与磁盘是同一份，而且只写了一次：中间那份快速压缩的结果没有单独落盘。
    expect(run.persisted).toEqual(run.messages);
    expect(run.saveCurrent).toHaveBeenCalledOnce();
    // 界面上的 ctx 徽标读压缩后的估算（`lastUsage` 仍留给 Stats 对账）。
    expect(run.persistedUsage?.totalTokens).toBeLessThan(micaContext.estimateContextTokens(original));
  });

  it('still lets the model do the work when quick had nothing to clean', async () => {
    const original = dialogue(10);
    const run = await compactIdle({ messages: original, contextWindowSize: 4_000, modelAboveTokens: 1 });

    // 只有对话、没有工具过程：快速压缩这一步没有可清理的内容，模型那步才是真正压的。
    expect(run.outcome).toMatchObject({ status: 'applied', appliedModes: ['model'] });
    expect(run.summarize).toHaveBeenCalledOnce();
    // 对话被折成 checkpoint 摘要 + 最近几轮，旧的正文不再原样发送。
    expect(JSON.stringify(run.messages)).toContain(micaContext.COMPACT_SUMMARY_PREFIX);
    expect(JSON.stringify(run.messages)).not.toContain('task 1 ');
    expect(run.saveCurrent).toHaveBeenCalledOnce();
    expect(run.persisted).toEqual(run.messages);
  });

  it('does not call the model when the quick step already brought the estimate down', async () => {
    const run = await compactIdle({ messages: history(4), modelAboveTokens: 10_000_000 });

    expect(run.outcome).toMatchObject({ status: 'applied', appliedModes: ['quick'] });
    expect(run.summarize).not.toHaveBeenCalled();
    expect(run.saveCurrent).toHaveBeenCalledOnce();
  });

  it('writes nothing when shouldApply says the history is no longer the one it read', async () => {
    const original = history(4);
    const run = await compactIdle({
      messages: original,
      modelAboveTokens: 1,
      shouldApply: () => false,
    });

    expect(run.outcome).toEqual({ status: 'skipped', reason: 'changed' });
    expect(run.summarize).not.toHaveBeenCalled();
    // 一次都没写：控制器自己的 saveCurrent 只发生在准备会话那一次。
    expect(run.saveCurrent).not.toHaveBeenCalled();
    expect(run.persisted).toEqual(original);
  });

  it('keeps the summary request usage when the compaction rolls back', async () => {
    const { compactIdleSessionHistory } = await import('./agentCompaction.js');
    const session = await mountSession({ messages: dialogue(10), contextWindowSize: 4_000 });
    // 宿主自己起摘要子代理（插件没配摘要模型）时，那笔请求由内核记账。
    vi.spyOn(session.agent, 'createSubAgent').mockReturnValue({
      usageHistory: [
        {
          provider: 'test-provider',
          providerId: 'test-provider',
          turnId: 1,
          requestIndex: 0,
          messageCount: 3,
          model: 'test-model',
          inputTokens: 1_200,
          outputTokens: 200,
          totalTokens: 1_400,
          paidTokenRate: 0,
        },
      ],
      query: async () => 'checkpoint summary',
    } as never);

    // 摘要跑完、准备写盘时失败：这次压缩整体不算数。
    await expect(
      compactIdleSessionHistory({
        agent: session.agent,
        sessionController: session.controller,
        mode: 'quick',
        modelAboveTokens: 1,
        afterApply: () => {
          throw new Error('save rejected');
        },
      }),
    ).rejects.toThrow('save rejected');

    // 历史退回去了，但摘要那一次请求真花过钱：用量必须留着，Stats 与插件归属才看得见。
    expect(session.agent.getSnapshot().messages).toEqual(dialogue(10));
    const usage = session.agent.getSubagentUsageHistory();
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({ taskId: 'compact-summary', subagentType: 'compact' });
  });
});
