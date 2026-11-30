import { describe, expect, it } from 'vitest';
import { buildConfigWebContextAnalysis } from './sessionAnalysis.js';
import { estimateTextTokens } from '@packages/mica-context/tokenEstimate.js';
import { image, toolResult } from '@packages/mica-context/testFixtures.js';
import type { AssistantMessage } from '@earendil-works/pi-ai';

function assistant(content: string | AssistantMessage['content']): AssistantMessage {
  return {
    role: 'assistant',
    content: typeof content === 'string' ? [{ type: 'text', text: content }] : content,
    api: 'openai-responses',
    provider: 'openai',
    model: 'gpt-5',
    stopReason: 'stop',
    timestamp: 2,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

const SOURCE = {
  providerId: 'openai',
  protocol: 'openai_chat_completions' as const,
  model: 'gpt-5',
  systemPrompt: 'system instructions',
};

describe('buildConfigWebContextAnalysis', () => {
  it('groups items into turns and totals conversation, tool, and thinking tokens', () => {
    const analysis = buildConfigWebContextAnalysis({
      ...SOURCE,
      messages: [
        { role: 'user', content: 'inspect the project', timestamp: 1 },
        assistant([
          { type: 'text', text: 'I will read it.' },
          { id: 'call-1', type: 'toolCall', name: 'read_file', arguments: { file_path: 'README.md' } },
        ]),
        {
          role: 'toolResult',
          toolCallId: 'call-1',
          toolName: 'read_file',
          isError: false,
          timestamp: 3,
          content: [{ type: 'text', text: 'a very long tool output that goes on and on for many characters' }],
        },
        assistant('Done.'),
        { role: 'user', content: '谢谢', timestamp: 4 },
        assistant('不客气'),
      ],
    });

    expect(analysis.turnCount).toBe(2);
    expect(analysis.imageCount).toBe(0);

    const [first, second] = analysis.turns;
    expect(first.index).toBe(1);
    expect(first.userPreview).toBe('inspect the project');
    expect(first.toolTokens).toBeGreaterThan(0);
    expect(first.conversationTokens).toBeGreaterThan(0);
    expect(first.thinkingTokens).toBe(0);
    expect(first.entries.map((entry) => entry.type)).toEqual([
      'system',
      'user',
      'assistant',
      'tool_call',
      'tool_result',
      'assistant',
    ]);
    expect(first.entries.find((entry) => entry.type === 'tool_call')?.label).toBe('read_file');

    expect(second.userPreview).toBe('谢谢');
    expect(second.conversationTokens).toBeGreaterThan(0);
    expect(second.toolTokens).toBe(0);

    expect(analysis.totals.totalTokens).toBe(first.totalTokens + second.totalTokens);
    expect(analysis.totals.conversationTokens).toBeGreaterThan(0);
    expect(analysis.totals.toolTokens).toBeGreaterThan(0);
  });

  it('reads request input from retained replies after compact renumbers turns', () => {
    const reply = assistant('kept answer');
    reply.usage = { ...reply.usage, input: 160, cacheRead: 40, cacheWrite: 10, output: 10, totalTokens: 220 };
    const placeholder = assistant([{ type: 'toolCall', id: 'mica_compact', name: 'read_file', arguments: {} }]);
    placeholder.usage = { ...reply.usage, input: 9000 };
    const analysis = buildConfigWebContextAnalysis(
      {
        ...SOURCE,
        messages: [
          { role: 'user', content: 'compact summary', timestamp: 1 },
          assistant('no usage'),
          { role: 'user', content: 'retained turn', timestamp: 2 },
          reply,
          placeholder,
          toolResult('mica_compact', 'read_file', '[Mica compact] Placeholder for 4 collapsed tool calls'),
        ],
      },
      {
        usageHistory: [
          {
            provider: 'openai',
            turnId: 1,
            requestIndex: 0,
            messageCount: 2,
            inputTokens: 9000,
            outputTokens: 20,
            totalTokens: 9020,
            paidTokenRate: 1,
          },
        ],
      },
    );
    expect(analysis.turns[0].contextTokens).toBeUndefined();
    expect(analysis.turns[0].usageRequests).toBe(0);
    expect(analysis.turns[1]).toMatchObject({ contextTokens: 210, cachedInputTokens: 40, usageRequests: 1 });
    expect(analysis.clearedResults).toBe(1);
  });

  it('uses measured input and output together for the current total after a long reply', () => {
    const reply = assistant('answer '.repeat(1000));
    reply.usage = { ...reply.usage, input: 25, output: 2000, totalTokens: 2025 };
    const analysis = buildConfigWebContextAnalysis(
      { ...SOURCE, protocol: 'openai_responses', messages: [{ role: 'user', content: 'go', timestamp: 1 }, reply] },
      {
        lastUsage: {
          provider: 'openai_responses',
          providerId: 'openai',
          model: 'gpt-5',
          turnId: 1,
          requestIndex: 0,
          messageCount: 1,
          inputTokens: 25,
          outputTokens: 2000,
          totalTokens: 2025,
          paidTokenRate: 1,
        },
      },
    );
    expect(analysis.currentContextUsage).toEqual({ totalTokens: 2025, estimated: false });
    expect(analysis.messageTokens + analysis.systemPromptTokens! + analysis.overheadTokens).toBe(2025);
  });

  it('uses the compact estimate and adds only recorded sources for the signed difference', () => {
    const analysis = buildConfigWebContextAnalysis(
      {
        ...SOURCE,
        systemPrompt: undefined,
        referencePrompt: 'role reference '.repeat(200),
        messages: [{ role: 'user', content: 'summary', timestamp: 1 }],
      },
      {
        displayUsage: { totalTokens: 900, compactedAt: '2026-10-02T00:00:00Z' },
        lastUsage: {
          provider: SOURCE.protocol,
          turnId: 3,
          requestIndex: 0,
          messageCount: 50,
          inputTokens: 40_000,
          outputTokens: 200,
          totalTokens: 40_200,
          occurredAt: '2026-10-01T00:00:00Z',
          paidTokenRate: 1,
        },
      },
    );
    expect(analysis.currentContextUsage).toEqual({ totalTokens: 900, estimated: true });
    expect(analysis.staleInput).toMatchObject({ reason: 'compacted', inputTokens: 40_000 });
    expect(analysis.systemPromptTokens).toBeUndefined();
    expect(analysis.turns[0].entries[0]).toMatchObject({ referenceOnly: true, tokens: 0 });
    expect(analysis.messageTokens + analysis.overheadTokens).toBe(900);
  });

  it('assigns only real image blocks to the same entries users can open', () => {
    const analysis = buildConfigWebContextAnalysis({
      ...SOURCE,
      messages: [{ role: 'user', content: '[Image]', timestamp: 1 }, toolResult('read', 'read_image', [image()])],
    });
    expect(analysis.imageCount).toBe(1);
    const [prompt, user, result] = analysis.turns[0].entries;
    expect(prompt.tokens).toBe(estimateTextTokens(SOURCE.systemPrompt));
    expect(user.images).toBeUndefined();
    expect(user.tokens).toBe(estimateTextTokens('[Image]'));
    expect(result).toMatchObject({
      type: 'tool_result',
      sequence: 3,
      images: 1,
      preview: '[Image]',
      tokens: analysis.items[1].partTokens.image,
    });
  });

  it('attaches the system prompt to the first turn and keeps encrypted reasoning readable without charging its signature', () => {
    const analysis = buildConfigWebContextAnalysis({
      providerId: 'responses',
      protocol: 'openai_responses',
      model: 'gpt-5',
      systemPrompt: 'a fairly long system prompt that tells the agent how to behave',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'go' }], timestamp: 1 },
        assistant([{ type: 'thinking', thinking: 'summary', thinkingSignature: 'x'.repeat(400) }]),
        assistant('ok'),
      ],
    });

    expect(analysis.turnCount).toBe(1);
    expect(analysis.turns[0].thinkingTokens).toBe(0);
    expect(analysis.turns[0].conversationTokens).toBeGreaterThan(estimateTextTokens('go ok'));
    expect(analysis.turns[0].entries[0].type).toBe('system');
  });

  it('counts the recorded tool schemas once alongside the prompt and messages', () => {
    const analysis = buildConfigWebContextAnalysis(
      { ...SOURCE, messages: [{ role: 'user', content: 'hello', timestamp: 1 }] },
      {
        lastToolSchemas: {
          tools: [
            { name: 'read_file', source: 'other', tokens: 12.4 },
            { name: 'search', source: 'mcp', server: 'docs', tokens: 35 },
          ],
        },
      },
    );

    expect(analysis.toolSchemas).toEqual([
      { name: 'read_file', source: 'other', tokens: 12 },
      { name: 'search', source: 'mcp', server: 'docs', tokens: 35 },
    ]);
    expect(analysis.currentContextUsage).toEqual({
      totalTokens: analysis.messageTokens + estimateTextTokens(SOURCE.systemPrompt) + 47,
      estimated: true,
    });
    expect(analysis.overheadTokens).toBe(0);
  });

  it('creates a single empty turn for a session with only a system prompt', () => {
    const analysis = buildConfigWebContextAnalysis({
      ...SOURCE,
      messages: [],
    });

    expect(analysis.turnCount).toBe(1);
    expect(analysis.turns[0].index).toBe(0);
    expect(analysis.turns[0].userPreview).toBe('(无用户消息)');
    expect(analysis.turns[0].conversationTokens).toBeGreaterThan(0);
  });
});
