import { afterEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openUserDatabase } from './connection.js';
import { applyMigrations, rollbackSchema, SCHEMA_VERSION } from './schema.js';

const roots: string[] = [];
const rollbackScript = fileURLToPath(new URL('./schema-rollback.ts', import.meta.url));

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function migratedDatabase() {
  const root = await mkdtemp(join(tmpdir(), 'mica-schema-rollback-'));
  roots.push(root);
  const opened = await openUserDatabase(root, 'u');
  const path = opened.path;
  opened.close();
  const database = new Database(path, { strict: true });
  return { root, path, database };
}

function maxVersion(database: Database): number | null {
  return (
    database
      .query<{ version: number | null }, []>('SELECT MAX(version) AS version FROM schema_migrations')
      .get()?.version ?? null
  );
}

describe('schema rollback', () => {
  it('cascades v16 back to older deployment targets and can re-apply migrations', async () => {
    for (const target of [15, 14, 13, 12, 11] as const) {
      const { database } = await migratedDatabase();
      try {
        expect(maxVersion(database)).toBe(SCHEMA_VERSION);
        expect(rollbackSchema(database, target)).toEqual({ drained: 0 });
        expect(maxVersion(database)).toBe(target);
        expect(
          database
            .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'threads'")
            .get()?.name,
        ).toBe('threads');
        applyMigrations(database);
        expect(maxVersion(database)).toBe(SCHEMA_VERSION);
      } finally {
        database.close();
      }
    }
  });

  it('runs the rollback CLI from v16 and v15 databases to v13/v14', async () => {
    for (const [startVersion, target] of [
      [16, 13],
      [16, 14],
      [15, 13],
    ] as const) {
      const { root, database } = await migratedDatabase();
      let closed = false;
      try {
        if (startVersion === 15) database.query('DELETE FROM schema_migrations WHERE version = 16').run();
        expect(maxVersion(database)).toBe(startVersion);
        database.close();
        closed = true;

        const result = spawnSync(
          process.execPath,
          [rollbackScript, '--data-root', root, '--user-id', 'u', '--target', String(target)],
          { encoding: 'utf8' },
        );
        expect(result.stderr).toBe('');
        expect(result.status).toBe(0);
        expect(JSON.parse(result.stdout.trim())).toMatchObject({ ok: true, toVersion: target });

        const reopened = new Database(join(root, 'users', 'u', 'session.sqlite3'), { strict: true });
        try {
          expect(maxVersion(reopened)).toBe(target);
          expect(
            reopened
              .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'threads'")
              .get()?.name,
          ).toBe('threads');
        } finally {
          reopened.close();
        }
      } finally {
        if (!closed) database.close();
      }
    }
  });
});
