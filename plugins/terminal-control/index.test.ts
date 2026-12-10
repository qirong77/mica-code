import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { PluginContext } from '@packages/mica-plugin/index.js';
import type { Skill } from '@packages/mica-skills/types.js';
import setup from './index.js';

const homes: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function fakeContext(home: string) {
  const toolRegistrations: Array<{ name: string; icon?: string; skill?: string }> = [];
  const skills: Skill[] = [];
  const ctx = {
    pluginId: 'terminal-control',
    paths: { config: home },
    tools: {
      register: (tool: { name: string }, registerOptions: { icon?: string; skill?: string }) => {
        toolRegistrations.push({ name: tool.name, icon: registerOptions?.icon, skill: registerOptions?.skill });
        return { dispose: vi.fn() };
      },
    },
    skills: {
      register: (skill: Skill) => {
        skills.push(skill);
        return { dispose: vi.fn(), skipped: [] };
      },
    },
    health: { report: vi.fn(), clear: vi.fn(), read: vi.fn() },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    onDispose: vi.fn(),
  } as unknown as PluginContext;
  return { ctx, toolRegistrations, skills };
}

it('registers terminal_control behind the packaged terminal-control skill', () => {
  vi.stubEnv('MICA_TERMINAL_URL', 'http://127.0.0.1:8787/remote/terminal');
  vi.stubEnv('MICA_TERMINAL_OWNER', 'sess-1');
  const home = mkdtempSync(join(tmpdir(), 'mica-terminal-control-'));
  homes.push(home);
  const { ctx, toolRegistrations, skills } = fakeContext(home);
  setup(ctx);
  // 工具跟着 skill 门控：本会话没加载过 terminal-control 时它不进工具列表。
  expect(toolRegistrations).toEqual([{ name: 'terminal_control', icon: '🖥️', skill: 'terminal-control' }]);
  // skill 落盘（`/` 补全插入的就是这个路径）再注册，与门控用的是同一个名字。
  expect(skills).toHaveLength(1);
  expect(skills[0]).toMatchObject({ name: 'terminal-control', baseDir: join(home, 'terminal-control') });
  expect(readFileSync(join(home, 'terminal-control', 'SKILL.md'), 'utf8')).toContain('name: terminal-control');
});

it('does not register the tool when the service address is missing', () => {
  vi.stubEnv('MICA_TERMINAL_URL', '');
  const home = mkdtempSync(join(tmpdir(), 'mica-terminal-control-off-'));
  homes.push(home);
  const { ctx, toolRegistrations, skills } = fakeContext(home);
  setup(ctx);
  // 没有服务就没有工具，也不必为一个用不上的工具发说明书。
  expect(toolRegistrations).toEqual([]);
  expect(skills).toEqual([]);
});
