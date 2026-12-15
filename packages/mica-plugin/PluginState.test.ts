import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  normalizePluginState,
  readDisabledPluginIds,
  readPluginState,
  resolvePluginStatePath,
  setPluginDisabled,
  writePluginState,
} from './PluginState.js';

const tempDirectories: string[] = [];

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('plugin state', () => {
  it('treats a missing file as "everything enabled"', () => {
    expect(readPluginState({ path: join(mkTempDir(), 'plugins-state.json') })).toEqual({
      disabled: [],
      enabled: [],
    });
  });

  it('round-trips disabled and explicitly enabled ids in sorted order', () => {
    const path = join(mkTempDir(), 'plugins-state.json');

    expect(setPluginDisabled('todo', true, { path })).toEqual({ disabled: ['todo'], enabled: [] });
    expect(setPluginDisabled('user.demo', true, { path })).toEqual({
      disabled: ['todo', 'user.demo'],
      enabled: [],
    });
    expect(setPluginDisabled('todo', false, { path })).toEqual({
      disabled: ['user.demo'],
      enabled: ['todo'],
    });
    expect(readDisabledPluginIds({ path })).toEqual(new Set(['user.demo']));
    expect(JSON.parse(readFileSync(path, 'utf-8'))).toEqual({ disabled: ['user.demo'], enabled: ['todo'] });
  });

  it('survives a corrupted state file', () => {
    const path = join(mkTempDir(), 'plugins-state.json');
    writeFileSync(path, 'not json');

    expect(readPluginState({ path })).toEqual({ disabled: [], enabled: [] });
    expect(writePluginState({ disabled: ['todo'], enabled: [] }, { path })).toEqual({
      disabled: ['todo'],
      enabled: [],
    });
    expect(readPluginState({ path })).toEqual({ disabled: ['todo'], enabled: [] });
  });

  it('drops unknown shapes instead of throwing', () => {
    expect(normalizePluginState(null)).toEqual({ disabled: [], enabled: [] });
    expect(normalizePluginState({ disabled: ['a', 2, ' ', 'a'] })).toEqual({ disabled: ['a'], enabled: [] });
    // 旧状态文件没有 enabled：按「没有任何显式启用」读。
    expect(normalizePluginState({ disabled: ['a'] })).toEqual({ disabled: ['a'], enabled: [] });
    // 手改出同一 id 同时在两边：停用优先。
    expect(normalizePluginState({ disabled: ['a'], enabled: ['a', 'b'] })).toEqual({
      disabled: ['a'],
      enabled: ['b'],
    });
  });

  it('keeps default-disabled plugins off until the user explicitly enables them', () => {
    const path = join(mkTempDir(), 'plugins-state.json');
    const defaultDisabled = ['voice-input'];

    expect(readDisabledPluginIds({ path, defaultDisabled })).toEqual(new Set(['voice-input']));

    // 用户在插件页点「启用」：显式启用盖过清单默认值。
    setPluginDisabled('voice-input', false, { path });
    expect(readDisabledPluginIds({ path, defaultDisabled })).toEqual(new Set());

    // 再点「停用」：回到停用名单，不再算显式启用。
    setPluginDisabled('voice-input', true, { path });
    expect(readDisabledPluginIds({ path, defaultDisabled })).toEqual(new Set(['voice-input']));
    expect(readPluginState({ path })).toEqual({ disabled: ['voice-input'], enabled: [] });
  });

  it('resolves the default path under MICA_HOME', () => {
    const previous = process.env.MICA_HOME;
    process.env.MICA_HOME = mkTempDir();
    try {
      expect(resolvePluginStatePath()).toBe(join(process.env.MICA_HOME, 'plugins-state.json'));
    } finally {
      if (previous === undefined) delete process.env.MICA_HOME;
      else process.env.MICA_HOME = previous;
    }
  });
});

function mkTempDir(): string {
  const directory = mkdtempSync(join(tmpdir(), 'mica-plugin-state-'));
  tempDirectories.push(directory);
  return directory;
}
