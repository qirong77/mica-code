import { describe, expect, it } from 'vitest';
import type { PersistedSession, SessionStoreLike, SessionSummary } from '@packages/mica-session/index.js';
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

describe('listPluginHistoricalSessions', () => {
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
});
