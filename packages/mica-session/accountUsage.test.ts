import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { listLocalAccountUsage, recordLocalAccountUsage } from './accountUsage.js';
import { closeLocalSessionDatabase, localSessionDatabasePath } from './localSqliteStore.js';

const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) {
    closeLocalSessionDatabase(localSessionDatabasePath(home));
    rmSync(home, { recursive: true, force: true });
  }
});

describe('local account usage', () => {
  it('stores plugin receipts idempotently in the shared SQLite database', () => {
    const home = mkdtempSync(join(tmpdir(), 'mica-account-usage-'));
    homes.push(home);
    const databasePath = localSessionDatabasePath(home);
    const entry = {
      id: 'usage-1',
      occurredAt: '2026-12-04T01:02:03.000Z',
      model: 'mock-chat',
      providerId: 'mock',
      provider: 'Mock Provider',
      pluginId: 'commit',
      purpose: 'commit-message',
      cwd: '/repo',
      inputTokens: 12,
      cachedInputTokens: 4,
      outputTokens: 3,
      totalTokens: 15,
      durationMs: 120,
    };

    expect(recordLocalAccountUsage([entry], { databasePath })).toBe(1);
    expect(recordLocalAccountUsage([entry], { databasePath })).toBe(0);
    expect(listLocalAccountUsage({ databasePath })).toEqual([entry]);
    expect(readdirSync(home).sort()).toEqual([
      'session.sqlite3',
      'session.sqlite3-shm',
      'session.sqlite3-wal',
    ]);
  });
});
