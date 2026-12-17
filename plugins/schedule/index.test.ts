import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { PluginContext } from '@packages/mica-plugin/index.js';
import type { Skill } from '@packages/mica-skills/types.js';
import setup from './index.js';
import manifest from './plugin.json';

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function tempHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'mica-schedule-'));
  homes.push(home);
  return home;
}

function fakeContext(home: string, options: { skills?: boolean } = {}) {
  const info = vi.fn();
  const report = vi.fn();
  const skills: Skill[] = [];
  const context = {
    pluginId: 'schedule',
    paths: { home, config: home, plugins: join(home, 'plugins') },
    logger: { info },
    health: { report, clear: vi.fn() },
    ...(options.skills === false
      ? {}
      : {
          skills: {
            register: (skill: Skill) => {
              skills.push(skill);
              return { dispose: vi.fn(), skipped: [] };
            },
          },
        }),
  } as unknown as PluginContext;
  return { context, info, report, skills };
}

it('loads without a skills capability and only logs where the data lives', () => {
  const home = tempHome();
  const { context, info } = fakeContext(home, { skills: false });

  expect(() => setup(context)).not.toThrow();
  expect(info).toHaveBeenCalledExactlyOnceWith('schedule:ready', {
    file: join(home, 'plugin-data', 'schedule', 'data.json'),
  });
});

it('registers the bundled api skill and writes its SKILL.md to disk', () => {
  const home = tempHome();
  const { context, skills, report } = fakeContext(home);

  setup(context);

  expect(skills).toHaveLength(1);
  const [skill] = skills;
  expect(skill!.name).toBe('schedule');
  expect(skill!.description.trim().length).toBeGreaterThan(0);
  // 正文要指向真实的 HTTP 端点：模型按它去调 /plugin/schedule/api
  expect(skill!.content).toContain('/plugin/schedule/api');
  expect(skill!.content).toContain('GET /overview');
  // 补全插入的是 SKILL.md 的绝对路径，所以正文必须真的落盘
  expect(skill!.baseDir).toBe(join(home, 'schedule'));
  expect(existsSync(join(skill!.baseDir, 'SKILL.md'))).toBe(true);
  expect(readFileSync(join(skill!.baseDir, 'SKILL.md'), 'utf-8')).toContain('name: schedule');
  expect(report).not.toHaveBeenCalled();
});

it('declares the machine-readable api instead of a tool', () => {
  expect(manifest.api).toBe(true);
  expect(manifest.requires).toEqual(['skills']);
  // 接口用法走随包 skill（清单 assets 里带着正文），不再单列一份 uriApis 文档
  expect(manifest.assets).toContain('skill/SKILL.md');
  expect(manifest).not.toHaveProperty('uriApis');
});
