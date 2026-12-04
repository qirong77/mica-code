import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AgentRuntime, AgentRuntimeSnapshot } from '../../agent/AgentRuntime.js';
import type { PluginContext } from '@packages/mica-plugin/index.js';
import type { RuntimeInput, SubmitOptions } from '@packages/mica-runtime/index.js';

const previousMicaHome = process.env.MICA_HOME;
let micaHome: string;

// `mica-session` pins `MICA_HOME` at module load, so the modules below used to be
// re-imported per test (`vi.resetModules()`), which re-loaded the whole graph —
// Ink/React included — and pushed each test towards vitest's 5s default. Session
// ids are unique per test, so one home for the file is enough isolation: set it
// once, import once.
let LocalRuntimeController: typeof import('./LocalRuntimeController.js').LocalRuntimeController;
let SessionController: typeof import('../../session/SessionController.js').SessionController;
let micaCommands: typeof import('@packages/mica-commands/index.js').micaCommands;
let micaPlugin: typeof import('@packages/mica-plugin/index.js').micaPlugin;
let setupMessageQueue: typeof import('@packages/mica-builtin-commands/plugins/message-queue.js').default;
let setActiveContext: typeof import('../activeContext.js').setActiveContext;

beforeAll(async () => {
  micaHome = mkdtempSync(join(tmpdir(), 'mica-runtime-queue-'));
  process.env.MICA_HOME = micaHome;
  const { seedLocalSettings } = await import('@packages/mica-config/localSettings.js');
  seedLocalSettings(micaHome, {
    config: {
      providers: [{
        id: 'test',
        protocol: 'openai_chat_completions',
        api_base: 'https://example.test/v1',
        models: ['test-model'],
      }],
      defaultModel: { provider: 'test', model: 'test-model', effort: 'none' },
      mcpServers: {},
    },
  });
  const { reloadConfig } = await import('@packages/mica-config/configStore.js');
  await reloadConfig();
  ({ LocalRuntimeController } = await import('./LocalRuntimeController.js'));
  ({ SessionController } = await import('../../session/SessionController.js'));
  ({ micaCommands } = await import('@packages/mica-commands/index.js'));
  ({ micaPlugin } = await import('@packages/mica-plugin/index.js'));
  ({ default: setupMessageQueue } = await import('@packages/mica-builtin-commands/plugins/message-queue.js'));
  ({ setActiveContext } = await import('../activeContext.js'));
});

afterAll(() => {
  rmSync(micaHome, { recursive: true, force: true });
  if (previousMicaHome === undefined) delete process.env.MICA_HOME;
  else process.env.MICA_HOME = previousMicaHome;
});

describe('LocalRuntimeController queue drain', () => {
  it('registers its turn lease before a model usage recorder needs to borrow it', async () => {
    const { micaSession } = await import('@packages/mica-session/index.js');
    const { buildSubagentUsageRecord } = await import('@packages/mica-agent/index.js');
    const snapshot: AgentRuntimeSnapshot = {
      providerId: 'openai', protocol: 'openai_chat_completions', model: 'test-model', effort: 'none',
      role: 'default', messageFormat: 'pi-ai-v1', messages: [], usageHistory: [], lastUsage: undefined,
      subagentUsageHistory: [],
    };
    const record = buildSubagentUsageRecord({
      taskId: 'plugin:within-turn', origin: 'plugin', pluginId: 'test', subagentType: 'plugin:test',
      description: 'during turn', status: 'completed', startedAt: new Date().toISOString(), requests: [],
    });
    let sessionController!: InstanceType<typeof SessionController>;
    let runId = 0;
    const agent = {
      events: { on: vi.fn(), off: vi.fn(), emit: vi.fn() },
      reserveRunId: () => ++runId,
      isCurrent: () => true,
      captureClientSnapshot: () => undefined,
      run: vi.fn(async () => {
        // Awaiting this would deadlock if the runtime's lease was not registered
        // with the controller and accounting tried to acquire another one.
        expect(await sessionController.recordSubagentUsageForSession(sessionController.getCurrentSessionId(), record)).toBe(true);
        return { runId, text: 'done' };
      }),
      recordSubagentUsage: (value: typeof record) => snapshot.subagentUsageHistory!.push(value),
      toConversationMessages: () => [], getSnapshot: () => snapshot,
      setSessionId: vi.fn(), loadSnapshot: vi.fn(), reloadConfig: vi.fn(), preserveAbortedTurn: vi.fn(),
    } as unknown as AgentRuntime;
    sessionController = new SessionController(agent);
    const hooks = new micaPlugin.HookRegistry();
    let releasedBeforeAfter = false;
    hooks.on('turn:after', () => {
      const available = micaSession.acquireTurnLease(sessionController.getCurrentSessionId());
      releasedBeforeAfter = available !== null;
      available?.release();
    });
    const runtime = new LocalRuntimeController(
      agent, sessionController, new micaCommands.CommandRegistry(), hooks, new micaPlugin.ServiceContainer(),
    );
    await expect(runtime.submit('hello')).resolves.toMatchObject({ ok: true });
    expect(releasedBeforeAfter).toBe(true);
    expect(sessionController.load(sessionController.getCurrentSessionId())!.snapshot.subagentUsageHistory).toEqual([record]);
  });

  it('stops the background subagents a finished turn left running', async () => {
    const snapshot: AgentRuntimeSnapshot = {
      providerId: 'openai',
      protocol: 'openai_chat_completions',
      model: 'test-model',
      effort: 'none',
      role: 'default',
      messageFormat: 'pi-ai-v1' as const,
      messages: [],
      usageHistory: [],
      lastUsage: undefined,
    };
    let runId = 0;
    const agent = {
      events: { on: vi.fn(), off: vi.fn(), emit: vi.fn() },
      reserveRunId: () => ++runId,
      isCurrent: () => true,
      captureClientSnapshot: () => undefined,
      run: vi.fn(() => Promise.resolve({ runId, text: 'done' })),
      toConversationMessages: () => [],
      getSnapshot: () => snapshot,
      setSessionId: vi.fn(),
      loadSnapshot: vi.fn(),
      reloadConfig: vi.fn(),
      preserveAbortedTurn: vi.fn(),
    } as unknown as AgentRuntime;
    const killRunningForOwner = vi.fn(() => 0);
    const runtime = new LocalRuntimeController(
      agent,
      new SessionController(agent),
      new micaCommands.CommandRegistry(),
      new micaPlugin.HookRegistry(),
      new micaPlugin.ServiceContainer(),
      { killRunningForOwner } as never,
    );

    await runtime.submit('hello');

    // 这一轮已交付：它起的后台子代理不会再有消费者，留着只会在状态栏挂一条
    // 永远 running 的条目并继续烧 token。
    expect(killRunningForOwner).toHaveBeenCalledWith(agent, 'Parent turn finished.');
  });

  it('starts the after-turn queued input as a new turn without a false lease warning', async () => {
    const snapshot: AgentRuntimeSnapshot = {
      providerId: 'openai',
      protocol: 'openai_chat_completions',
      model: 'test-model',
      effort: 'none',
      role: 'default',
      messageFormat: 'pi-ai-v1' as const,
      messages: [],
      usageHistory: [],
      lastUsage: undefined,
    };

    let runId = 0;
    const runInputs: unknown[] = [];
    let releaseFirstRun!: (result: { runId: number; text: string }) => void;
    const firstRun = new Promise<{ runId: number; text: string }>((resolve) => {
      releaseFirstRun = resolve;
    });

    const agent = {
      events: { on: vi.fn(), off: vi.fn(), emit: vi.fn() },
      reserveRunId: () => ++runId,
      isCurrent: () => true,
      captureClientSnapshot: () => undefined,
      run: vi.fn((content: unknown) => {
        runInputs.push(content);
        if (runInputs.length === 1) return firstRun;
        return Promise.resolve({ runId, text: `answer for input ${runInputs.length}` });
      }),
      toConversationMessages: () => [],
      getSnapshot: () => snapshot,
      setSessionId: vi.fn(),
      loadSnapshot: vi.fn(),
      reloadConfig: vi.fn(),
      preserveAbortedTurn: vi.fn(),
    } as unknown as AgentRuntime;

    const sessionController = new SessionController(agent);
    const hooks = new micaPlugin.HookRegistry();
    const services = new micaPlugin.ServiceContainer();
    const commands = new micaCommands.CommandRegistry();
    const runtime = new LocalRuntimeController(agent, sessionController, commands, hooks, services);

    const published: unknown[] = [];
    runtime.events.on('event', (event) => {
      published.push(event);
    });

    setupMessageQueue({
      pluginId: 'test.messageQueue',
      hooks,
      runtime: {
        submit: (text: string, options?: SubmitOptions) => runtime.submit(text, options),
        queue: {
          isBusy: (owner: unknown) => runtime.isAgentBusy(owner as AgentRuntime),
          enqueue: (owner: unknown, input: RuntimeInput) => runtime.enqueueForAgent(owner as AgentRuntime, input),
          dequeue: (owner: unknown) => runtime.dequeueForAgent(owner as AgentRuntime),
          list: (owner: unknown) => runtime.listQueueForAgent(owner as AgentRuntime),
        },
      },
      events: { publish: (event: unknown) => runtime.events.publish(event as never) },
      onDispose: () => {},
    } as unknown as PluginContext);

    // Turn 1 starts and blocks on the deferred provider run.
    const firstTurn = runtime.submit('first message');
    await new Promise((resolve) => setTimeout(resolve, 0));

    // While busy, the user queues a follow-up (Enter/Tab -> after_turn).
    const queued = await runtime.submit('second message', { queueMode: 'after_turn' });
    expect(queued).toMatchObject({ ok: true, handled: true, queued: true });

    // Complete turn 1; the turn:after hook drains the queue and starts turn 2.
    releaseFirstRun({ runId: 1, text: 'first answer' });
    await firstTurn;
    await new Promise((resolve) => setTimeout(resolve, 0));

    const leaseWarnings = published.filter(
      (event) =>
        (event as { type?: string })?.type === 'notification' &&
        String((event as { message?: unknown })?.message).includes('另一个终端或远程页面'),
    );
    expect(leaseWarnings).toEqual([]);
    expect(runInputs.map(String)).toEqual(['first message', 'second message']);
  });

  it('keeps a queued after-turn input pending after a failed turn so it can still be re-edited', async () => {
    const { LocalRuntimeController } = await import('./LocalRuntimeController.js');
    const { SessionController } = await import('../../session/SessionController.js');
    const { micaCommands } = await import('@packages/mica-commands/index.js');
    const { micaPlugin } = await import('@packages/mica-plugin/index.js');
    const { default: setupMessageQueue } = await import('@packages/mica-builtin-commands/plugins/message-queue.js');

    const snapshot: AgentRuntimeSnapshot = {
      providerId: 'openai',
      protocol: 'openai_chat_completions',
      model: 'test-model',
      effort: 'none',
      role: 'default',
      messageFormat: 'pi-ai-v1' as const,
      messages: [],
      usageHistory: [],
      lastUsage: undefined,
    };

    let runId = 0;
    const runInputs: unknown[] = [];
    let rejectFirstRun!: (error: Error) => void;
    const firstRun = new Promise<{ runId: number; text: string }>((_resolve, reject) => {
      rejectFirstRun = reject;
    });
    // The turn attaches its handler only once it reaches the provider call, so keep a
    // no-op handler to stop Node flagging the intentional failure as unhandled.
    firstRun.catch(() => {});

    const agent = {
      events: { on: vi.fn(), off: vi.fn(), emit: vi.fn() },
      reserveRunId: () => ++runId,
      isCurrent: () => true,
      captureClientSnapshot: () => undefined,
      run: vi.fn((content: unknown) => {
        runInputs.push(content);
        if (runInputs.length === 1) return firstRun;
        return Promise.resolve({ runId, text: `answer for input ${runInputs.length}` });
      }),
      toConversationMessages: () => [],
      getSnapshot: () => snapshot,
      setSessionId: vi.fn(),
      loadSnapshot: vi.fn(),
      reloadConfig: vi.fn(),
      preserveAbortedTurn: vi.fn(),
    } as unknown as AgentRuntime;

    const sessionController = new SessionController(agent);
    const hooks = new micaPlugin.HookRegistry();
    const services = new micaPlugin.ServiceContainer();
    const commands = new micaCommands.CommandRegistry();
    const runtime = new LocalRuntimeController(agent, sessionController, commands, hooks, services);

    setupMessageQueue({
      pluginId: 'test.messageQueue',
      hooks,
      runtime: {
        submit: (text: string, options?: SubmitOptions) => runtime.submit(text, options),
        queue: {
          isBusy: (owner: unknown) => runtime.isAgentBusy(owner as AgentRuntime),
          enqueue: (owner: unknown, input: RuntimeInput) => runtime.enqueueForAgent(owner as AgentRuntime, input),
          dequeue: (owner: unknown) => runtime.dequeueForAgent(owner as AgentRuntime),
          list: (owner: unknown) => runtime.listQueueForAgent(owner as AgentRuntime),
        },
      },
      events: { publish: (event: unknown) => runtime.events.publish(event as never) },
      onDispose: () => {},
    } as unknown as PluginContext);

    // Turn 1 starts and blocks on the deferred (failing) provider run.
    const firstTurn = runtime.submit('first message');
    await new Promise((resolve) => setTimeout(resolve, 0));

    // While busy, the user queues a follow-up.
    const queued = await runtime.submit('second message', { queueMode: 'after_turn' });
    expect(queued).toMatchObject({ ok: true, handled: true, queued: true });

    // Turn 1 fails; the turn:after hook must NOT auto-submit the queued input.
    rejectFirstRun(Object.assign(new Error('provider connection lost'), { status: 400 }));
    await firstTurn;
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(runInputs.map(String)).toEqual(['first message']);
    expect(runtime.listQueueForAgent(agent).map((input) => input.text)).toEqual(['second message']);

    // The user can still retract it (shift + left to re-edit).
    expect(runtime.editLastPendingInput()).toBe('second message');
    expect(runtime.listQueueForAgent(agent)).toEqual([]);
  });

  it('shows provider-level retries as an in-place conversation notice', async () => {
    const snapshot: AgentRuntimeSnapshot = {
      providerId: 'openai',
      protocol: 'openai_chat_completions',
      model: 'test-model',
      effort: 'none',
      role: 'default',
      messageFormat: 'pi-ai-v1' as const,
      messages: [],
      usageHistory: [],
      lastUsage: undefined,
    };

    const fakeSession = {
      uiState: {
        conversationMessages: [] as unknown[],
        responseText: '',
        pendingInputs: [] as string[],
        pendingQueueMode: null,
        messageBarMessages: [] as unknown[],
        agentTurnLogItems: [] as unknown[],
        commandPanelItems: [] as unknown[],
        thinkingText: '',
        workingStatus: { type: 'connecting' },
        lastTurnOutcome: undefined,
      },
    };
    setActiveContext({
      agentSessions: { findByAgent: () => fakeSession },
      uiBridge: { syncAgentStatusItems: vi.fn() },
    });

    try {
      let runId = 0;
      const agent = {
        events: { on: vi.fn(), off: vi.fn(), emit: vi.fn() },
        reserveRunId: () => ++runId,
        isCurrent: () => true,
        captureClientSnapshot: () => undefined,
        run: vi.fn(
          (
            _content: unknown,
            options: { onRetry?: (info: { attempt: number; error: Error; delayMs: number }) => void },
          ) => {
            options?.onRetry?.({
              attempt: 1,
              error: new Error('503 Our servers are currently overloaded. Please try again later.'),
              delayMs: 2000,
            });
            options?.onRetry?.({
              attempt: 2,
              error: new Error('503 Our servers are currently overloaded. Please try again later.'),
              delayMs: 4000,
            });
            return Promise.resolve({ runId, text: 'ok' });
          },
        ),
        toConversationMessages: () => [],
        getSnapshot: () => snapshot,
        setSessionId: vi.fn(),
        loadSnapshot: vi.fn(),
        reloadConfig: vi.fn(),
        preserveAbortedTurn: vi.fn(),
      } as unknown as AgentRuntime;

      const sessionController = new SessionController(agent);
      const hooks = new micaPlugin.HookRegistry();
      const services = new micaPlugin.ServiceContainer();
      const commands = new micaCommands.CommandRegistry();
      const runtime = new LocalRuntimeController(agent, sessionController, commands, hooks, services);

      await runtime.submit('hello');

      const notices = fakeSession.uiState.conversationMessages.filter(
        (m) => (m as { role?: string }).role === 'notice',
      );
      expect(notices).toHaveLength(1);
      const content = String((notices[0] as { content?: unknown })?.content);
      expect(content).toContain('请求暂时失败');
      expect(content).toContain('第 2/10 次');
    } finally {
      setActiveContext(null);
    }
  });
});

/**
 * 延迟生成的自动消息（自动压缩的交接请求、唤醒）在决定要发到真正发出去之间，用户可能
 * 已经自己发了一轮、压缩刚占过会话。`ifIdle` / `shouldSubmit` 就是给这类提交用的两个
 * 准入条件：前者不许排队，后者在写入前最后一刻还能反悔。
 */
describe('LocalRuntimeController submit gate', () => {
  function createGateHarness(
    run: (content: unknown) => Promise<{ runId: number; text: string }>,
    options: { withMessageQueue?: boolean } = {},
  ) {
    const snapshot: AgentRuntimeSnapshot = {
      providerId: 'openai',
      protocol: 'openai_chat_completions',
      model: 'test-model',
      effort: 'none',
      role: 'default',
      messageFormat: 'pi-ai-v1' as const,
      messages: [],
      usageHistory: [],
      lastUsage: undefined,
    };
    let runId = 0;
    const runInputs: unknown[] = [];
    const agent = {
      events: { on: vi.fn(), off: vi.fn(), emit: vi.fn() },
      reserveRunId: () => ++runId,
      isCurrent: () => true,
      captureClientSnapshot: () => undefined,
      run: vi.fn((content: unknown) => {
        runInputs.push(content);
        return run(content);
      }),
      toConversationMessages: () => [],
      getSnapshot: () => snapshot,
      setSessionId: vi.fn(),
      loadSnapshot: vi.fn(),
      reloadConfig: vi.fn(),
      preserveAbortedTurn: vi.fn(),
    } as unknown as AgentRuntime;
    const sessionController = new SessionController(agent);
    const hooks = new micaPlugin.HookRegistry();
    const commands = new micaCommands.CommandRegistry();
    const runtime = new LocalRuntimeController(agent, sessionController, commands, hooks, new micaPlugin.ServiceContainer());
    const published: unknown[] = [];
    runtime.events.on('event', (event) => {
      published.push(event);
    });
    // 真正接管排队的就是这个插件：它的 guard 是 gated 提交实际入队的地方。
    if (options.withMessageQueue) {
      setupMessageQueue({
        pluginId: 'test.messageQueue',
        hooks,
        runtime: {
          submit: (text: string, submitOptions?: SubmitOptions) => runtime.submit(text, submitOptions),
          queue: {
            isBusy: (owner: unknown) => runtime.isAgentBusy(owner as AgentRuntime),
            enqueue: (owner: unknown, input: RuntimeInput) => runtime.enqueueForAgent(owner as AgentRuntime, input),
            dequeue: (owner: unknown) => runtime.dequeueForAgent(owner as AgentRuntime),
            list: (owner: unknown) => runtime.listQueueForAgent(owner as AgentRuntime),
          },
        },
        events: { publish: (event: unknown) => runtime.events.publish(event as never) },
        onDispose: () => {},
      } as unknown as PluginContext);
    }
    return { agent, runtime, sessionController, published, runInputs, hooks };
  }

  const eventTypes = (published: unknown[]): Array<string | undefined> =>
    published.map((event) => (event as { type?: string }).type);

  it('refuses an ifIdle submission instead of queueing it behind a running turn', async () => {
    let releaseFirstRun!: (result: { runId: number; text: string }) => void;
    const firstRun = new Promise<{ runId: number; text: string }>((resolve) => {
      releaseFirstRun = resolve;
    });
    const { agent, runtime, runInputs } = createGateHarness(() => firstRun);

    const firstTurn = runtime.submit('first message');
    await new Promise((resolve) => setTimeout(resolve, 0));

    await expect(runtime.submit('automatic handoff', { source: 'plugin', ifIdle: true })).resolves.toEqual({
      ok: false,
      reason: 'busy',
    });
    // 没有排进队列：它会在这一轮结束后突然出现，插进模型的回答里。
    expect(runtime.listQueueForAgent(agent)).toEqual([]);

    releaseFirstRun({ runId: 1, text: 'first answer' });
    await firstTurn;
    expect(runInputs.map(String)).toEqual(['first message']);
  });

  it('treats an occupied queue slot as busy even when no turn is running', async () => {
    const { micaRuntime } = await import('@packages/mica-runtime/index.js');
    const { agent, runtime, runInputs } = createGateHarness(async () => ({ runId: 1, text: 'done' }));
    runtime.enqueueForAgent(agent, micaRuntime.createRuntimeInput('user draft', 'ui'));

    await expect(runtime.submit('automatic handoff', { source: 'plugin', ifIdle: true })).resolves.toEqual({
      ok: false,
      reason: 'busy',
    });
    expect(runtime.listQueueForAgent(agent).map((input) => input.text)).toEqual(['user draft']);
    expect(runInputs).toEqual([]);
  });

  it('abandons the submission when shouldSubmit refuses before anything is written', async () => {
    const { agent, runtime, published, runInputs, sessionController } = createGateHarness(async () => ({
      runId: 1,
      text: 'done',
    }));
    const saveCurrent = vi.spyOn(sessionController, 'saveCurrent');

    await expect(runtime.submit('automatic follow-up', { source: 'plugin', shouldSubmit: () => false })).resolves.toEqual({
      ok: false,
      reason: 'changed',
    });

    expect(runInputs).toEqual([]);
    expect(saveCurrent).not.toHaveBeenCalled();
    expect(eventTypes(published)).not.toContain('turn:started');
    expect(runtime.isAgentBusy(agent)).toBe(false);
  });

  it('asks shouldSubmit again after the lease and the session refresh', async () => {
    const { micaSession } = await import('@packages/mica-session/index.js');
    const steps: string[] = [];
    const { agent, runtime, runInputs, sessionController } = createGateHarness(async () => ({ runId: 1, text: 'done' }));
    vi.spyOn(sessionController, 'refreshFromStore').mockImplementation(() => {
      steps.push('refresh');
      return null;
    });

    const result = await runtime.submit('automatic follow-up', {
      source: 'plugin',
      shouldSubmit: () => {
        steps.push('gate');
        return steps.filter((step) => step === 'gate').length === 1;
      },
    });

    // 第一次在入口（否则会先被 message-queue 收进队列），第二次在拿到锁并刷新之后：
    // 第二次看到的才是这一轮真正要写的那份历史。
    expect(steps).toEqual(['gate', 'refresh', 'gate']);
    expect(result).toEqual({ ok: false, reason: 'changed' });
    expect(runInputs).toEqual([]);
    // 整轮没有开始，turn lease 也没有留在锁里。
    expect(runtime.isAgentBusy(agent)).toBe(false);
    const available = micaSession.acquireTurnLease(sessionController.getCurrentSessionId());
    expect(available).not.toBeNull();
    available?.release();
  });

  it('refuses a gated submission at the queue when shouldSubmit changes during the guard', async () => {
    let releaseFirstRun!: (result: { runId: number; text: string }) => void;
    const firstRun = new Promise<{ runId: number; text: string }>((resolve) => {
      releaseFirstRun = resolve;
    });
    const { agent, runtime } = createGateHarness(() => firstRun, { withMessageQueue: true });

    const firstTurn = runtime.submit('first message');
    await new Promise((resolve) => setTimeout(resolve, 0));

    let calls = 0;
    // 入口那次还成立；等 guard 走到 message-queue 真正入队时历史已经变了。
    const gated = await runtime.submit('automatic follow-up', {
      source: 'plugin',
      shouldSubmit: () => ++calls === 1,
    });

    expect(gated).toEqual({ ok: false, reason: 'changed' });
    expect(calls).toBe(2);
    // 没有留在队列里：turns 结束时不会有第二条消息被偷着发出去。
    expect(runtime.listQueueForAgent(agent)).toEqual([]);

    releaseFirstRun({ runId: 1, text: 'first answer' });
    await firstTurn;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.listQueueForAgent(agent)).toEqual([]);
  });

  it('refuses an ifIdle submission that becomes busy while the guard is still awaiting', async () => {
    // 起一轮之后永远等不到回答的模型：这条「用户自己的」轮次一直占着会话。
    const racingRun = new Promise<{ runId: number; text: string }>(() => {});
    const { agent, runtime, runInputs, hooks } = createGateHarness(() => racingRun, { withMessageQueue: true });

    // 前一个 hook 在 guard 里发起了用户自己的一轮：等 message-queue 轮到这条自动消息时，
    // 会话已经不空闲了（这条路径就是「hook await 期间用户又发了一轮」）。
    hooks.on(
      'input:received',
      async (event: { input: { text: string } }) => {
        if (event.input.text !== 'automatic handoff') return;
        void runtime.submit('user turn that raced ahead');
        await new Promise((resolve) => setTimeout(resolve, 0));
      },
      { priority: -200 },
    );

    const result = await runtime.submit('automatic handoff', { source: 'plugin', ifIdle: true });

    expect(result).toEqual({ ok: false, reason: 'busy' });
    expect(runtime.listQueueForAgent(agent)).toEqual([]);
    // 只有那条抢在前面开起来的轮次到了模型，自动消息没有写进会话。
    expect(runInputs.map(String)).toEqual(['user turn that raced ahead']);
  });

  it('lets only one of two concurrent ifIdle submissions run', async () => {
    let releaseRun!: (result: { runId: number; text: string }) => void;
    const run = new Promise<{ runId: number; text: string }>((resolve) => {
      releaseRun = resolve;
    });
    const { agent, runtime, runInputs } = createGateHarness(() => run, { withMessageQueue: true });

    // 两条同时到（都通过了入口检查，都在 guard 里让出过执行权）：只有一条能开起来，
    // 另一条必须被拒绝——而不是一起跑、或者把一条塞进队列。
    const firstTurn = runtime.submit('automatic one', { source: 'plugin', ifIdle: true });
    const second = await runtime.submit('automatic two', { source: 'plugin', ifIdle: true });

    expect(second).toEqual({ ok: false, reason: 'busy' });
    expect(runtime.listQueueForAgent(agent)).toEqual([]);

    releaseRun({ runId: 1, text: 'done' });
    await expect(firstTurn).resolves.toMatchObject({ ok: true });
    expect(runInputs.map(String)).toEqual(['automatic one']);
  });
});
