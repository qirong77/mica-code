import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPluginLlmApi, expandEnvPlaceholders } from '@packages/mica-plugin/index.js';
import { DEFAULT_SETTINGS, curatorReady, settingsFromValues } from './settings.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('settingsFromValues', () => {
  it('uses conservative low-frequency defaults', () => {
    expect(settingsFromValues({})).toMatchObject({
      enabled: true,
      autoCapture: true,
      curatorMode: 'subagent',
      minIntervalMinutes: 180,
      idleHours: 12,
      maxRollouts: 1,
      maxMessages: 24,
    });
    expect(settingsFromValues({ directoryCharLimit: 'abc', minIntervalMinutes: '-5' }).budgets.directory).toBe(3200);
  });

  it('clamps the two prompt budgets', () => {
    expect(settingsFromValues({ profileCharLimit: '1' }).budgets.profile).toBe(200);
    expect(settingsFromValues({ directoryCharLimit: '999999' }).budgets.directory).toBe(20_000);
  });

  it('expands an environment placeholder in the optional curator key', () => {
    vi.stubEnv('MY_CURATOR_KEY', 'sk-from-env');
    const llm = createPluginLlmApi({
      spec: {},
      readValues: () => ({
        baseUrl: 'https://api.example.test/v1',
        apiKey: '${MY_CURATOR_KEY}',
        model: 'cheap-model',
      }),
      models: async () => ({ text: '', usage: null }),
    });

    expect(llm.config().apiKey).toBe('sk-from-env');
    expect(curatorReady(llm)).toBe(true);
  });

  it('keeps the public defaults aligned with the parser', () => {
    expect(settingsFromValues({}).budgets).toEqual(DEFAULT_SETTINGS.budgets);
  });

  it('leaves a literal key untouched and reports an incomplete provider', () => {
    expect(expandEnvPlaceholders('sk-literal')).toBe('sk-literal');
    expect(curatorReady(undefined)).toBe(false);
  });
});
