import { afterEach, describe, expect, it } from 'vitest';
import {
  createPluginLlmApi,
  describePluginLlm,
  describePluginLlmView,
  isPluginLlmConfigured,
  pluginLlmSettingFields,
  resolvePluginLlmConfig,
  type PluginLlmProviderOption,
  type PluginModelRequest,
} from './index.js';
import { validatePluginSettingValues } from './PluginSettings.js';
import { createPluginHealthStore } from './PluginHealth.js';

const PROVIDERS: PluginLlmProviderOption[] = [
  { id: 'deepseek', models: ['deepseek-chat', 'deepseek-mini'] },
  { id: 'openai', models: ['gpt-5', 'gpt-5-mini'] },
];

afterEach(() => {
  // 单测之间不共享环境变量：有的用例会临时 stub 掉。
  delete process.env.MICA_TEST_LLM_KEY;
});

describe('pluginLlmSettingFields', () => {
  it('exposes the default-model switch plus provider and model under the llm group', () => {
    const fields = pluginLlmSettingFields({});
    expect(fields.map((field) => field.key)).toEqual(['useDefaultModel', 'provider', 'model']);
    expect(fields.every((field) => field.group === 'llm')).toBe(true);
    // 每一项都能按会话覆盖：同一条会话换个便宜模型是常见需求。
    expect(fields.every((field) => field.perSession)).toBe(true);
  });

  it('gives every llm plugin the follow-default switch, on by default', () => {
    // 默认跟随配置页的默认模型（新会话默认模型）；自定义服务商与模型才需要用户去选。
    expect(pluginLlmSettingFields({})[0]).toMatchObject({
      key: 'useDefaultModel',
      type: 'switch',
      default: 'true',
    });
  });

  it('requires provider and model only when not following the default model', () => {
    const fields = pluginLlmSettingFields({});
    expect(fields.find((field) => field.key === 'provider')?.requiredWhen).toEqual({
      key: 'useDefaultModel',
      equals: 'false',
    });
    expect(fields.find((field) => field.key === 'model')?.requiredWhen).toEqual({
      key: 'useDefaultModel',
      equals: 'false',
    });

    // 跟随默认模型时留空是正常状态；关掉之后才要求两项都选。
    expect(validatePluginSettingValues(fields, { useDefaultModel: 'true' })).toEqual([]);
    expect(validatePluginSettingValues(fields, { useDefaultModel: 'false' }).map((issue) => issue.key)).toEqual([
      'provider',
      'model',
    ]);
    expect(
      validatePluginSettingValues(fields, { useDefaultModel: 'false', provider: 'openai', model: 'gpt-5-mini' }),
    ).toEqual([]);
  });
});

describe('resolvePluginLlmConfig', () => {
  it('reads the selected provider and model', () => {
    expect(
      resolvePluginLlmConfig({
        useDefaultModel: 'false',
        provider: ' openai ',
        model: ' gpt-5-mini ',
      }),
    ).toEqual({ useDefaultModel: false, provider: 'openai', model: 'gpt-5-mini' });
  });

  it('follows the default model unless the switch is off', () => {
    expect(resolvePluginLlmConfig({}).useDefaultModel).toBe(true);
    // 选过服务商也不改变默认：要不要用它，只看开关。
    expect(resolvePluginLlmConfig({ provider: 'openai', model: 'gpt-5' }).useDefaultModel).toBe(true);
    expect(resolvePluginLlmConfig({ useDefaultModel: 'true' }).useDefaultModel).toBe(true);
    expect(resolvePluginLlmConfig({ useDefaultModel: 'false' }).useDefaultModel).toBe(false);
  });
});

describe('isPluginLlmConfigured', () => {
  it('treats following the default model as configured', () => {
    expect(isPluginLlmConfigured({ useDefaultModel: true, provider: '', model: '' })).toBe(true);
  });

  it('needs both provider and model otherwise', () => {
    const base = { useDefaultModel: false };
    expect(isPluginLlmConfigured({ ...base, provider: 'openai', model: 'gpt-5' })).toBe(true);
    expect(isPluginLlmConfigured({ ...base, provider: '', model: 'gpt-5' })).toBe(false);
    expect(isPluginLlmConfigured({ ...base, provider: 'openai', model: '' })).toBe(false);
  });
});

describe('createPluginLlmApi', () => {
  function makeApi(values: Record<string, string>, requests: PluginModelRequest[]) {
    return createPluginLlmApi({
      spec: {},
      readValues: () => values,
      models: async (request) => {
        requests.push(request);
        return { text: 'ok', usage: null };
      },
    });
  }

  it('sends the selected provider and model so plugins never repeat the configuration', async () => {
    const requests: PluginModelRequest[] = [];
    const api = makeApi({ useDefaultModel: 'false', provider: 'openai', model: 'gpt-5-mini' }, requests);

    await api.request({ purpose: '自动起标题', system: 's', user: 'u' });

    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      purpose: '自动起标题',
      providerId: 'openai',
      model: 'gpt-5-mini',
    });
    expect(requests[0].baseUrl).toBeUndefined();
    expect(requests[0].apiKey).toBeUndefined();
  });

  it('lets the caller override the model for one request', async () => {
    const requests: PluginModelRequest[] = [];
    const api = makeApi({ useDefaultModel: 'false', provider: 'openai', model: 'gpt-5' }, requests);

    await api.request({ purpose: 'p', system: 's', user: 'u', model: 'cheaper' });

    expect(requests[0]).toMatchObject({ providerId: 'openai', model: 'cheaper' });
  });

  it('passes follow-default through instead of resolving it itself', async () => {
    const requests: PluginModelRequest[] = [];
    const api = makeApi({ useDefaultModel: 'true' }, requests);

    await api.request({ purpose: 'p', system: 's', user: 'u' });

    expect(requests[0]).toMatchObject({ model: '' });
    expect(requests[0].providerId).toBeUndefined();
  });

  it('ignores the inactive provider and model while following the default model', async () => {
    const requests: PluginModelRequest[] = [];
    const api = makeApi(
      { useDefaultModel: 'true', provider: 'old', model: 'old-model' },
      requests,
    );

    await api.request({ purpose: 'p', system: 's', user: 'u' });

    expect(requests[0]).toMatchObject({ model: '' });
    expect(requests[0].providerId).toBeUndefined();
  });

  it('allows an explicit request model while following the default model', async () => {
    const requests: PluginModelRequest[] = [];
    const api = makeApi({ useDefaultModel: 'true', model: 'inactive-model' }, requests);

    await api.request({ purpose: 'p', system: 's', user: 'u', model: 'explicit-model' });

    expect(requests[0]).toMatchObject({ model: 'explicit-model' });
    expect(requests[0].providerId).toBeUndefined();
  });

  it('refuses to send a request when the custom provider and model are incomplete', async () => {
    const requests: PluginModelRequest[] = [];
    const api = makeApi({ useDefaultModel: 'false', provider: '', model: '' }, requests);

    await expect(api.request({ purpose: 'p', system: 's', user: 'u' })).rejects.toThrow(/模型配置未完成/);
    expect(requests).toHaveLength(0);
  });

  it('reports a readable description', () => {
    expect(describePluginLlm({ useDefaultModel: true, provider: 'openai', model: 'gpt-5' })).toBe('跟随默认模型');
    expect(describePluginLlm({ useDefaultModel: false, provider: 'openai', model: 'gpt-5' })).toBe('openai · gpt-5');
    expect(describePluginLlm({ useDefaultModel: false, provider: '', model: '' })).toBe('未配置');
  });
});

describe('describePluginLlmView', () => {
  it('shows the configured default model while following it', () => {
    expect(
      describePluginLlmView(
        {},
        { useDefaultModel: 'true' },
        { defaultModel: { summary: '默认模型 · Chat Completions · gpt-5', available: true }, providers: PROVIDERS },
      ),
    ).toMatchObject({
      configured: true,
      summary: '默认模型 · Chat Completions · gpt-5',
      providers: PROVIDERS,
    });
  });

  it('keeps the reason when the config has no usable default model', () => {
    expect(
      describePluginLlmView(
        {},
        { useDefaultModel: 'true' },
        { defaultModel: { summary: '配置页里还没有可用的默认模型', available: false }, providers: [] },
      ),
    ).toMatchObject({
      configured: false,
      summary: '配置页里还没有可用的默认模型',
    });
  });

  it('describes the selected provider and model when not following the default model', () => {
    const view = describePluginLlmView(
      {},
      { useDefaultModel: 'false', provider: 'openai', model: 'gpt-5-mini' },
      { defaultModel: { summary: '默认模型 · Chat Completions · gpt-5', available: true }, providers: PROVIDERS },
    );
    expect(view).toMatchObject({ configured: true, summary: 'openai · gpt-5-mini' });
  });

  it('marks a missing provider or an unlisted model as not configured', () => {
    expect(
      describePluginLlmView(
        {},
        { useDefaultModel: 'false', provider: 'gone', model: 'mini' },
        { providers: PROVIDERS },
      ),
    ).toMatchObject({ configured: false, summary: 'gone · mini（服务商不可用）' });
    expect(
      describePluginLlmView(
        {},
        { useDefaultModel: 'false', provider: 'openai', model: 'not-in-list' },
        { providers: PROVIDERS },
      ),
    ).toMatchObject({ configured: false, summary: 'openai · not-in-list（模型不在该服务商列表）' });
    expect(describePluginLlmView({}, { useDefaultModel: 'false' }, { providers: PROVIDERS })).toMatchObject({
      configured: false,
    });
  });
});

describe('createPluginLlmApi fallback', () => {
  it.each(['read', 'report'] as const)('does not resend a successful request when health %s fails', async (failing) => {
    const values = { useDefaultModel: 'false', provider: 'first', model: 'mini' };
    let calls = 0;
    const api = createPluginLlmApi({ spec: {}, readValues: () => values,
      health: {
        read: () => { if (failing === 'read') throw new Error('health IO'); return null; },
        report: () => { if (failing === 'report') throw new Error('health IO'); },
      },
      models: async (request) => {
        calls++;
        if (request.providerId === 'first') throw new Error('primary unavailable');
        return { text: request.providerId === 'second' ? 'primary' : 'fallback', usage: null };
      },
    });
    const request = { purpose: 'p', system: 's', user: 'u' };
    await expect(api.request(request)).resolves.toMatchObject({ text: 'fallback' });
    values.provider = 'second';
    await expect(api.request(request)).resolves.toMatchObject({ text: 'primary' });
    expect(calls).toBe(3);
    await expect(api.request(request)).resolves.toMatchObject({ text: 'primary' });
    expect(calls).toBe(4);
  });

  it('does not clear dependency degradation on business success or cached fallback success', async () => {
    const values = { useDefaultModel: 'false', provider: 'broken', model: 'mini' };
    const health = createPluginHealthStore('llm-issues', { configDir: process.env.MICA_HOME });
    const api = createPluginLlmApi({ spec: {}, readValues: () => values, health, models: async (request) => {
      if (request.providerId === 'broken') throw new Error('unavailable');
      return { text: 'ok', usage: null };
    } });
    const request = { purpose: 'p', system: 's', user: 'u' };
    await api.request(request);
    health.report({ level: 'ok', message: 'business done' });
    await api.request(request);
    expect(health.read()?.issueKey).toBe('llm:degraded');
    expect(health.read()?.level).toBe('warn');
    values.provider = 'recovered';
    await api.request(request);
    expect(health.read('llm:degraded')?.level).toBe('ok');
  });

  function setup(initial: Record<string, string>, handler: (request: PluginModelRequest) => Promise<string>) {
    const values = { ...initial };
    const requests: PluginModelRequest[] = [];
    const reported: string[] = [];
    const api = createPluginLlmApi({
      spec: {},
      readValues: () => values,
      models: async (request) => {
        requests.push(request);
        return { text: await handler(request), usage: null };
      },
      health: {
        report: (entry) => {
          reported.push(entry.message);
        },
      },
    });
    return { api, requests, reported, values };
  }

  const customConfig = { useDefaultModel: 'false', provider: 'openai', model: 'mini' };

  it('falls back to the default model when the selected provider/model fails', async () => {
    const { api, requests, reported } = setup(customConfig, async (request) => {
      if (request.providerId) throw new Error('404 model not found');
      return 'ok';
    });

    await expect(api.request({ purpose: 'p', system: 's', user: 'u' })).resolves.toMatchObject({ text: 'ok' });

    expect(requests).toHaveLength(2);
    // 降级时连服务商与模型一起交给默认模型：那个名字在自己的服务商里有、在默认模型下未必有。
    expect(requests[1]).toMatchObject({ model: '' });
    expect(requests[1].providerId).toBeUndefined();
    expect(reported).toHaveLength(1);
    expect(reported[0]).toContain('404 model not found');
    expect(reported[0]).toContain('已降级为默认模型');
    expect(api.describe()).toContain('已降级');
  });

  it('remembers the failure so later requests go straight to the default model', async () => {
    const { api, requests, reported } = setup(customConfig, async (request) => {
      if (request.providerId) throw new Error('401 unauthorized');
      return 'ok';
    });

    await api.request({ purpose: 'p', system: 's', user: 'u' });
    await api.request({ purpose: 'p', system: 's', user: 'u' });

    // 第二次不再先打一遍注定失败的模型，健康状态也只报一次。
    expect(requests).toHaveLength(3);
    expect(requests[2].providerId).toBeUndefined();
    expect(reported).toHaveLength(1);
  });

  it('tries its own provider again after the configuration changes', async () => {
    const { api, requests, values } = setup(customConfig, async (request) => {
      if (request.providerId === 'openai') throw new Error('503 unavailable');
      return 'ok';
    });

    await api.request({ purpose: 'p', system: 's', user: 'u' });
    expect(api.describe()).toContain('已降级');

    values.provider = 'deepseek';
    await api.request({ purpose: 'p', system: 's', user: 'u' });

    expect(requests.at(-1)).toMatchObject({ providerId: 'deepseek', model: 'mini' });
    expect(api.describe()).not.toContain('已降级');
  });

  it('drops a named model the default model cannot serve', async () => {
    const { api, requests } = setup({ useDefaultModel: 'true' }, async (request) => {
      if (request.model) throw new Error('404 no such model');
      return 'ok';
    });

    await api.request({ purpose: 'p', system: 's', user: 'u', model: 'gone-model' });

    expect(requests[1]).toMatchObject({ model: '' });
    expect(requests[1].providerId).toBeUndefined();
  });

  it('does not retry when it already follows the default model without a named model', async () => {
    const { api, requests, reported } = setup({ useDefaultModel: 'true', model: '' }, async () => {
      throw new Error('network down');
    });

    await expect(api.request({ purpose: 'p', system: 's', user: 'u' })).rejects.toThrow('network down');
    expect(requests).toHaveLength(1);
    expect(reported).toHaveLength(0);
  });

  it('does not resend after the caller aborted', async () => {
    const { api, requests } = setup(customConfig, async () => {
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    });
    const controller = new AbortController();
    controller.abort();

    await expect(api.request({ purpose: 'p', system: 's', user: 'u', signal: controller.signal })).rejects.toThrow(
      'aborted',
    );
    expect(requests).toHaveLength(1);
  });

  it('keeps the original error and stays put when the fallback fails too', async () => {
    const { api, requests, reported } = setup(customConfig, async (request) => {
      throw new Error(request.providerId ? '404 model not found' : 'default model down');
    });

    await expect(api.request({ purpose: 'p', system: 's', user: 'u' })).rejects.toThrow(
      /404 model not found；降级为默认模型也失败：default model down/,
    );
    expect(requests).toHaveLength(2);
    // 两边都失败多半是网络问题：不能记住「已降级」，下次仍先试用户选的配置。
    expect(api.describe()).not.toContain('已降级');
    expect(reported).toHaveLength(0);
  });
});
