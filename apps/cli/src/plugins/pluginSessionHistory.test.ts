import { describe, expect, it } from 'vitest';
import type { PersistedSession, SessionStoreLike, SessionSummary } from '@packages/mica-session/index.js';
import { listPluginHistoricalSessions } from './pluginSessionHistory.js';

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

describe('listPluginHistoricalSessions', () => {
  it('returns a bounded, read-only conversation projection with time filters', () => {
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

    const result = listPluginHistoricalSessions(store, {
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

  it('clamps an invalid or oversized limit before reading the store', () => {
    let requested = 0;
    const store = {
      list: (limit?: number) => {
        requested = limit ?? 0;
        return [];
      },
      load: () => null,
    } as unknown as SessionStoreLike;

    listPluginHistoricalSessions(store, { limit: 1000 });

    expect(requested).toBe(40);
  });
});
