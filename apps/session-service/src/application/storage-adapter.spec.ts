import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openUserDatabase, ObjectStore } from '../storage/index.js';
import { AccountObjects } from './account-objects.js';
import { StorageRepositoryAdapter } from './storage-adapter.js';
import type { SessionReadRepository } from './read-repository.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('Session Service history projection', () => {
  it('omits provider context and timing telemetry that the transcript does not render', async () => {
    const root = await mkdtemp(join(tmpdir(), 'session-history-'));
    roots.push(root);
    const db = await openUserDatabase(root, 'user');
    try {
      db.sessions.createSession({
        id: 'session-1',
        title: 'History',
        metadata: {
          codecVersion: 1,
          messageFormat: 'pi',
          providerId: 'provider',
          protocol: 'openai_responses',
          model: 'model',
          effort: 'high',
          role: 'default',
          systemPrompt: 'x'.repeat(100_000),
          turnTimings: [
            {
              startedAt: 100,
              endedAt: 250,
              outcome: 'completed',
              segments: Array.from({ length: 100 }, (_, index) => ({ index, detail: 'x'.repeat(100) })),
            },
          ],
        },
      });
      const objects = new AccountObjects(db.sessions, new ObjectStore(root, 'user'));
      const history = await new StorageRepositoryAdapter(db.sessions, objects).sessionHistory('session-1');

      expect(history.session).toMatchObject({ id: 'session-1', title: 'History' });
      expect(history.metadata).toMatchObject({
        providerId: 'provider',
        model: 'model',
        turnTimings: [{ startedAt: 100, endedAt: 250, outcome: 'completed' }],
      });
      expect(history.metadata).not.toHaveProperty('systemPrompt');
      expect((history.session as Record<string, unknown>)).not.toHaveProperty('metadata');
    } finally {
      db.close();
    }
  });

  it('rejects image bytes and accepts only a local-only placeholder', async () => {
    const root = await mkdtemp(join(tmpdir(), 'session-local-media-'));
    roots.push(root);
    const db = await openUserDatabase(root, 'user');
    try {
      db.sessions.createSession({ id: 'images', title: 'Images' });
      const lease = db.sessions.acquireLease('images', 'writer', 30_000);
      const objects = new AccountObjects(db.sessions, new ObjectStore(root, 'user'));
      const adapter = new StorageRepositoryAdapter(db.sessions, objects);
      const base = {
        sessionId: 'images',
        leaseId: lease.id,
        expectedRevision: 0,
        keepMessages: 0,
        metadata: {},
        messages: [
          {
            role: 'user',
            parts: [
              {
                partType: 'image',
                objectHash: 'a'.repeat(64),
                mimeType: 'image/png'
              }
            ]
          }
        ]
      };
      await expect(adapter.checkpoint(base)).rejects.toThrow(/bytes must stay local/);
      await expect(
        adapter.checkpoint({
          ...base,
          messages: [
            {
              role: 'user',
              parts: [
                {
                  partType: 'image',
                  inlinePayload: '',
                  mimeType: 'image/png',
                  metadata: { localOnly: true }
                }
              ]
            }
          ]
        })
      ).resolves.toMatchObject({ revision: 1 });
    } finally {
      db.close();
    }
  });

  it('validates media and lease before staging objects on /append', async () => {
    const root = await mkdtemp(join(tmpdir(), 'session-append-media-'));
    roots.push(root);
    const store = new ObjectStore(root, 'user');
    const db = await openUserDatabase(root, 'user');
    try {
      db.sessions.createSession({ id: 'append-media', title: 'Append media' });
      const lease = db.sessions.acquireLease('append-media', 'writer', 30_000);
      const adapter = new StorageRepositoryAdapter(db.sessions, new AccountObjects(db.sessions, store));
      await adapter.append({
        sessionId: 'append-media',
        leaseId: lease.id,
        expectedRevision: 0,
        message: { id: 'm', role: 'assistant' },
      });
      const part = await adapter.append({
        sessionId: 'append-media',
        leaseId: lease.id,
        expectedRevision: db.sessions.getSession('append-media').contentRevision,
        messageId: 'm',
        part: { partType: 'image', inlinePayload: '', mimeType: 'image/png', metadata: { localOnly: true } },
      });
      expect(part).toMatchObject({ partType: 'image', inlinePayload: '' });
      await expect(
        adapter.append({
          sessionId: 'append-media',
          leaseId: lease.id,
          expectedRevision: db.sessions.getSession('append-media').contentRevision,
          messageId: 'm',
          part: { partType: 'image', objectHash: 'b'.repeat(64), mimeType: 'image/png' },
        }),
      ).rejects.toThrow(/bytes must stay local/);
      await expect(
        adapter.append({
          sessionId: 'append-media',
          leaseId: 'not-the-writer',
          expectedRevision: db.sessions.getSession('append-media').contentRevision,
          messageId: 'm',
          part: { partType: 'text', inlinePayload: 'x'.repeat(70_000) },
        }),
      ).rejects.toThrow();
      expect(await store.listCandidates()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('projects statistics usage without loading transcript messages', async () => {
    const root = await mkdtemp(join(tmpdir(), 'session-usage-'));
    roots.push(root);
    const db = await openUserDatabase(root, 'user');
    try {
      db.sessions.createSession({
        id: 'usage-only',
        title: 'Usage',
        metadata: {
          providerId: 'provider',
          model: 'model',
          effort: 'high',
          role: 'default',
          turnState: 'completed',
          contextWindowSize: 1000,
        },
      });
      db.sessions.recordUsage('usage-only', {
        idempotencyKey: 'usage-1',
        provider: 'provider',
        model: 'model',
        inputTokens: 80,
        cachedInputTokens: 30,
        outputTokens: 20,
        totalTokens: 100,
        createdAt: 1234,
      });
      const objects = new AccountObjects(db.sessions, new ObjectStore(root, 'user'));
      const usage = await new StorageRepositoryAdapter(
        db.sessions,
        objects,
      ).sessionUsage('usage-only');

      expect(usage).toMatchObject({
        id: 'usage-only',
        title: 'Usage',
        providerId: 'provider',
        model: 'model',
        effort: 'high',
        turnState: 'completed',
        usageHistory: [
          {
            usageId: 'usage-1',
            provider: 'provider',
            model: 'model',
            inputTokens: 80,
            cachedInputTokens: 30,
            outputTokens: 20,
            totalTokens: 100,
          },
        ],
      });
      expect(usage).not.toHaveProperty('messages');
    } finally {
      db.close();
    }
  });

  it('coalesces concurrent cold list and stats reads', async () => {
    let releaseList!: () => void;
    let releaseStats!: () => void;
    let listCalls = 0;
    let statsCalls = 0;
    const reads = {
      listSessions: async () => {
        listCalls++;
        await new Promise<void>((resolve) => {
          releaseList = resolve;
        });
        return [];
      },
      liveLeaseSessions: async () => [],
      accountStats: async () => {
        statsCalls++;
        await new Promise<void>((resolve) => {
          releaseStats = resolve;
        });
        return { sessions: [], activity: [], scannedAt: 0 };
      }
    } as unknown as SessionReadRepository;
    const adapter = new StorageRepositoryAdapter({} as never, {} as never, reads);
    const listA = adapter.listSessions({ limit: 10 });
    const listB = adapter.listSessions({ limit: 10 });
    await Promise.resolve();
    expect(listCalls).toBe(1);
    releaseList();
    await expect(Promise.all([listA, listB])).resolves.toEqual([
      { sessions: [], nextCursor: null },
      { sessions: [], nextCursor: null }
    ]);

    const statsA = adapter.statsOverview();
    const statsB = adapter.statsOverview();
    await Promise.resolve();
    expect(statsCalls).toBe(1);
    releaseStats();
    await expect(Promise.all([statsA, statsB])).resolves.toEqual([
      { sessions: [], activity: [], scannedAt: 0 },
      { sessions: [], activity: [], scannedAt: 0 }
    ]);
  });
});
