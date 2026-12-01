import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { micaCommands } from '@packages/mica-commands/index.js';
import { HookRegistry } from '@packages/mica-plugin/HookRegistry.js';
import type { PluginContext } from '@packages/mica-plugin/index.js';
import setup from './index.js';

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mica-memory-plugin-'));
  tempDirs.push(dir);
  return dir;
}

function thread(...core: [string, string][]): { role: string; content: string }[] {
  const padding: [string, string][] = [
    ['开始处理', '好的。'],
    ['继续', '正在继续。'],
    ['还有吗？', '没有了。'],
  ];
  return [...padding, ...core].flatMap(([user, assistant]) => [
    { role: 'user', content: user },
    { role: 'assistant', content: assistant },
  ]);
}

type HarnessOptions = {
  home?: string;
  settings?: Record<string, string>;
  messages?: { role: string; content: unknown }[];
  curatorOutput?: string;
  mode?: 'session' | 'one-shot';
};

function createHarness(options: HarnessOptions = {}) {
  const home = options.home ?? tempDir();
  const hooks = new HookRegistry();
  const commandRegistry = new micaCommands.CommandRegistry();
  const promptSections: { id: string; order?: number; render(): string }[] = [];
  const healthReports: { level: string; message: string; hint?: string }[] = [];
  const disposers: (() => void)[] = [];
  const runs: { prompt: string }[] = [];
  const settings: Record<string, string> = {
    enabled: 'true',
    autoCapture: 'false',
    curatorMode: 'subagent',
    minIntervalMinutes: '0',
    ...options.settings,
  };
  const curatorOutput = options.curatorOutput ?? '{"operations":[]}';

  const ctx = {
    pluginId: 'memory',
    paths: { home, config: home, plugins: join(home, 'plugins') },
    services: {},
    hooks,
    commands: commandRegistry,
    // The plugin deliberately receives no tools, commands, or actions. Its
    // only externally visible contribution is the prompt section.
    agent: { mode: options.mode ?? 'session' },
    session: {
      describe: () => ({ id: 'session-1', title: 'test', cwd: '/Users/test/workspace' }),
      messages: () => options.messages ?? [],
    },
    settings: {
      path: join(home, 'plugin-settings', 'memory.json'),
      get: () => settings,
      validate: () => [],
    },
    prompt: {
      section: (section: { id: string; order?: number; render(): string }) => {
        promptSections.push(section);
        return { dispose() {} };
      },
    },
    health: {
      path: null,
      read: () => null,
      report: (report: { level: string; message: string; hint?: string }) => healthReports.push(report),
      clear() {},
    },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    subagents: {
      registerType: () => ({ dispose() {} }),
      run: async (request: { prompt: string }) => {
        runs.push({ prompt: request.prompt });
        return { taskId: 'task-1', status: 'completed' as const, output: curatorOutput };
      },
    },
    onDispose: (dispose: () => void) => disposers.push(dispose),
  } as unknown as PluginContext;

  setup(ctx);

  return {
    home,
    hooks,
    commands: commandRegistry,
    promptSections,
    healthReports,
    runs,
    settings,
    disposers,
    async emitTurnAfter(outcome = 'completed') {
      await hooks.emit('turn:after', { outcome, owner: {} });
    },
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('memory plugin surface', () => {
  it('registers only one prompt section and no agent-facing tool or command', () => {
    const harness = createHarness();

    expect(harness.promptSections).toHaveLength(1);
    expect(harness.promptSections[0]).toMatchObject({ id: 'memory', order: 900 });
    expect(harness.commands.list()).toEqual([]);
    expect(harness.healthReports.at(-1)?.message).toContain('用户背景已就绪');
  });

  it('injects only the two broad background files', () => {
    const home = tempDir();
    mkdirSync(join(home, 'memory'), { recursive: true });
    writeFileSync(join(home, 'memory', 'PROFILE.md'), '用户偏好中文且先给结论\n', 'utf8');
    writeFileSync(join(home, 'memory', 'DIRECTORIES.md'), '目录：/Users/test/workspace —— 用途：个人工具开发\n', 'utf8');
    mkdirSync(join(home, 'memory', 'projects'), { recursive: true });
    writeFileSync(join(home, 'memory', 'projects', 'old.md'), '项目坑点：不要记这个\n', 'utf8');

    const harness = createHarness({ home });
    const prompt = harness.promptSections[0]!.render();

    expect(prompt).toContain('用户偏好中文且先给结论');
    expect(prompt).toContain('个人工具开发');
    expect(prompt).not.toContain('项目坑点');
    expect(prompt).not.toContain('memory 工具');
  });

  it('can be disabled without removing the prompt registration', () => {
    const harness = createHarness({ settings: { enabled: 'false' } });

    expect(harness.promptSections[0]!.render()).toBe('');
    expect(harness.healthReports.at(-1)?.message).toContain('已关闭');
  });
});

describe('memory background curator', () => {
  it('writes only profile and directory operations from a completed conversation', async () => {
    const home = tempDir();
    const harness = createHarness({
      home,
      settings: { autoCapture: 'true' },
      messages: thread(['以后默认用中文，回答简洁一些', '记住了。']),
      curatorOutput: JSON.stringify({
        operations: [
          { scope: 'profile', action: 'add', content: '用户偏好中文且回答简洁' },
          { scope: 'directory', action: 'add', content: '目录：/Users/test/workspace —— 用途：个人工具开发' },
        ],
      }),
    });

    await harness.emitTurnAfter();
    await vi.waitFor(() => expect(harness.runs).toHaveLength(1));

    expect(readFileSync(join(home, 'memory', 'PROFILE.md'), 'utf8')).toContain('用户偏好中文且回答简洁');
    expect(readFileSync(join(home, 'memory', 'DIRECTORIES.md'), 'utf8')).toContain('个人工具开发');
    expect(harness.runs[0]?.prompt).toContain('不保存项目技术细节');
  });

  it('rejects project-level output instead of persisting technical details', async () => {
    const home = tempDir();
    const harness = createHarness({
      home,
      settings: { autoCapture: 'true' },
      messages: thread(['这个项目的坑是字段不一致', '知道了。']),
      curatorOutput: '{"operations":[{"scope":"project","action":"add","content":"字段坑"}]}',
    });

    await harness.emitTurnAfter();
    await vi.waitFor(() => expect(harness.healthReports.at(-1)?.level).toBe('warn'));

    expect(readFileSync(join(home, 'memory', 'state.json'), 'utf8')).toContain('unsupported shape');
    expect(() => readFileSync(join(home, 'memory', 'PROFILE.md'), 'utf8')).toThrow();
    expect(() => readFileSync(join(home, 'memory', 'DIRECTORIES.md'), 'utf8')).toThrow();
  });

  it('uses a long default interval so repeated turns do not repeatedly curate', async () => {
    const harness = createHarness({
      settings: { autoCapture: 'true', minIntervalMinutes: '180' },
      messages: thread(['以后回答简洁', '好的。']),
    });

    await harness.emitTurnAfter();
    await vi.waitFor(() => expect(harness.runs).toHaveLength(1));
    await harness.emitTurnAfter();

    expect(harness.runs).toHaveLength(1);
  });

  it('skips one-shot sessions and short conversations', async () => {
    const oneShot = createHarness({
      settings: { autoCapture: 'true' },
      mode: 'one-shot',
      messages: thread(['以后回答简洁', '好的。']),
    });
    await oneShot.emitTurnAfter();
    expect(oneShot.runs).toHaveLength(0);

    const short = createHarness({ settings: { autoCapture: 'true' }, messages: [{ role: 'user', content: '你好' }] });
    await short.emitTurnAfter();
    expect(short.runs).toHaveLength(0);
  });
});
