import { createServer, type Server, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { micaConfig } from '@packages/mica-config/index.js';
import { MicaTool, micaTools } from '@packages/mica-tools/index.js';
import { PiModelClient } from './PiModelClient.js';
import { deriveProviderSessionId } from './sessionIdentity.js';

const servers: Server[] = [];
const tools: MicaTool[] = [];
const disposers: Array<() => void> = [];
const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';
afterEach(async () => {
  for (const tool of tools.splice(0)) micaTools.unregisterRuntime(tool);
  while (disposers.length) disposers.pop()?.();
  micaConfig.resetRejectedEffortLevels();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve, reject) => {
          server.closeAllConnections();
          server.close((error) => (error ? reject(error) : resolve()));
        }),
    ),
  );
  vi.restoreAllMocks();
});

describe('real pi SDK over HTTP SSE', () => {
  it.each(['openai_chat_completions', 'openai_responses', 'anthropic_messages'] as const)(
    '%s carries body, thinking, tools, images and replay data into the next request',
    async (protocol) => {
      const executed = vi.fn();
      registerTool(executed);
      const wire = await server((response, index) => {
        if (protocol === 'openai_chat_completions') chat(response, index === 0);
        else if (protocol === 'openai_responses') responses(response, index === 0);
        else anthropic(response, index === 0);
      });
      const client = new PiModelClient({
        model: protocol === 'anthropic_messages' ? 'claude-sonnet-4-5' : 'gpt-4.1',
        provider: {
          id: `wire-${protocol}`,
          protocol,
          api_base: protocol === 'anthropic_messages' ? wire.url.replace(/\/v1$/, '') : wire.url,
        },
        apiKey: 'local-test-key',
        systemPrompt: 'wire system',
        toolFilter: (name) => name === 'wire_probe',
      });
      const body: string[] = [];
      const thinking: string[] = [];
      const input = vi.fn();
      const start = vi.fn();
      const end = vi.fn();
      client.onText = (delta) => body.push(delta);
      client.onThinking = (delta) => thinking.push(delta);
      client.onToolInput = input;
      const answer = await client.query(
        [
          { type: 'text', text: 'inspect' },
          { type: 'image', source: { type: 'base64', data: image, media_type: 'image/png' } },
        ],
        { onRequestStart: start, onRequestEnd: end },
      );
      expect(answer).toBe('before\n\nafter');
      expect(body.join('')).toBe(answer);
      expect(thinking.join('')).toContain('think');
      expect(executed).toHaveBeenCalledExactlyOnceWith({ path: 'a.ts' });
      expect(input.mock.calls.map(([event]) => event.phase)).toEqual(expect.arrayContaining(['start', 'delta', 'end']));
      expect(wire.requests).toHaveLength(2);
      expect(start).toHaveBeenCalledTimes(2);
      expect(end).toHaveBeenCalledTimes(2);
      expect(end.mock.calls.every(([info]) => info.outcome === 'completed')).toBe(true);
      expect(JSON.stringify(wire.requests[0]!.body)).toContain(image);
      expect(client.getSnapshot().messageFormat).toBe('pi-ai-v1');
      expect(client.usageHistory[0]).toMatchObject({
        inputTokens: 20,
        cachedInputTokens: 5,
        outputTokens: 12,
        totalTokens: 32,
      });
      const replay = JSON.stringify(wire.requests[1]!.body);
      expect(replay).toContain('tool text');
      expect(replay).toContain(image);
      if (protocol === 'openai_responses') {
        expect(wire.requests[0]!.path).toBe('/v1/responses');
        expect(replay).toContain('encrypted-reasoning');
        expect(replay).toContain('function_call_output');
        const saved = client.messages.find((m): m is AssistantMessage => m.role === 'assistant');
        expect(saved?.content.find((part) => part.type === 'thinking')).toMatchObject({
          thinkingSignature: expect.stringContaining('encrypted-reasoning'),
        });
      } else if (protocol === 'anthropic_messages') {
        expect(wire.requests[0]!.path.split('?')[0]).toBe('/v1/messages');
        expect(replay).toContain('anthropic-signature');
        expect(replay).toContain('tool_result');
      } else {
        expect(wire.requests[0]!.path).toBe('/v1/chat/completions');
        expect(replay).toContain('"tool_call_id":"call_probe"');
        expect(replay).toContain('think');
      }
    },
  );

  it.each(['openai_responses', 'openai_chat_completions', 'anthropic_messages'] as const)(
    '%s sends the provider\'s own headers with every request',
    async (protocol) => {
      const wire = await server((response) => {
        if (protocol === 'openai_responses') responses(response, false);
        else if (protocol === 'anthropic_messages') anthropic(response, false);
        else chat(response, false);
      });
      const client = new PiModelClient({
        model: protocol === 'anthropic_messages' ? 'claude-sonnet-4-5' : 'gpt-4.1',
        provider: {
          id: `wire-headers-${protocol}`,
          protocol,
          api_base: protocol === 'anthropic_messages' ? wire.url.replace(/\/v1$/, '') : wire.url,
          // 网关把头里的路由信息当成请求的一部分（OpenCode Go 的 x-opencode-session 就是这样）：
          // 服务商配置里写了什么，就必须原样出现在线上请求里。
          headers: { 'x-opencode-session': 'session-probe' },
        },
        apiKey: 'local-test-key',
        tools: false,
      });
      await expect(client.query('hello')).resolves.toBe('after');
      expect(wire.requests[0]!.headers['x-opencode-session']).toBe('session-probe');
    },
  );

  it('keeps the real response timing on the message and its projection', async () => {
    const wire = await server((response) => chat(response, false));
    const client = new PiModelClient({
      model: 'gpt-4.1',
      provider: { id: 'wire-timing', protocol: 'openai_chat_completions', api_base: wire.url },
      apiKey: 'local-test-key',
      systemPrompt: 'wire system',
      tools: false,
    });
    await expect(client.query('hello')).resolves.toBe('after');
    const assistant = client.messages.find((m): m is AssistantMessage => m.role === 'assistant');
    // pi times the stream it saw start: `timestamp` is the request start and
    // `durationMs` the monotonic length of the response. Without the second
    // value a finish time cannot be stated at all.
    expect(typeof assistant?.durationMs).toBe('number');
    const projected = client.toConversationMessages().find((row) => row.role === 'assistant') as
      | { finishedAt?: number }
      | undefined;
    expect(projected?.finishedAt).toBe((assistant?.timestamp ?? 0) + (assistant?.durationMs ?? 0));
  });
});

type Captured = { path: string; body: Record<string, unknown>; headers: Record<string, string | string[] | undefined> };
async function server(reply: (response: ServerResponse, index: number) => void) {
  const requests: Captured[] = [];
  const instance = createServer(async (request, response) => {
    let data = '';
    for await (const chunk of request) data += chunk;
    requests.push({ path: request.url ?? '', body: JSON.parse(data), headers: request.headers });
    response.setHeader('content-type', 'text/event-stream');
    response.setHeader('cache-control', 'no-cache');
    reply(response, requests.length - 1);
  });
  servers.push(instance);
  await new Promise<void>((resolve) => instance.listen(0, '127.0.0.1', resolve));
  const address = instance.address();
  if (!address || typeof address === 'string') throw new Error('Missing test server address');
  return { requests, url: `http://127.0.0.1:${address.port}/v1` };
}
function sse(response: ServerResponse, event: Record<string, unknown>, named = false) {
  response.write(`${named ? `event: ${event.type}\n` : ''}data: ${JSON.stringify(event)}\n\n`);
}
function registerTool(executed: ReturnType<typeof vi.fn>) {
  class WireTool extends MicaTool {
    constructor() {
      super(
        'wire_probe',
        'read a test file',
        { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
        { readOnly: true },
      );
    }
    async execute(args: Record<string, unknown>) {
      executed(args);
      return [
        { type: 'text' as const, text: 'tool text' },
        { type: 'image' as const, source: { type: 'base64' as const, data: image, media_type: 'image/png' as const } },
      ];
    }
    onToolUseDisplayText() {
      return 'wire probe';
    }
  }
  const tool = new WireTool();
  tools.push(tool);
  micaTools.registerRuntime(tool);
}

function chat(response: ServerResponse, withTool: boolean) {
  const chunk = (delta: Record<string, unknown>, finish_reason: string | null = null, usage?: unknown) =>
    sse(response, {
      id: 'chatcmpl_wire',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'gpt-4.1',
      choices: [{ index: 0, delta, finish_reason }],
      ...(usage ? { usage } : {}),
    });
  if (withTool) {
    chunk({ role: 'assistant', reasoning_content: 'think' });
    chunk({ content: 'before' });
    chunk({
      tool_calls: [
        { index: 0, id: 'call_probe', type: 'function', function: { name: 'wire_probe', arguments: '{"path":' } },
      ],
    });
    chunk({ tool_calls: [{ index: 0, function: { arguments: '"a.ts"}' } }] });
  } else chunk({ content: 'after' });
  chunk({}, withTool ? 'tool_calls' : 'stop', {
    prompt_tokens: 20,
    completion_tokens: 12,
    total_tokens: 32,
    prompt_tokens_details: { cached_tokens: 5 },
    completion_tokens_details: { reasoning_tokens: 7 },
  });
  response.end('data: [DONE]\n\n');
}
function responses(response: ServerResponse, withTool: boolean) {
  const event = (type: string, extra: Record<string, unknown>) => sse(response, { type, ...extra }, true);
  event('response.created', { response: { id: 'resp_wire', status: 'in_progress' } });
  const reasoning = {
    type: 'reasoning',
    id: 'rs_wire',
    summary: [{ type: 'summary_text', text: 'think' }],
    encrypted_content: 'encrypted-reasoning',
  };
  const message = {
    type: 'message',
    id: withTool ? 'msg_before' : 'msg_after',
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text: withTool ? 'before' : 'after', annotations: [] }],
  };
  const functionCall = {
    type: 'function_call',
    id: 'fc_wire',
    call_id: 'call_probe',
    name: 'wire_probe',
    arguments: '{"path":"a.ts"}',
    status: 'completed',
  };
  let outputIndex = 0;
  if (withTool) {
    event('response.output_item.added', {
      output_index: outputIndex,
      item: { type: 'reasoning', id: reasoning.id, summary: [] },
    });
    event('response.reasoning_summary_text.delta', {
      output_index: outputIndex,
      item_id: reasoning.id,
      summary_index: 0,
      delta: 'think',
    });
    event('response.output_item.done', { output_index: outputIndex++, item: reasoning });
  }
  event('response.output_item.added', {
    output_index: outputIndex,
    item: { ...message, status: 'in_progress', content: [] },
  });
  event('response.output_text.delta', {
    output_index: outputIndex,
    content_index: 0,
    item_id: message.id,
    delta: withTool ? 'before' : 'after',
  });
  event('response.output_item.done', { output_index: outputIndex++, item: message });
  if (withTool) {
    event('response.output_item.added', { output_index: outputIndex, item: { ...functionCall, arguments: '' } });
    event('response.function_call_arguments.delta', {
      output_index: outputIndex,
      item_id: functionCall.id,
      delta: '{"path":',
    });
    event('response.function_call_arguments.delta', {
      output_index: outputIndex,
      item_id: functionCall.id,
      delta: '"a.ts"}',
    });
    event('response.output_item.done', { output_index: outputIndex, item: functionCall });
  }
  event('response.completed', {
    response: {
      id: 'resp_wire',
      status: 'completed',
      model: 'gpt-4.1',
      output: withTool ? [reasoning, message, functionCall] : [message],
      usage: {
        input_tokens: 20,
        output_tokens: 12,
        total_tokens: 32,
        input_tokens_details: { cached_tokens: 5 },
        output_tokens_details: { reasoning_tokens: 7 },
      },
    },
  });
  response.end();
}
function anthropic(response: ServerResponse, withTool: boolean) {
  const event = (type: string, extra: Record<string, unknown>) => sse(response, { type, ...extra }, true);
  event('message_start', {
    message: {
      id: 'msg_wire',
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-4-5',
      content: [],
      stop_reason: null,
      usage: { input_tokens: 15, cache_read_input_tokens: 5, cache_creation_input_tokens: 0, output_tokens: 0 },
    },
  });
  let index = 0;
  if (withTool) {
    event('content_block_start', { index, content_block: { type: 'thinking', thinking: '' } });
    event('content_block_delta', { index, delta: { type: 'thinking_delta', thinking: 'think' } });
    event('content_block_delta', { index, delta: { type: 'signature_delta', signature: 'anthropic-signature' } });
    event('content_block_stop', { index: index++ });
  }
  event('content_block_start', { index, content_block: { type: 'text', text: '' } });
  event('content_block_delta', { index, delta: { type: 'text_delta', text: withTool ? 'before' : 'after' } });
  event('content_block_stop', { index: index++ });
  if (withTool) {
    event('content_block_start', {
      index,
      content_block: { type: 'tool_use', id: 'call_probe', name: 'wire_probe', input: {} },
    });
    event('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: '{"path":' } });
    event('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: '"a.ts"}' } });
    event('content_block_stop', { index });
  }
  event('message_delta', {
    delta: { stop_reason: withTool ? 'tool_use' : 'end_turn', stop_sequence: null },
    usage: { output_tokens: 12 },
  });
  event('message_stop', {});
  response.end();
}

describe('real SDK request policy', () => {
  it.each(['openai_chat_completions', 'openai_responses'] as const)(
    '%s removes rejected effort once, remembers it and keeps observations paired',
    async (protocol) => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const wire = await server((response, index) => {
        if (index === 0) {
          response.writeHead(400, { 'content-type': 'application/json' });
          response.end(
            JSON.stringify({
              error: {
                message: "Unsupported value: 'none' is not supported for reasoning effort",
                type: 'invalid_request_error',
              },
            }),
          );
        } else if (protocol === 'openai_chat_completions') chat(response, false);
        else responses(response, false);
      });
      const provider = { id: `effort-${protocol}`, protocol, api_base: wire.url };
      disposers.push(
        micaConfig.registerModelRules({
          [`${provider.id}::wire-effort`]: {
            contextSize: 200,
            defaultEffort: 'none',
            efforts: {
              none: {
                [protocol]:
                  protocol === 'openai_responses' ? { reasoning: { effort: 'none' } } : { reasoning_effort: 'none' },
              },
            },
          },
        }),
      );
      const options = {
        model: 'wire-effort',
        provider,
        effort: 'none',
        apiKey: 'local-key',
        systemPrompt: 'test',
        tools: false,
      };
      const start = vi.fn();
      const end = vi.fn();
      await expect(
        new PiModelClient(options).query('question', { onRequestStart: start, onRequestEnd: end }),
      ).resolves.toBe('after');
      const field = protocol === 'openai_responses' ? 'reasoning' : 'reasoning_effort';
      expect(wire.requests[0]!.body[field]).toEqual(
        protocol === 'openai_responses' ? { effort: 'none', summary: 'auto' } : 'none',
      );
      expect(wire.requests[1]!.body).not.toHaveProperty(field);
      await expect(new PiModelClient(options).query('another question')).resolves.toBe('after');
      expect(wire.requests[2]!.body).not.toHaveProperty(field);
      expect(wire.requests).toHaveLength(3);
      expect(start).toHaveBeenCalledTimes(1);
      expect(end).toHaveBeenCalledTimes(1);
      expect(micaConfig.getModelEffortOptions('wire-effort', protocol, provider)).not.toContain('none');
    },
  );

  it.each(
    (['openai_chat_completions', 'openai_responses'] as const).flatMap((protocol) => [
      { protocol, status: 400, code: 'invalid_json', message: '请求体必须是有效 JSON，最大 8MB' },
      { protocol, status: 400, code: 'request_incomplete', message: '请求体未完整接收，请检查连接后重试' },
      { protocol, status: 400, code: 'request_read_error', message: '读取请求体失败，请检查连接后重试' },
      { protocol, status: 408, code: 'request_timeout', message: '读取请求体超时，请检查连接后重试' },
    ]),
  )('$protocol retries codexgo $code with the same request body', async ({ protocol, status, code, message }) => {
    const wire = await server((response, index) => {
      if (index === 0) {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            error: { code, message, type: 'codexgo_error' },
          }),
        );
      } else if (protocol === 'openai_responses') responses(response, false);
      else chat(response, false);
    });
    const client = new PiModelClient({
      model: 'wire-codexgo',
      provider: { id: 'wire-codexgo', protocol, api_base: wire.url },
      apiKey: 'local-test-key',
      systemPrompt: 'test',
      tools: false,
    });
    const retry = vi.fn();
    const end = vi.fn();
    await expect(client.query('question', { onRetry: retry, onRequestEnd: end })).resolves.toBe('after');
    expect(wire.requests).toHaveLength(2);
    expect(wire.requests[1]).toEqual(wire.requests[0]);
    expect(retry).toHaveBeenCalledTimes(1);
    expect(end).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ attempts: 2, outcome: 'completed' }));
    expect(client.messages.filter((message) => message.role === 'assistant')).toHaveLength(1);
  });

  it('retries a real SDK HTTP 503 failure', async () => {
    const status = 503;
    const wire = await server((response, index) => {
      if (index === 0) {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            error: { message: 'overloaded', type: 'request_error' },
          }),
        );
      } else chat(response, false);
    });
    const client = new PiModelClient({
      model: 'wire-http',
      provider: { id: 'wire-http', protocol: 'openai_chat_completions', api_base: wire.url },
      apiKey: 'test-key',
      systemPrompt: 'test',
      tools: false,
    });
    const start = vi.fn();
    const end = vi.fn();
    await expect(client.query('question', { onRequestStart: start, onRequestEnd: end })).resolves.toBe('after');
    expect(wire.requests).toHaveLength(2);
    expect(end).toHaveBeenCalledWith(expect.objectContaining({ attempts: 2, outcome: 'completed' }));
    expect(start).toHaveBeenCalledTimes(1);
    expect(end).toHaveBeenCalledTimes(1);
  });

  it('fails a deterministic real SDK HTTP 400 without replaying', async () => {
    const wire = await server((response) => {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          error: { message: 'invalid parameter', type: 'request_error' },
        }),
      );
    });
    const client = new PiModelClient({
      model: 'wire-http',
      provider: { id: 'wire-http', protocol: 'openai_chat_completions', api_base: wire.url },
      apiKey: 'test-key',
      systemPrompt: 'test',
      tools: false,
    });
    const retry = vi.fn();
    await expect(client.query('question', { onRetry: retry })).rejects.toThrow('invalid parameter');
    expect(retry).not.toHaveBeenCalled();
    expect(wire.requests).toHaveLength(1);
  });

  it('retries a top-level gateway body-read error after SDK error normalization', async () => {
    const wire = await server((response, index) => {
      if (index === 0) {
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ message: '读取失败', code: 'request_read_error', type: 'codexgo_error' }));
      } else chat(response, false);
    });
    const client = new PiModelClient({
      model: 'wire-top-level-error',
      provider: { id: 'wire-top-level-error', protocol: 'openai_chat_completions', api_base: wire.url },
      apiKey: 'test-key',
      systemPrompt: 'test',
      tools: false,
    });
    const retry = vi.fn();
    await expect(client.query('question', { onRetry: retry })).resolves.toBe('after');
    expect(retry).toHaveBeenCalledTimes(1);
    expect(wire.requests).toHaveLength(2);
    expect(wire.requests[1]).toEqual(wire.requests[0]);
  });

  it('omits user images for a text-only model while preserving the original history', async () => {
    const wire = await server((response) => chat(response, false));
    const client = new PiModelClient({
      model: 'text-only',
      provider: { id: 'text-only', protocol: 'openai_chat_completions', api_base: wire.url },
      apiKey: 'test-key',
      systemPrompt: 'test',
      supportsVision: false,
      tools: false,
    });
    await client.query([
      { type: 'text', text: 'inspect' },
      { type: 'image', source: { type: 'base64', data: image, media_type: 'image/png' } },
    ]);
    const payload = JSON.stringify(wire.requests[0]!.body);
    expect(payload).not.toContain(image);
    expect(payload).toMatch(/image omitted|图片已省略/);
    expect(JSON.stringify(client.messages)).toContain(image);
  });
});

describe('pi history replay and Google', () => {
  it('fills missing tool results through the real SDK without mutating persisted history', async () => {
    const wire = await server((response) => chat(response, false));
    const client = new PiModelClient({
      model: 'history-wire',
      provider: { id: 'history-wire', protocol: 'openai_chat_completions', api_base: wire.url },
      apiKey: 'test-key',
      systemPrompt: 'test',
      tools: false,
    });
    const oldAssistant: AssistantMessage = {
      role: 'assistant',
      api: 'openai-completions',
      provider: 'history-wire',
      model: 'history-wire',
      timestamp: 1,
      stopReason: 'toolUse',
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      content: [{ type: 'toolCall', id: 'missing', name: 'wire_probe', arguments: {} }],
    };
    client.loadSnapshot({
      ...client.getSnapshot(),
      messageFormat: 'pi-ai-v1',
      messages: [{ role: 'user', content: 'old', timestamp: 1 }, oldAssistant],
    });
    await client.query('continue');
    const sent = wire.requests[0]!.body.messages as Array<{ role: string; tool_call_id?: string; content: unknown }>;
    expect(sent.filter((m) => m.role === 'tool')).toEqual([
      { role: 'tool', tool_call_id: 'missing', content: 'No result provided' },
    ]);
    expect(client.messages.some((m) => m.role === 'toolResult')).toBe(false);
  });

  it('drops orphan and duplicate tool results before replay', async () => {
    const wire = await server((response) => chat(response, false));
    const client = new PiModelClient({
      model: 'paired-wire',
      provider: { id: 'paired-wire', protocol: 'openai_chat_completions', api_base: wire.url },
      apiKey: 'test-key',
      systemPrompt: 'test',
      tools: false,
    });
    client.loadSnapshot({
      ...client.getSnapshot(),
      messageFormat: 'pi-ai-v1',
      messages: [
        { role: 'user', content: 'old', timestamp: 1 },
        {
          role: 'assistant',
          api: 'openai-completions',
          provider: 'paired-wire',
          model: 'paired-wire',
          timestamp: 1,
          stopReason: 'toolUse',
          content: [{ type: 'toolCall', id: 'paired', name: 'wire_probe', arguments: {} }],
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        },
        {
          role: 'toolResult',
          toolCallId: 'orphan',
          toolName: 'wire_probe',
          content: [{ type: 'text', text: 'orphan result' }],
          isError: false,
          timestamp: 1,
        },
        {
          role: 'toolResult',
          toolCallId: 'paired',
          toolName: 'wire_probe',
          content: [{ type: 'text', text: 'first result' }],
          isError: false,
          timestamp: 1,
        },
        {
          role: 'toolResult',
          toolCallId: 'paired',
          toolName: 'wire_probe',
          content: [{ type: 'text', text: 'duplicate result' }],
          isError: false,
          timestamp: 1,
        },
      ],
    });
    await client.query('continue');
    const sent = wire.requests[0]!.body.messages as Array<{ role: string; tool_call_id?: string; content: unknown }>;
    expect(sent.filter((m) => m.role === 'tool')).toEqual([
      { role: 'tool', tool_call_id: 'paired', content: 'first result' },
    ]);
  });

  it('Google replays thought signatures, images and function responses with inclusive output usage', async () => {
    const executed = vi.fn();
    registerTool(executed);
    const wire = await server((response, index) => {
      sse(response, {
        candidates: [
          {
            index: 0,
            content: {
              role: 'model',
              parts:
                index === 0
                  ? [
                      { text: 'think', thought: true, thoughtSignature: 'Z29vZ2xlLXRoaW5raW5nLXNpZ25hdHVyZQ==' },
                      { text: 'before' },
                      {
                        functionCall: { id: 'google_call', name: 'wire_probe', args: { path: 'a.ts' } },
                        thoughtSignature: 'Z29vZ2xlLXRvb2wtc2lnbmF0dXJl',
                      },
                    ]
                  : [{ text: 'after' }],
            },
            finishReason: 'STOP',
          },
        ],
        usageMetadata: {
          promptTokenCount: 20,
          cachedContentTokenCount: 5,
          candidatesTokenCount: 5,
          thoughtsTokenCount: 7,
          totalTokenCount: 32,
        },
      });
      response.end();
    });
    const client = new PiModelClient({
      model: 'gemini-2.5-pro',
      provider: { id: 'wire-google', protocol: 'google_generative_ai', api_base: wire.url.replace(/\/v1$/, '/v1beta') },
      apiKey: 'test-key',
      systemPrompt: 'test',
      toolFilter: (name) => name === 'wire_probe',
    });
    const thinking = vi.fn();
    client.onThinking = thinking;
    await expect(client.query('inspect')).resolves.toBe('before\n\nafter');
    expect(executed).toHaveBeenCalledExactlyOnceWith({ path: 'a.ts' });
    expect(thinking).toHaveBeenCalledWith('think');
    expect(wire.requests).toHaveLength(2);
    const replay = JSON.stringify(wire.requests[1]!.body);
    expect(replay).toContain('Z29vZ2xlLXRvb2wtc2lnbmF0dXJl');
    expect(replay).toContain('functionResponse');
    expect(replay).toContain(image);
    expect(client.usageHistory[0]).toMatchObject({
      inputTokens: 20,
      cachedInputTokens: 5,
      outputTokens: 12,
      totalTokens: 32,
    });
  });
});

describe('real SDK reasoning and truncation', () => {
  it.each([false, true])(
    'preserves explicit Responses summary controls and honors supportsEffort=%s',
    async (supportsEffort) => {
      const wire = await server((response) => responses(response, false));
      const provider = {
        id: `wire-summary-${supportsEffort}`,
        protocol: 'openai_responses' as const,
        api_base: wire.url,
        supportsEffort,
      };
      disposers.push(
        micaConfig.registerModelRules({
          [`${provider.id}::wire-summary`]: {
            contextSize: 200,
            defaultEffort: 'low',
            efforts: {
              low: { openai_responses: { reasoning: { effort: 'low', summary: 'concise' }, temperature: 0.2 } },
            },
          },
        }),
      );
      const client = new PiModelClient({
        model: 'wire-summary',
        provider,
        effort: 'low',
        apiKey: 'test-key',
        systemPrompt: 'test',
        tools: false,
      });
      await client.query('question');
      if (supportsEffort) {
        expect(wire.requests[0]!.body).toMatchObject({
          reasoning: { effort: 'low', summary: 'concise' },
          temperature: 0.2,
          include: ['reasoning.encrypted_content'],
        });
      } else {
        expect(wire.requests[0]!.body).not.toHaveProperty('reasoning');
        expect(wire.requests[0]!.body).not.toHaveProperty('reasoning_effort');
      }
    },
  );

  it('retries a truncated Responses SSE stream after displaying partial text', async () => {
    const wire = await server((response, index) => {
      if (index > 0) {
        responses(response, false);
        return;
      }
      sse(
        response,
        {
          type: 'response.output_item.added',
          output_index: 0,
          item: { type: 'message', id: 'msg_partial', role: 'assistant', content: [] },
        },
        true,
      );
      sse(response, { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'partial' }, true);
      response.end();
    });
    const client = new PiModelClient({
      model: 'wire-truncated',
      provider: { id: 'wire-truncated', protocol: 'openai_responses', api_base: wire.url },
      apiKey: 'test-key',
      systemPrompt: 'test',
      tools: false,
    });
    client.onText = vi.fn();
    const answer = await client.query('question');
    expect(answer.length).toBeGreaterThan(0);
    expect(client.onText).toHaveBeenNthCalledWith(1, 'partial');
    expect(wire.requests).toHaveLength(2);
    expect(client.messages.filter((message) => message.role === 'assistant')).toHaveLength(1);
  });

  it('learns a Chat gateway without finish_reason after one rollback and sends a single final answer', async () => {
    const wire = await server((response) => {
      sse(response, {
        id: 'chatcmpl_no_finish',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'wire-no-finish',
        choices: [{ index: 0, delta: { content: 'answer' }, finish_reason: null }],
      });
      response.end('data: [DONE]\n\n');
    });
    const client = new PiModelClient({
      model: 'wire-no-finish',
      provider: { id: 'wire-no-finish', protocol: 'openai_chat_completions', api_base: wire.url },
      apiKey: 'test-key',
      systemPrompt: 'test',
      tools: false,
    });
    let display = '';
    client.onText = (delta) => {
      display += delta;
    };
    client.onTextAttemptStart = vi.fn();
    client.onTextRollback = vi.fn(() => {
      display = '';
    });
    await expect(client.query('question')).resolves.toBe('answer');
    expect(display).toBe('answer');
    expect(wire.requests).toHaveLength(2);
    expect(client.onTextRollback).toHaveBeenCalledTimes(1);
  });
});

describe('OpenAI Responses session-id wire header', () => {
  const responsesClient = (
    url: string,
    sessionId: string | (() => string | undefined) | undefined,
    extra: { headers?: Record<string, string>; tools?: boolean } = {},
  ) =>
    new PiModelClient({
      model: 'gpt-4.1',
      provider: {
        id: 'wire-session',
        protocol: 'openai_responses',
        api_base: url,
        ...(extra.headers ? { headers: extra.headers } : {}),
      },
      apiKey: 'local-test-key',
      systemPrompt: 'wire system',
      tools: extra.tools ?? false,
      ...(sessionId === undefined ? {} : { sessionId }),
    });

  it('derives an opaque, stable header per Mica session and separates identical openings', async () => {
    const wire = await server((response) => responses(response, false));
    const firstId = '20261223T000001Z-aaaaaa';
    const secondId = '20261223T000002Z-bbbbbb';
    const first = responsesClient(wire.url, firstId);
    const second = responsesClient(wire.url, secondId);
    await expect(first.query('same opening')).resolves.toBe('after');
    await expect(second.query('same opening')).resolves.toBe('after');
    const firstHeader = wire.requests[0]!.headers['session-id'];
    const secondHeader = wire.requests[1]!.headers['session-id'];
    expect(firstHeader).toBe(deriveProviderSessionId(firstId));
    expect(secondHeader).toBe(deriveProviderSessionId(secondId));
    expect(firstHeader).toMatch(/^[0-9a-f]{64}$/);
    expect(firstHeader).not.toBe(secondHeader);
    expect(firstHeader).not.toContain(firstId);
    expect(secondHeader).not.toContain(secondId);
    // 恢复同一会话（新 client / 新进程）仍发同一个值。
    const resumed = responsesClient(wire.url, firstId);
    await resumed.query('same opening');
    expect(wire.requests[2]!.headers['session-id']).toBe(firstHeader);
  });

  it('keeps one header across tool iterations, retries and resolver switches back to a resumed session', async () => {
    const executed = vi.fn();
    registerTool(executed);
    const wire = await server((response, index) => {
      if (index === 0) {
        responses(response, true);
        return;
      }
      if (index === 1) {
        responses(response, false);
        return;
      }
      if (index === 2) {
        // A stream that ends without a terminal event triggers the provider retry loop.
        sse(
          response,
          {
            type: 'response.output_item.added',
            output_index: 0,
            item: { type: 'message', id: 'msg_partial', role: 'assistant', content: [] },
          },
          true,
        );
        response.end();
        return;
      }
      responses(response, false);
    });
    let current: string | undefined = '20261223T000003Z-cccccc';
    const client = responsesClient(wire.url, () => current, { tools: true });
    client.onText = vi.fn();
    await expect(client.query('inspect')).resolves.toBe('before\n\nafter');
    const expectedFirst = deriveProviderSessionId(current);
    expect(wire.requests).toHaveLength(2);
    expect(wire.requests[0]!.headers['session-id']).toBe(expectedFirst);
    expect(wire.requests[1]!.headers['session-id']).toBe(expectedFirst);
    expect(executed).toHaveBeenCalledExactlyOnceWith({ path: 'a.ts' });

    await expect(client.query('retry me')).resolves.toBe('after');
    const expectedRetry = deriveProviderSessionId(current);
    expect(wire.requests).toHaveLength(4);
    expect(wire.requests[2]!.headers['session-id']).toBe(expectedRetry);
    expect(wire.requests[3]!.headers['session-id']).toBe(expectedRetry);
    expect(expectedRetry).toBe(expectedFirst);

    // 同一 runtime 切到另一条会话后，下一次请求立即换成本会话的稳定值；切回恢复仍还原。
    current = '20261223T000004Z-dddddd';
    await expect(client.query('other session')).resolves.toBe('after');
    const expectedSecond = deriveProviderSessionId(current);
    expect(wire.requests[4]!.headers['session-id']).toBe(expectedSecond);
    expect(expectedSecond).not.toBe(expectedFirst);
    current = '20261223T000003Z-cccccc';
    await expect(client.query('resumed')).resolves.toBe('after');
    expect(wire.requests[5]!.headers['session-id']).toBe(expectedFirst);
  });

  it('preserves explicit provider session / thread headers instead of overriding or duplicating them', async () => {
    const wire = await server((response) => responses(response, false));
    const cases: Array<Record<string, string>> = [
      { 'Session-Id': 'explicit-session' },
      { session_id: 'underscore-session' },
      { 'x-opencode-session': 'opencode-session' },
      { 'x-thread-id': 'explicit-thread' },
      { 'x-codex-conversation-id': 'explicit-conversation' },
      { 'x-session-trace': 'unrelated' },
    ];
    for (const headers of cases) {
      const client = responsesClient(wire.url, '20261223T000005Z-eeeeee', { headers });
      await expect(client.query('hello')).resolves.toBe('after');
    }
    const requestHeaders = wire.requests.map((request) => request.headers);
    expect(requestHeaders[0]!['session-id']).toBe('explicit-session');
    expect(requestHeaders[1]!.session_id).toBe('underscore-session');
    expect(requestHeaders[1]!['session-id']).toBeUndefined();
    expect(requestHeaders[2]!['x-opencode-session']).toBe('opencode-session');
    expect(requestHeaders[2]!['session-id']).toBeUndefined();
    expect(requestHeaders[3]!['x-thread-id']).toBe('explicit-thread');
    expect(requestHeaders[3]!['session-id']).toBeUndefined();
    expect(requestHeaders[4]!['x-codex-conversation-id']).toBe('explicit-conversation');
    expect(requestHeaders[4]!['session-id']).toBeUndefined();
    expect(requestHeaders[5]!['x-session-trace']).toBe('unrelated');
    expect(requestHeaders[5]!['session-id']).toMatch(/^[a-f0-9]{64}$/);
  });

  it('leaves the request body and prompt_cache_key unchanged', async () => {
    const wire = await server((response) => responses(response, false));
    const baseline = new PiModelClient({
      model: 'gpt-4.1',
      provider: { id: 'wire-session', protocol: 'openai_responses', api_base: wire.url },
      apiKey: 'local-test-key',
      systemPrompt: 'wire system',
      tools: false,
    });
    await baseline.query('hello');
    const withSession = responsesClient(wire.url, '20261223T000006Z-ffffff');
    await withSession.query('hello');
    expect(wire.requests[0]!.body).not.toHaveProperty('prompt_cache_key');
    expect(wire.requests[1]!.body).not.toHaveProperty('prompt_cache_key');
    expect(wire.requests[1]!.body).toEqual(wire.requests[0]!.body);
    expect(wire.requests[1]!.headers['x-client-request-id']).toBeUndefined();
  });

  it('does not add the header to other protocols or to calls without a session', async () => {
    const wire = await server((response, index) => {
      if (index <= 1) responses(response, false);
      else if (index === 2) chat(response, false);
      else anthropic(response, false);
    });
    const responsesWithoutSession = responsesClient(wire.url, undefined);
    await expect(responsesWithoutSession.query('hello')).resolves.toBe('after');
    const responsesWithEmptyResolver = responsesClient(wire.url, () => '  ');
    await expect(responsesWithEmptyResolver.query('hello')).resolves.toBe('after');
    const chatClient = new PiModelClient({
      model: 'gpt-4.1',
      provider: { id: 'wire-session-chat', protocol: 'openai_chat_completions', api_base: wire.url },
      apiKey: 'local-test-key',
      systemPrompt: 'wire system',
      tools: false,
      sessionId: '20261223T000007Z-gggggg',
    });
    const anthropicClient = new PiModelClient({
      model: 'claude-sonnet-4-5',
      provider: { id: 'wire-session-anthropic', protocol: 'anthropic_messages', api_base: wire.url.replace(/\/v1$/, '') },
      apiKey: 'local-test-key',
      systemPrompt: 'wire system',
      tools: false,
      sessionId: '20261223T000007Z-gggggg',
    });
    await expect(chatClient.query('hello')).resolves.toBe('after');
    await expect(anthropicClient.query('hello')).resolves.toBe('after');
    expect(wire.requests).toHaveLength(4);
    for (const request of wire.requests) {
      expect(request.headers['session-id']).toBeUndefined();
      expect(request.headers.session_id).toBeUndefined();
      expect(request.headers['x-session-id']).toBeUndefined();
      expect(request.headers['x-client-request-id']).toBeUndefined();
    }
  });
});
