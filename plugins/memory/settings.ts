import { DEFAULT_MEMORY_BUDGETS, type MemoryBudgets } from './store.js';
import type { PluginLlmApi } from '@packages/mica-plugin/index.js';

export type CuratorMode = 'subagent' | 'direct';

export type MemorySettings = {
  enabled: boolean;
  budgets: MemoryBudgets;
  autoCapture: boolean;
  minIntervalMinutes: number;
  idleHours: number;
  lookbackDays: number;
  maxRollouts: number;
  maxMessages: number;
  curatorMode: CuratorMode;
};

export const DEFAULT_SETTINGS: MemorySettings = {
  enabled: true,
  budgets: DEFAULT_MEMORY_BUDGETS,
  autoCapture: true,
  // 记忆只负责用户背景，不需要频繁扫描；默认一小时最多整理一次。
  minIntervalMinutes: 180,
  idleHours: 12,
  lookbackDays: 14,
  maxRollouts: 1,
  maxMessages: 24,
  curatorMode: 'subagent',
};

export function settingsFromValues(values: Record<string, string | undefined>): MemorySettings {
  return {
    enabled: readSwitch(values.enabled, DEFAULT_SETTINGS.enabled),
    budgets: {
      profile: readNumber(values.profileCharLimit, DEFAULT_MEMORY_BUDGETS.profile, 200, 20_000),
      directory: readNumber(values.directoryCharLimit, DEFAULT_MEMORY_BUDGETS.directory, 400, 20_000),
    },
    autoCapture: readSwitch(values.autoCapture, DEFAULT_SETTINGS.autoCapture),
    minIntervalMinutes: readNumber(values.minIntervalMinutes, DEFAULT_SETTINGS.minIntervalMinutes, 0, 10080),
    idleHours: readNumber(values.idleHours, DEFAULT_SETTINGS.idleHours, 1, 720),
    lookbackDays: readNumber(values.lookbackDays, DEFAULT_SETTINGS.lookbackDays, 1, 180),
    maxRollouts: readNumber(values.maxRollouts, DEFAULT_SETTINGS.maxRollouts, 1, 3),
    maxMessages: readNumber(values.maxMessages, DEFAULT_SETTINGS.maxMessages, 2, 100),
    curatorMode: values.curatorMode === 'direct' ? 'direct' : 'subagent',
  };
}

export function curatorReady(llm: PluginLlmApi | undefined): boolean {
  return llm?.configured() === true;
}

export function describeCurator(settings: MemorySettings, llm: PluginLlmApi | undefined): string {
  if (!settings.autoCapture) return '自动整理：关闭（仅注入已有的用户背景）';
  const interval = settings.minIntervalMinutes > 0 ? `每 ${settings.minIntervalMinutes} 分钟最多一次` : '不节流';
  if (settings.curatorMode === 'direct') {
    return `自动整理：开启 · ${interval} · 独立接口（${llm?.describe() ?? '未配置'}）`;
  }
  return `自动整理：开启 · ${interval} · 宿主子代理（用当前模型）`;
}

function readSwitch(value: string | undefined, fallback: boolean): boolean {
  if (value === 'true') return true;
  if (value === 'false') return false;
  return fallback;
}

function readNumber(value: string | undefined, fallback: number, min: number, max: number): number {
  const text = (value ?? '').trim();
  if (!text) return fallback;
  const parsed = Number(text);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}
