import { describe, expect, it } from 'vitest';
import { estimateContextTokens, estimateTextTokens } from '@packages/mica-context/tokenEstimate.js';
import { assistant, image, text, toolCall, toolResult, user } from '@packages/mica-context/testFixtures.js';
import { summarizeContextItems } from './contextBreakdown.js';

describe('summarizeContextItems', () => {
  it('accounts for every runtime token once across messages and categories', () => {
    const call = toolCall('call-1', 'read_file', { file_path: 'a.ts' });
    const messages = [
      user([text('看这张图'), image()]),
      assistant([text('reading the file'), call]),
      toolResult('call-1', 'read_file', [image('A'.repeat(600_000)), text('payload'.repeat(1000))]),
      {
        role: 'system' as const,
        content: 'updates',
        timestamp: 4,
        sections: { task: 'new task' },
        toolsRemoved: [{ name: 'read_file' }],
      },
    ];
    const { items, categories, imageCount, messageTokens } = summarizeContextItems(messages);
    expect(messageTokens).toBe(estimateContextTokens(messages));
    expect(categories.reduce((sum, row) => sum + row.tokens, 0)).toBe(messageTokens);
    for (const [index, message] of messages.entries()) {
      expect(items[index].tokens).toBe(estimateContextTokens([message]));
      expect(Object.values(items[index].partTokens).reduce((sum, n) => sum + n, 0)).toBe(items[index].tokens);
    }
    expect(items[1]).toMatchObject({
      sequence: 2,
      kind: 'assistant',
      toolCalls: [{ id: 'call-1', name: 'read_file' }],
    });
    expect(items[1].partTokens.tool_call).toBe(
      estimateTextTokens(call.name) + estimateTextTokens(JSON.stringify(call.arguments)),
    );
    expect(imageCount).toBe(2);
    expect(categories.find((row) => row.kind === 'image')?.tokens).toBeGreaterThan(2500);
    expect(JSON.stringify(items)).not.toContain('A'.repeat(500));
  });

  it('keeps safe reasoning text and signature lengths without charging local metadata as input', () => {
    const message = assistant([{ type: 'thinking', thinking: 'thought', thinkingSignature: 'private-signature' }]);
    message.usage.input = 100000;
    const { items } = summarizeContextItems([message]);
    expect(items[0]).toMatchObject({
      kind: 'reasoning',
      encryptedChars: 17,
      content: 'thought',
      partTokens: { reasoning: 0 },
    });
    expect(items[0].tokens).toBe(items[0].partTokens.envelope);
    expect(JSON.stringify(items)).not.toContain('private-signature');
  });

  it('marks tool results cleared by compact and counts literal image markers as text', () => {
    const { items, clearedResults, imageCount } = summarizeContextItems([
      user('[Image]'),
      toolResult('call-1', 'read', '[Old tool result content cleared during compact]'),
    ]);
    expect(items[1].cleared).toBe(true);
    expect(clearedResults).toBe(1);
    expect(imageCount).toBe(0);
    expect(items[0].partTokens.user).toBe(estimateTextTokens('[Image]'));
  });
});
