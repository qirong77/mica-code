import { describe, expect, it, vi } from 'vitest';
import {
  CloudSessionStore,
  type CloudSessionClient,
  type PersistedSession,
  type SessionStoreLike,
  type SessionSummary,
} from '@packages/mica-session/index.js';
import {
  getPluginHistoricalSession,
  listPluginHistoricalChildren,
  listPluginHistoricalSessions,
} from './pluginSessionHistory.js';

function summary(id: string, updatedAt: string): SessionSummary {
  return {
    id,
    title: id,
    updatedAt,
    cwd: `/tmp/${id}`,
    providerId: 'provider',
    model: 'model',
    uncompleted: false,
    turnState: 'completed',
    hasConversation: true,
    hasUsage: true,
  };
}

function persisted(id: string, updatedAt: string, content: unknown): PersistedSession {
  return {
    ...summary(id, updatedAt),
    createdAt: '2026-12-01T00:00:00.000Z',
    titleSource: 'derived',
    snapshot: {
      role: 'default',
      conversationMessages: content,
    },
  } as unknown as PersistedSession;
}

/** 带 provider 消息的会话：工具调用的参数与结果只存在于这一份里。 */
function persistedWithMessages(
  id: string,
  updatedAt: string,
  conversation: unknown,
  messages: unknown[],
): PersistedSession {
  return {
    ...persisted(id, updatedAt, conversation),
    snapshot: {
      role: 'default',
      conversationMessages: conversation,
      messages,
    },
  } as unknown as PersistedSession;
}

describe('listPluginHistoricalSessions', () => {
  it('projects tool calls (arguments + results) from the provider messages', async () => {
    const session = persistedWithMessages(
      'tools',
      '2026-12-01T10:00:00.000Z',
      [
        { role: 'user', content: '跑一下测试' },
        { role: 'assistant', content: '跑完了' },
      ],
      [
        { role: 'user', content: '跑一下测试' },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: '先看看测试' },
            { type: 'toolCall', id: 'call-1', name: 'run_shell', arguments: { command: 'bun test' } },
            { type: 'toolCall', id: 'call-2', name: 'read_file', arguments: { file_path: 'a.ts' } },
          ],
        },
        {
          role: 'toolResult',
          toolCallId: 'call-1',
          toolName: 'run_shell',
          isError: false,
          durationMs: 1200,
          content: [{ type: 'text', text: '12 passed' }],
        },
        {
          role: 'toolResult',
          toolCallId: 'call-2',
          toolName: 'read_file',
          isError: true,
          content: [
            { type: 'text', text: 'ENOENT' },
            { type: 'image', data: 'base64', mimeType: 'image/png' },
          ],
        },
        { role: 'assistant', content: [{ type: 'text', text: '跑完了' }] },
      ],
    );
    const store = {
      list: () => [summary('tools', session.updatedAt)],
      load: (id: string) => (id === 'tools' ? session : null),
    } as unknown as SessionStoreLike;

    const [projected] = await listPluginHistoricalSessions(store, { limit: 1 });

    expect(projected?.toolCalls).toEqual([
      {
        afterUserMessages: 1,
        name: 'run_shell',
        input: '{"command":"bun test"}',
        result: '12 passed',
        durationMs: 1200,
      },
      {
        // 图片块只留占位：投影里不该出现 base64。
        afterUserMessages: 1,
        name: 'read_file',
        input: '{"file_path":"a.ts"}',
        result: 'ENOENT\n[image]',
        isError: true,
      },
    ]);
  });

  it('leaves toolCalls out when the session never ran a tool', async () => {
    const session = persisted('plain', '2026-12-01T10:00:00.000Z', [{ role: 'user', content: 'hello' }]);
    const store = {
      list: () => [summary('plain', session.updatedAt)],
      load: (id: string) => (id === 'plain' ? session : null),
    } as unknown as SessionStoreLike;

    expect((await listPluginHistoricalSessions(store, { limit: 1 }))[0]).not.toHaveProperty('toolCalls');
  });

  it('returns a bounded, read-only conversation projection with time filters', async () => {
    const entries = new Map([
      [
        'keep',
        persisted('keep', '2026-12-01T10:00:00.000Z', [
          { role: 'system', content: 'hidden' },
          { role: 'user', content: 'hello' },
          { role: 'assistant', content: [{ type: 'text', text: 'world' }, { type: 'image', data: 'hidden' }] },
        ]),
      ],
      ['old', persisted('old', '2026-11-01T10:00:00.000Z', [{ role: 'user', content: 'old' }])],
    ]);
    const store = {
      list: () => [summary('keep', '2026-12-01T10:00:00.000Z'), summary('old', '2026-11-01T10:00:00.000Z')],
      load: (id: string) => entries.get(id) ?? null,
    } as unknown as SessionStoreLike;

    const result = await listPluginHistoricalSessions(store, {
      limit: 10,
      updatedAfter: Date.parse('2026-12-01T00:00:00.000Z'),
    });

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ id: 'keep', cwd: '/tmp/keep', turnState: 'completed' });
    expect(result[0]?.messages).toEqual([
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'world' },
    ]);
  });

  it('clamps an invalid or oversized limit before reading the store', async () => {
    let requested = 0;
    const store = {
      list: (limit?: number) => {
        requested = limit ?? 0;
        return [];
      },
      load: () => null,
    } as unknown as SessionStoreLike;

    await listPluginHistoricalSessions(store, { limit: 1000 });

    expect(requested).toBe(40);
  });

  it('exposes children metadata and one transcript without storage paths', async () => {
    const child = {
      ...summary('child', '2026-12-01T10:00:00.000Z'),
      createdAt: '2026-12-01T09:00:00.000Z',
      parentSessionId: 'parent',
    };
    const session = persisted('child', child.updatedAt, [{ role: 'user', content: 'hello' }]);
    const store = {
      list: () => [child],
      listChildren: () => [child],
      load: (id: string) => (id === child.id ? session : null),
    } as unknown as SessionStoreLike;

    expect(await listPluginHistoricalChildren(store, 'parent')).toEqual([
      expect.objectContaining({ id: 'child', parentSessionId: 'parent' }),
    ]);
    expect(await getPluginHistoricalSession(store, 'child')).toMatchObject({
      id: 'child',
      messages: [{ role: 'user', content: 'hello' }],
    });
  });

  it('reads cloud list entries from the light history projection instead of the full detail', async () => {
    const metadata = {
      codecVersion: 1,
      messageFormat: 'pi-ai-v1',
      providerId: 'test',
      protocol: 'openai',
      model: 'test',
      effort: 'medium',
      role: 'default',
    };
    const history = vi.fn(async (id: string) => ({
      session: { id, revision: 1 },
      metadata,
      messages: [
        { role: 'user', parts: [{ partType: 'text', inlinePayload: 'hello' }] },
        { role: 'assistant', parts: [{ partType: 'text', inlinePayload: 'world' }] },
      ],
      usageEvents: [],
    }));
    const detail = vi.fn(async () => {
      throw new Error('detail must not be used for list reads');
    });
    const client = {
      history,
      detail,
      get: vi.fn(async () => new Uint8Array()),
      list: vi.fn(async () => ({
        sessions: [
          { id: 'a', title: 'a', cwd: '/tmp', createdAt: 1, updatedAt: 2, turnState: 'completed' },
        ],
      })),
    };
    const store = new CloudSessionStore(client as unknown as CloudSessionClient);

    const rows = await listPluginHistoricalSessions(store, { limit: 1 });

    expect(history).toHaveBeenCalledWith('a');
    expect(detail).not.toHaveBeenCalled();
    expect(rows[0]?.messages).toEqual([
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'world' },
    ]);
  });
});
