import { beforeAll, describe, expect, it, vi } from 'vitest';
import mitt from 'mitt';
import { AgentAbortError } from '../agent/AgentRuntime.js';
import { HeadlessTurnExecutor, type HeadlessTurnEvent } from './HeadlessTurnExecutor.js';
import { publishTurnNotice, TurnNoticeLog, type TurnNotice } from './turnNotices.js';
import { attachCodexProjector } from './CodexProjector.js';
import { LocalRuntimeController } from '../app/adapters/LocalRuntimeController.js';
import type { MicaUiConversationMessage } from '@packages/mica-ui/index.js';
import { micaPlugin } from '@packages/mica-plugin/index.js';
import type { RuntimeInput } from '@packages/mica-runtime/index.js';
import { micaSession, readLocalTurnLease } from '@packages/mica-session/index.js';
import { loadConfig } from '@packages/mica-config/index.js';
import * as promptControlStore from '@packages/mica-config/promptControls.js';

beforeAll(async () => {
  await loadConfig();
});

class MockAgent {
  readonly events = mitt();
  readonly consumers = new Set<{ text: (text: string) => void; start: () => void; rollback: () => void }>();
  registerTextRollbackConsumer(consumer: { text: (text: string) => void; start: () => void; rollback: () => void }) {
    this.consumers.add(consumer);
    return () => {
      this.consumers.delete(consumer);
    };
  }
  runId = 0;
  aborted = false;
  getSnapshot() {
    return { providerId: 'test', model: 'test', effort: 'none', lastUsage: undefined };
  }
  runCalls: Array<{ content: unknown; options: unknown }> = [];
  iterationBoundaryResults: Array<unknown> = [];
  /** Errors to throw from run(), in order; when exhausted the run succeeds. */
  nextErrors: Array<Error> = [];
  /** Provider request retries to report from run(), in order, one batch per run. */
  nextProviderRetries: Array<Array<{ attempt: number; delayMs: number; error: unknown }>> = [];
  restoreCalls = 0;
  /** 0-indexed run index after which a non-readonly toolCall is emitted. */
  emitToolCallAfterRunIndex = -1;
  /** Provider history the aborted turn was asked to record, in order. */
  abortedTurnCalls: Array<{ content: unknown; partialAnswer: string | undefined }> = [];
  /** Text streamed before the first iteration boundary (committed to history). */
  committedText = '';
  /** Text streamed after the last iteration boundary (still uncommitted). */
  uncommittedText = '';
  /** Test gate: hold the provider call after the uncommitted tail is emitted. */
  beforeReturn: Promise<void> | null = null;
  uncommittedEmitted = false;

  reserveRunId(): number {
    return ++this.runId;
  }

  get activeRunId(): number {
    return this.runId;
  }

  isCurrent(runId: number): boolean {
    return runId === this.runId && !this.aborted;
  }

  abort(): void {
    this.runId++;
    this.aborted = true;
  }

  captureClientSnapshot() {
    return { marker: 'pre-turn' };
  }

  restoreClientSnapshot() {
    this.restoreCalls++;
  }

  preserveAbortedTurn(_content: unknown, partialAnswer?: string): boolean {
    this.abortedTurnCalls.push({ content: _content, partialAnswer });
    return true;
  }

  /** Mirrors AgentRuntime.toConversationMessages(): the provider history
   *  projection the executor falls back to when no host messages are set. */
  conversationHistory: Array<{ role: string; content: unknown }> = [];
  toConversationMessages(): Array<{ role: string; content: unknown }> {
    return this.conversationHistory;
  }

  async run(
    content: unknown,
    options: {
      onIterationComplete?: () => unknown | Promise<unknown>;
      onRetry?: (info: { attempt: number; delayMs: number; error: unknown }) => void;
      onRequestEnd?: (info: { outcome: 'completed' | 'error' | 'aborted'; attempts: number }) => void;
    } = {},
  ): Promise<{ runId: number; text: string }> {
    this.runCalls.push({ content, options });
    await new Promise((resolve) => setTimeout(resolve, 5));
    // Text streamed before an iteration boundary is committed to the provider
    // history by that boundary; whatever streams after the last one is not.
    if (this.committedText) this.events.emit('text', this.committedText);
    // Two completed tool iterations: a queued input is consumed at the first
    // boundary, and must not be injected again at the second.
    const first = options.onIterationComplete ? await options.onIterationComplete() : null;
    // 真实的 provider 会把注入的输入合进历史，下一个请求才带着它发出去。
    if (first != null) this.conversationHistory.push({ role: 'user', content: first });
    const second = options.onIterationComplete ? await options.onIterationComplete() : null;
    this.iterationBoundaryResults = [first, second];
    if (this.uncommittedText) {
      this.events.emit('text', this.uncommittedText);
      this.uncommittedEmitted = true;
    }
    if (this.beforeReturn) await this.beforeReturn;
    if (this.aborted) throw new AgentAbortError(this.runId);
    if (this.runCalls.length - 1 === this.emitToolCallAfterRunIndex) {
      this.events.emit('toolCall', { name: 'run_shell', args: 'echo hi' });
    }
    for (const retry of this.nextProviderRetries.shift() ?? []) options.onRetry?.(retry);
    const nextError = this.nextErrors.shift();
    if (nextError) {
      options.onRequestEnd?.({ outcome: 'error', attempts: 1 });
      throw nextError;
    }
    options.onRequestEnd?.({ outcome: 'completed', attempts: 1 });
    return { runId: this.runId, text: 'done' };
  }
}

let harnessSeq = 0;

function createHarness(
  options: {
    withPluginLayer?: boolean;
    applyInputSettings?: (input: RuntimeInput) => void;
    parseImageRefs?: (text: string) => Promise<string>;
  } = {},
) {
  const agent = new MockAgent();
  const events: HeadlessTurnEvent[] = [];
  const savedStates: string[] = [];
  const savedConversations: Array<Array<{ role: string }> | undefined> = [];
  const subagentSettleCalls: Array<{ reason: string; owner: unknown }> = [];
  // 每个 harness 一个独立 session id：executor 现在按轮取 turn lease，共用同一个 id
  // 会让上一个测试里还没跑完的后台 turn 把下一个测试挡成 busy-remote。
  const sessionId = `session-${++harnessSeq}`;
  const sessionController: any = {
    getCurrentSessionId: () => sessionId,
    getCurrentTurnState: () => savedStates.at(-1) ?? 'completed',
    observeTurnSaves: () => () => {},
    acquireRuntimeLease: vi.fn(() => micaSession.acquireTurnLease(sessionId)),
    releaseRuntimeLease: async (lease: { release(): void } | null) => lease?.release(),
    beginRuntimeTurn: () => {},
    flush: async () => {},
    canCommitRuntimeTurn: () => true,
    saveCurrent: (
      options: { allowEmpty?: boolean; turnState?: string; conversationMessages?: Array<{ role: string }> } = {},
    ) => {
      savedStates.push(options.turnState ?? 'completed');
      savedConversations.push(options.conversationMessages);
      return true;
    },
    saveCurrentAsync: async (
      options: { allowEmpty?: boolean; turnState?: string; conversationMessages?: Array<{ role: string }> } = {},
    ) => sessionController.saveCurrent(options),
    refreshFromStore: () => null,
    refreshFromStoreAsync: async () => sessionController.refreshFromStore(),
  };
  let idleCount = 0;
  /**
   * 常驻宿主的推送给客户端的那条路：执行器写 notice 时会走 `show`，
   * 这里照着 HeadlessPluginHost 接上同一套（落盘 + 推送）。
   */
  const noticePushes: TurnNotice[] = [];
  const noticeLog = new TurnNoticeLog(() => agent.toConversationMessages() as unknown as MicaUiConversationMessage[]);
  const hooks = options.withPluginLayer ? new micaPlugin.HookRegistry() : undefined;
  const executor = new HeadlessTurnExecutor({
    agent: agent as unknown as never,
    sessionController: sessionController as never,
    onEvent: (event) => events.push(event),
    applyInputSettings: options.applyInputSettings,
    subagentTasks: {
      killRunningForOwner: (owner: unknown, reason: string) => {
        subagentSettleCalls.push({ owner, reason });
        return 0;
      },
    } as never,
    // 子代理在 turn:after 之前收尾；没有插件层时仍需释放 lease 并报告终态。
    ...(hooks ? { hooks, host: { getCurrentSessionId: () => sessionId } } : {}),
    notices: {
      ensure: () => noticeLog,
      show: (notice, upsertOptions = {}, extra = []) =>
        publishTurnNotice(
          noticeLog,
          notice,
          {
            save: (conversationMessages) => sessionController.saveCurrent({ allowEmpty: true, conversationMessages }),
            onNotice: (pushed) => noticePushes.push(pushed),
          },
          upsertOptions,
          extra,
        ),
    },
    // Mirrors HeadlessPluginHost: the persisted conversation is the provider
    // history with the notices threaded back in.
    getConversationMessages: (extra?: Array<{ role: string; content: unknown }>) => {
      const messages = noticeLog.compose(extra as unknown as MicaUiConversationMessage[]);
      return messages.length > 0 ? messages : undefined;
    },
    onIdle: () => {
      idleCount++;
    },
    parseImageRefs: options.parseImageRefs ?? ((text: string) => Promise.resolve(text)),
  });
  return {
    agent,
    events,
    executor,
    sessionId,
    sessionController,
    noticeLog,
    noticePushes,
    savedStates,
    savedConversations,
    subagentSettleCalls,
    hooks,
    getIdleCount: () => idleCount,
  };
}

function input(text: string, queueMode?: 'after_iteration' | 'after_turn') {
  return {
    id: `input-${text}`,
    text,
    source: 'ui' as const,
    createdAt: Date.now(),
    ...(queueMode ? { queueMode } : {}),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

describe('HeadlessTurnExecutor', () => {
  it('registers turn preparation and idle maintenance leases with the usage recorder', async () => {
    const { SessionController } = await import('../session/SessionController.js');
    const { buildSubagentUsageRecord } = await import('@packages/mica-agent/index.js');
    const snapshot: import('../agent/AgentRuntime.js').AgentRuntimeSnapshot = {
      providerId: 'test', protocol: 'openai_responses', model: 'test-model', effort: 'none', role: 'default',
      messageFormat: 'pi-ai-v1', messages: [{ role: 'user', content: 'work', timestamp: 1 }],
      usageHistory: [], lastUsage: undefined, subagentUsageHistory: [],
    };
    const makeRecord = (taskId: string) => buildSubagentUsageRecord({
      taskId, origin: 'plugin', pluginId: 'test', subagentType: 'plugin:test', description: taskId,
      status: 'completed', startedAt: new Date().toISOString(), requests: [],
    });
    const agent = Object.assign(new MockAgent(), {
      getSnapshot: () => snapshot,
      recordSubagentUsage: (value: ReturnType<typeof makeRecord>) => { snapshot.subagentUsageHistory!.push(value); },
      loadSnapshot: vi.fn(), reloadConfig: vi.fn(),
    });
    const controller = new SessionController({
      agent: agent as unknown as import('../session/SessionController.js').SessionAgentAdapter,
      config: { apply: () => undefined }, ui: { restore: vi.fn() },
    });
    controller.saveCurrent();
    const sessionId = controller.getCurrentSessionId();
    const prepare = makeRecord('prepare');
    const maintenance = makeRecord('maintenance');
    const hooks = new micaPlugin.HookRegistry();
    hooks.on('turn:prepare', async () => {
      expect(await controller.recordSubagentUsageForSession(sessionId, prepare)).toBe(true);
    });
    let releasedBeforeAfter = false;
    hooks.on('turn:after', () => {
      const available = micaSession.acquireTurnLease(sessionId);
      releasedBeforeAfter = available !== null;
      available?.release();
    });
    let idleCount = 0;
    const executor = new HeadlessTurnExecutor({
      agent: agent as never, sessionController: controller, hooks,
      host: { getCurrentSessionId: () => sessionId }, onEvent: () => {}, onIdle: () => { idleCount++; },
      parseImageRefs: async (text) => text,
    });
    await expect(executor.start(input('work'))).resolves.toBe('started');
    await vi.waitFor(() => expect(idleCount).toBe(1));
    expect(releasedBeforeAfter).toBe(true);
    expect(controller.load(sessionId)!.snapshot.subagentUsageHistory).toEqual([prepare]);
    await expect(executor.runIdleMaintenance(async () => {
      expect(await controller.recordSubagentUsageForSession(sessionId, maintenance)).toBe(true);
      return 'saved';
    }, 'busy')).resolves.toBe('saved');
    expect(controller.load(sessionId)!.snapshot.subagentUsageHistory).toEqual([prepare, maintenance]);
    const available = micaSession.acquireTurnLease(sessionId);
    expect(available).not.toBeNull();
    available?.release();
  });

  it('registers alongside the desktop projector and preserves text before a rolled back attempt', async () => {
    const { agent, executor } = createHarness();
    const notifications: Array<{ method: string; params: unknown }> = [];
    const projector = attachCodexProjector(agent as never, (method, params) => notifications.push({ method, params }), {
      threadId: 'thread',
      turnId: 'turn',
      cwd: '/',
      textRollback: true,
    });
    agent.run = async () => {
      const handlers = agent.events.all.get('text') ?? [];
      expect(agent.consumers.size).toBe(2);
      expect(
        handlers.every((handler) => [...agent.consumers].some((consumer) => consumer.text === (handler as unknown))),
      ).toBe(true);
      agent.events.emit('text', 'earlier ');
      agent.events.emit('textAttemptStart');
      agent.events.emit('text', 'discarded');
      agent.events.emit('textRollback');
      agent.events.emit('textAttemptStart');
      agent.events.emit('text', 'kept');
      throw new AgentAbortError(agent.runId);
    };
    await executor.start(input('rollback'));
    await vi.waitFor(() => expect(agent.abortedTurnCalls).toHaveLength(1));
    expect(agent.abortedTurnCalls[0]?.partialAnswer).toBe('earlier kept');
    expect(notifications.some(({ method }) => method === 'mica/agentMessage/textRollback')).toBe(true);
    expect(agent.consumers.size).toBe(1);
    projector.dispose();
    expect(agent.consumers.size).toBe(0);
  });
  it('leaves the legacy projector unregistered so rollback remains disabled', async () => {
    const { agent, executor } = createHarness();
    const projector = attachCodexProjector(agent as never, () => {}, {
      threadId: 'thread',
      turnId: 'turn',
      cwd: '/',
    });
    agent.run = async () => {
      expect(agent.events.all.get('text')).toHaveLength(2);
      expect(agent.consumers.size).toBe(1);
      return { runId: agent.runId, text: '' };
    };
    await executor.start(input('legacy'));
    await vi.waitFor(() => expect(agent.consumers.size).toBe(0));
    projector.dispose();
  });

  it('runs an idle maintenance task outside a turn and frees the lease afterwards', async () => {
    const { executor } = createHarness();
    let ran = 0;

    const result = await executor.runIdleMaintenance(async () => {
      ran++;
      return 'ok';
    }, 'busy');

    expect(result).toBe('ok');
    expect(ran).toBe(1);
    // lease 已释放：紧接着的一轮不该被自己的空闲任务挡成 busy-remote。
    await expect(executor.start(input('after idle'))).resolves.toBe('started');
  });

  it('refuses idle maintenance while a turn is running', async () => {
    const { executor } = createHarness();
    await executor.start(input('hello'));

    await expect(executor.runIdleMaintenance(async () => 'ok', 'busy')).resolves.toBe('busy');
  });

  it('interrupts a blocked turn, finishes its checkpoint, then starts the inserted input', async () => {
    const { agent, executor, events } = createHarness();
    let runCount = 0;
    // The real AgentRuntime invalidates the old run id on abort. Keep the
    // fixture focused on that ordering instead of making the second run inherit
    // the mock's boolean abort flag.
    agent.isCurrent = (runId: number) => runId === agent.runId;
    agent.run = async (content) => {
      runCount += 1;
      if (runCount === 1) {
        while (agent.runId === 1) await new Promise((resolve) => setTimeout(resolve, 2));
        throw new AgentAbortError(agent.runId);
      }
      return { runId: agent.runId, text: String(content) };
    };

    await expect(executor.start(input('original wait'))).resolves.toBe('started');
    await vi.waitFor(() => expect(executor.isBusy).toBe(true));
    await expect(executor.interruptAndStart(input('inserted now'))).resolves.toBe('started');
    await vi.waitFor(() => expect(executor.isBusy).toBe(false));

    expect(runCount).toBe(2);
    expect(events.map((event) => event.type)).toEqual([
      'turn:start',
      'turn:finalizing',
      'turn:finish',
      'queue:changed',
      'turn:start',
      'turn:finalizing',
      'turn:finish',
      'queue:changed',
    ]);
    expect(events.find((event) => event.type === 'turn:finish')?.status).toBe('aborted');
    expect(events.filter((event) => event.type === 'turn:start').map((event) => event.input.text)).toEqual([
      'original wait',
      'inserted now',
    ]);
  });

  it('makes a turn wait for an in-flight idle task instead of reporting busy-remote', async () => {
    const { agent, executor } = createHarness();
    const idle = executor.runIdleMaintenance(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return 'ok';
    }, 'busy');

    await expect(executor.start(input('hello'))).resolves.toBe('started');
    await expect(idle).resolves.toBe('ok');
    expect(agent.runCalls).toHaveLength(1);
  });

  it('runs the first input immediately and reports turn:start', async () => {
    const { agent, executor, events } = createHarness();
    const result = await executor.start(input('hello'));
    expect(result).toBe('started');
    await vi.waitFor(() => expect(agent.runCalls).toHaveLength(1));
    expect(events[0]).toMatchObject({ type: 'turn:start' });
  });

  it('saves the current provider projection instead of a stale display prefix', async () => {
    const harness = createHarness({ withPluginLayer: true });
    const previous = [{ role: 'assistant' as const, content: 'old display process' }];
    Object.assign(harness.sessionController, { getConversationMessages: () => previous });
    harness.agent.conversationHistory = [{ role: 'assistant', content: 'compacted projection' }];
    await harness.executor.start(input('new input'));
    await vi.waitFor(() => expect(harness.getIdleCount()).toBe(1));
    expect(harness.savedConversations[0]).toEqual([
      { role: 'assistant', content: 'compacted projection' },
      expect.objectContaining({ role: 'user', content: 'new input' }),
    ]);
  });

  it('awaits preparation under the lease before saving the user input', async () => {
    const steps: string[] = [];
    const harness = createHarness({ withPluginLayer: true, applyInputSettings: () => { steps.push('settings'); } });
    const hooks = (harness.executor as unknown as { options: { hooks: InstanceType<typeof micaPlugin.HookRegistry> } }).options.hooks;
    hooks.on('turn:prepare', async () => {
      steps.push(`prepare:${Boolean(readLocalTurnLease(harness.sessionId))}`);
      await Promise.resolve();
      steps.push('prepared');
    });
    vi.spyOn(harness.agent, 'reserveRunId').mockImplementation(() => { steps.push('reserve'); return ++harness.agent.runId; });
    vi.spyOn(harness.sessionController, 'saveCurrent').mockImplementation(() => { steps.push('save'); return true; });
    await harness.executor.start(input('hello'));
    await vi.waitFor(() => expect(harness.getIdleCount()).toBe(1));
    expect(steps.slice(0, 5)).toEqual(['settings', 'prepare:true', 'prepared', 'reserve', 'save']);
  });

  it.each(['resolve', 'reject'] as const)('does not reserve or run after deferred preparation is aborted then %s', async (settle) => {
    const harness = createHarness({ withPluginLayer: true });
    const preparation = deferred<void>();
    const entered = deferred<void>();
    const reserve = vi.spyOn(harness.agent, 'reserveRunId').mockImplementation(() => {
      // Real AgentRuntime has no sticky aborted flag: a new reservation would
      // be current again. The executor must not reach this after cancellation.
      harness.agent.aborted = false;
      return ++harness.agent.runId;
    });
    harness.hooks!.on('turn:prepare', async () => {
      entered.resolve();
      await preparation.promise;
    }, { failPolicy: 'stop' });
    let releasedBeforeAfter = false;
    const after = vi.fn(() => {
      const lease = micaSession.acquireTurnLease(harness.sessionId);
      releasedBeforeAfter = lease !== null;
      lease?.release();
    });
    harness.hooks!.on('turn:after', after);
    const aborted = vi.fn();
    harness.hooks!.on('turn:abort', aborted);
    const first = input('prepare then stop');
    const pending = input('keep queued', 'after_turn');
    await expect(harness.executor.start(first)).resolves.toBe('started');
    await entered.promise;
    await expect(harness.executor.start(pending)).resolves.toBe('queued');
    harness.executor.abort();
    if (settle === 'resolve') preparation.resolve();
    else preparation.reject(new Error('late preparation failure'));
    await vi.waitFor(() => expect(harness.getIdleCount()).toBe(1));
    expect(reserve).not.toHaveBeenCalled();
    expect(harness.agent.runCalls).toEqual([]);
    expect(harness.events.filter((event) => event.type === 'turn:finish')).toEqual([
      expect.objectContaining({ input: first, status: 'aborted' }),
    ]);
    expect(harness.savedStates).toEqual(['aborted']);
    expect(after).toHaveBeenCalledOnce();
    expect(aborted).toHaveBeenCalledOnce();
    expect(releasedBeforeAfter).toBe(true);
    expect(harness.executor.pendingInputs).toEqual([pending]);
    expect(harness.noticeLog.size).toBe(0);
    expect(harness.subagentSettleCalls).toEqual([{ owner: harness.agent, reason: 'Parent turn was aborted.' }]);
    expect(Boolean(readLocalTurnLease(harness.sessionId))).toBe(false);
  });

  it.each(['resolve', 'reject'] as const)('finishes an abort during image parsing once when parsing later %s', async (settle) => {
    const image = deferred<string>();
    const parse = vi.fn(() => image.promise);
    const harness = createHarness({ withPluginLayer: true, parseImageRefs: parse });
    const reserve = vi.spyOn(harness.agent, 'reserveRunId');
    const prepare = vi.fn();
    const after = vi.fn();
    harness.hooks!.on('turn:prepare', prepare);
    harness.hooks!.on('turn:after', after);
    const first = input('[Image](fake.png) stop during parsing');
    const pending = input('still queued', 'after_turn');
    await expect(harness.executor.start(first)).resolves.toBe('started');
    expect(parse).toHaveBeenCalledExactlyOnceWith(first.text);
    await expect(harness.executor.start(pending)).resolves.toBe('queued');
    harness.executor.abort();
    if (settle === 'resolve') image.resolve('parsed image content');
    else image.reject(new Error('late image parsing failure'));
    await vi.waitFor(() => expect(harness.getIdleCount()).toBe(1));
    expect(reserve).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    expect(harness.agent.runCalls).toEqual([]);
    expect(harness.events.filter((event) => event.type === 'turn:finish')).toEqual([
      expect.objectContaining({ status: 'aborted' }),
    ]);
    expect(harness.savedStates).toEqual(['aborted']);
    expect(harness.savedConversations.at(-1)).toContainEqual(expect.objectContaining({ role: 'user', content: first.text }));
    expect(after).toHaveBeenCalledOnce();
    expect(harness.executor.pendingInputs).toEqual([pending]);
    expect(harness.noticeLog.size).toBe(0);
    const available = micaSession.acquireTurnLease(harness.sessionId);
    expect(available).not.toBeNull();
    available?.release();
  });

  it.each(['lease', 'refresh', 'settings', 'before', 'prompt', 'reserve'] as const)(
    'checks the turn cancellation at the %s preparation boundary',
    async (boundary) => {
      const harness = createHarness({ withPluginLayer: true, applyInputSettings: () => {
        if (boundary === 'settings') harness.executor.abort();
      } });
      if (boundary === 'lease') {
        const acquire = harness.sessionController.acquireRuntimeLease.getMockImplementation()!;
        harness.sessionController.acquireRuntimeLease.mockImplementation(() => {
          const lease = acquire();
          harness.executor.abort();
          return lease;
        });
      }
      if (boundary === 'refresh') vi.spyOn(harness.sessionController, 'refreshFromStore').mockImplementation(() => {
        harness.executor.abort();
        return null;
      });
      if (boundary === 'before') harness.hooks!.on('turn:before', () => harness.executor.abort());
      if (boundary === 'prompt') harness.hooks!.on('prompt:build', () => harness.executor.abort());
      if (boundary === 'reserve') vi.spyOn(harness.agent, 'reserveRunId').mockImplementation(() => {
        const id = ++harness.agent.runId;
        harness.executor.abort();
        return id;
      });
      await expect(harness.executor.start(input(`stop at ${boundary}`))).resolves.toBe('started');
      await vi.waitFor(() => expect(harness.getIdleCount()).toBe(1));
      expect(harness.agent.runCalls).toEqual([]);
      expect(harness.events.filter((event) => event.type === 'turn:finish')).toEqual([
        expect.objectContaining({ status: 'aborted' }),
      ]);
      expect(harness.savedStates.filter((state) => state !== 'running')).toEqual(['aborted']);
      const available = micaSession.acquireTurnLease(harness.sessionId);
      expect(available).not.toBeNull();
      available?.release();
    },
  );

  it('gives a later turn a fresh cancellation marker after a preparation abort', async () => {
    const harness = createHarness({ withPluginLayer: true });
    let first = true;
    harness.hooks!.on('turn:prepare', () => {
      if (first) {
        first = false;
        harness.executor.abort();
      }
    });
    vi.spyOn(harness.agent, 'reserveRunId').mockImplementation(() => {
      harness.agent.aborted = false;
      return ++harness.agent.runId;
    });
    await harness.executor.start(input('stop first'));
    await vi.waitFor(() => expect(harness.getIdleCount()).toBe(1));
    await expect(harness.executor.start(input('fresh turn'))).resolves.toBe('started');
    await vi.waitFor(() => expect(harness.getIdleCount()).toBe(2));
    expect(harness.agent.runCalls).toHaveLength(1);
    expect(harness.events.filter((event) => event.type === 'turn:finish').map((event) => event.status)).toEqual(['aborted', 'completed']);
  });

  it('applies settings to the matching input after each leased refresh and before the first save', async () => {
    const steps: string[] = [];
    const automatic = { ...input('same text'), source: 'system' as const };
    const explicit = input('same text', 'after_turn');
    const overrides = new WeakMap<RuntimeInput, string>([[explicit, 'new-model']]);
    const harness = createHarness({
      applyInputSettings: (current) => {
        steps.push(`apply:${current.source}:${overrides.get(current) ?? 'none'}:${Boolean(readLocalTurnLease(harness.sessionId))}`);
        overrides.delete(current);
      },
    });
    vi.spyOn(harness.sessionController, 'refreshFromStore').mockImplementation(() => {
      steps.push('refresh');
      return null;
    });
    vi.spyOn(harness.agent, 'reserveRunId').mockImplementation(() => {
      steps.push('reserve');
      return ++harness.agent.runId;
    });
    vi.spyOn(harness.sessionController, 'saveCurrent').mockImplementation(() => {
      steps.push('save');
      return true;
    });

    await expect(harness.executor.start(automatic)).resolves.toBe('started');
    await expect(harness.executor.start(explicit)).resolves.toBe('queued');
    await vi.waitFor(() => expect(harness.getIdleCount()).toBe(1));

    expect(steps.slice(0, 4)).toEqual(['refresh', 'apply:system:none:true', 'reserve', 'save']);
    const secondRefresh = steps.indexOf('refresh', 1);
    expect(steps.slice(secondRefresh, secondRefresh + 4)).toEqual([
      'refresh',
      'apply:ui:new-model:true',
      'reserve',
      'save',
    ]);
    expect(overrides.has(explicit)).toBe(false);
  });

  it('does not apply queued settings when the input is recalled or the active turn aborts', async () => {
    const applyInputSettings = vi.fn();
    const { executor, getIdleCount } = createHarness({ applyInputSettings });
    const first = input('first');
    const recalled = input('recalled', 'after_turn');
    const pending = input('pending', 'after_turn');
    await executor.start(first);
    await expect(executor.start(recalled)).resolves.toBe('queued');
    expect(executor.recall(recalled.id)).toBe(recalled);
    await expect(executor.start(pending)).resolves.toBe('queued');
    executor.abort();
    await vi.waitFor(() => expect(getIdleCount()).toBe(1));
    expect(applyInputSettings).toHaveBeenCalledTimes(1);
    expect(applyInputSettings).toHaveBeenCalledWith(first);
    expect(executor.pendingInputs).toEqual([pending]);
  });

  it('stops the background subagents a finished turn left running', async () => {
    const harness = createHarness({ withPluginLayer: true });
    await harness.executor.start(input('hello'));
    await new Promise((resolve) => setTimeout(resolve, 50));

    // 一个 turn 结束后它起的后台子代理没有消费者了：结果只能经 `agent
    // operation=read` 取回，而这一轮已经交付，状态栏不该继续挂着 running。
    expect(harness.subagentSettleCalls).toHaveLength(1);
    expect(harness.subagentSettleCalls[0]).toMatchObject({ reason: 'Parent turn finished.' });
    expect(harness.subagentSettleCalls[0]?.owner).toBe(harness.agent);
  });

  it('queues an input while busy and drains it after the turn', async () => {
    const { agent, executor, events } = createHarness();
    await executor.start(input('first'));
    const result = await executor.start(input('second'));
    expect(result).toBe('queued');
    expect(events.some((event) => event.type === 'queued')).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Drain loop started the second turn automatically.
    expect(agent.runCalls).toHaveLength(2);
    // The drained turn announces its own turn:start, so per-turn consumers
    // (app-server turn/started) see every turn.
    const starts = events.filter((event) => event.type === 'turn:start');
    expect(starts).toHaveLength(2);
    expect(starts[1]).toMatchObject({ input: expect.objectContaining({ text: 'second' }) });
  });

  it('rejects a third queued input (single-slot queue)', async () => {
    const { executor } = createHarness();
    await executor.start(input('first'));
    await executor.start(input('second'));
    const result = await executor.start(input('third'));
    expect(result).toBe('rejected');
  });

  it('injects after_iteration input at the first completed iteration boundary', async () => {
    const { agent, executor } = createHarness();
    await executor.start(input('first'));
    await executor.start(input('queued', 'after_iteration'));
    // Wait for the drain loop to run the injected content.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(agent.iterationBoundaryResults).toEqual(['queued', null]);
    expect(agent.runCalls).toHaveLength(1);
  });

  it('shows a queued input by its display text in the persisted conversation', async () => {
    const { executor, savedConversations } = createHarness();
    await executor.start(input('first'));
    // 插件排队的提示词往往有几百字：正文进 provider 历史，会话记录里只留这一句短展示。
    await executor.start({
      ...input('［Mica 自动压缩］上下文已经到 420K tokens……', 'after_iteration'),
      source: 'plugin',
      displayText: '［Mica 自动压缩］暂停任务，先写交接文档（420K / 400K）',
    });
    await new Promise((resolve) => setTimeout(resolve, 50));

    const users = savedConversations.at(-1)?.filter((message) => message.role === 'user') ?? [];
    expect(users).toEqual([{ role: 'user', content: '［Mica 自动压缩］暂停任务，先写交接文档（420K / 400K）' }]);
  });

  it('persists the in-flight prompt on the turn-start save so a killed turn is recoverable', async () => {
    const { agent, executor, savedConversations } = createHarness();
    agent.conversationHistory = [{ role: 'notice', content: 'previous turn notice' }];
    await executor.start(input('hello'));

    // The first save happens before agent.run appends the prompt to the
    // provider history, so the executor records it: without it the persisted
    // session is a content-less placeholder that the session list hides, which
    // is how a session looks lost after an unexpected termination.
    expect(savedConversations[0]?.map((message) => message.role)).toEqual(['notice', 'user']);
    expect(savedConversations[0]?.at(-1)).toMatchObject({ content: 'hello' });
    // The iteration-boundary saves fall back to the provider history, which
    // already holds the prompt: appending it again would duplicate the turn.
    expect(savedConversations.slice(1).every((messages) => messages === undefined)).toBe(true);
  });

  it('does not persist plugin or system inputs as the user prompt', async () => {
    const { executor, savedConversations } = createHarness();
    await executor.start({ ...input('【系统提醒】上下文占用偏高'), source: 'system' });
    expect(savedConversations[0]).toBeUndefined();
  });

  it('keeps draining after_turn inputs until the queue is empty, then reports idle', async () => {
    const { agent, executor, getIdleCount } = createHarness();
    await executor.start(input('first'));
    await executor.start(input('second'));
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(agent.runCalls).toHaveLength(2);
    expect(getIdleCount()).toBeGreaterThan(0);
  });

  it('keeps a queued input pending after an aborted turn instead of sending it', async () => {
    const { agent, executor, events } = createHarness();
    await executor.start(input('first'));
    await expect(executor.start(input('second'))).resolves.toBe('queued');

    // 用户点了停止：只有正在跑的这一轮被中止。
    executor.abort();
    await new Promise((resolve) => setTimeout(resolve, 80));

    // 排队的那条留在队列里（仍可撤回）而不是被当成新一轮偷偷发出去——否则界面上
    // 会「先停止、再发一次、再马上停」。
    expect(agent.runCalls).toHaveLength(1);
    expect(executor.pendingInputs.map((pending) => pending.text)).toEqual(['second']);
    expect(events.filter((event) => event.type === 'turn:start')).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({
      type: 'queue:changed',
      pending: [expect.objectContaining({ text: 'second' })],
    });
  });

  it('marks the turn aborted when the agent is aborted', async () => {
    const { executor, events } = createHarness();
    await executor.start(input('hello'));
    executor.abort();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const finish = events.find((event) => event.type === 'turn:finish');
    expect(finish).toMatchObject({ status: 'aborted' });
  });

  it.each([false, true])('finalizes a stale provider resolution once even if turn:after fails (hookFails=%s)', async (hookFails) => {
    const { agent, executor, events, savedStates, hooks, sessionId, getIdleCount, subagentSettleCalls } = createHarness({ withPluginLayer: true });
    let releasedBeforeAfter = false;
    const after = vi.fn((_event: unknown) => {
      const available = micaSession.acquireTurnLease(sessionId);
      releasedBeforeAfter = available !== null;
      available?.release();
      if (hookFails) throw new Error('after failed');
    });
    hooks!.on('turn:after', after, { failPolicy: 'stop' });
    let resolveRun!: (result: { runId: number; text: string }) => void;
    agent.run = () => new Promise((resolve) => { resolveRun = resolve; });

    await executor.start(input('stale resolve'));
    await vi.waitFor(() => expect(resolveRun).toBeTypeOf('function'));
    agent.events.emit('text', 'late answer');
    executor.abort();
    // Simulate a provider that ignored the abort and resolved afterwards.
    resolveRun({ runId: 1, text: 'late answer' });

    await vi.waitFor(() => expect(getIdleCount()).toBe(1));
    expect(events.filter((event) => event.type === 'turn:finish')).toHaveLength(1);
    expect(events.filter((event) => event.type === 'turn:finish')[0]).toMatchObject({ status: 'aborted' });
    expect(savedStates.filter((state) => state === 'aborted')).toHaveLength(1);
    expect(savedStates).not.toContain('completed');
    expect(agent.abortedTurnCalls).toEqual([{ content: 'stale resolve', partialAnswer: undefined }]);
    expect(after).toHaveBeenCalledOnce();
    expect(after.mock.calls[0]![0]).toMatchObject({ outcome: 'aborted', owner: agent });
    expect(releasedBeforeAfter).toBe(true);
    expect(subagentSettleCalls).toHaveLength(1);
    expect(Boolean(readLocalTurnLease(sessionId))).toBe(false);
  });

  it('does not send a second completed/finish when a completed turn:after hook fails', async () => {
    const { executor, events, savedStates, hooks, getIdleCount } = createHarness({ withPluginLayer: true });
    const after = vi.fn(() => { throw new Error('after failed'); });
    hooks!.on('turn:after', after, { failPolicy: 'stop' });
    await executor.start(input('complete once'));
    await vi.waitFor(() => expect(getIdleCount()).toBe(1));
    expect(events.filter((event) => event.type === 'turn:finish')).toEqual([
      expect.objectContaining({ status: 'completed' }),
    ]);
    expect(savedStates.filter((state) => state !== 'running')).toEqual(['completed']);
    expect(after).toHaveBeenCalledOnce();
  });

  it('treats an abort during turn:beforePersist as aborted instead of completed', async () => {
    const { executor, events, savedStates, hooks, getIdleCount } = createHarness({ withPluginLayer: true });
    hooks!.on('turn:beforePersist', () => executor.abort());
    await executor.start(input('abort before save'));
    await vi.waitFor(() => expect(getIdleCount()).toBe(1));
    expect(events.filter((event) => event.type === 'turn:finish')).toEqual([
      expect.objectContaining({ status: 'aborted' }),
    ]);
    expect(savedStates.filter((state) => state !== 'running')).toEqual(['aborted']);
  });

  it('records only the text an iteration did not already commit for an aborted turn', async () => {
    const { agent, executor } = createHarness();
    agent.committedText = 'committed half';
    agent.uncommittedText = 'tail half';
    let releaseRun!: () => void;
    agent.beforeReturn = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });
    await executor.start(input('hello'));
    await vi.waitFor(() => expect(agent.runCalls).toHaveLength(1));
    await vi.waitFor(() => expect(agent.uncommittedEmitted).toBe(true));
    executor.abort();
    releaseRun();
    await vi.waitFor(() => expect(agent.abortedTurnCalls).toHaveLength(1));

    expect(agent.abortedTurnCalls).toHaveLength(1);
    // Passing the whole streaming buffer re-appends the committed half to the
    // provider history, which is how the same assistant message is persisted twice.
    expect(agent.abortedTurnCalls[0]?.partialAnswer).toBe('tail half');
  });

  it('records no partial answer when the aborted turn had committed all of its text', async () => {
    const { agent, executor } = createHarness();
    agent.committedText = 'whole answer';
    await executor.start(input('hello'));
    executor.abort();
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(agent.abortedTurnCalls).toHaveLength(1);
    expect(agent.abortedTurnCalls[0]?.partialAnswer).toBeUndefined();
  });

  it('recalls a pending input by client message id', async () => {
    const { executor, events } = createHarness();
    await executor.start(input('first'));
    const pending = input('pending', 'after_turn');
    await executor.start(pending);
    const removed = executor.recall(pending.id);
    expect(removed).toMatchObject({ id: pending.id, text: 'pending' });
    expect(executor.pendingInputs).toHaveLength(0);
    expect(events.some((event) => event.type === 'queue:changed')).toBe(true);
  });

  it('does not recall an input with a mismatched id', async () => {
    const { executor } = createHarness();
    await executor.start(input('first'));
    const pending = input('pending', 'after_turn');
    await executor.start(pending);
    expect(executor.recall('missing')).toBeNull();
    expect(executor.pendingInputs).toHaveLength(1);
  });

  it('reports turn:finish with the completed status and saves the session', async () => {
    const { executor, events, savedStates } = createHarness();
    await executor.start(input('hello'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const finish = events.find((event) => event.type === 'turn:finish');
    expect(finish).toMatchObject({ status: 'completed' });
    expect(savedStates).toContain('running');
    expect(savedStates).toContain('completed');
  });

  it('reports and persists provider request retries without restarting the whole turn', async () => {
    const { agent, executor, events, savedConversations, noticeLog, getIdleCount } = createHarness();
    agent.nextProviderRetries = [[
      { attempt: 2, delayMs: 4000, error: new Error('socket disconnected') },
    ]];

    await executor.start(input('provider request retry'));
    await vi.waitFor(() => expect(getIdleCount()).toBe(1));

    expect(agent.runCalls).toHaveLength(1);
    expect(events).toContainEqual(expect.objectContaining({
      type: 'turn:retrying',
      attempt: 2,
      maxAttempts: 10,
      delayMs: 4000,
      error: 'socket disconnected',
    }));
    const saved = savedConversations.flatMap((messages) => messages ?? []);
    expect(savedConversations.some((messages) =>
      messages?.some(
        (message) =>
          message.role === 'user' &&
          String((message as { content?: unknown }).content).includes('provider request retry'),
      ),
    )).toBe(true);
    expect(saved).toContainEqual(expect.objectContaining({
      role: 'notice',
      command: '/retry',
      content: expect.stringContaining('socket disconnected'),
    }));
    expect(noticeLog.size).toBe(1);
  });

  it('keeps the first failed turn when its only dialogue is still in flight', async () => {
    const { agent, executor, savedConversations, getIdleCount } = createHarness();
    agent.nextErrors = [new Error('provider rejected the first request')];

    await executor.start(input('first failed prompt'));
    await vi.waitFor(() => expect(getIdleCount()).toBe(1));

    const saved = savedConversations.at(-1) ?? [];
    expect(saved).toContainEqual(
      expect.objectContaining({ role: 'user', content: 'first failed prompt' }),
    );
    expect(saved).toContainEqual(
      expect.objectContaining({
        role: 'notice',
        command: '/error',
        content: expect.stringContaining('provider rejected the first request'),
      }),
    );
  });

  it('shows provider request retries after a non-readonly tool call and keeps running that turn', async () => {
    const { agent, executor, events, savedConversations, getIdleCount } = createHarness();
    agent.emitToolCallAfterRunIndex = 0;
    agent.nextProviderRetries = [[
      { attempt: 1, delayMs: 2000, error: new Error('request body reset') },
    ]];
    agent.nextErrors = [Object.assign(new Error('server is busy'), { status: 503 })];

    await executor.start(input('tool then provider retry'));
    await vi.waitFor(() => expect(getIdleCount()).toBe(1));

    expect(agent.runCalls).toHaveLength(1);
    expect(events).toContainEqual(expect.objectContaining({
      type: 'turn:retrying',
      attempt: 1,
      maxAttempts: 10,
      delayMs: 2000,
      error: 'request body reset',
    }));
    expect(events.filter((event) => event.type === 'turn:retrying')).toHaveLength(1);
    expect(events.find((event) => event.type === 'turn:finish')).toMatchObject({ status: 'error' });
    const saved = savedConversations.flatMap((messages) => messages ?? []);
    expect(saved).toContainEqual(expect.objectContaining({
      role: 'notice',
      command: '/retry',
      content: expect.stringContaining('request body reset'),
    }));
  });

  it('turns the retry notice into a success notice once the retried request lands', async () => {
    const { agent, executor, noticeLog, noticePushes, getIdleCount } = createHarness();
    agent.nextProviderRetries = [[{ attempt: 1, delayMs: 2000, error: new Error('socket closed') }]];

    await executor.start(input('provider retry lands'));
    await vi.waitFor(() => expect(getIdleCount()).toBe(1));

    // 同一条 notice 换了状态：没多出一行，次数与错误原因都还在。
    expect(noticeLog.size).toBe(1);
    expect(noticeLog.compose().filter((message) => message.role === 'notice')).toEqual([
      {
        role: 'notice',
        content: '重试成功（第 1/10 次）\n错误：socket closed',
        variant: 'success',
        command: '/retry',
      },
    ]);
    // 常驻宿主还要把这次改写推给正在看的客户端，否则屏幕上那条要等重开会话才变。
    expect(noticePushes.map((notice) => notice.variant)).toEqual(['error', 'success']);
  });

  it('reads prompt controls once per turn and refreshes them for the next turn', async () => {
    const captured = { version: 1 as const, disabledPlugins: ['notes'], sections: {} };
    const later = { version: 1 as const, disabledPlugins: [], sections: { context: { content: 'Updated' } } };
    const read = vi.spyOn(promptControlStore, 'readPromptControls').mockReturnValueOnce(captured).mockReturnValue(later);
    try {
      const { agent, executor, getIdleCount } = createHarness();
      await executor.start(input('captured controls'));
      await vi.waitFor(() => expect(getIdleCount()).toBe(1));
      expect(read).toHaveBeenCalledTimes(1);
      expect(agent.runCalls).toHaveLength(1);
      expect((agent.runCalls[0]!.options as { promptControls: unknown }).promptControls).toEqual(captured);
      await executor.start(input('next turn with new controls'));
      await vi.waitFor(() => expect(getIdleCount()).toBe(2));
      expect(read).toHaveBeenCalledTimes(2);
      expect((agent.runCalls[1]!.options as { promptControls: unknown }).promptControls).toEqual(later);
    } finally {
      read.mockRestore();
    }
  });

  it('persists the final failure as a conversation notice', async () => {
    const { agent, executor, savedConversations } = createHarness();
    agent.nextErrors = [Object.assign(new Error('bad request'), { status: 400 })];
    await executor.start(input('hello'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const saved = savedConversations.flatMap((messages) => messages ?? []);
    expect(saved).toContainEqual(
      expect.objectContaining({ role: 'notice', command: '/error', content: '请求失败: bad request（HTTP 400）' }),
    );
  });

  it('queues with after_turn mode and reports the queue position', async () => {
    const { executor, events } = createHarness();
    await executor.start(input('first'));
    const result = await executor.start(input('later', 'after_turn'));
    expect(result).toBe('queued');
    const queued = events.find((event) => event.type === 'queued');
    expect(queued).toMatchObject({ position: 1 });
  });

  it('refuses an idle-only submission instead of queueing it behind the running turn', async () => {
    const harness = createHarness();
    await expect(harness.executor.start(input('first'))).resolves.toBe('started');

    // 延迟生成的自动消息不许排队：它会在这一轮结束后突然出现，插进模型的回答里。
    await expect(harness.executor.start(input('automatic handoff'), { ifIdle: true })).resolves.toBe('rejected');
    expect(harness.executor.pendingInputs).toEqual([]);

    await vi.waitFor(() => expect(harness.getIdleCount()).toBe(1));
    expect(harness.agent.runCalls.map((call) => call.content)).toEqual(['first']);
  });

  it('rechecks shouldSubmit right before the input goes into the queue', async () => {
    const harness = createHarness();
    await expect(harness.executor.start(input('first'))).resolves.toBe('started');

    let calls = 0;
    const result = await harness.executor.start(input('automatic handoff'), { shouldSubmit: () => ++calls === 1 });

    // 入口那次通过了，真正入队那次发现历史已经变了：消息被丢掉，队列保持干净。
    expect(result).toBe('changed');
    expect(calls).toBe(2);
    expect(harness.executor.pendingInputs).toEqual([]);
    await vi.waitFor(() => expect(harness.getIdleCount()).toBe(1));
    expect(harness.agent.runCalls.map((call) => call.content)).toEqual(['first']);
  });

  it('drops the turn when shouldSubmit changes its mind after the lease and refresh', async () => {
    const harness = createHarness();
    const steps: string[] = [];
    vi.spyOn(harness.sessionController, 'refreshFromStore').mockImplementation(() => {
      steps.push('refresh');
      return null;
    });
    let calls = 0;

    const result = await harness.executor.start(input('automatic handoff'), {
      shouldSubmit: () => {
        steps.push('gate');
        return ++calls === 1;
      },
    });

    // 拿锁 → 刷新 → 再问一次：最后一次看到的是这一轮真正要写的那份历史。
    expect(steps).toEqual(['gate', 'refresh', 'gate']);
    expect(result).toBe('changed');
    // 什么都没发生：不播报一轮、不写会话、不请求模型，锁也放回去了。
    expect(harness.events).toEqual([]);
    expect(harness.savedStates).toEqual([]);
    expect(harness.agent.runCalls).toEqual([]);
    const available = micaSession.acquireTurnLease(harness.sessionId);
    expect(available).not.toBeNull();
    available?.release();
  });

  it('reports a guard-level gate refusal as changed instead of busy', async () => {
    // message-queue 在同步入队前问过 shouldSubmit，回的是 `block: changed`：那是提交方自己
    // 放弃，不该让调用方以为「忙、稍后重试」。
    const harness = createHarness({ withPluginLayer: true });
    harness.hooks!.on('input:received', () => ({ action: 'block' as const, reason: 'changed' }));

    await expect(
      harness.executor.start(input('automatic follow-up'), { shouldSubmit: () => true }),
    ).resolves.toBe('changed');
    expect(harness.executor.pendingInputs).toEqual([]);
    expect(harness.agent.runCalls).toEqual([]);
    expect(harness.events).toEqual([]);
  });

  it('refuses ifIdle when the guard let someone else start a turn meanwhile', async () => {
    const harness = createHarness({ withPluginLayer: true });
    // 前一个 hook 在 guard 里开起了用户自己的一轮（guard 是异步的，等于「await 期间用户
    // 又发了一条」）。
    harness.hooks!.on(
      'input:received',
      async (event: { input: { text: string } }) => {
        if (event.input.text !== 'automatic handoff') return;
        void harness.executor.start(input('user turn that raced ahead'));
        await new Promise((resolve) => setTimeout(resolve, 0));
      },
      { priority: -200 },
    );

    await expect(harness.executor.start(input('automatic handoff'), { ifIdle: true })).resolves.toBe('rejected');

    // 自动消息既没有排队，也没有跑到模型；会话归那条抢在前面的轮次。
    expect(harness.executor.pendingInputs).toEqual([]);
    expect(harness.agent.runCalls.map((call) => String(call.content))).toEqual(['user turn that raced ahead']);
    expect(harness.events.filter((event) => event.type === 'turn:start')).toHaveLength(1);
    await vi.waitFor(() => expect(harness.getIdleCount()).toBe(1));
  });

  it('releases the turn lease when the pre-flight refresh throws', async () => {
    const harness = createHarness();
    vi.spyOn(harness.sessionController, 'refreshFromStore').mockImplementation(() => {
      throw new Error('session store read failed');
    });

    await expect(
      harness.executor.start(input('automatic handoff'), { shouldSubmit: () => true }),
    ).rejects.toThrow('session store read failed');

    // 锁没有留在磁盘上：这条会话在别处还能正常开始下一轮。
    const available = micaSession.acquireTurnLease(harness.sessionId);
    expect(available).not.toBeNull();
    available?.release();
    expect(harness.executor.pendingInputs).toEqual([]);
  });

  it('lets only one of two concurrent ifIdle starts through the guard', async () => {
    const harness = createHarness({ withPluginLayer: true });

    // 两条都在 guard 里让出过执行权（都通过了入口的空闲检查）：先回来的那条开起一轮，
    // 另一条回到 startTurn 时发现会话已经忙，必须被拒绝而不是一起跑。
    const [first, second] = await Promise.all([
      harness.executor.start(input('automatic one'), { ifIdle: true }),
      harness.executor.start(input('automatic two'), { ifIdle: true }),
    ]);

    expect([first, second].filter((result) => result === 'started')).toHaveLength(1);
    expect([first, second]).toContain('rejected');
    expect(harness.executor.pendingInputs).toEqual([]);
    await vi.waitFor(() => expect(harness.getIdleCount()).toBe(1));
    expect(harness.agent.runCalls).toHaveLength(1);
  });

  it('keeps the ordinary turn-start protocol when a refresh fails without a gate', async () => {
    const harness = createHarness();
    vi.spyOn(harness.sessionController, 'refreshFromStore').mockImplementation(() => {
      throw new Error('session store read failed');
    });

    // 普通输入没有准入条件：刷新仍发生在 turn 里，失败照旧走 turn:start → turn:finish(error)。
    await expect(harness.executor.start(input('plain input'))).resolves.toBe('started');
    await vi.waitFor(() => expect(harness.getIdleCount()).toBe(1));

    const turnEvents = harness.events.filter((event) => event.type.startsWith('turn:'));
    expect(turnEvents.map((event) => event.type)).toEqual(['turn:start', 'turn:finalizing', 'turn:finish']);
    expect(turnEvents.at(-1)).toMatchObject({ status: 'error', error: 'session store read failed' });
    // 终态仍然是 error（之前那次保存是错误 notice 的落盘，它是展示记录，不是这一轮的状态）。
    expect(harness.savedStates.at(-1)).toBe('error');
    expect(harness.agent.runCalls).toEqual([]);
  });
});

describe('HeadlessTurnExecutor turn lease', () => {
  it('refuses to run while another process holds the session lease', async () => {
    const { agent, executor, events, sessionId } = createHarness();
    const other = micaSession.acquireTurnLease(sessionId)!;
    try {
      const result = await executor.start(input('hello'));
      expect(result).toBe('busy-remote');
      expect(agent.runCalls).toHaveLength(0);
      expect(events).toHaveLength(0);
    } finally {
      other.release();
    }
  });

  it('holds the lease for the duration of a turn and releases it on completion', async () => {
    const { executor, sessionId } = createHarness();
    expect(await executor.start(input('hello'))).toBe('started');
    // The turn is still running (the mock agent yields before finishing).
    expect(Boolean(readLocalTurnLease(sessionId))).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(Boolean(readLocalTurnLease(sessionId))).toBe(false);
  });

  it('releases the lease when the turn fails', async () => {
    const { agent, executor, sessionId } = createHarness();
    agent.nextErrors = [new Error('boom')];
    expect(await executor.start(input('hello'))).toBe('started');
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(Boolean(readLocalTurnLease(sessionId))).toBe(false);
  });
});

// Kept alongside the headless regression because both host entry points must
// settle the same stale-run boundary, without starting a real UI/process.
describe('LocalRuntimeController stale turn finalization', () => {
  it.each(['before-run', 'after-resolve', 'before-persist'] as const)(
    'saves and finishes one aborted turn when invalidated %s',
    async (boundary) => {
      const { agent, sessionController, savedStates, sessionId } = createHarness();
      const hooks = new micaPlugin.HookRegistry();
      let releasedBeforeAfter = false;
      const after = vi.fn((_event: unknown) => {
        const available = micaSession.acquireTurnLease(sessionId);
        releasedBeforeAfter = available !== null;
        available?.release();
      });
      hooks.on('turn:after', after);
      const runtime = new LocalRuntimeController(
        agent as never,
        sessionController as never,
        { resolve: () => null } as never,
        hooks,
        {} as never,
      );
      const events: Array<{ type: string }> = [];
      runtime.events.on('event', (event) => { events.push(event); });
      const preserve = vi.spyOn(agent, 'preserveAbortedTurn');
      let resolveRun: ((result: { runId: number; text: string }) => void) | undefined;
      const run = vi.spyOn(agent, 'run').mockImplementation(() => {
        if (boundary !== 'after-resolve') return Promise.resolve({ runId: agent.runId, text: 'answer' });
        return new Promise((resolve) => { resolveRun = resolve; });
      });
      if (boundary === 'before-run') {
        vi.spyOn(agent, 'reserveRunId').mockImplementation(() => {
          const id = ++agent.runId;
          agent.abort();
          return id;
        });
      }
      if (boundary === 'before-persist') hooks.on('turn:beforePersist', () => agent.abort());

      try {
        // The provider/run-id path is the same as user input in this focused
        // lifecycle test.
        const submission = runtime.submit('stale local turn', { source: 'system' });
        if (boundary === 'after-resolve') {
          await vi.waitFor(() => expect(resolveRun).toBeTypeOf('function'));
          const staleRunId = agent.runId;
          runtime.appendResponseTextFor(agent as never, 'late answer');
          await runtime.abort();
          resolveRun!({ runId: staleRunId, text: 'late answer' });
        }
        await submission;
        expect(savedStates.filter((state) => state !== 'running')).toEqual(['aborted']);
        expect(events.filter((event) => event.type === 'turn:aborted')).toHaveLength(1);
        expect(events.filter((event) => event.type === 'turn:finished')).toHaveLength(1);
        expect(after).toHaveBeenCalledOnce();
        expect(after.mock.calls[0]![0]).toMatchObject({ outcome: 'aborted', owner: agent });
        expect(releasedBeforeAfter).toBe(true);
        expect(runtime.getStatus()).toEqual({ running: false });
        expect(run).toHaveBeenCalledTimes(boundary === 'before-run' ? 0 : 1);
        expect(preserve).toHaveBeenCalledExactlyOnceWith('stale local turn', '');
      } finally {
        await runtime.stop();
      }
    },
  );
});
