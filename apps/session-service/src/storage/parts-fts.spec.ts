import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openUserDatabase } from './index';
import { FTS_MAX_TEXT_CHARS, indexedText } from './parts-fts';
import { indexBatch } from './fts-schedule.js';
import { rollbackFtsSchema } from './schema';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function database(): Promise<Awaited<ReturnType<typeof openUserDatabase>>> {
  const root = await mkdtemp(join(tmpdir(), 'mica-parts-fts-'));
  roots.push(root);
  return openUserDatabase(root, 'user-1');
}

function count(path: string, table: string): number {
  const probe = new Database(path, { readonly: true });
  try {
    return (probe.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  } finally {
    probe.close();
  }
}

describe('parts FTS queue', () => {
  it('leaves a foreground window after a slow batch and recovers after a cheap probe', () => {
    expect(indexBatch(0, 800, 150, 416)).toBeUndefined();
    expect(indexBatch(0, 800, 420, 416)?.maxJobs).toBe(1);
    expect(indexBatch(0, 800, 150, 9)?.maxJobs).toBe(16);
    expect(indexBatch(0, 800, 1000, 3000)?.maxJobs).toBe(1);
  });

  it('yields to foreground work and bounds progress under continuous load', async () => {
    expect(indexBatch(2, 500, 1999)).toBeUndefined();
    expect(indexBatch(0, 99, 500)).toBeUndefined();
    expect(indexBatch(1, 0, 2000)?.maxJobs).toBe(1);
    expect(indexBatch(0, 0, 2000)?.maxJobs).toBe(1);
    expect(indexBatch(0, 150, 500)?.maxJobs).toBe(4);
    expect(indexBatch(0, 800, 500)?.maxJobs).toBe(16);
    const db = await database();
    try {
      db.sessions.createSession({ id: 's' });
      const message = db.sessions.appendMessage('s', { role: 'user' });
      for (let i = 0; i < 3; i++) db.sessions.appendPart(message.id, { partType: 'text', inlinePayload: 'line' });
      expect(db.drainSearchIndex({ maxMs: 0 })).toEqual({ applied: 1, bytes: 4, hasMore: true });
      expect(count(db.path, 'parts_fts_queue')).toBe(2);
      expect(db.drainSearchIndex()).toEqual({ applied: 2, bytes: 8, hasMore: false });
    } finally {
      db.close();
    }
  });

  it('defers inserts to the bounded drain instead of the write transaction', async () => {
    const db = await database();
    try {
      db.sessions.createSession({ id: 's' });
      const message = db.sessions.appendMessage('s', { id: 'm', role: 'user' }, 0);
      db.sessions.appendPart(message.id, { id: 'p', partType: 'text', inlinePayload: 'queued needle' }, 1);

      expect(count(db.path, 'parts_fts')).toBe(0);
      expect(count(db.path, 'parts_fts_queue')).toBe(1);

      expect(db.drainSearchIndex()).toMatchObject({ applied: 1, hasMore: false });
      expect(count(db.path, 'parts_fts')).toBe(1);
      expect(count(db.path, 'parts_fts_queue')).toBe(0);
      expect((await db.sessions.searchContents('needle', 10)).hits).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it('replaces the indexed text when a part is updated and removes it on delete', async () => {
    const db = await database();
    try {
      db.sessions.createSession({ id: 's' });
      const message = db.sessions.appendMessage('s', { id: 'm', role: 'user' }, 0);
      db.sessions.appendPart(message.id, { id: 'p', partType: 'text', inlinePayload: 'old needle' }, 1);
      db.drainSearchIndex();
      expect((await db.sessions.searchContents('old', 10)).hits).toHaveLength(1);

      const writer = new Database(db.path);
      try {
        writer.query("UPDATE parts SET inline_payload='new needle' WHERE id='p'").run();
      } finally {
        writer.close();
      }
      db.drainSearchIndex();
      expect((await db.sessions.searchContents('new', 10)).hits).toHaveLength(1);
      expect((await db.sessions.searchContents('old', 10)).hits).toHaveLength(0);

      const deleter = new Database(db.path);
      try {
        deleter.query("DELETE FROM parts WHERE id='p'").run();
      } finally {
        deleter.close();
      }
      // The queued FTS row may still exist, but a deleted part must stop
      // matching immediately rather than waiting for maintenance.
      expect((await db.sessions.searchContents('new', 10)).hits).toHaveLength(0);
      db.drainSearchIndex();
      expect((await db.sessions.searchContents('new', 10)).hits).toHaveLength(0);
      expect(count(db.path, 'parts_fts_map')).toBe(0);
    } finally {
      db.close();
    }
  });

  it('collapses an insert followed by a delete before the batch runs', async () => {
    const db = await database();
    try {
      db.sessions.createSession({ id: 's' });
      const message = db.sessions.appendMessage('s', { id: 'm', role: 'user' }, 0);
      db.sessions.appendPart(message.id, { id: 'p', partType: 'text', inlinePayload: 'transient needle' }, 1);
      const writer = new Database(db.path);
      try {
        writer.query("DELETE FROM parts WHERE id='p'").run();
      } finally {
        writer.close();
      }
      expect(db.drainSearchIndex()).toMatchObject({ applied: 1, hasMore: false });
      expect(count(db.path, 'parts_fts')).toBe(0);
      expect((await db.sessions.searchContents('needle', 10)).hits).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it('caps indexed text and keeps both ends searchable', async () => {
    const payload = `headtoken ${'x'.repeat(20_000)} middletoken ${'y'.repeat(20_000)} tailtoken`;
    const text = indexedText(payload);
    expect(text.length).toBeLessThanOrEqual(FTS_MAX_TEXT_CHARS + 3);
    expect(text.startsWith('headtoken')).toBe(true);
    expect(text.endsWith('tailtoken')).toBe(true);

    const db = await database();
    try {
      db.sessions.createSession({ id: 's' });
      const message = db.sessions.appendMessage('s', { id: 'm', role: 'user' }, 0);
      db.sessions.appendPart(message.id, { id: 'p', partType: 'tool_result', inlinePayload: payload }, 1);
      db.drainSearchIndex();
      expect((await db.sessions.searchContents('headtoken', 10)).hits).toHaveLength(1);
      expect((await db.sessions.searchContents('tailtoken', 10)).hits).toHaveLength(1);
      expect((await db.sessions.searchContents('middletoken', 10)).hits).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it('indexes the bounded preview stored for an object-backed part', async () => {
    const db = await database();
    try {
      db.sessions.createSession({ id: 's' });
      const message = db.sessions.appendMessage('s', { id: 'm', role: 'tool' }, 0);
      db.sessions.appendPart(
        message.id,
        {
          id: 'object-part',
          partType: 'tool_result',
          objectHash: 'a'.repeat(64),
          byteSize: 200_000,
          searchText: 'head command needle … tail error needle',
        },
        1,
      );
      db.drainSearchIndex();
      expect((await db.sessions.searchContents('command needle', 10)).hits).toHaveLength(1);
      expect((await db.sessions.searchContents('tail error', 10)).hits).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it('leaves later jobs queued when a batch hits its byte budget', async () => {
    const db = await database();
    try {
      db.sessions.createSession({ id: 's' });
      const message = db.sessions.appendMessage('s', { id: 'm', role: 'user' }, 0);
      for (let index = 0; index < 6; index += 1) {
        db.sessions.appendPart(
          message.id,
          { id: `p${index}`, partType: 'text', inlinePayload: `needle-${index} ${'x'.repeat(1024)}` },
          index + 1,
        );
      }
      const first = db.drainSearchIndex({ maxJobs: 2, maxBytes: 4096 });
      expect(first.applied).toBe(2);
      expect(first.hasMore).toBe(true);
      expect(count(db.path, 'parts_fts_queue')).toBe(4);
      let drained = 0;
      for (let guard = 0; guard < 10; guard += 1) {
        const result = db.drainSearchIndex({ maxJobs: 2, maxBytes: 4096 });
        drained += result.applied;
        if (!result.hasMore) break;
      }
      expect(drained).toBe(4);
      expect(count(db.path, 'parts_fts_queue')).toBe(0);
    } finally {
      db.close();
    }
  });

  it('does not let a free delete consume the slot before the first large upsert', async () => {
    const db = await database();
    try {
      db.sessions.createSession({ id: 's' });
      const message = db.sessions.appendMessage('s', { id: 'm', role: 'tool' }, 0);
      db.sessions.appendPart(
        message.id,
        { id: 'short', partType: 'text', inlinePayload: 'short' },
        1,
      );
      db.sessions.appendPart(
        message.id,
        {
          id: 'large',
          partType: 'tool_result',
          objectHash: 'b'.repeat(64),
          byteSize: 70_000,
          searchText: `large-preview-needle ${'x'.repeat(10_000)}`,
        },
        2,
      );
      const raw = new Database(db.path);
      try {
        raw.exec(`
          DELETE FROM parts WHERE id = 'short';
          UPDATE parts_fts_queue SET queued_at = CASE op WHEN 'delete' THEN 1 ELSE 2 END;
        `);
      } finally {
        raw.close();
      }

      expect(db.drainSearchIndex({ maxJobs: 16, maxBytes: 8192 })).toMatchObject({
        applied: 2,
        hasMore: false,
      });
      expect((await db.sessions.searchContents('large-preview-needle', 10)).hits).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it('upgrades a v11 database without losing already indexed rows', async () => {
    const db = await database();
    db.sessions.createSession({ id: 's' });
    const message = db.sessions.appendMessage('s', { id: 'm', role: 'user' }, 0);
    db.sessions.appendPart(message.id, { id: 'old', partType: 'text', inlinePayload: 'old needle' }, 1);
    db.drainSearchIndex();
    expect((await db.sessions.searchContents('old', 10)).hits).toHaveLength(1);
    db.close();

    // Rewind only the queue half of migration 12, leaving the v11 FTS table
    // and its map in place, then reopen through the real migration path.
    const raw = new Database(db.path);
    try {
      raw.exec(`
        DROP TRIGGER IF EXISTS parts_fts_enqueue_insert;
        DROP TRIGGER IF EXISTS parts_fts_enqueue_delete;
        DROP TRIGGER IF EXISTS parts_fts_enqueue_update;
        DROP TABLE IF EXISTS parts_fts_queue;
        DELETE FROM schema_migrations WHERE version IN (12, 13, 14, 15, 16);
      `);
    } finally {
      raw.close();
    }

    const upgraded = await openUserDatabase(roots.at(-1)!, 'user-1');
    try {
      const next = upgraded.sessions.appendMessage('s', { id: 'm2', role: 'user' }, 2);
      upgraded.sessions.appendPart(next.id, { id: 'new', partType: 'text', inlinePayload: 'new needle' }, 3);
      upgraded.drainSearchIndex();
      expect((await upgraded.sessions.searchContents('old', 10)).hits).toHaveLength(1);
      expect((await upgraded.sessions.searchContents('new', 10)).hits).toHaveLength(1);
    } finally {
      upgraded.close();
    }
  });

  it('rolls v12 back to v11 after flushing queued search updates', async () => {
    const db = await database();
    let raw: Database | undefined;
    try {
      db.sessions.createSession({ id: 's' });
      const message = db.sessions.appendMessage('s', { id: 'm', role: 'user' }, 0);
      db.sessions.appendPart(
        message.id,
        { id: 'queued', partType: 'text', inlinePayload: 'rollback keeps this needle' },
        1,
      );
      db.close();

      raw = new Database(db.path);
      expect(rollbackFtsSchema(raw, 11)).toEqual({ drained: 1 });
      expect(raw.query('SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1').get()).toEqual({
        version: 11,
      });
      expect(
        raw
          .query<{ name: string }, []>(
            "SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name",
          )
          .all()
          .map((row) => row.name),
      ).toEqual(['parts_fts_delete', 'parts_fts_insert', 'parts_fts_update']);

      raw.query("INSERT INTO parts (id, message_id, ordinal, part_type, inline_payload, byte_size) VALUES ('sync', 'm', 2, 'text', 'sync trigger needle', 19)").run();
      expect(
        raw
          .query<{ count: number }, []>(
            "SELECT COUNT(*) AS count FROM parts_fts WHERE parts_fts MATCH 'needle'",
          )
          .get()?.count,
      ).toBe(2);
    } finally {
      raw?.close();
      try {
        db.close();
      } catch {}
    }
  });

  it('rolls v13 back to the v12 queue without discarding queued text', async () => {
    const db = await database();
    let raw: Database | undefined;
    try {
      db.sessions.createSession({ id: 's' });
      const message = db.sessions.appendMessage('s', { id: 'm', role: 'user' }, 0);
      db.sessions.appendPart(
        message.id,
        { id: 'queued', partType: 'text', inlinePayload: 'v12 rollback needle' },
        1,
      );
      db.close();
      raw = new Database(db.path);
      expect(rollbackFtsSchema(raw, 12)).toEqual({ drained: 1 });
      expect(raw.query('SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1').get()).toEqual({
        version: 12,
      });
      expect(
        raw
          .query<{ count: number }, []>(
            "SELECT COUNT(*) AS count FROM parts_fts WHERE parts_fts MATCH 'rollback needle'",
          )
          .get()?.count,
      ).toBe(1);
    } finally {
      raw?.close();
      try {
        db.close();
      } catch {}
    }
  });
});
