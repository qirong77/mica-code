import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openUserDatabase, type SessionDatabase } from './index.js';

const roots: string[] = [];
const databases: SessionDatabase[] = [];

afterEach(async () => {
  for (const db of databases.splice(0)) db.close();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'mica-session-meta-'));
  roots.push(root);
  const db = await openUserDatabase(root, 'user-1');
  databases.push(db);
  db.sessions.createSession({ id: 's' });
  const lease = db.sessions.acquireLease('s', 'writer');
  let revision = 0;
  const checkpoint = (metadata: Record<string, unknown>, usage: Record<string, unknown>[] = []) =>
    db.sessions.checkpointSession(
      's',
      {
        leaseId: lease.id,
        expectedRevision: revision++,
        keepMessages: 0,
        messages: [],
        metadata,
        usage: usage as never,
      },
      '',
    );
  return { db, checkpoint };
}

describe('session meta context usage', () => {
  it('reports the compacted baseline instead of the last request before it', async () => {
    const { db, checkpoint } = await fixture();
    const first = checkpoint({ codecVersion: 1 }, [
      { idempotencyKey: 'usage-1', totalTokens: 300_000, createdAt: new Date('2026-12-01T10:00:00Z').getTime() },
    ]);
    const usageId = first.usageEvents.at(-1)!.idempotencyKey;
    checkpoint({
      codecVersion: 1,
      lastUsageKey: usageId,
      displayUsage: { totalTokens: 60_000, messageCount: 12, compactedAt: '2026-12-01T10:05:00.000Z', usageId },
    });

    expect(db.sessions.getSessionMeta('s')).toMatchObject({
      contextUsage: { totalTokens: 60_000, estimated: true },
      lastUsage: { usageId, totalTokens: 300_000 },
    });
  });

  it('hands back to a newer receipt once a request ran after the compaction', async () => {
    const { db, checkpoint } = await fixture();
    checkpoint({ codecVersion: 1 });
    const compacted = checkpoint(
      {
        codecVersion: 1,
        displayUsage: { totalTokens: 60_000, messageCount: 12, compactedAt: '2026-12-01T10:05:00.000Z', usageId: null },
      },
      [{ idempotencyKey: 'usage-2', totalTokens: 90_000, createdAt: new Date('2026-12-01T10:10:00Z').getTime() }],
    );
    const usageId = compacted.usageEvents.at(-1)!.idempotencyKey;
    checkpoint({ codecVersion: 1, lastUsageKey: usageId });

    expect(db.sessions.getSessionMeta('s')).toMatchObject({
      contextUsage: { totalTokens: 90_000, estimated: true },
      lastUsage: { usageId, totalTokens: 90_000 },
    });
  });

  it('ignores a display usage written without a readable compact time', async () => {
    const { db, checkpoint } = await fixture();
    checkpoint({ codecVersion: 1, displayUsage: { totalTokens: 60_000 } }, [
      { idempotencyKey: 'usage-3', totalTokens: 300_000, createdAt: new Date('2026-12-01T10:00:00Z').getTime() },
    ]);

    expect(db.sessions.getSessionMeta('s')).toMatchObject({
      contextUsage: { totalTokens: 300_000, estimated: true },
    });
  });

  it('uses the snapshot receipt, not a later helper request recorded on the same session', async () => {
    const { db, checkpoint } = await fixture();
    const main = checkpoint({ codecVersion: 1 }, [
      { idempotencyKey: 'main-usage', totalTokens: 120_000, createdAt: new Date('2026-12-01T10:00:00Z').getTime() },
    ]);
    const mainUsageId = main.usageEvents.at(-1)!.idempotencyKey;
    // 同一次落盘里还有一条辅助请求的记账，它的 sequence 更大、量却只代表那次小请求。
    checkpoint(
      {
        codecVersion: 1,
        lastUsageKey: mainUsageId,
        displayUsage: {
          totalTokens: 60_000,
          messageCount: 12,
          compactedAt: '2026-12-01T10:05:00.000Z',
          usageId: mainUsageId,
        },
      },
      [
        {
          idempotencyKey: 'helper-usage',
          totalTokens: 1_300,
          createdAt: new Date('2026-12-01T10:06:00Z').getTime(),
        },
      ],
    );

    expect(db.sessions.getSessionMeta('s')).toMatchObject({
      contextUsage: { totalTokens: 60_000, estimated: true },
      lastUsage: { usageId: mainUsageId, totalTokens: 120_000 },
    });
  });
});
