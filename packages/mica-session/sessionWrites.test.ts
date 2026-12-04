import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { closeLocalSessionDatabase, localSessionDatabasePath } from './localSqliteStore.js';
import { readSessionWrites, recordSessionWrite } from './sessionWrites.js';

const homes: string[] = [];

function tempDatabase(): { home: string; databasePath: string } {
  const home = mkdtempSync(join(tmpdir(), 'mica-writes-'));
  homes.push(home);
  return { home, databasePath: localSessionDatabasePath(home) };
}

afterEach(() => {
  for (const home of homes.splice(0)) {
    closeLocalSessionDatabase(localSessionDatabasePath(home));
    rmSync(home, { recursive: true, force: true });
  }
});

describe('session write ledger', () => {
  it('records absolute paths per session and reads them back in order', () => {
    const { databasePath } = tempDatabase();
    recordSessionWrite('sess-a', ['/repo/a.ts', '/repo/b.ts'], { databasePath });
    recordSessionWrite('sess-a', ['/repo/a.ts'], { databasePath });

    expect(readSessionWrites('sess-a', { databasePath }).map((record) => record.path)).toEqual([
      '/repo/a.ts',
      '/repo/b.ts',
      '/repo/a.ts',
    ]);
    expect(readSessionWrites('sess-b', { databasePath })).toEqual([]);
  });

  it('keeps path order but drops duplicates inside one call', () => {
    const { databasePath } = tempDatabase();
    recordSessionWrite('sess-a', ['/repo/a.ts', '/repo/a.ts', ''], { databasePath });
    expect(readSessionWrites('sess-a', { databasePath }).map((record) => record.path)).toEqual(['/repo/a.ts']);
  });

  it('filters by time so a peer turn only sees what it wrote after it started', () => {
    const { databasePath } = tempDatabase();
    recordSessionWrite('sess-a', ['/repo/old.ts'], { databasePath, at: new Date('2026-11-05T01:00:00Z') });
    recordSessionWrite('sess-a', ['/repo/new.ts'], { databasePath, at: new Date('2026-11-05T03:00:00Z') });
    expect(
      readSessionWrites('sess-a', { databasePath, since: new Date('2026-11-05T02:00:00Z') }).map(
        (record) => record.path,
      ),
    ).toEqual(['/repo/new.ts']);
  });

  it('keeps only the newest entries when a limit is given', () => {
    const { databasePath } = tempDatabase();
    for (const name of ['a', 'b', 'c']) recordSessionWrite('sess-a', [`/repo/${name}.ts`], { databasePath });
    expect(readSessionWrites('sess-a', { databasePath, limit: 2 }).map((record) => record.path)).toEqual([
      '/repo/b.ts',
      '/repo/c.ts',
    ]);
  });

  it('keeps the most recent 200 attribution rows in the database', () => {
    const { home, databasePath } = tempDatabase();
    const paths = Array.from({ length: 250 }, (_, i) => `/repo/${i}.ts`);
    recordSessionWrite('sess-a', paths, { databasePath });
    expect(readSessionWrites('sess-a', { databasePath }).map(({ path }) => path)).toEqual(paths.slice(50));
    expect(readdirSync(home).every((file) => file.startsWith('session.sqlite3'))).toBe(true);
  });

  it('never throws when the database cannot be read or written', () => {
    const { databasePath } = tempDatabase();
    writeFileSync(databasePath, 'not a database', 'utf8');
    expect(() => recordSessionWrite('sess-a', ['/repo/a.ts'], { databasePath })).not.toThrow();
    expect(readSessionWrites('sess-a', { databasePath })).toEqual([]);
  });
});
