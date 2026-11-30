import { describe, expect, it } from 'vitest';
import { activeDisplayUsage, currentContextUsage, rewrittenContextUsage } from './contextUsage.js';
import { estimateContextTokens, estimateTextTokens } from './tokenEstimate.js';
import { assistant, text, toolResult, user } from './testFixtures.js';

const reply = assistant([text('long answer '.repeat(2400))]);
Object.assign(reply.usage, { input: 700, cacheRead: 200, cacheWrite: 100, output: 4000, totalTokens: 5000 });
const receipt = {
  messageCount: 1,
  model: 'resolved-billing-model',
  responseTimestamp: reply.timestamp,
  inputTokens: 1000,
  outputTokens: 4000,
  totalTokens: 5000,
  cachedInputTokens: 200,
  usageId: 'first',
  occurredAt: '2026-01-01T00:00:00Z',
};
const snapshot = {
  model: reply.model,
  providerId: reply.provider,
  messages: [user('request'), reply],
  lastUsage: receipt,
};

describe('current context', () => {
  it('counts a completed response once and estimates only entries beyond it', () => {
    expect(currentContextUsage(snapshot)).toEqual({ totalTokens: 5000, estimated: false });
    const tail = toolResult('id', 'read_file', '新的工具输出'.repeat(100));
    expect(currentContextUsage({ ...snapshot, messages: [...snapshot.messages, tail] })).toEqual({
      totalTokens: 5000 + estimateContextTokens([tail]),
      estimated: true,
    });
  });

  it('invalidates receipts on a model switch, a rollback or an unrelated reply at the same position', () => {
    const changed = { ...snapshot, systemPrompt: 'system', lastToolSchemas: { tools: [{ tokens: 123 }] } };
    for (const candidate of [
      { ...changed, model: 'another' },
      { ...changed, messages: [snapshot.messages[0]] },
      { ...changed, messages: [snapshot.messages[0], { ...reply, timestamp: reply.timestamp + 1 }] },
    ]) {
      expect(currentContextUsage(candidate)).toEqual({
        totalTokens: estimateContextTokens(candidate.messages) + estimateTextTokens('system') + 123,
        estimated: true,
      });
    }
  });

  it('resolves equal timestamps by receipt identity and extends a compacted prefix', () => {
    const display = { ...rewrittenContextUsage(210, 2, receipt), compactedAt: receipt.occurredAt };
    expect(currentContextUsage({ ...snapshot, displayUsage: display })).toEqual({ totalTokens: 210, estimated: true });
    const extra = user('after compact');
    expect(
      currentContextUsage({ ...snapshot, messages: [...snapshot.messages, extra], displayUsage: display }).totalTokens,
    ).toBe(210 + estimateContextTokens([extra]));
    const lastUsage = { ...receipt, usageId: 'next' };
    expect(activeDisplayUsage(display, lastUsage)).toBeUndefined();
    expect(currentContextUsage({ ...snapshot, displayUsage: display, lastUsage })).toEqual({
      totalTokens: 5000,
      estimated: false,
    });
    expect(activeDisplayUsage(rewrittenContextUsage(210, 2, undefined), lastUsage)).toBeUndefined();
    expect(currentContextUsage({ ...snapshot, messages: [], displayUsage: display }).totalTokens).toBe(0);
  });
});
