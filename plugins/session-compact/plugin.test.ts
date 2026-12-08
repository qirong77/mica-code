import { describe, expect, it } from 'vitest';
import type {
  PluginContext,
  PluginIdleCompactOptions,
  PluginIdleCompactOutcome,
  PluginSessionMenuHandler,
  PluginTurnPrepareEvent,
} from '@packages/mica-plugin/index.js';
import setup from './index.js';

type Harness = {
  prepare: (patch?: Partial<PluginTurnPrepareEvent>) => Promise<void>;
  runMenu: (action: string) => Promise<unknown>;
  calls: PluginIdleCompactOptions[];
  notices: string[];
  llmRequests: unknown[];
  setUsage: (tokens: number | null) => void;
};

const applied: PluginIdleCompactOutcome = {
  status: 'applied',
  beforeTokens: 180_000,
  afterTokens: 60_000,
  savedTokens: 120_000,
};

function createHarness(
  options: {
    usage?: number | null;
    settings?: Record<string, string>;
    llmConfigured?: boolean;
  } = {},
): Harness {
  let usage: number | null = options.usage === undefined ? 128_000 : options.usage;
  let prepareHook: ((event: PluginTurnPrepareEvent) => Promise<void>) | undefined;
  let menu: PluginSessionMenuHandler | undefined;
  const calls: PluginIdleCompactOptions[] = [];
  const notices: string[] = [];
  const llmRequests: unknown[] = [];
  const values = { autoCompact: 'true', thresholdTokens: '128000', ...options.settings };

  const compact = async (input: PluginIdleCompactOptions = {}): Promise<PluginIdleCompactOutcome> => {
    calls.push(input);
    return applied;
  };

  setup({
    pluginId: 'session-compact',
    health: { report: () => undefined },
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    ui: { notice: (text: string) => notices.push(text) },
    hooks: {
      on: (_name: string, hook: (event: PluginTurnPrepareEvent) => Promise<void>) => {
        prepareHook = hook;
        return { dispose: () => undefined };
      },
    },
    onDispose: () => undefined,
    sessionMenu: { register: (handler: PluginSessionMenuHandler) => (menu = handler, { pluginId: 'session-compact', dispose: () => undefined }) },
    agent: {
      mode: 'session',
      compactIdleHistory: compact,
      lastUsage: () => (usage === null ? null : { inputTokens: usage, model: 'test-model' }),
      contextWindowSize: 1_000_000,
    },
    settings: { get: () => values },
    llm: {
      configured: () => options.llmConfigured !== false,
      request: async (request: unknown) => {
        llmRequests.push(request);
        return { text: '<analysis>draft</analysis><summary>summary</summary>' };
      },
    },
  } as unknown as PluginContext);

  return {
    prepare: async (patch = {}) => {
      if (!prepareHook) throw new Error('turn:prepare 未注册');
      await prepareHook({
        previous: { providerId: 'test', model: 'test-model', effort: 'default' },
        current: { providerId: 'test', model: 'test-model', effort: 'default' },
        inputSource: 'ui',
        previousTurnState: 'completed',
        contextTokens: () => usage ?? 0,
        compactHistory: compact,
        ...patch,
      });
    },
    runMenu: async (action) => menu?.run({ action }),
    calls,
    notices,
    llmRequests,
    setUsage: (tokens) => {
      usage = tokens;
    },
  };
}

describe('session-compact 自动压缩', () => {
  it('下一轮发送前达到 128K 时只清理工具结果', async () => {
    const harness = createHarness({ usage: 128_000 });
    await harness.prepare();
    expect(harness.calls).toEqual([{ mode: 'quick', clearToolResultsOnly: true }]);
  });

  it('1M 上下文窗口也按绝对阈值判断，20 万会触发', async () => {
    const harness = createHarness({ usage: 200_000 });
    await harness.prepare();
    expect(harness.calls).toHaveLength(1);
  });

  it('低于阈值或关闭开关不触发', async () => {
    const below = createHarness({ usage: 127_999 });
    await below.prepare();
    expect(below.calls).toEqual([]);

    const disabled = createHarness({ usage: 900_000, settings: { autoCompact: 'false' } });
    await disabled.prepare();
    expect(disabled.calls).toEqual([]);
  });

  it('只有 UI 发新任务且上一轮正常完成时才触发', async () => {
    const pluginInput = createHarness({ usage: 200_000 });
    await pluginInput.prepare({ inputSource: 'plugin' });
    expect(pluginInput.calls).toEqual([]);

    const failedTurn = createHarness({ usage: 200_000 });
    await failedTurn.prepare({ previousTurnState: 'error' });
    expect(failedTurn.calls).toEqual([]);
  });

  it('手动快速压缩只清工具结果', async () => {
    const harness = createHarness({ usage: null });
    await harness.runMenu('compact');
    expect(harness.calls).toEqual([{ mode: 'quick', clearToolResultsOnly: true }]);
  });

  it('快速强力压缩只聚合本地工具结构，不调用模型', async () => {
    const harness = createHarness({ usage: null });
    await harness.runMenu('compact-strong');

    expect(harness.calls).toEqual([{ mode: 'quick' }]);
    expect(harness.llmRequests).toEqual([]);
  });

  it('模型压缩是唯一会请求 LLM 的手动压缩', async () => {
    const harness = createHarness({ usage: null });
    await harness.runMenu('compact-model');

    expect(harness.calls).toHaveLength(1);
    expect(harness.calls[0]).toMatchObject({
      mode: 'model',
      summarize: expect.any(Function),
    });
    await harness.calls[0]!.summarize?.('transcript', 'prompt');
    expect(harness.llmRequests).toEqual([
      expect.objectContaining({
        purpose: '会话压缩摘要',
        system: 'prompt',
        user: 'transcript',
        timeoutMs: 120_000,
      }),
    ]);
  });

  it('没有可用模型时只禁用模型压缩', async () => {
    const harness = createHarness({ usage: null, llmConfigured: false });

    await expect(harness.runMenu('compact-model')).resolves.toMatchObject({
      outcome: 'skipped',
      code: 'llm_unconfigured',
    });
    expect(harness.calls).toEqual([]);

    await harness.runMenu('compact');
    await harness.runMenu('compact-strong');
    expect(harness.calls).toEqual([
      { mode: 'quick', clearToolResultsOnly: true },
      { mode: 'quick' },
    ]);
  });
});
