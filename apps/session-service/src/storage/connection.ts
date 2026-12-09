import { Database } from 'bun:sqlite';
import { join, resolve } from 'node:path';
import { applyMigrations } from './schema.js';
import { SqliteRepository, type SessionRepository } from './repository.js';
import { assertUserId, directory } from './paths.js';
import { SqlitePluginDataRepository, type PluginDataRepository } from './plugin-data.js';
import { SqliteSettingsRepository } from './settings.js';
import { SqliteMachineRepository } from './machines.js';
import type { MachineRepository, SettingsRepository } from '../application/ports.js';

export interface SessionDatabase {
  readonly userId: string;
  readonly path: string;
  readonly pageSize: number;
  readonly sessions: SessionRepository;
  readonly pluginData: PluginDataRepository;
  readonly settings: SettingsRepository;
  readonly machines: MachineRepository;
  checkpointWal(mode?: 'PASSIVE' | 'TRUNCATE'): { busy: number; log: number; checkpointed: number };
  close(): void;
}

export function userDatabasePath(dataRoot: string, userId: string): string {
  assertUserId(userId);
  return join(resolve(dataRoot), 'users', userId, 'session.sqlite3');
}

export async function openUserDatabase(dataRoot: string, userId: string): Promise<SessionDatabase> {
  assertUserId(userId);
  const path = join(await directory(dataRoot, ['users', userId], true), 'session.sqlite3');
  const sqlite = new Database(path, { create: true, strict: true });
  try {
    // WAL 自动折回按页算：默认 1000 页（4MB）在 3.6G 的库上会让某一次提交独自承担整段
    // 折回的 fsync（线上 checkpoint 的 p95 就是被它拉长的）。放到 2000 页、并把 WAL 上限
    // 钉在 32MB：单次折回的工作量有上限，也不会让 WAL 无限长。
    sqlite.exec(
      // WAL + NORMAL is durable across process crashes without paying a full
      // filesystem flush on every checkpoint commit. FULL made multi-second
      // virtual-disk stalls visible to every client holding the writer lock.
      'PRAGMA busy_timeout=15000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;' +
        ' PRAGMA synchronous=NORMAL;' +
        ' PRAGMA wal_autocheckpoint=2000; PRAGMA journal_size_limit=33554432;',
    );
    applyMigrations(sqlite);
    const pageSize = sqlite.query<{ page_size: number }, []>('PRAGMA page_size').get()?.page_size ?? 4096;
    return {
      userId,
      path,
      pageSize,
      sessions: new SqliteRepository(sqlite, userId),
      pluginData: new SqlitePluginDataRepository(sqlite, userId),
      settings: new SqliteSettingsRepository(sqlite, userId),
      machines: new SqliteMachineRepository(sqlite),
      checkpointWal: (mode = 'PASSIVE') => {
        const row = sqlite.query<{
          busy: number;
          log: number;
          checkpointed: number;
        }, []>(`PRAGMA wal_checkpoint(${mode})`).get();
        return row ?? { busy: 0, log: 0, checkpointed: 0 };
      },
      close: () => sqlite.close(),
    };
  } catch (error) {
    sqlite.close();
    throw error;
  }
}
