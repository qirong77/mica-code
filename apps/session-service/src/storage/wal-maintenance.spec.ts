import { afterEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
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

describe('WAL checkpoint maintenance', () => {
  it('keeps a forced truncate bounded while a read snapshot still needs the WAL', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mica-wal-'));
    roots.push(root);
    const db = await openUserDatabase(root, 'user-1');
    databases.push(db);
    db.sessions.createSession({ id: 's' });

    // The reader pins a snapshot here, before the write below adds WAL frames.
    // This is what a long diagnostic query used to do on the production file.
    const reader = new Database(db.path, { readonly: true });
    try {
      reader.exec('BEGIN');
      reader.query('SELECT COUNT(*) AS n FROM sessions').get();

      const lease = db.sessions.acquireLease('s', 'writer');
      db.sessions.checkpointSession('s', {
        leaseId: lease.id,
        expectedRevision: 0,
        keepMessages: 0,
        messages: [{ role: 'user', parts: [{ partType: 'text', inlinePayload: 'x'.repeat(200_000) }] }],
      }, '');

      // Without the bounded budget this call blocks for the connection's 15s
      // busy_timeout, parking the only writer (and every queued write) behind it.
      const started = performance.now();
      const forced = db.checkpointWal('TRUNCATE', { busyTimeoutMs: 0 });
      const elapsed = performance.now() - started;
      expect(forced.busy).toBeGreaterThan(0);
      expect(elapsed).toBeLessThan(500);

      reader.exec('COMMIT');
    } finally {
      reader.close();
    }

    // Once the reader lets go, the same pass completes and frees the WAL.
    const done = db.checkpointWal('TRUNCATE', { busyTimeoutMs: 0 });
    expect(done.busy).toBe(0);
    expect(db.checkpointWal().log).toBe(0);
  });
});
