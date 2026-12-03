import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { IMicaConfig } from './config.js';
import { fakeSettings } from './settingsTestFixture.js';
import { getSetting, putSetting } from './settingsClient.js';
import { configDocument, flushConfigWrites, reloadConfig, saveConfigDocument } from './configStore.js';
import { PROVIDER_PROTOCOLS } from './providerProtocol.js';
import {
  DEFAULT_PROVIDER_PROTOCOL,
  ConfigValidationError,
  assertValidConfig,
  validateConfig,
} from '@packages/mica-builtin-commands/startup/validate-config.js';

const previousHome = process.env.HOME;
const previousMicaHome = process.env.MICA_HOME;
const tempHome = mkdtempSync(join(tmpdir(), 'mica-config-'));
const originalFetch = globalThis.fetch;
let configApi: typeof import('./config.js');

beforeAll(async () => {
  vi.stubEnv('OPENAI_API_KEY', '');
  process.env.HOME = tempHome;
  process.env.MICA_HOME = tempHome;
  configApi = await import('./config.js');
  fakeSettings();
  await reloadConfig();
});

afterAll(() => {
  vi.unstubAllEnvs();
  if (previousHome === undefined) {
    delete process.env.HOME;
  } else {
    process.env.HOME = previousHome;
  }
  if (previousMicaHome === undefined) {
    delete process.env.MICA_HOME;
  } else {
    process.env.MICA_HOME = previousMicaHome;
  }
  rmSync(tempHome, { recursive: true, force: true });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('startup config validation', () => {
  it.each(PROVIDER_PROTOCOLS)('preserves the configured protocol %s', (protocol) => {
    const input = { providers: [{ id: 'test', api_base: 'https://example.com', protocol, api_key: 'test' }] };
    const result = validateConfig(input);
    expect(result).toMatchObject({ ok: true, changed: false, config: input });
    expect(result.issues).toEqual([]);
  });

  it('fills a missing provider protocol in the validated document', () => {
    const result = validateConfig({ providers: [{ id: 'legacy', api_base: 'https://example.com' }] });
    const validated = result.config as { providers: Array<{ id: string; protocol?: string }> };
    expect(result.ok).toBe(true);
    expect(result.changed).toBe(true);
    expect(validated.providers[0]?.id).toBe('legacy');
    expect(validated.providers[0]?.protocol).toBe(DEFAULT_PROVIDER_PROTOCOL);
  });

  it('reports invalid provider fields and throws a readable startup error', () => {
    const result = validateConfig({
      providers: [{ id: 'broken', api_base: '', protocol: 'unsupported' }],
    });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'provider_api_base_empty', path: 'providers[0].api_base' }),
        expect.objectContaining({ code: 'provider_protocol_invalid', path: 'providers[0].protocol' }),
      ]),
    );
    expect(() => assertValidConfig(result, '/tmp/config.json')).toThrow(ConfigValidationError);
    expect(() => assertValidConfig(result, '/tmp/config.json')).toThrow('配置文件有问题：/tmp/config.json');
  });

  it('rejects a non-boolean disabled provider flag', () => {
    const result = validateConfig({
      providers: [
        {
          id: 'disabled',
          api_base: 'https://example.com',
          protocol: DEFAULT_PROVIDER_PROTOCOL,
          api_key: 'x',
          disabled: 'yes',
        },
      ],
    });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'provider_disabled_invalid', path: 'providers[0].disabled' }),
      ]),
    );
  });

  it('rejects provider effort levels that are not level names', () => {
    const result = validateConfig({
      providers: [
        {
          id: 'local',
          api_base: 'https://example.com',
          protocol: DEFAULT_PROVIDER_PROTOCOL,
          api_key: 'x',
          effortLevels: ['low', 'HIGH!'],
        },
      ],
    });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'provider_effort_levels_invalid', path: 'providers[0].effortLevels' }),
      ]),
    );
  });

  it('validates MCP server shapes while keeping a missing provider API key non-blocking', () => {
    const result = validateConfig({
      providers: [{ id: 'local', api_base: 'https://example.com' }],
      mcpServers: {
        broken: { command: '', args: [1] },
      },
    });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ severity: 'warning', code: 'provider_api_key_missing' }),
        expect.objectContaining({ severity: 'error', code: 'mcp_server_command_invalid' }),
        expect.objectContaining({ severity: 'error', code: 'mcp_server_args_invalid' }),
      ]),
    );
  });
});

describe('model configuration', () => {
  it('keeps a rule without effort levels for models without metadata', () => {
    // 没有元数据就不知道它接受哪些档位名，不替它猜一份「标准五档」。
    expect(configApi.getModelRule('test-model').contextSize).toBe(1000000);
    expect(configApi.getModelEffortOptions('test-model')).toEqual([]);
    // 也不知道它不支持这个值，所以原样保留，不把用户存的档位改成 none
    expect(configApi.normalizeModelEffort('test-model', 'xhigh')).toBe('xhigh');
  });

  it('sends nothing for unknown models instead of guessing a parameter', () => {
    const deepseek = baseConfig().providers[0]!;
    const responses = { ...deepseek, protocol: 'openai_responses' as const };

    expect(
      configApi.resolveEffortParams({
        provider: deepseek,
        model: 'test-model',
        effort: 'xhigh',
        protocol: 'openai_chat_completions',
      }),
    ).toEqual({});
    expect(
      configApi.resolveEffortParams({
        provider: responses,
        model: 'test-model',
        effort: 'high',
        protocol: 'openai_responses',
      }),
    ).toEqual({});
  });

  it('uses the levels a provider declares for models models.dev does not know', () => {
    const declared = {
      ...baseConfig().providers[0]!,
      id: 'self-hosted',
      effortLevels: ['low', 'medium', 'high'] as const,
    };
    const provider = { ...declared, effortLevels: [...declared.effortLevels] };
    const responses = { ...provider, protocol: 'openai_responses' as const };

    expect(configApi.getModelEffortOptions('private-model', 'openai_chat_completions', provider)).toEqual([
      'low',
      'medium',
      'high',
    ]);
    // 声明里的取值原样发出，两种协议各自用自己那份字段。
    expect(
      configApi.resolveEffortParams({
        provider,
        model: 'private-model',
        effort: 'high',
        protocol: 'openai_chat_completions',
      }),
    ).toEqual({ reasoning_effort: 'high' });
    expect(
      configApi.resolveEffortParams({
        provider: responses,
        model: 'private-model',
        effort: 'high',
        protocol: 'openai_responses',
      }),
    ).toEqual({ reasoning: { effort: 'high' } });
    // 未声明的档位依旧不发；也没被悄悄换成声明里的别的值。
    expect(
      configApi.resolveEffortParams({
        provider,
        model: 'private-model',
        effort: 'xhigh',
        protocol: 'openai_chat_completions',
      }),
    ).toEqual({});
    // 收敛到声明里的中间档，而不是声明里的最高档。
    expect(configApi.normalizeModelEffort('private-model', 'xhigh', provider)).toBe('medium');
  });

  it('never sends effort parameters when the provider declares none', () => {
    const disabled = { ...baseConfig().providers[1]!, id: 'moonshot', supportsEffort: false };
    const unregister = configApi.registerModelRules({
      'declared-model': {
        contextSize: 200000,
        defaultEffort: 'high',
        efforts: {
          high: { openai_chat_completions: { reasoning_effort: 'high' } },
        },
      },
    });
    try {
      expect(
        configApi.resolveEffortParams({
          provider: disabled,
          model: 'declared-model',
          effort: 'high',
          protocol: 'openai_chat_completions',
        }),
      ).toEqual({});
    } finally {
      unregister();
    }
  });

  it('does not guess a parameter for a declared model without that level', () => {
    const unregister = configApi.registerModelRules({
      'toggle-only-model': {
        contextSize: 200000,
        defaultEffort: 'high',
        efforts: {
          none: { openai_chat_completions: { thinking: { type: 'disabled' } } },
          high: { openai_chat_completions: { thinking: { type: 'enabled' } } },
        },
      },
    });
    const provider = baseConfig().providers[0]!;
    try {
      expect(
        configApi.resolveEffortParams({
          provider,
          model: 'toggle-only-model',
          effort: 'high',
          protocol: 'openai_responses',
        }),
      ).toEqual({});
      expect(
        configApi.resolveEffortParams({
          provider,
          model: 'toggle-only-model',
          effort: 'xhigh',
          protocol: 'openai_chat_completions',
        }),
      ).toEqual({});
    } finally {
      unregister();
    }
  });
});

describe('new-session defaults', () => {
  it('refreshes provider definitions from the loaded document without resetting runtime choices', async () => {
    fakeSettings();
    await reloadConfig();
    const providers = [...baseConfig().providers, {
      id: 'us-relay', api_base: 'https://relay.example/v1', api_key: 'test',
      protocol: 'openai_chat_completions' as const, models: ['gpt-6.1-sol'],
    }];
    await saveConfigDocument({ providers });
    configApi.updateConfig((config) => ({ ...config, provider: 'krill-codex', model: 'gpt-5.4', effort: 'xhigh' }));
    const refreshed = configApi.refreshProviders();
    expect(refreshed).toMatchObject({ provider: 'krill-codex', model: 'gpt-5.4', effort: 'xhigh' });
    expect(refreshed.providers.find((p) => p.id === 'us-relay')?.api_base).toBe('https://relay.example/v1');
    const { resolveRuntimeConfigOverride } = await import('@apps/cli/src/cli/modelCatalog.js');
    const { readAgentRuntimeConfig, createAgentClientOptions } = await import('@apps/cli/src/agent/AgentRuntimeConfig.js');
    const override = resolveRuntimeConfigOverride(refreshed, 'us-relay/gpt-6.1-sol');
    expect(override).toMatchObject({ providerId: 'us-relay', model: 'gpt-6.1-sol' });
    expect(createAgentClientOptions(readAgentRuntimeConfig(override))).toMatchObject({
      baseURL: 'https://relay.example/v1', model: 'gpt-6.1-sol',
    });
  });

  it('selects the first configured provider and model regardless of prior runtime choices', async () => {
    await saveConfigDocument({ providers: baseConfig().providers });
    configApi.updateConfig((config) => ({ ...config, provider: 'krill-codex', model: 'gpt-5.4', effort: 'xhigh' }));

    expect(configApi.resetSessionModelDefaults()).toMatchObject({ provider: 'deepseek', model: 'deepseek-v4-flash', effort: 'none' });
    expect(existsSync(join(tempHome, 'storage.json'))).toBe(false);
  });

  it('skips disabled providers when resolving new-session defaults', async () => {
    const config = baseConfig();
    config.providers[0] = { ...config.providers[0]!, disabled: true };
    await saveConfigDocument({ providers: config.providers });

    expect(configApi.readConfig()).toMatchObject({ provider: 'krill-codex', model: 'gpt-5.5' });

    await saveConfigDocument({
        providers: config.providers,
        defaultModel: { provider: 'deepseek', model: 'deepseek-v4-pro' },
      });
    expect(configApi.readConfig()).toMatchObject({ provider: 'krill-codex', model: 'gpt-5.5' });
  });

  it('uses explicit defaults and provider-scoped rules for effort and context size', async () => {
    const unregister = configApi.registerModelRules({
      'deepseek::shared': { contextSize: 12000, defaultEffort: 'low', efforts: { low: {} } },
      'krill-codex::shared': { contextSize: 24000, defaultEffort: 'max', efforts: { max: {}, high: {} } },
    });
    try {
      const providers = baseConfig().providers.map((provider) => ({ ...provider, models: ['shared'] }));
      const save = (effort?: string) =>
        saveConfigDocument({
            providers,
            defaultModel: { provider: 'krill-codex', model: 'shared', ...(effort ? { effort } : {}) },
          });
      await save();
      expect(configApi.readConfig()).toMatchObject({
        provider: 'krill-codex',
        model: 'shared',
        effort: 'max',
        contextWindowSize: 24000,
      });
      await save('high');
      expect(configApi.readConfig().effort).toBe('high');
      await save('low');
      expect(configApi.readConfig().effort).toBe('max');
    } finally {
      unregister();
    }
  });

  it('takes the first model rule default when defaultModel is absent', async () => {
    const unregister = configApi.registerModelRules({
      'deepseek::deepseek-v4-flash': { contextSize: 42000, defaultEffort: 'high', efforts: { high: {}, none: {} } },
    });
    try {
      await saveConfigDocument({ providers: baseConfig().providers });
      expect(configApi.readConfig()).toMatchObject({ effort: 'high', contextWindowSize: 42000 });
    } finally {
      unregister();
    }
  });

  it('honors providers that disable effort even with an explicit default', async () => {
    await saveConfigDocument({
        providers: [{ ...baseConfig().providers[0], supportsEffort: false }],
        defaultModel: { provider: 'deepseek', model: 'deepseek-v4-pro', effort: 'high' },
      });
    expect(configApi.readConfig().effort).toBe('none');
  });

  it('reapplies loaded defaults on reset without persisting runtime selections', async () => {
    const persisted = { providers: baseConfig().providers, defaultModel: { provider: 'krill-codex', model: 'gpt-5.4', effort: 'high' } };
    await putSetting('config', persisted);
    await reloadConfig();
    configApi.updateConfig((c) => ({ ...c, provider: 'deepseek', model: 'deepseek-v4-pro' }));
    expect(configApi.resetSessionModelDefaults()).toMatchObject({ provider: 'krill-codex', model: 'gpt-5.4', effort: 'high' });
    await flushConfigWrites();
    expect(configDocument()).toEqual(persisted);
    expect(await getSetting('config')).toMatchObject({ value: persisted });
  });
});

describe('prepareSessionModelDefaults', () => {
  it('reapplies the original explicit effort after asynchronous provider metadata replaces incomplete rules', async () => {
    const provider = { ...baseConfig().providers[0]!, id: 'prepare-explicit', models: ['async-default'] };
    await saveConfigDocument({
        providers: [provider],
        defaultModel: { provider: provider.id, model: 'async-default', effort: 'max' },
      });
    const resolveRule = vi.fn(async () => ({
      contextSize: 128000,
      defaultEffort: 'high',
      efforts: { high: {}, max: {} },
    }));
    const unregister = configApi.registerModelRuleResolver(resolveRule, () => ({
      contextSize: 32000,
      defaultEffort: 'low',
      efforts: { low: {} },
    }));
    try {
      expect(configApi.resetSessionModelDefaults().effort).toBe('low');
      await expect(configApi.prepareSessionModelDefaults()).resolves.toMatchObject({
        model: 'async-default',
        effort: 'max',
        contextWindowSize: 128000,
      });
      expect(resolveRule).toHaveBeenCalledWith(
        'async-default',
        undefined,
        expect.objectContaining({ id: provider.id }),
      );
    } finally {
      unregister();
    }
  });

  it('rejects a provider with no configured model', async () => {
    await saveConfigDocument({
        providers: [
          {
            id: 'prepare-empty',
            api_base: 'https://example.com',
            protocol: 'openai_responses',
          },
        ],
      });
    await expect(configApi.prepareSessionModelDefaults()).rejects.toThrow(
      'provider prepare-empty has no model configured',
    );
  });
});


function baseConfig(): IMicaConfig {
  return {
    provider: 'deepseek',
    model: 'deepseek-v4-pro',
    effort: 'high',
    contextWindowSize: 256000,
    providers: [
      {
        id: 'deepseek',
        api_base: 'https://api.deepseek.com',
        api_key: 'test-key',
        protocol: 'openai_chat_completions',
        models: ['deepseek-v4-flash', 'deepseek-v4-pro'],
      },
      {
        id: 'krill-codex',
        api_base: 'https://api.cdn-krill-ai.com/codex/v1',
        api_key: 'test-key',
        protocol: 'openai_responses',
        models: ['gpt-5.5', 'gpt-5.4'],
      },
    ],
  };
}
