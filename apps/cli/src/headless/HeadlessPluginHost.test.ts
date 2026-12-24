import { describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import mitt from 'mitt';
import { buildSystemPrompt, formatSkillsIndex } from '@packages/mica-agent/prompt/index.js';
import { micaPlugin } from '@packages/mica-plugin/index.js';
import { writePluginState } from '@packages/mica-plugin/PluginState.js';
import { micaSkills } from '@packages/mica-skills/index.js';
import { micaTools } from '@packages/mica-tools/index.js';
import { micaContext } from '@packages/mica-context/index.js';
import { micaRuntime } from '@packages/mica-runtime/index.js';
import { micaSession } from '@packages/mica-session/index.js';
import type { AgentRuntime } from '../agent/AgentRuntime.js';
import type { SessionController } from '../session/SessionController.js';
import { HeadlessTurnExecutor } from '../runtime/HeadlessTurnExecutor.js';
import { createHeadlessPluginHost, startAsSubmit } from './HeadlessPluginHost.js';

function mockAgent(overrides: Record<string, unknown> = {}): AgentRuntime {
  return {
    events: mitt(),
    config: { provider: { id: 'test-provider', contextWindowSize: 1_000_000 }, model: 'test-model', effort: 'medium' },
    getSnapshot: () => ({
      providerId: 'test-provider',
      model: 'test-model',
      effort: 'medium',
      role: 'default',
      messages: [],
      usageHistory: [],
      lastUsage: undefined,
    }),
    toConversationMessages: () => [],
    captureClientSnapshot: () => null,
    restoreClientSnapshot: () => {},
    registerTextRollbackConsumer: () => () => {},
    clearSession: () => {},
    reserveRunId: () => 1,
    isCurrent: () => true,
    run: async () => ({ runId: 1, text: 'ok' }),
    abort: () => {},
    preserveAbortedTurn: () => true,
    promptSections: new micaPlugin.PluginPromptSections(),
    // 官方插件在渲染提示词段落时读自己的会话状态。
    getPluginState: () => undefined,
    setPluginState: () => {},
    clearPluginState: () => {},
    ...overrides,
  } as unknown as AgentRuntime;
}

function mockSessionController(saveSpy: ReturnType<typeof vi.fn>): SessionController {
  return {
    getCurrentSessionId: () => 'sess-headless',
    observeTurnSaves: () => () => {},
    withCurrentWriteLease: (write: (acquired: boolean) => void) => { write(false); return true; },
    acquireTurnLease: () => micaSession.acquireTurnLease('sess-headless'),
    acquireRuntimeLease: () => micaSession.acquireTurnLease('sess-headless'),
    releaseRuntimeLease: vi.fn(async (lease: { release?: () => void } | null) => lease?.release?.()),
    beginRuntimeTurn: vi.fn(),
    canCommitRuntimeTurn: vi.fn(() => true),
    saveCurrentAsync: vi.fn(async () => true),
    refreshFromStoreAsync: vi.fn(async () => null),
    flush: vi.fn(async () => {}),
    recordAccountReceipt: vi.fn(async () => {}),
    // 官方插件会在 turn:before 里读展示标题（session-rename），桩缺了它整条 hook 会抛错。
    getCurrentDisplayTitle: () => 'headless test session',
    getCurrentTitleSource: () => 'derived',
    getCurrentTurnState: () => 'completed',
    // describe() 会读它：桩缺了这个方法，插件 setup 里的 describe() 直接抛，
    // 整批插件注册中断。
    getParentSessionId: () => null,
    getConversationMessages: () => [],
    saveCurrent: saveSpy,
    refreshFromStore: () => null,
    startNewSession: () => {},
    renameCurrent: () => {},
    list: () => [],
    listRecent: () => [],
    load: () => null,
    resume: () => ({ ok: false, message: 'n/a' }),
  } as unknown as SessionController;
}

async function mount(
  saveSpy = vi.fn(() => true),
  agentOverrides: Record<string, unknown> = {},
  hostOptions: {
    desktopHost?: boolean;
    loadUserPlugins?: boolean;
    sessionMenuHost?: boolean;
    runIdleTask?: <T>(task: () => Promise<T>, busy: T) => Promise<T>;
    runIdleWrite?: <T>(task: () => Promise<T>, busy: T) => Promise<T>;
    onNotice?: (notice: unknown, options: unknown) => void;
  } = {},
  sessionOverrides: Partial<SessionController> = {},
) {
  const hooks = new micaPlugin.HookRegistry();
  const agent = mockAgent(agentOverrides);
  const sessionController = { ...mockSessionController(saveSpy), ...sessionOverrides } as SessionController;
  const subagentTasks = {
    killForOwner: () => 0,
    list: () => [],
    stop: async () => {},
    setRestartHandler: () => {},
  };
  const executor = new HeadlessTurnExecutor({
    agent,
    sessionController,
    onEvent: () => {},
    parseImageRefs: (text: string) => Promise.resolve(text),
  });
  const host = createHeadlessPluginHost({
    hooks,
    agent,
    sessionController,
    subagentTasks: subagentTasks as never,
    ...hostOptions,
    isBusy: () => executor.isBusy,
    submit: (text, options) => startAsSubmit((input, gate) => executor.start(input, gate), text, options),
  });
  executor.attachPluginLayer({
    hooks: host.hooks,
    host,
    queue: host.queue,
    getConversationMessages: host.getConversationMessages,
    notices: host.notices,
  });
  await host.emitRuntimeStart();
  return { agent, executor, host, hooks };
}

function toolNames(): string[] {
  return micaTools.getDefinitions().map((tool) => tool.name);
}

describe('HeadlessPluginHost (headless === TUI plugin surface)', () => {
  it.each([true, false])('publishes the on-demand creation skills without injecting them (desktopHost=%s)', async (desktopHost) => {
    const home = mkdtempSync(join(tmpdir(), 'mica-creation-skills-'));
    vi.stubEnv('MICA_HOME', home);
    vi.stubEnv('MICA_SESSION_SERVICE_URL', '');
    const markSkillLoaded = vi.fn();
    try {
      const { agent, host } = await mount(vi.fn(), { markSkillLoaded }, { desktopHost });
      try {
        const published = micaPlugin.readPublishedPluginSkills({ configDir: home });
        const prompt = buildSystemPrompt({ projectInstructions: null });
        for (const [pluginId, name, tool] of [
          ['scheduled-tasks', 'scheduled-tasks', 'scheduled_task_create'],
          ['thread', 'create-thread', 'thread_create'],
        ] as const) {
          expect(published.find((skill) => skill.name === name)).toMatchObject({
            pluginId, defaultInject: false, path: join(home, name, 'SKILL.md'),
          });
          expect(prompt).not.toContain(name);
          expect(formatSkillsIndex()).not.toContain(name);
          expect(micaTools.getGateSkill(tool)).toBe(name);
          expect(micaTools.isReadOnly(tool)).toBe(false);
          expect(await micaTools.execute('skill', { skill: name }, { context: { agent } })).toContain(tool);
          expect(markSkillLoaded).toHaveBeenCalledWith(name);
        }
        expect(buildSystemPrompt({ projectInstructions: null })).toBe(prompt);
      } finally {
        await host.dispose();
      }
      expect(micaSkills.getLoaded().map((skill) => skill.name)).not.toContain('scheduled-tasks');
      expect(micaSkills.getLoaded().map((skill) => skill.name)).not.toContain('create-thread');
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'darwin')(
    'only the desktop host gets the computer-use skill (requires: ["desktop"])',
    async () => {
      const headless = await mount();
      expect(micaSkills.getLoaded().some((skill) => skill.name === 'computer-use')).toBe(false);
      await headless.host.dispose();

      const desktop = await mount(
        vi.fn(() => true),
        {},
        { desktopHost: true },
      );
      const skill = micaSkills.getLoaded().find((entry) => entry.name === 'computer-use');
      expect(skill).toBeDefined();
      // 落盘路径必须是真目录，正文里的占位符要换成它
      expect(skill?.baseDir).toBe(join(process.env.MICA_HOME!, 'computer-use'));
      expect(skill?.content).toContain(skill!.baseDir);
      expect(existsSync(join(skill!.baseDir, 'scripts', 'desktop.mjs'))).toBe(true);
      await desktop.host.dispose();

      // 卸载后注册随之消失，否则下一个宿主会看到别人的能力
      expect(micaSkills.getLoaded().some((entry) => entry.name === 'computer-use')).toBe(false);
    },
  );

  it('registers the session-autonomy tools and todo_write', async () => {
    const { host } = await mount();
    const names = toolNames();
    for (const expected of ['session_peers', 'todo_write']) {
      expect(names).toContain(expected);
    }
    // session_info / session_compact were removed: the model must not see them again.
    expect(names).not.toContain('session_info');
    await host.dispose();
  });

  // 会话菜单是「宿主能转发一次动作」这一件事，不是桌面身份：远程会话宿主
  // （`--session-menu-host`）只多开这一面，官方 session-compact 因此能装上并注册菜单。
  it('opens the session-menu surface only for a menu host', async () => {
    const plain = await mount();
    expect(plain.host.sessionMenus.ids()).toEqual([]);
    await plain.host.dispose();

    const menuHost = await mount(vi.fn(() => true), {}, { sessionMenuHost: true, runIdleTask: (task) => task() });
    expect(menuHost.host.sessionMenus.ids()).toContain('session-compact');
    await menuHost.host.dispose();
  });

  it('fires turn:before / prompt:build / turn:after in order around a turn', async () => {
    const { executor, hooks, host } = await mount();
    const order: string[] = [];
    const before = hooks.on('turn:before', () => order.push('turn:before'), { pluginId: 'test' });
    const prompt = hooks.on('prompt:build', () => order.push('prompt:build'), { pluginId: 'test' });
    const after = hooks.on('turn:after', () => order.push('turn:after'), { pluginId: 'test' });

    const result = await executor.start(micaRuntime.createRuntimeInput('hello', 'ui'));
    expect(result).toBe('started');
    await waitFor(() => !executor.isBusy);
    expect(order).toEqual(['turn:before', 'prompt:build', 'turn:after']);
    before.dispose();
    prompt.dispose();
    after.dispose();
    await host.dispose();
  });

  it('notices from session tools are persisted into conversationMessages', async () => {
    const saveSpy = vi.fn(() => true);
    const { host } = await mount(saveSpy);
    const commandHost = host.services.get(
      (await import('@packages/mica-builtin-commands/commandHost.js')).commandHostToken,
    );
    commandHost.services.showNotice('session_compact: 完成', 'sess-headless', {
      variant: 'compact',
      command: 'session_compact',
      title: '会话压缩',
      status: 'success',
    });
    const lastCall = saveSpy.mock.calls.at(-1) as unknown[] | undefined;
    const saved = lastCall?.[0] as unknown as {
      conversationMessages?: Array<{ role: string; content: string; title?: string }>;
    };
    expect(saved.conversationMessages?.some((message) => message.role === 'notice')).toBe(true);
    expect(saved.conversationMessages?.find((message) => message.role === 'notice')?.title).toBe('会话压缩');
    expect(host.getConversationMessages()?.some((message) => message.role === 'notice')).toBe(true);
    await host.dispose();
  });

  // 状态型 notice（压缩到多大、同步到第几页）只该占一行：连着写几次如果在对话里排成一列，
  // 用户看到的是一堵「又一次会话压缩」的墙，而不是「现在多大」。
  it('keeps a single row for notices that ask to replace', async () => {
    const saveSpy = vi.fn(() => true);
    const { host } = await mount(saveSpy);
    const commandHost = host.services.get(
      (await import('@packages/mica-builtin-commands/commandHost.js')).commandHostToken,
    );
    for (const text of ['会话压缩：500K → 90K', '会话压缩：680K → 145K']) {
      commandHost.services.showNotice(text, 'sess-headless', {
        variant: 'compact',
        command: 'session-compact',
        status: 'success',
        replace: true,
      });
    }

    const notices = (host.getConversationMessages() ?? []).filter((message) => message.role === 'notice');
    expect(notices.map((message) => message.content)).toEqual(['会话压缩：680K → 145K']);
    await host.dispose();
  });

  // 压缩是「换一屏干净上下文」：上一次压缩的回执、重试结果、长回复摘要都该跟着这次
  // 压缩一起消失，只留下这次压缩的结论，而不是每压一次就多攒一行操作记录。
  it('压缩落盘时清掉旧的过程回执，只留下这次压缩的结果', async () => {
    const saveSpy = vi.fn(() => true);
    let snapshot = {
      providerId: 'test-provider',
      protocol: 'openai_responses',
      model: 'm',
      effort: 'none',
      role: 'default',
      messageFormat: 'pi-ai-v1',
      contextWindowSize: 100_000,
      messages: [
        { role: 'user', content: 'old task' },
        { role: 'assistant', content: 'old answer' },
      ],
      usageHistory: [],
      lastUsage: undefined,
    };
    vi.spyOn(micaContext.CompactionService.prototype, 'compact').mockResolvedValueOnce({
      messages: [{ role: 'user', content: 'shortened' }],
      beforeCount: 2,
      afterCount: 1,
      beforeTokenEstimate: 100_000,
      afterTokenEstimate: 5_000,
      savedTokenEstimate: 95_000,
    } as never);
    const oldNotices = [
      {
        role: 'notice',
        content: '快速压缩完成：500K → 90K',
        variant: 'compact',
        status: 'success',
        command: 'session-compact',
      },
      { role: 'notice', content: '重试成功（第 1/10 次）', variant: 'success', command: '/retry' },
      {
        role: 'notice',
        content: '摘要生成失败',
        variant: 'digest',
        status: 'warning',
        command: 'reply-digest:1',
      },
      {
        role: 'notice',
        content: '长回复摘要：这次改动的要点…',
        variant: 'digest',
        status: 'info',
        command: 'reply-digest:2',
      },
    ];

    const { host } = await mount(
      saveSpy,
      {
        getSnapshot: () => snapshot,
        loadSnapshot: (next: typeof snapshot) => {
          snapshot = next;
        },
        getSubagentUsageHistory: () => [],
        estimateRequestOverheadTokens: () => 0,
      },
      { sessionMenuHost: true, runIdleTask: (task) => task() },
      {
        load: () => ({ snapshot: { conversationMessages: oldNotices } }) as never,
      },
    );

    await host.sessionMenus.get('session-compact')?.run({ action: 'compact' });

    const lastCall = saveSpy.mock.calls.at(-1) as unknown[] | undefined;
    const saved = lastCall?.[0] as unknown as {
      conversationMessages?: Array<{ role: string; content: string }>;
    };
    expect(
      (saved.conversationMessages ?? [])
        .filter((message) => message.role === 'notice')
        .map((message) => message.content),
    ).toEqual(['快速压缩完成：100K → 约 5K（清掉 95K）']);
    await host.dispose();
  });

  it('writes a late plugin notice through the idle write path when no turn lease is held', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mica-late-notice-'));
    vi.stubEnv('MICA_HOME', home);
    try {
      const pluginDir = join(home, 'plugins', 'notice-probe');
      mkdirSync(pluginDir, { recursive: true });
      writeFileSync(
        join(pluginDir, 'plugin.json'),
        JSON.stringify({
          id: 'notice-probe',
          name: 'Notice Probe',
          version: '1.0.0',
          main: 'index.mjs',
        }),
      );
      writeFileSync(
        join(pluginDir, 'index.mjs'),
        `export default function setup(ctx) {
          ctx.hooks.on('runtime:start', () => {
            ctx.ui.notice('迟到的摘要', {
              variant: 'digest',
              title: '回复摘要',
              command: 'reply-digest:input-1',
              status: 'info',
            });
          }, { pluginId: ctx.pluginId });
        }`,
      );
      const saveSpy = vi.fn(() => true);
      const pushed: unknown[] = [];
      const runIdleWrite = vi.fn(<T,>(task: () => Promise<T>, _busy: T) => task());
      const existing = {
        id: 'sess-headless',
        snapshot: { conversationMessages: [{ role: 'notice', content: '已有提示', command: 'old' }] },
      };
      const { host } = await mount(
        saveSpy,
        {},
        {
          loadUserPlugins: true,
          runIdleTask: (task) => task(),
          runIdleWrite,
          onNotice: (notice) => pushed.push(notice),
        },
        {
          // 模拟云端轮次结束后的状态：本轮租约已释放，同步路径拿不到写租约。
          withCurrentWriteLease: () => false,
          load: () => existing as never,
        },
      );
      await waitFor(() => saveSpy.mock.calls.length > 0);
      const lastCall = saveSpy.mock.calls.at(-1) as unknown[] | undefined;
      const saved = lastCall?.[0] as
        | { conversationMessages?: Array<{ role: string; content?: string; title?: string }> }
        | undefined;
      expect(saved?.conversationMessages?.map((message) => message.content)).toEqual(
        expect.arrayContaining(['已有提示', '迟到的摘要']),
      );
      expect(runIdleWrite).toHaveBeenCalled();
      expect(pushed).toContainEqual(
        expect.objectContaining({ role: 'notice', content: '迟到的摘要', title: '回复摘要' }),
      );
      await host.dispose();
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });

  // 启停是配置，而工具与 prompt 段落活在进程里：只改文件不动进程，配置页写着「已停用」、
  // 对话里它的工具还在。这条用例走的是真实装配路径（常驻宿主 + 真轮次）。
  it('applies a plugin toggle at the next turn, without restarting the host', async () => {
    // 这个用例真的写 `plugins-state.json`：给自己的 MICA_HOME，免得落到别的用例头上。
    const home = mkdtempSync(join(tmpdir(), 'mica-plugin-toggle-'));
    vi.stubEnv('MICA_HOME', home);
    try {
      const { executor, host } = await mount(
        vi.fn(() => true),
        {},
        { loadUserPlugins: true },
      );
      const statePath = join(home, 'plugins-state.json');
      const runTurn = async () => {
        expect(await executor.start(micaRuntime.createRuntimeInput('hello', 'ui'))).toBe('started');
        await waitFor(() => !executor.isBusy);
      };
      const loadedIds = () =>
        (
          JSON.parse(readFileSync(join(home, 'plugin-status.json'), 'utf8')) as { plugins: { id: string }[] }
        ).plugins.map((entry) => entry.id);

      expect(toolNames(), `loaded=${loadedIds().join(',')}`).toContain('todo_write');
      expect(loadedIds()).toContain('todo');

      writePluginState({ disabled: ['todo'] }, { path: statePath });
      await runTurn();
      expect(toolNames()).not.toContain('todo_write');
      expect(loadedIds()).not.toContain('todo');

      writePluginState({ disabled: [] }, { path: statePath });
      await runTurn();
      expect(toolNames(), `loaded=${loadedIds().join(',')}`).toContain('todo_write');
      expect(loadedIds()).toContain('todo');
      await host.dispose();
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('startAsSubmit', () => {
  it('forwards the submit gate and reports a gate refusal as changed', async () => {
    const shouldSubmit = vi.fn(() => false);
    const start = vi.fn(async () => 'changed' as const);

    await expect(startAsSubmit(start, 'automatic handoff', { source: 'plugin', ifIdle: true, shouldSubmit })).resolves.toEqual({
      ok: false,
      reason: 'changed',
    });
    // 准入条件是「发不发」的判断，不随输入内容走：执行器要拿到同一个函数。
    expect(start).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'automatic handoff', source: 'plugin' }),
      { ifIdle: true, shouldSubmit },
    );
    expect(shouldSubmit).not.toHaveBeenCalled();
  });

  it('reports a blocked start as busy and a queued start as handled', async () => {
    await expect(startAsSubmit(async () => 'rejected', 'x')).resolves.toEqual({ ok: false, reason: 'busy' });
    await expect(startAsSubmit(async () => 'busy-remote', 'x')).resolves.toEqual({ ok: false, reason: 'busy' });
    await expect(startAsSubmit(async () => 'queued', 'x')).resolves.toEqual({ ok: true, handled: true, queued: true });
    await expect(startAsSubmit(async () => 'started', 'x')).resolves.toEqual({ ok: true, handled: false, queued: false });
  });
});

async function waitFor(predicate: () => boolean): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > 5000) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
