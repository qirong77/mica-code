import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { closeLocalSessionDatabase } from './localSqliteStore.js';
import { acquireSessionTurnLease, localSessionDatabasePath, readLocalLiveTurn } from './sessionStore.js';

it('stores only bounded live display behind the owning lease and clears it on release', () => {
  const home = mkdtempSync(join(tmpdir(), 'mica-session-live-'));
  const path = localSessionDatabasePath(home);
  const lease = acquireSessionTurnLease('session', join(home, 'sessions'))!;
  const base = { baseRevision: 1, savedRevision: 2, text: 'hello', activity: [] };
  try {
    expect(readLocalLiveTurn('session', path)).toBeNull();
    lease.publishLive(base);
    expect(readLocalLiveTurn('session', path)).toMatchObject({ ...base, sequence: 1 });
    lease.publishLive({ ...base, text: '你'.repeat(512 * 1024) });
    expect(readLocalLiveTurn('session', path)).toMatchObject({ ...base, sequence: 1 });
    lease.publishLive({ ...base, text: 'next' });
    expect(readLocalLiveTurn('session', path)).toMatchObject({ text: 'next', sequence: 2 });
    lease.release();
    lease.publishLive(base);
    expect(readLocalLiveTurn('session', path)).toBeNull();
    expect(readdirSync(home).every((file) => file.startsWith('session.sqlite3'))).toBe(true);
  } finally {
    lease.release();
    closeLocalSessionDatabase(path);
    rmSync(home, { recursive: true, force: true });
  }
});
