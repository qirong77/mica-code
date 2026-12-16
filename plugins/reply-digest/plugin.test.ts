import { describe, expect, it, vi } from 'vitest';
import { micaPlugin } from '@packages/mica-plugin/index.js';
import type { PluginContext, PluginNoticeOptions, PluginSettingValues } from '@packages/mica-plugin/index.js';
import type { RuntimeTurnAfterHookEvent, RuntimeTurnBeforeHookEvent } from '@packages/mica-runtime/index.js';
import type { MicaUiConversationMessage } from '@packages/mica-ui/index.js';
import setup, { DEFAULT_PROMPT } from './index.js';

const reply = '完成了：' + ' 细节'.repeat(700);
const longMessages: MicaUiConversationMessage[] = [
  { role: 'user', content: 'request' },
  { role: 'assistant', content: reply },
];
const summary = '**已完成实现**\n\n- 通过验证。';
const result = (text = summary) => ({ text, usage: null });

function deferred() {
  let resolve!: (value: ReturnType<typeof result>) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<ReturnType<typeof result>>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

// 摘要后台 promise 链只包含微任务，不用真实计时或长轮询。
async function flush() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

describe('reply-digest plugin', () => {
  it('does not call the model for a short reply', async () => {
    const harness = createHarness();
    await harness.emitAfter([{ role: 'assistant', content: '短回复' }]);
    expect(harness.query).not.toHaveBeenCalled();
    expect(harness.notices).toEqual([]);
  });

  it('does not summarize an old long reply after a completed turn without assistant text', async () => {
    const harness = createHarness();
    await harness.emitAfter([
      ...longMessages,
      { role: 'user', content: 'new request' },
      { role: 'notice', content: 'completed tool activity' },
    ]);
    expect(harness.query).not.toHaveBeenCalled();
    expect(harness.notices).toEqual([]);
  });

  it('keeps summary generation silent until it has a result', async () => {
    const pending = deferred();
    const harness = createHarness();
    harness.query.mockImplementationOnce(() => {
      expect(harness.visible()).toEqual([]);
      return pending.promise;
    });
    await harness.emitAfter();
    expect(harness.query).toHaveBeenCalledOnce();
    expect(harness.visible()).toEqual([]);
    expect(harness.query.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        user: expect.stringContaining('Agent 最终回复：'),
        owner: harness.owner,
        signal: expect.any(AbortSignal),
      }),
    );

    pending.resolve(result());
    await flush();
    expect(harness.visible()).toEqual([
      {
        content: summary,
        options: { owner: harness.owner, command: 'reply-digest:input-1', variant: 'digest', status: 'info' },
      },
    ]);
    expect(harness.health.report).toHaveBeenCalledWith({ issueKey: 'digest', level: 'ok', message: '长回复摘要已生成' });
  });

  it('retains the full summary and sends a separate bounded preview when it exceeds the configured limit', async () => {
    const harness = createHarness();
    const fullSummary = '要点：' + '内容'.repeat(400);
    harness.query.mockResolvedValueOnce(result(fullSummary));
    await harness.emitAfter();
    await flush();
    expect(harness.visible()).toEqual([
      {
        content: fullSummary,
        options: expect.objectContaining({ status: 'info', displayContent: `${fullSummary.slice(0, 599)}…` }),
      },
    ]);
  });

  it('reports a notice write failure instead of losing it in the background chain', async () => {
    const harness = createHarness({
      notice: () => {
        throw new Error('会话已关闭或正在其他窗口写入，提示未保存');
      },
    });
    await harness.emitAfter();
    await flush();
    expect(harness.notices).toEqual([]);
    expect(harness.logger.warn).toHaveBeenCalledWith(
      'reply-digest:notice-failed',
      expect.objectContaining({ error: expect.stringContaining('提示未保存') }),
    );
    expect(harness.health.report).toHaveBeenCalledWith(
      expect.objectContaining({
        issueKey: 'digest',
        level: 'warn',
        message: '长回复摘要已生成，但写入会话失败',
      }),
    );
    expect(harness.health.report).not.toHaveBeenCalledWith(
      expect.objectContaining({ issueKey: 'digest', level: 'ok' }),
    );
  });

  it('does not summarize aborted, failed or one-shot turns', async () => {
    const harness = createHarness();
    await harness.emitAfter(longMessages, 'aborted');
    await harness.emitAfter(longMessages, 'error');
    await harness.emitAfter(longMessages, 'completed', 'one-shot');
    expect(harness.query).not.toHaveBeenCalled();
    expect(harness.notices).toEqual([]);
  });

  it('leaves sessions spawned by a subagent alone', async () => {
    const harness = createHarness();
    harness.parentOf.set('session-1', 'parent-session');
    await harness.emitAfter();
    expect(harness.query).not.toHaveBeenCalled();
    expect(harness.notices).toEqual([]);
  });

  it.each(['failure', 'empty', 'cancelled'] as const)('shows a warning after a %s response', async (kind) => {
    const pending = deferred();
    const harness = createHarness();
    harness.query.mockReturnValueOnce(pending.promise);
    await harness.emitAfter();
    if (kind === 'empty') pending.resolve(result('  '));
    else
      pending.reject(
        kind === 'cancelled' ? new DOMException('cancelled', 'AbortError') : new Error('provider unavailable'),
      );
    await flush();
    expect(harness.visible()).toEqual([
      {
        content: expect.stringContaining('原回复不受影响'),
        options: expect.objectContaining({ owner: harness.owner, status: 'warning', command: 'reply-digest:input-1' }),
      },
    ]);
    expect(harness.logger.warn).toHaveBeenCalledWith('reply-digest:failed', expect.anything());
    expect(harness.health.report).toHaveBeenCalledWith(expect.objectContaining({ level: 'warn' }));
  });

  it('silently discards a pending summary on an aborted turn and ignores its late result', async () => {
    const pending = deferred();
    const harness = createHarness();
    harness.query.mockReturnValueOnce(pending.promise);
    await harness.emitAfter();
    await harness.emitAfter(longMessages, 'aborted');
    expect(harness.visible()).toEqual([]);
    expect(harness.query.mock.calls[0]?.[0].signal?.aborted).toBe(true);
    pending.resolve(result());
    await flush();
    expect(harness.notices).toEqual([]);
  });

  it('stops immediately on disposal even when the provider ignores abort', async () => {
    const pending = deferred();
    const harness = createHarness();
    harness.query.mockReturnValueOnce(pending.promise);
    await harness.emitAfter();
    harness.dispose();
    expect(harness.query.mock.calls[0]?.[0].signal?.aborted).toBe(true);
    expect(harness.visible()).toEqual([]);
    const noticeCount = harness.notices.length;
    pending.resolve(result('迟到的摘要'));
    await flush();
    await harness.emitAfter(longMessages, 'completed', 'session', 'input-2');
    expect(harness.notices).toHaveLength(noticeCount);
    expect(harness.query).toHaveBeenCalledOnce();
  });

  it('ignores duplicate events both while pending and after completion', async () => {
    const pending = deferred();
    const harness = createHarness();
    harness.query.mockReturnValueOnce(pending.promise);
    await harness.emitAfter();
    await harness.emitAfter();
    expect(harness.notices).toEqual([]);
    expect(harness.query.mock.calls[0]?.[0].signal?.aborted).toBe(false);
    pending.resolve(result());
    await flush();
    await harness.emitAfter();
    expect(harness.notices).toHaveLength(1);
    expect(harness.query).toHaveBeenCalledOnce();
  });

  it('keeps summaries for each turn and ignores a duplicate older turn', async () => {
    const harness = createHarness();
    await harness.emitAfter();
    await flush();
    await harness.emitAfter(longMessages, 'completed', 'session', 'input-2');
    await flush();
    await harness.emitAfter();
    expect(harness.visible().map((entry) => entry.options.command)).toEqual([
      'reply-digest:input-1',
      'reply-digest:input-2',
    ]);
    expect(harness.visible().every((entry) => entry.options.status === 'info')).toBe(true);
    expect(harness.query).toHaveBeenCalledTimes(2);
  });

  it.each(['resolve', 'reject'] as const)(
    'cancels an older request before starting the next and ignores late %s',
    async (late) => {
      const old = deferred();
      const next = deferred();
      const harness = createHarness();
      harness.query.mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
      await harness.emitAfter();
      await harness.emitAfter(longMessages, 'completed', 'session', 'input-2');
      expect(harness.query.mock.calls[0]?.[0].signal?.aborted).toBe(true);
      expect(harness.visible()).toEqual([]);
      if (late === 'resolve') old.resolve(result('旧结果'));
      else old.reject(new Error('旧请求错误'));
      await flush();
      expect(harness.visible()).toEqual([]);
      expect(harness.logger.warn).not.toHaveBeenCalled();
      next.resolve(result('新结果'));
      await flush();
      expect(harness.visible().map((entry) => entry.content)).toEqual(['新结果']);
    },
  );

  it('silently stops the previous summary as soon as a new turn starts, even if its reply is short', async () => {
    const pending = deferred();
    const harness = createHarness();
    harness.query.mockReturnValueOnce(pending.promise);
    await harness.emitAfter();
    await harness.emitBefore('input-2');
    expect(harness.visible()).toEqual([]);
    expect(harness.query.mock.calls[0]?.[0].signal?.aborted).toBe(true);
    await harness.emitAfter([{ role: 'assistant', content: '短回复' }], 'completed', 'session', 'input-2');
    pending.resolve(result());
    await flush();
    expect(harness.query).toHaveBeenCalledOnce();
    expect(harness.visible()).toEqual([]);
  });

  it('isolates concurrent owners even for the same input id', async () => {
    const first = deferred();
    const second = deferred();
    const harness = createHarness();
    harness.query.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    await harness.emitAfter();
    await harness.emitAfter(longMessages, 'completed', 'session', 'input-1', harness.otherOwner);
    expect(harness.query.mock.calls[0]?.[0].signal?.aborted).toBe(false);
    expect(harness.visible(harness.owner)).toEqual([]);
    expect(harness.visible(harness.otherOwner)).toEqual([]);
    second.resolve(result('会话二摘要'));
    first.resolve(result('会话一摘要'));
    await flush();
    expect(harness.visible(harness.owner)[0]?.content).toBe('会话一摘要');
    expect(harness.visible(harness.otherOwner)[0]?.content).toBe('会话二摘要');
  });

  it('does not write a late summary when the owner now describes a different session', async () => {
    const pending = deferred();
    const harness = createHarness();
    harness.query.mockReturnValueOnce(pending.promise);
    await harness.emitAfter();
    harness.sessions.set(harness.owner, 'resumed-session');
    pending.resolve(result('旧会话结果'));
    await flush();
    expect(harness.notices).toEqual([]);
  });
});

function createHarness(overrides: { notice?: (content: string, options: PluginNoticeOptions) => void } = {}) {
  const hooks = new micaPlugin.HookRegistry();
  const owner = {};
  const otherOwner = {};
  const sessions = new Map<object, string>([
    [owner, 'session-1'],
    [otherOwner, 'session-2'],
  ]);
  // 子代理派生的会话在文件里带 `parentSessionId`，插件据此判断「这不是用户面前那条会话」。
  const parentOf = new Map<string, string>();
  const notices: Array<{ content: string; options: PluginNoticeOptions }> = [];
  const displayed = new Map<unknown, typeof notices>();
  const disposers: Array<() => void> = [];
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  type Request = Parameters<NonNullable<PluginContext['llm']>['request']>[0];
  const query = vi.fn(async (_request: Request) => result());
  const settings: PluginSettingValues = {
    charThreshold: '1800',
    lineThreshold: '36',
    inputLimit: '12000',
    summaryLimit: '600',
    prompt: DEFAULT_PROMPT,
  };
  const health = { path: null, read: () => null, report: vi.fn(), clear: vi.fn() };
  const ctx = {
    pluginId: 'reply-digest',
    hooks,
    services: new micaPlugin.ServiceContainer(),
    settings: { path: null, get: () => settings, validate: () => [] },
    session: {
      describe: (target: object) => {
        if (!sessions.has(target)) return null;
        const id = sessions.get(target)!;
        const parentSessionId = parentOf.get(id);
        return { id, title: 'test', ...(parentSessionId ? { parentSessionId } : {}) };
      },
      messages: () => currentMessages,
    },
    agent: { mode: 'session' },
    llm: { configured: () => true, request: query },
    ui: {
      notice: (content: string, options: PluginNoticeOptions) => {
        if (overrides.notice) return overrides.notice(content, options);
        const entry = { content, options };
        notices.push(entry);
        const messages = displayed.get(options.owner) ?? [];
        // Match the host's default command upsert: replace only a running card, in place.
        const index = messages.findIndex(
          (item) => item.options.command === options.command && item.options.status === 'running',
        );
        if (index < 0) messages.push(entry);
        else messages[index] = entry;
        displayed.set(options.owner, messages);
      },
    },
    health,
    logger,
    onDispose: (handler: () => void) => disposers.push(handler),
  } as unknown as PluginContext;
  let currentMessages: MicaUiConversationMessage[] = [];
  setup(ctx);

  return {
    owner,
    otherOwner,
    sessions,
    parentOf,
    notices,
    logger,
    query,
    health,
    visible: (target: object = owner) => displayed.get(target) ?? [],
    dispose: () => disposers.forEach((handler) => handler()),
    async emitBefore(inputId: string, target = owner) {
      await hooks.emit<RuntimeTurnBeforeHookEvent>('turn:before', {
        runtime: {},
        owner: target,
        input: { id: inputId, text: 'request', source: 'ui', createdAt: 0 },
      });
    },
    async emitAfter(
      messages = longMessages,
      outcome: RuntimeTurnAfterHookEvent['outcome'] = 'completed',
      mode = 'session',
      inputId = 'input-1',
      target = owner,
    ) {
      currentMessages = messages;
      (ctx.agent as { mode: string }).mode = mode;
      await hooks.emit<RuntimeTurnAfterHookEvent>('turn:after', {
        input: { id: inputId, text: 'request', source: 'ui', createdAt: 0 },
        elapsedMs: 10,
        hasError: outcome !== 'completed',
        outcome,
        owner: target,
      });
    },
  };
}
