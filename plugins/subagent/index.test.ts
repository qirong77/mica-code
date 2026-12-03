import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MicaTool } from '@packages/mica-tools/index.js';
import type { PluginContext, PluginSkillDefinition } from '@packages/mica-plugin/index.js';
import setup from './index.js';

const tempDirs: string[] = [];

function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mica-subagent-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function harness(options: { session?: { id: string; cwd: string } | null } = {}) {
  const skills: PluginSkillDefinition[] = [];
  const tools: MicaTool[] = [];
  const health: { level: string; message: string; hint?: string }[] = [];
  const disposers: (() => void)[] = [];
  const sections: { id: string; render: () => string }[] = [];
  const background: { id: string; every: number }[] = [];
  const hooks: { name: string; handler: (event?: unknown) => void; options?: unknown }[] = [];
  const home = tempHome();
  const ctx = {
    pluginId: 'subagent',
    paths: { home, config: home, plugins: join(home, 'plugins') },
    skills: {
      register: (skill: PluginSkillDefinition) => {
        skills.push(skill);
        return { dispose() {}, skipped: [] };
      },
    },
    tools: {
      register: (tool: MicaTool) => {
        tools.push(tool);
        return { dispose() {} };
      },
    },
    session: {
      describe: vi.fn(() => options.session ?? null),
    },
    prompt: {
      section: (section: { id: string; render: () => string }) => {
        sections.push(section);
        return { dispose() {} };
      },
    },
    background: {
      register: (task: { id: string; every: number }) => {
        background.push(task);
        return { dispose() {} };
      },
    },
    hooks: {
      on: (name: string, handler: (event?: unknown) => void, options?: unknown) => {
        hooks.push({ name, handler, options });
        return { dispose() {} };
      },
    },
    health: { report: (report: { level: string; message: string; hint?: string }) => health.push(report) },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    onDispose: (disposer: () => void) => disposers.push(disposer),
  } as unknown as PluginContext;
  return { ctx, home, skills, tools, health, disposers, sections, background, hooks };
}

describe('setup', () => {
  it('registers the four subagent tools and no skill', () => {
    const { ctx, skills, tools, health } = harness({ session: { id: 'parent-1', cwd: '/tmp' } });
    setup(ctx);

    // 工具本身就是入口：模型从工具描述就知道有这个能力，不需要再挂一份按需加载的手册。
    expect(skills).toHaveLength(0);

    // 四个动词，一个主语：给活 / 看 / 等 / 停。
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'subagent_drive',
      'subagent_inspect',
      'subagent_stop',
      'subagent_wait',
    ]);
    expect(health.at(-1)?.level).toBe('ok');
  });

  it('injects a stable delegation prompt telling the model when to hand work off', () => {
    const { ctx, sections } = harness({ session: { id: 'parent-1', cwd: '/tmp' } });
    setup(ctx);
    const usage = sections.find((entry) => entry.id === 'subagent-usage');
    expect(usage).toBeDefined();
    const text = usage!.render();
    expect(text).toContain('subagent_drive');
    // 「该不该派」的判断在这里，参数与调用顺序留给工具描述——两处不重复。
    expect(text).toContain('值得派');
    expect(text).toContain('不值得派');
    expect(text).toContain('subagent_wait');
    // 固定内容：连读两次一致，前缀不会因为段落自己变来变去而失效。
    expect(usage!.render()).toBe(text);
  });

  it('reads the parent session once at setup', () => {
    const { ctx } = harness({ session: { id: 'parent-42', cwd: '/tmp/work' } });
    setup(ctx);
    // 父会话 id 决定子会话落在侧栏哪一层，必须来自当前会话而不是进程 cwd 猜测。
    expect(ctx.session!.describe).toHaveBeenCalledTimes(1);
  });

  it('disposes every tool and every child process with the plugin', () => {
    const { ctx, disposers } = harness({ session: { id: 'parent-1', cwd: '/tmp' } });
    setup(ctx);
    expect(disposers).toHaveLength(1);
    expect(() => disposers[0]!()).not.toThrow();
  });

  it('stays silent in the prompt until a child actually does something', () => {
    const { ctx, sections } = harness({ session: { id: 'parent-1', cwd: '/tmp' } });
    setup(ctx);
    const section = sections.find((entry) => entry.id === 'subagent-events');
    expect(section).toBeDefined();
    // 没有事件时渲染空串：整段从 prompt 里消失，前缀不变、cache 不白断。
    expect(section!.render()).toBe('');
    // 读一次也要清干净：连读两次都不该冒出内容。
    expect(section!.render()).toBe('');
  });

  it('runs a watchdog on the host scheduler instead of its own timer', () => {
    const { ctx, background } = harness({ session: { id: 'parent-1', cwd: '/tmp' } });
    setup(ctx);
    // 停滞/回收/预算都要一个钟；交给宿主调度才随插件生命周期一起停。
    expect(background.map((task) => task.id)).toContain('subagent-watch');
  });

  it('watches turn boundaries so background events can wake an idle parent', () => {
    const { ctx, hooks } = harness({ session: { id: 'parent-1', cwd: '/tmp' } });
    setup(ctx);
    expect(hooks.map((entry) => entry.name)).toEqual(expect.arrayContaining(['turn:before', 'turn:after']));
  });

  it('keeps subagent lifecycle telemetry out of the human transcript', () => {
    const source = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
    const manifest = JSON.parse(readFileSync(new URL('./plugin.json', import.meta.url), 'utf8'));
    expect(source).not.toContain('ctx.ui?.notice');
    expect(manifest.settings.map((setting: { key: string }) => setting.key)).not.toContain('notify');
  });
});
