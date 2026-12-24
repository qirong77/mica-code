import { describe, expect, it } from 'vitest';
import type {
  PluginContext,
  PluginIdleCompactOptions,
  PluginIdleCompactOutcome,
  PluginSessionMenuHandler,
} from '@packages/mica-plugin/index.js';
import setup from './index.js';

type Harness = {
  runMenu: (action: string) => Promise<unknown>;
  calls: PluginIdleCompactOptions[];
  notices: { text: string; options: unknown }[];
  llmRequests: unknown[];
};

const applied: PluginIdleCompactOutcome = {
  status: 'applied',
  beforeTokens: 180_000,
  afterTokens: 60_000,
  savedTokens: 120_000,
};

function createHarness(options: { llmConfigured?: boolean } = {}): Harness {
  let menu: PluginSessionMenuHandler | undefined;
  const calls: PluginIdleCompactOptions[] = [];
  const notices: { text: string; options: unknown }[] = [];
  const llmRequests: unknown[] = [];

  const compact = async (input: PluginIdleCompactOptions = {}): Promise<PluginIdleCompactOutcome> => {
    calls.push(input);
    if (applied.status === 'applied') input.afterApply?.(applied);
    return applied;
  };

  setup({
    pluginId: 'session-compact',
    health: { report: () => undefined },
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    ui: { notice: (text: string, noticeOptions?: unknown) => notices.push({ text, options: noticeOptions }) },
    onDispose: () => undefined,
    sessionMenu: {
      register: (handler: PluginSessionMenuHandler) => (menu = handler, { pluginId: 'session-compact', dispose: () => undefined }),
    },
    agent: { mode: 'session', compactIdleHistory: compact, lastUsage: () => null, contextWindowSize: 1_000_000 },
    llm: {
      configured: () => options.llmConfigured !== false,
      request: async (request: unknown) => {
        llmRequests.push(request);
        return { text: '<analysis>draft</analysis><summary>summary</summary>' };
      },
    },
  } as unknown as PluginContext);

  return {
    runMenu: async (action) => menu?.run({ action }),
    calls,
    notices,
    llmRequests,
  };
}

describe('session-compact 手动压缩', () => {
  it('手动快速压缩只清工具结果', async () => {
    const harness = createHarness();
    await harness.runMenu('compact');
    expect(harness.calls).toEqual([expect.objectContaining({ mode: 'quick', clearToolResultsOnly: true })]);
  });

  it('快速强力压缩只聚合本地工具结构，不调用模型', async () => {
    const harness = createHarness();
    await harness.runMenu('compact-strong');
    expect(harness.calls).toEqual([expect.objectContaining({ mode: 'quick' })]);
    expect(harness.llmRequests).toEqual([]);
  });

  it('手动压缩把结果落成会话里的一条提示，回包与它同一句话', async () => {
    const harness = createHarness();
    const result = await harness.runMenu('compact');
    expect(harness.notices).toEqual([
      {
        text: '快速压缩完成：180K → 约 60K（清掉 120K）',
        // 状态型回执：同一个 command 只留最新一条，旧的压缩结果不留在对话里。
        options: { variant: 'compact', status: 'success', command: 'session-compact', replace: true },
      },
    ]);
    expect(result).toMatchObject({ outcome: 'success', message: '快速压缩完成：180K → 约 60K（清掉 120K）' });
  });

  it('模型压缩是唯一会请求 LLM 的手动压缩', async () => {
    const harness = createHarness();
    await harness.runMenu('compact-model');
    expect(harness.calls).toHaveLength(1);
    expect(harness.calls[0]).toMatchObject({ mode: 'model', summarize: expect.any(Function) });
    await harness.calls[0]!.summarize?.('transcript', 'prompt');
    expect(harness.llmRequests).toEqual([
      expect.objectContaining({ purpose: '会话压缩摘要', system: 'prompt', user: 'transcript', timeoutMs: 120_000 }),
    ]);
  });

  it('没有可用模型时只禁用模型压缩', async () => {
    const harness = createHarness({ llmConfigured: false });
    await expect(harness.runMenu('compact-model')).resolves.toMatchObject({ outcome: 'skipped', code: 'llm_unconfigured' });
    expect(harness.calls).toEqual([]);
    await harness.runMenu('compact');
    await harness.runMenu('compact-strong');
    expect(harness.calls).toEqual([
      expect.objectContaining({ mode: 'quick', clearToolResultsOnly: true }),
      expect.objectContaining({ mode: 'quick' }),
    ]);
  });
});
