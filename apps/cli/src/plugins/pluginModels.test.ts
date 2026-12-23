import { describe, expect, it, vi } from 'vitest';
import type { AgentUsageRecord, ModelClientOptions } from '@packages/mica-agent/index.js';
import { createPluginLlmApi } from '@packages/mica-plugin/index.js';
import {
  capturePluginModelUsageRecorder,
  createPluginModels,
  type MainProviderConfig,
  type PluginModelClient,
} from './pluginModels.js';

const usage: AgentUsageRecord = {
  provider: 'plugin:session-rename',
  turnId: 0,
  requestIndex: 0,
  messageCount: 2,
  model: 'mini',
  inputTokens: 120,
  cachedInputTokens: 0,
  outputTokens: 30,
  totalTokens: 150,
  paidTokenRate: 1,
  occurredAt: '2026-10-28T00:00:00.000Z',
};

function fakeClient(
  _options: ModelClientOptions,
  behaviour: { text?: string; error?: Error; usage?: AgentUsageRecord },
): PluginModelClient {
  return {
    query: async () => {
      if (behaviour.error) throw behaviour.error;
      return behaviour.text ?? '';
    },
    usageHistory: behaviour.usage ? [behaviour.usage] : [],
    lastUsage: behaviour.usage,
  } as unknown as PluginModelClient;
}

const baseRequest = {
  purpose: '自动起标题',
  system: 'system',
  user: 'user',
  model: 'mini',
  baseUrl: 'https://api.example.test/v1',
  apiKey: 'sk-test',
  protocol: 'openai_chat_completions' as const,
};

const entry = {
  pluginId: 'session-rename',
  purpose: '自动起标题',
  model: 'mini',
  requests: [usage],
  status: 'completed' as const,
  startedAt: '2026-10-28T00:00:00.000Z',
  finishedAt: '2026-10-28T00:00:02.000Z',
};

describe('createPluginModels', () => {
  it('reports the request in the helper trace and forwards its observer callbacks', async () => {
    const finished: { outcome: string; usage?: readonly AgentUsageRecord[] }[] = [];
    const infos: unknown[] = [];
    let queryOptions: { onRequestStart?: unknown; onRequestEnd?: unknown } | undefined;
    const models = createPluginModels({
      createClient: (() => ({
        query: async (_input: unknown, options: { onRequestStart?: unknown; onRequestEnd?: unknown }) => {
          queryOptions = options;
          return 'ok';
        },
        usageHistory: [usage],
      })) as never,
      trace: (info) => {
        infos.push(info);
        return {
          onRequestStart: () => {},
          onRequestEnd: () => {},
          onRetry: () => {},
          finish: (outcome, _error, requests) => finished.push({ outcome, usage: requests }),
        };
      },
    });

    await models('session-rename', baseRequest);

    expect(infos).toMatchObject([{ pluginId: 'session-rename', purpose: '自动起标题', model: 'mini', providerId: 'plugin-helper', protocol: 'openai_chat_completions', input: 'user' }]);
    // 宿主给的三个回调必须真的递给模型客户端：否则轨迹里只有起止、没有请求边界。
    expect(typeof queryOptions?.onRequestStart).toBe('function');
    expect(typeof queryOptions?.onRequestEnd).toBe('function');
    expect(finished).toMatchObject([{ outcome: 'completed' }]);
    expect(finished[0].usage).toHaveLength(1);
  });

  it('finishes the trace with an error and never lets a broken tracer fail the request', async () => {
    const finished: string[] = [];
    const models = createPluginModels({
      createClient: (() => ({
        query: async () => {
          throw Object.assign(new Error('provider down'), { usageHistory: [usage] });
        },
        usageHistory: [],
      })) as never,
      trace: () => ({
        onRequestStart: () => {},
        onRequestEnd: () => {},
        onRetry: () => {},
        finish: (outcome) => finished.push(outcome),
      }),
    });
    await expect(models('commit', baseRequest)).rejects.toThrow('provider down');
    expect(finished).toEqual(['error']);

    const broken = createPluginModels({
      createClient: ((options: ModelClientOptions) => fakeClient(options, { text: 'fine' })) as never,
      trace: () => {
        throw new Error('trace exploded');
      },
    });
    await expect(broken('commit', baseRequest)).resolves.toMatchObject({ text: 'fine' });
  });

  it('treats a caller abort as aborted even when the client throws a plain error', async () => {
    const finished: string[] = [];
    const controller = new AbortController();
    const models = createPluginModels({
      createClient: (() => ({
        query: async () => {
          // provider 的流被中断时 SDK 常抛一个普通 Error：只有信号本身是可靠判据。
          controller.abort();
          throw new Error('The operation was aborted');
        },
        usageHistory: [],
      })) as never,
      trace: () => ({
        onRequestStart: () => {},
        onRequestEnd: () => {},
        onRetry: () => {},
        finish: (outcome) => finished.push(outcome),
      }),
    });
    await expect(models('commit', { ...baseRequest, signal: controller.signal })).rejects.toThrow();
    // 与 request:end 的口径一致：同一次中断不能在轨迹里一半算 aborted、一半算 error。
    expect(finished).toEqual(['aborted']);
  });

  it('returns the text and reports the usage back to the plugin', async () => {
    const models = createPluginModels({
      createClient: (options) => fakeClient(options, { text: '修复登录超时', usage }),
    });

    const result = await models('session-rename', baseRequest);

    expect(result).toEqual({
      text: '修复登录超时',
      usage: { inputTokens: 120, outputTokens: 30, cachedInputTokens: 0, totalTokens: 150 },
    });
  });

  it('declares an independent provider with effort disabled', async () => {
    let seen: ModelClientOptions | undefined;
    const models = createPluginModels({
      createClient: (options) => {
        seen = options;
        return fakeClient(options, { text: 'ok' });
      },
    });

    await models('commit', { ...baseRequest, protocol: 'openai_responses' });

    expect(seen).toMatchObject({
      model: 'mini',
      apiKey: 'sk-test',
      baseURL: 'https://api.example.test/v1',
      effort: 'none',
    });
    expect(seen?.provider).toMatchObject({
      api_base: 'https://api.example.test/v1',
      protocol: 'openai_responses',
      models: ['mini'],
      supportsEffort: false,
    });
  });

  it('records every finished request so the plugin spend shows up in Stats', async () => {
    const record = vi.fn();
    const models = createPluginModels({
      record,
      createClient: (options) => fakeClient(options, { text: 'ok', usage }),
    });

    await models('session-rename', baseRequest);

    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0]![0]).toMatchObject({
      pluginId: 'session-rename',
      purpose: '自动起标题',
      model: 'mini',
      status: 'completed',
      requests: [usage],
    });
  });

  it.each([false, true])('does not resend a successful model response when usage saving fails (async: %s)', async (asynchronous) => {
    const createClient = vi.fn((options: ModelClientOptions) =>
      fakeClient(options, { text: 'already paid result', usage }),
    );
    const models = createPluginModels({
      record: () => {
        if (asynchronous) return Promise.reject(new Error('local disk full'));
        throw new Error('local disk full');
      },
      createClient,
    });
    const result = await models('demo', baseRequest);
    expect(result.text).toBe('already paid result');
    expect(createClient).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('keeps the provider failure when partial usage saving fails (async: %s)', async (asynchronous) => {
    const failure = new Error('provider failure');
    const models = createPluginModels({
      record: () => {
        if (asynchronous) return Promise.reject(new Error('local disk full'));
        throw new Error('local disk full');
      },
      createClient: (options) => fakeClient(options, { error: failure, usage }),
    });
    await expect(models('demo', baseRequest)).rejects.toBe(failure);
  });

  it('waits for an asynchronous usage recorder without running the paid request again', async () => {
    let finishRecording!: () => void;
    const accounting = new Promise<void>((resolve) => { finishRecording = resolve; });
    const record = vi.fn(() => accounting);
    const createClient = vi.fn((options: ModelClientOptions) => fakeClient(options, { text: 'paid', usage }));
    const models = createPluginModels({ record, createClient });
    let settled = false;
    const result = models('demo', baseRequest).then((value) => { settled = true; return value; });
    await vi.waitFor(() => expect(record).toHaveBeenCalledOnce());
    expect(settled).toBe(false);
    expect(createClient).toHaveBeenCalledOnce();
    finishRecording();
    await expect(result).resolves.toMatchObject({ text: 'paid' });
    expect(createClient).toHaveBeenCalledOnce();
  });

  it('does not write an empty record when the failed request produced no usage', async () => {
    const record = vi.fn();
    const models = createPluginModels({
      record,
      createClient: (options) => fakeClient(options, { error: new Error('HTTP 401') }),
    });

    await expect(models('commit', baseRequest)).rejects.toThrow('HTTP 401');
    expect(record).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'binds the usage destination before a delayed request finishes (failed: %s)',
    async (failed) => {
      let activeSession = 'original';
      const destinations: string[] = [];
      const captureRecorder = vi.fn(() => {
        const destination = activeSession;
        return () => {
          destinations.push(destination);
        };
      });
      const models = createPluginModels({
        captureRecorder,
        createClient: () =>
          ({
            query: async () => {
              activeSession = 'switched';
              if (failed) throw new Error('late failure');
              return 'ok';
            },
            usageHistory: [usage],
            lastUsage: usage,
          }) as unknown as PluginModelClient,
      });

      const request = models('demo', baseRequest);
      if (failed) await expect(request).rejects.toThrow('late failure');
      else await request;

      expect(captureRecorder).toHaveBeenCalledTimes(1);
      expect(destinations).toEqual(['original']);
    },
  );

  it('aborts the request when it exceeds the timeout', async () => {
    let signal: AbortSignal | undefined;
    const models = createPluginModels({
      createClient: () =>
        ({
          query: (_text: string, queryOptions: { signal?: AbortSignal } = {}) => {
            signal = queryOptions.signal;
            return new Promise<string>((_resolve, reject) => {
              queryOptions.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
            });
          },
          usageHistory: [],
          lastUsage: undefined,
        }) as unknown as PluginModelClient,
    });

    await expect(models('session-rename', { ...baseRequest, timeoutMs: 5 })).rejects.toThrow(/超时/);
    expect(signal?.aborted).toBe(true);
  });

  it('refuses a half-configured endpoint', async () => {
    const models = createPluginModels();
    await expect(models('commit', { ...baseRequest, model: ' ' })).rejects.toThrow(/接口地址或模型/);
  });
});

describe('capturePluginModelUsageRecorder', () => {
  it('captures the session id even when a controller later resumes another session', async () => {
    let sessionId = 'original';
    const recordSubagentUsageForSession = vi.fn();
    const record = capturePluginModelUsageRecorder({
      getCurrentSessionId: () => sessionId,
      recordSubagentUsageForSession,
    });
    sessionId = 'switched';

    await record(entry);

    expect(recordSubagentUsageForSession).toHaveBeenCalledWith(
      'original',
      expect.objectContaining({
        origin: 'plugin',
        pluginId: 'session-rename',
        requests: [usage],
      }),
    );
  });

  it('passes the controller asynchronous save failure back to the host recorder guard', async () => {
    const record = capturePluginModelUsageRecorder({
      getCurrentSessionId: () => 'original',
      recordSubagentUsageForSession: vi.fn().mockRejectedValue(new Error('usage disk full')),
    });
    await expect(record(entry)).rejects.toThrow('usage disk full');
  });
});

const hostedRequest = { purpose: '自动起标题', system: 'system', user: 'user', model: '' };

describe('createPluginModels provider resolution', () => {
  it('uses the resolved provider identity in the client and trace but keeps headers in the client only', async () => {
    const clients: ModelClientOptions[] = [];
    const traces: unknown[] = [];
    const headers = { 'X-Route': 'configured-route', 'x-tenant': 'private-tenant' };
    const models = createPluginModels({
      resolveProvider: () => ({
        providerId: 'gateway',
        baseUrl: 'https://main.test/v1',
        apiKey: 'k',
        protocol: 'openai_responses',
        model: 'm',
        headers,
      }),
      createClient: (options) => {
        clients.push(options);
        return fakeClient(options, { text: 'ok' });
      },
      trace: (info) => {
        traces.push(info);
        return undefined;
      },
    });
    await models('session-rename', hostedRequest);
    expect(clients[0]?.provider).toMatchObject({ id: 'gateway', protocol: 'openai_responses', headers });
    expect(clients[0]?.sessionId).toBeUndefined();
    expect(traces).toMatchObject([{ providerId: 'gateway', protocol: 'openai_responses' }]);
    expect(traces[0]).not.toHaveProperty('headers');
  });

  it('never sends configured headers to an endpoint supplied by the plugin', async () => {
    const resolveProvider = vi.fn(() => ({
      baseUrl: 'https://main.test/v1',
      apiKey: 'k',
      model: 'm',
      headers: { 'x-tenant': 'private-tenant' },
    }));
    const createClient = vi.fn((options: ModelClientOptions) => fakeClient(options, { text: 'ok' }));
    const models = createPluginModels({ resolveProvider, createClient });

    await models('demo', { ...baseRequest, providerId: 'main' });

    expect(resolveProvider).not.toHaveBeenCalled();
    expect(createClient).toHaveBeenCalledOnce();
    expect(createClient.mock.calls[0]![0].provider.headers).toBeUndefined();
  });

  it('resolves the endpoint from the host instead of the plugin', async () => {
    const built: { baseURL?: string; apiKey?: string; model?: string } = {};
    const models = createPluginModels({
      resolveProvider: () => ({
        baseUrl: 'https://main.test/v1',
        apiKey: 'main-key',
        protocol: 'openai_responses',
        model: 'main-model',
      }),
      createClient: ((options: { baseURL?: string; apiKey?: string; model?: string }) => {
        built.baseURL = options.baseURL;
        built.apiKey = options.apiKey;
        built.model = options.model;
        return { query: async () => 'ok', usageHistory: [] };
      }) as never,
    });

    await models('commit', hostedRequest);

    // 插件没给地址，实际打到宿主按配置解析出的接口上。
    expect(built).toEqual({
      baseURL: 'https://main.test/v1',
      apiKey: 'main-key',
      model: 'main-model',
    });
  });

  it('passes the selection to the host and uses the model the plugin names', async () => {
    let selection: { providerId?: string; model?: string } | undefined;
    let resolvedModel: string | undefined;
    const models = createPluginModels({
      resolveProvider: (requested) => {
        selection = requested;
        return { baseUrl: 'https://main.test/v1', apiKey: 'k', protocol: 'openai_chat_completions', model: 'picked' };
      },
      record: () => {},
      createClient: ((options: { model: string }) => ({
        query: async () => {
          resolvedModel = options.model;
          return 'ok';
        },
        usageHistory: [],
      })) as never,
    });

    await models('commit', { ...hostedRequest, providerId: 'gateway', model: 'cheap/cheap-model' });

    // 解析器拿到选定的服务商与插件点名的模型，实际请求也用它。
    expect(selection).toEqual({ providerId: 'gateway', model: 'cheap/cheap-model' });
    expect(resolvedModel).toBe('cheap/cheap-model');
  });

  it('fails loudly when the host cannot resolve the model target', async () => {
    const models = createPluginModels();
    await expect(models('commit', hostedRequest)).rejects.toThrow(/没有提供解析能力/);
  });
});

describe('ctx.llm fallback through the host', () => {
  it('does not send a fallback request after an async accounting failure', async () => {
    const createClient = vi.fn((options: ModelClientOptions) => fakeClient(options, { text: 'paid result', usage }));
    const models = createPluginModels({
      record: async () => { throw new Error('local accounting failed'); },
      resolveProvider: () => ({ baseUrl: 'https://main.test/v1', apiKey: 'main-key', model: 'main' }),
      createClient,
    });
    const llm = createPluginLlmApi({
      spec: {},
      readValues: () => ({ useDefaultModel: 'false', provider: 'own', model: 'mini' }),
      models: (request) => models('test', request),
    });
    await expect(llm.request({ purpose: 'p', system: 's', user: 'u' })).resolves.toMatchObject({ text: 'paid result' });
    expect(createClient).toHaveBeenCalledOnce();
  });

  it('retries on the main endpoint and model after the plugin endpoint fails', async () => {
    const built: ModelClientOptions[] = [];
    const models = createPluginModels({
      resolveProvider: (selection): MainProviderConfig =>
        selection.providerId === 'own'
          ? {
              providerId: 'own',
              baseUrl: 'https://own.test/v1',
              apiKey: 'k',
              protocol: 'openai_chat_completions',
              headers: { 'x-route': 'own', 'x-private': 'own-only' },
              model: selection.model || 'gone',
            }
          : {
              providerId: 'default',
              baseUrl: 'https://main.test/v1',
              apiKey: 'main-key',
              protocol: 'openai_chat_completions',
              headers: { 'x-route': 'main' },
              model: 'main-model',
            },
      createClient: (options) => {
        built.push(options);
        const broken = options.provider.id === 'own';
        return fakeClient(options, broken ? { error: new Error('404 model not found') } : { text: 'ok' });
      },
    });
    const llm = createPluginLlmApi({
      spec: {},
      readValues: () => ({ useDefaultModel: 'false', provider: 'own', model: 'gone' }),
      models: (request) => models('commit', request),
    });

    await expect(llm.request({ purpose: 'p', system: 's', user: 'u' })).resolves.toMatchObject({ text: 'ok' });

    // 第二次真的换了服务商、地址、Key 与模型：降级为默认模型不是「同一个请求再发一遍」。
    expect(built).toMatchObject([
      { baseURL: 'https://own.test/v1', apiKey: 'k', model: 'gone' },
      { baseURL: 'https://main.test/v1', apiKey: 'main-key', model: 'main-model' },
    ]);
    expect(built.map(({ provider }) => provider.headers)).toEqual([
      { 'x-route': 'own', 'x-private': 'own-only' },
      { 'x-route': 'main' },
    ]);
  });
});
