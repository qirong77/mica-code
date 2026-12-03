import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openUserDatabase, ObjectStore } from '../storage/index.js';
import { AccountObjects } from './account-objects.js';
import { StorageRepositoryAdapter } from './storage-adapter.js';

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
});
