import { isRecord } from '@packages/mica-common/guards.js';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resolveMicaHomePath } from '@packages/mica-config/brand.js';

/**
 * 插件的启停状态。
 *
 * 它刻意不写进 `settings://config`：那是账号配置，而这是「这台机器上这个运行时的插件账本」，
 * 和 `plugin-status.json` 一样属于本地状态。停用的插件不会被装配：启动时按这份名单跳过，
 * 常驻宿主则在每轮开始时按它对齐一次（`PluginManager.syncPluginState`），所以改完不必
 * 重开会话，下一轮起生效。
 */

export const PLUGIN_STATE_FILE = 'plugins-state.json';

export type PluginState = {
  /** 被停用的插件 id。名单为空即全部启用。 */
  disabled: string[];
  /**
   * 用户显式启用过的插件 id。
   *
   * 只对清单声明 `defaultDisabled: true` 的插件有意义：它们默认停在停用名单里，
   * 用户点过一次「启用」之后才真正装配。显式启用会盖过清单默认值，所以记录在这里。
   */
  enabled: string[];
};

export type PluginStateOptions = {
  /** 状态文件路径；默认 `$MICA_HOME/plugins-state.json`。 */
  path?: string;
};

/** 写入口接受的形状：省略的字段按空名单处理。 */
export type PluginStateInput = {
  disabled?: string[];
  enabled?: string[];
};

export type DisabledPluginsOptions = PluginStateOptions & {
  /**
   * 清单声明了 `defaultDisabled` 的插件 id（官方插件由 `officialPluginManifests` 汇总）。
   *
   * 不传就只按状态文件里的 `disabled` 判断；传入后这些 id 默认算停用，直到用户在
   * `enabled` 里显式启用过。
   */
  defaultDisabled?: readonly string[];
};

export function resolvePluginStatePath(options: PluginStateOptions = {}): string {
  return options.path ?? resolveMicaHomePath(PLUGIN_STATE_FILE);
}

export function readPluginState(options: PluginStateOptions = {}): PluginState {
  const path = resolvePluginStatePath(options);
  if (!existsSync(path)) return { disabled: [], enabled: [] };
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf-8'));
    return normalizePluginState(parsed);
  } catch {
    // 坏文件不能让插件体系起不来：当作「全部启用」，下一次写入会覆盖它。
    return { disabled: [], enabled: [] };
  }
}

/**
 * 此刻真正停用的插件 id：显式停用 ∪（清单声明默认停用 − 用户显式启用）。
 *
 * 所有判断「这个插件现在算不算停用」的地方都走这里，启停语义只有这一份。
 */
export function readDisabledPluginIds(options: DisabledPluginsOptions = {}): Set<string> {
  const state = readPluginState(options);
  const enabled = new Set(state.enabled);
  const disabled = new Set<string>();
  for (const id of options.defaultDisabled ?? []) {
    const pluginId = id.trim();
    if (pluginId && !enabled.has(pluginId)) disabled.add(pluginId);
  }
  for (const id of state.disabled) disabled.add(id);
  return disabled;
}

export function writePluginState(state: PluginStateInput, options: PluginStateOptions = {}): PluginState {
  const normalized = normalizePluginState(state);
  const path = resolvePluginStatePath(options);
  mkdirSync(dirname(path), { recursive: true });
  const temporary = join(dirname(path), `.${PLUGIN_STATE_FILE}.${process.pid}.tmp`);
  writeFileSync(temporary, `${JSON.stringify(normalized, null, 2)}\n`, 'utf-8');
  renameSync(temporary, path);
  return normalized;
}

export function setPluginDisabled(id: string, disabled: boolean, options: PluginStateOptions = {}): PluginState {
  const pluginId = id.trim();
  if (!pluginId) throw new Error('插件 id 不能为空');
  const current = readPluginState(options);
  const nextDisabled = new Set(current.disabled);
  const nextEnabled = new Set(current.enabled);
  if (disabled) {
    nextDisabled.add(pluginId);
    nextEnabled.delete(pluginId);
  } else {
    nextDisabled.delete(pluginId);
    nextEnabled.add(pluginId);
  }
  return writePluginState({ disabled: [...nextDisabled].sort(), enabled: [...nextEnabled].sort() }, options);
}

export function normalizePluginState(input: unknown): PluginState {
  if (!isRecord(input)) return { disabled: [], enabled: [] };
  const disabled = new Set<string>();
  if (Array.isArray(input.disabled)) {
    for (const entry of input.disabled) {
      if (typeof entry === 'string' && entry.trim()) disabled.add(entry.trim());
    }
  }
  const enabled = new Set<string>();
  if (Array.isArray(input.enabled)) {
    for (const entry of input.enabled) {
      const pluginId = typeof entry === 'string' ? entry.trim() : '';
      // 手改出同一 id 同时在两边时，停用优先（宁可先不装配，也别让它意外跑起来）。
      if (pluginId && !disabled.has(pluginId)) enabled.add(pluginId);
    }
  }
  return { disabled: [...disabled].sort(), enabled: [...enabled].sort() };
}

