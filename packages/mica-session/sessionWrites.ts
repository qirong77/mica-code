import { sessionServiceEnabled } from '@packages/mica-config/sessionServiceConfig.js';
import {
  databasePathForSessionDirectory,
  openLocalSessionDatabase,
  statement,
  transaction,
} from './localSqliteStore.js';

/** Best-effort attribution of tool writes; does not record file contents or shell redirections. */
export type SessionWriteRecord = { path: string; at: string };

export type ReadSessionWritesOptions = {
  sessionDir?: string;
  since?: number | Date;
  limit?: number;
};

export type RecordSessionWriteOptions = {
  sessionDir?: string;
  at?: Date;
};

const KEEP_ROWS = 200;

/** @deprecated The per-session write ledger now lives in the SQLite database. */
export function sessionWritesPath(_sessionId: string, sessionDir?: string): string {
  return databasePathForSessionDirectory(sessionDir);
}

export function recordSessionWrite(sessionId: string, paths: string[], options: RecordSessionWriteOptions = {}): void {
  if (!sessionId || sessionServiceEnabled()) return;
  const unique = [...new Set(paths.filter((path) => typeof path === 'string' && path.length > 0))];
  if (!unique.length) return;
  try {
    const database = openLocalSessionDatabase(databasePathForSessionDirectory(options.sessionDir), true);
    const at = (options.at ?? new Date()).toISOString();
    transaction(database, () => {
      const insert = statement(database, 'INSERT INTO session_writes (session_id, path, at) VALUES (?, ?, ?)');
      for (const path of unique) insert.run(sessionId, path, at);
      statement(
        database,
        `
        DELETE FROM session_writes WHERE session_id = ? AND seq < (
          SELECT seq FROM session_writes WHERE session_id = ? ORDER BY seq DESC LIMIT 1 OFFSET ?
        )
      `,
      ).run(sessionId, sessionId, KEEP_ROWS - 1);
    });
  } catch {
    // Attribution is auxiliary: a storage failure must not fail a tool call.
  }
}

export function readSessionWrites(sessionId: string, options: ReadSessionWritesOptions = {}): SessionWriteRecord[] {
  if (!sessionId || sessionServiceEnabled()) return [];
  try {
    const database = openLocalSessionDatabase(databasePathForSessionDirectory(options.sessionDir), false);
    if (!database) return [];
    const since = Number(options.since ?? 0);
    const at = since > 0 && Number.isFinite(since) ? new Date(since).toISOString() : '';
    const limit = Math.max(0, Math.min(KEEP_ROWS, Math.trunc(options.limit ?? KEEP_ROWS)));
    return statement(
      database,
      `
      SELECT path, at FROM session_writes WHERE session_id = ? AND at >= ? ORDER BY seq DESC LIMIT ?
    `,
    )
      .all(sessionId, at, limit)
      .reverse()
      .map((row) => ({ path: String(row.path), at: String(row.at) }));
  } catch {
    return [];
  }
}
