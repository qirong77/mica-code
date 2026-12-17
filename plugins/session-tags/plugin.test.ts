import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { acquireProcessLock } from '@packages/mica-common/processLock.js';
import type { PluginContext } from '@packages/mica-plugin/index.js';
import { sessionAnnotationsPath } from '@packages/mica-plugin/sessionAnnotations.js';
import setup, { DEFAULT_SESSION_TAGS } from './index.js';
import createSessionTagsLauncher from './launcher.js';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function harness(raw?: string) {
  const home = mkdtempSync(join(tmpdir(), 'mica-session-tags-'));
  directories.push(home);
  const file = sessionAnnotationsPath(home, 'session-tags');
  if (raw !== undefined) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, raw);
  }
  const warnings: unknown[] = [];
  const context = {
    pluginId: 'session-tags',
    paths: { config: home },
    logger: { info() {}, warn: (...args: unknown[]) => warnings.push(args) },
  };
  return {
    home,
    file,
    warnings,
    setup: () => setup(context as unknown as PluginContext),
    read: () => JSON.parse(readFileSync(file, 'utf8')),
  };
}

describe('session tags seeding', () => {
  it('第一次运行写入 待办 / 稍后 / 参考 三个默认标签', () => {
    const fixture = harness();
    fixture.setup();
    const data = fixture.read();
    expect(data.name).toBe('标签');
    expect(data.options).toEqual(DEFAULT_SESSION_TAGS.map((tag) => ({ ...tag })));
    expect(data.options.map((tag: { label: string }) => tag.label)).toEqual(['待办', '稍后', '参考']);
    expect(data.assignments).toEqual({});
  });

  it('已有文件一律不动：删空、改过或损坏都保留原样', () => {
    for (const raw of [
      JSON.stringify({ version: 1, name: '标签', options: [], assignments: {} }),
      '{broken',
      JSON.stringify({
        version: 1,
        name: '标签',
        options: [{ id: 'x', label: '我的', color: '#FF3B30' }],
        assignments: { s1: ['x'] },
      }),
    ]) {
      const fixture = harness(raw);
      fixture.setup();
      expect(readFileSync(fixture.file, 'utf8')).toBe(raw);
    }
  });

  it('别人持锁更新时跳过，不去覆盖', () => {
    const fixture = harness();
    const release = acquireProcessLock(`${fixture.file}.lock`);
    expect(release).not.toBeNull();
    try {
      fixture.setup();
      expect(() => readFileSync(fixture.file, 'utf8')).toThrow();
    } finally {
      release?.();
    }
    fixture.setup();
    expect(fixture.read().options).toHaveLength(3);
  });

  it('桌面后台入口也会写入默认标签，且没有常驻动作', () => {
    const home = mkdtempSync(join(tmpdir(), 'mica-session-tags-launcher-'));
    directories.push(home);
    const dataDirectory = join(home, 'plugin-data', 'session-tags');
    const reports: unknown[] = [];
    const handler = createSessionTagsLauncher({
      dataDirectory,
      health: { report: (...args: unknown[]) => reports.push(args) },
    });
    expect(reports).toEqual([]);
    expect(() => handler.request()).toThrow();
    const data = JSON.parse(readFileSync(join(dataDirectory, 'session-annotations.json'), 'utf8'));
    expect(data.options.map((tag: { label: string }) => tag.label)).toEqual(['待办', '稍后', '参考']);
    handler.dispose();
  });
});
