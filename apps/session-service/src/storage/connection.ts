import { Database } from 'bun:sqlite';
import { join, resolve } from 'node:path';
import { applyMigrations } from './schema.js';
import { SqliteRepository, type SessionRepository } from './repository.js';
import { assertUserId, directory } from './paths.js';
import { SqlitePluginDataRepository, type PluginDataRepository } from './plugin-data.js';
import { SqliteSettingsRepository } from './settings.js';
import { SqliteMachineRepository } from './machines.js';
import { SqliteThreadsRepository } from './threads.js';
import { drainPartsFtsQueue, type FtsDrainLimits, type FtsDrainResult } from './parts-fts.js';
import { reconcileStaleTurns } from './session-repair.js';
import type { MachineRepository, SettingsRepository, ThreadsRepository } from '../application/ports.js';

export interface SessionDatabase {
  readonly userId: string;
  readonly path: string;
  readonly pageSize: number;
  readonly sessions: SessionRepository;
  readonly pluginData: PluginDataRepository;
  readonly settings: SettingsRepository;
  readonly machines: MachineRepository;
  readonly threads: ThreadsRepository;
  /** Apply queued trigram-FTS updates in a bounded batch. */
  drainSearchIndex(limits?: FtsDrainLimits): FtsDrainResult;
  reconcileStaleTurns(): number;
  checkpointWal(
    mode?: 'PASSIVE' | 'TRUNCATE',
    options?: { busyTimeoutMs?: number },
  ): { busy: number; log: number; checkpointed: number };
  close(): void;
}

const DEFAULT_BUSY_TIMEOUT_MS = 15_000;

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
      // The database is several gigabytes while SQLite defaults to a 2MB page
      // cache. Keeping the hot B-tree/FTS pages costs far less than the random
      // reads they replace, and this process is the only writer.
      `PRAGMA busy_timeout=${DEFAULT_BUSY_TIMEOUT_MS}; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;` +
        ' PRAGMA synchronous=NORMAL;' +
        // 自动折回（autocheckpoint）发生在触发它的那次 COMMIT 里：WAL 攒到 2000 页时，
        // 某一个用户的 checkpoint 请求就替全表折回 8MB 并 fsync，线上 db 段因此有
        // 0.3–6.5s 的尖峰，排在它后面的 lease 续约一起被拖住。这里关掉提交内折回，
        // 统一交给 write-worker 的定时维护（见那里：在请求之间做小步 PASSIVE），
        // 让折回永远不进用户事务。
        ' PRAGMA wal_autocheckpoint=0; PRAGMA journal_size_limit=33554432;' +
        ' PRAGMA cache_size=-65536;',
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
      threads: new SqliteThreadsRepository(sqlite, userId),
      drainSearchIndex: (limits) => drainPartsFtsQueue(sqlite, limits),
      reconcileStaleTurns: () => reconcileStaleTurns(sqlite, userId),
      checkpointWal: (mode = 'PASSIVE', options) => {
        // A TRUNCATE checkpoint waits for every reader to finish (busy_timeout).
        // Callers on the writer's event loop pass a tiny budget so a long-lived
        // read snapshot can never park the only writer for seconds.
        const timeout = options?.busyTimeoutMs;
        if (timeout !== undefined) sqlite.exec(`PRAGMA busy_timeout=${Math.max(0, Math.floor(timeout))}`);
        try {
          const row = sqlite.query<{
            busy: number;
            log: number;
            checkpointed: number;
          }, []>(`PRAGMA wal_checkpoint(${mode})`).get();
          return row ?? { busy: 0, log: 0, checkpointed: 0 };
        } finally {
          if (timeout !== undefined) sqlite.exec(`PRAGMA busy_timeout=${DEFAULT_BUSY_TIMEOUT_MS}`);
        }
      },
      close: () => sqlite.close(),
    };
  } catch (error) {
    sqlite.close();
    throw error;
  }
}
