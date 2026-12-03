import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openUserDatabase } from './connection.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('account stats projection', () => {
  it('aggregates session and detached usage without returning raw receipts', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mica-account-stats-'));
    roots.push(root);
    const db = await openUserDatabase(root, 'user-1');
    try {
      db.sessions.createSession({
        id: 'session-1',
        title: 'Stats',
        cwd: '/work/project',
        metadata: { model: 'fallback-model', providerId: 'provider-a', turnState: 'completed' },
      });
      db.sessions.recordAccountUsage('session-1', {
        idempotencyKey: 'main-1',
        providerId: 'provider-a',
        model: 'model-a',
        inputTokens: 100,
        cachedInputTokens: 40,
        outputTokens: 20,
        durationMs: 2000,
        firstTokenMs: 300,
        responseWaitMs: 500,
        createdAt: new Date(2026, 11, 3, 10).getTime(),
      });
      db.sessions.recordAccountUsage(null, {
        idempotencyKey: 'plugin-1',
        source: 'plugin',
        pluginId: 'memory',
        purpose: 'curate',
        cwd: '/work/project',
        model: 'model-b',
        inputTokens: 30,
        outputTokens: 10,
        createdAt: new Date(2026, 11, 3, 11).getTime(),
      });

      const stats = db.sessions.accountStats();
      expect(stats.sessions).toHaveLength(2);
      const session = stats.sessions.find((row) => row.id === 'session-1');
      const ledger = stats.sessions.find((row) => row.ledger);
      expect(session).toMatchObject({ requests: 1, inputTokens: 100, outputTokens: 20, totalTokens: 120 });
      expect(session?.days[0]?.sources[0]).toMatchObject({ kind: 'main', id: 'main', requests: 1 });
      expect(ledger).toMatchObject({ cwd: '/work/project', requests: 1, totalTokens: 40 });
      expect(ledger?.days[0]?.sources[0]).toMatchObject({
        kind: 'plugin',
        id: 'memory',
        purposes: ['curate'],
      });
      expect(db.sessions.getSessionMeta('session-1')).toMatchObject({
        id: 'session-1',
        model: 'fallback-model',
        providerId: 'provider-a',
        messageCount: 0,
        contextUsage: { totalTokens: 120, estimated: true },
        lastUsage: { usageId: expect.any(String), totalTokens: 120 },
      });
      expect(JSON.stringify(stats)).not.toContain('idempotencyKey');
    } finally {
      db.close();
    }
  });
});
