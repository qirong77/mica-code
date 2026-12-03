import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { closeLocalSessionDatabase, localSessionDatabasePath } from './localSqliteStore.js';
import { readSessionWrites, recordSessionWrite, sessionWritesPath } from './sessionWrites.js';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(resolve(tmpdir(), 'mica-writes-'));
  dirs.push(dir);
  return resolve(dir, 'sessions');
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    closeLocalSessionDatabase(localSessionDatabasePath(dir));
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('session write ledger', () => {
  it('records absolute paths per session and reads them back in order', () => {
    const sessionDir = tempDir();
    recordSessionWrite('sess-a', ['/repo/a.ts', '/repo/b.ts'], { sessionDir });
    recordSessionWrite('sess-a', ['/repo/a.ts'], { sessionDir });

    const records = readSessionWrites('sess-a', { sessionDir });
    expect(records.map((record) => record.path)).toEqual(['/repo/a.ts', '/repo/b.ts', '/repo/a.ts']);
    // Different session is a different ledger: attribution must never leak across them.
    expect(readSessionWrites('sess-b', { sessionDir })).toEqual([]);
  });

  it('keeps path order but drops duplicates inside one call', () => {
    const sessionDir = tempDir();
    recordSessionWrite('sess-a', ['/repo/a.ts', '/repo/a.ts', ''], { sessionDir });
    expect(readSessionWrites('sess-a', { sessionDir }).map((record) => record.path)).toEqual(['/repo/a.ts']);
  });

  it('filters by time so a peer turn only sees what it wrote after it started', () => {
    const sessionDir = tempDir();
    recordSessionWrite('sess-a', ['/repo/old.ts'], { sessionDir, at: new Date('2026-11-05T01:00:00Z') });
    recordSessionWrite('sess-a', ['/repo/new.ts'], { sessionDir, at: new Date('2026-11-05T03:00:00Z') });

    const recent = readSessionWrites('sess-a', { sessionDir, since: new Date('2026-11-05T02:00:00Z') });
    expect(recent.map((record) => record.path)).toEqual(['/repo/new.ts']);
  });

  it('keeps only the newest entries when a limit is given', () => {
    const sessionDir = tempDir();
    for (const name of ['a', 'b', 'c']) recordSessionWrite('sess-a', [`/repo/${name}.ts`], { sessionDir });
    expect(readSessionWrites('sess-a', { sessionDir, limit: 2 }).map((record) => record.path)).toEqual([
      '/repo/b.ts',
      '/repo/c.ts',
    ]);
  });

  it('keeps the most recent 200 attribution rows in the database, without a lock directory', () => {
    const sessionDir = tempDir();
    const paths = Array.from({ length: 250 }, (_, i) => `/repo/${i}.ts`);
    recordSessionWrite('sess-a', paths, { sessionDir });
    expect(readSessionWrites('sess-a', { sessionDir }).map(({ path }) => path)).toEqual(paths.slice(50));
    expect(readdirSync(resolve(sessionDir, '..')).every((file) => file.startsWith('session.sqlite3'))).toBe(true);
    expect(sessionWritesPath('sess-a', sessionDir)).toBe(resolve(sessionDir, '../session.sqlite3'));
  });

  it('never throws when the ledger cannot be written', () => {
    const sessionDir = tempDir();
    writeFileSync(sessionWritesPath('sess-a', sessionDir), 'not a database', 'utf8');
    expect(() => recordSessionWrite('sess-a', ['/repo/a.ts'], { sessionDir })).not.toThrow();
    expect(readSessionWrites('sess-a', { sessionDir })).toEqual([]);
  });
});
