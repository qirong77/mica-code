import { describe, expect, it, vi } from 'vitest';
import type { AgentRuntimeSnapshot } from '../agent/AgentRuntime.js';

const baseSnapshot: AgentRuntimeSnapshot = {
  providerId: 'test',
  protocol: 'openai_responses',
  model: 'm',
  effort: 'none',
  role: 'default',
  messages: [],
  usageHistory: [],
  lastUsage: undefined,
  messageFormat: 'pi-ai-v1',
};

describe('SessionController session id binding', () => {
  it('feeds the live current session id to the agent and follows new sessions', async () => {
    const { SessionController } = await import('./SessionController.js');
    let resolveSessionId: (() => string | undefined) | undefined;
    const bindSessionId = vi.fn((resolve: () => string | undefined) => {
      resolveSessionId = resolve;
    });
    const controller = new SessionController({
      agent: {
        getSnapshot: () => baseSnapshot,
        loadSnapshot: vi.fn(),
        reloadConfig: vi.fn(),
        bindSessionId,
        toConversationMessages: () => [],
      },
      store: {
        list: () => [],
        listRecent: () => [],
        delete: () => false,
        load: () => null,
        save: vi.fn(),
      },
      config: { apply: () => undefined },
      ui: { restore: vi.fn() },
    });
    expect(bindSessionId).toHaveBeenCalledOnce();
    const first = controller.getCurrentSessionId();
    expect(resolveSessionId?.()).toBe(first);
    controller.startNewSession();
    const second = controller.getCurrentSessionId();
    expect(second).not.toBe(first);
    expect(resolveSessionId?.()).toBe(second);
  });
});
