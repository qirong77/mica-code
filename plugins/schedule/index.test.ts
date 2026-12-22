import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { PluginContext } from '@packages/mica-plugin/index.js';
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

function fakeContext(home: string) {
  const info = vi.fn();
  const register = vi.fn();
  const context = {
    pluginId: 'schedule',
    paths: { home, config: home, plugins: join(home, 'plugins') },
    logger: { info },
    health: { report: vi.fn(), clear: vi.fn() },
    skills: { register }
  } as unknown as PluginContext;
  return { context, info, register };
}

it('only logs where the data lives and no longer registers a skill', () => {
  const home = tempHome();
  const { context, info, register } = fakeContext(home);

  expect(() => setup(context)).not.toThrow();
  expect(info).toHaveBeenCalledExactlyOnceWith('schedule:ready', {
    file: join(home, 'plugin-data', 'schedule', 'data.json'),
  });
  expect(register).not.toHaveBeenCalled();
});

it('declares the machine-readable api instead of a tool or skill', () => {
  expect(manifest.api).toBe(true);
  expect('requires' in manifest).toBe(false);
  // 接口文档由 api.ts 根路径提供，不再随包带 skill 正文
  expect(manifest.assets).toEqual(['README.md']);
  expect(manifest).not.toHaveProperty('uriApis');
});
