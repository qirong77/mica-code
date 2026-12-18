import { afterEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openUserDatabase } from './index';
import { applyMigrations, rollbackThreadsSchema, SCHEMA_VERSION } from './schema';
import { ThreadRevisionConflictError } from './threads';

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));
async function db() {
  const root = await mkdtemp(join(tmpdir(), 'mica-threads-'));
  roots.push(root);
  return openUserDatabase(root, 'u');
}

const demo = { version: 1 as const, files: { 'thread.md': '# 演示\n\n## 要干什么\n做点事\n', 'meta.json': '{}\n' } };

describe('app-level thread documents storage', () => {
  it('creates a new thread at revision 1, updates with CAS and lists newest first', async () => {
    const database = await db();
    expect(await database.threads.getThread('demo')).toBeNull();
    const first = await database.threads.putThread('demo', demo, 0);
    expect(first.revision).toBe(1);
    expect((await database.threads.getThread('demo'))?.document).toEqual(demo);
    const second = await database.threads.putThread('demo', { ...demo, files: { ...demo.files, 'records/a.md': 'x' } }, 1);
    expect(second.revision).toBe(2);
    expect(() => database.threads.putThread('demo', demo, 1)).toThrow(ThreadRevisionConflictError);
    await database.threads.putThread('other', demo);
    expect((await database.threads.listThreads()).map((t) => t.id).sort()).toEqual(['demo', 'other']);
    expect(database.sessions.listChanges().filter((c) => c.entityType === 'thread')).toHaveLength(3);
    database.close();
  });

  it('deletes with expectedRevision and survives reopen', async () => {
    const first = await db();
    await first.threads.putThread('demo', demo);
    await first.threads.putThread('keep', demo);
    expect(() => first.threads.deleteThread('demo', 3)).toThrow(ThreadRevisionConflictError);
    expect(first.threads.deleteThread('demo', 1)).toEqual({ id: 'demo', deleted: true });
    expect(first.threads.getThread('demo')).toBeNull();
    const path = first.path;
    first.close();
    const second = await openUserDatabase(join(path, '../..', '..'), 'u');
    expect((await second.threads.getThread('keep'))?.revision).toBe(1);
    second.close();
  });

  it('rolls back to schema v15 and re-applies v16 without losing the table', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mica-threads-'));
    roots.push(root);
    const opened = await openUserDatabase(root, 'u');
    const path = opened.path;
    await opened.threads.putThread('demo', demo);
    expect(SCHEMA_VERSION).toBe(16);
    opened.close();

    const database = new Database(path, { strict: true });
    expect(database.query<{ version: number }, []>('SELECT MAX(version) AS version FROM schema_migrations').get()?.version).toBe(16);
    rollbackThreadsSchema(database, 15);
    expect(database.query<{ version: number }, []>('SELECT MAX(version) AS version FROM schema_migrations').get()?.version).toBe(15);
    applyMigrations(database);
    expect(database.query<{ version: number }, []>('SELECT MAX(version) AS version FROM schema_migrations').get()?.version).toBe(16);
    expect(database.query<{ id: string }, []>('SELECT id FROM threads').all()).toEqual([{ id: 'demo' }]);
    database.close();
  });
});
