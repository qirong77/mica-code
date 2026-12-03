import { sessionServiceEnabled } from '@packages/mica-config/sessionServiceConfig.js';
import { databasePathForSessionDirectory, openLocalSessionDatabase, statement } from './localSqliteStore.js';
import { isProcessAlive, SessionStore } from './sessionStore.js';
export { readSessionFileHead as readFileHead } from './sessionFileHead.js';
export { isProcessAlive } from './sessionStore.js';

/** Cross-process lease information, with the metadata projection (not the full snapshot). */
export type SessionTurnLock = {
  sessionId: string;
  pid: number;
  startedAt: string;
  /** False if a crashed process left its lease behind. */
  alive: boolean;
  /** Both legacy path fields now name the SQLite database. */
  lockPath: string;
  sessionPath: string;
  title?: string;
  cwd?: string;
  updatedAt?: string;
  turnState?: string;
  model?: string;
};

export type ListSessionTurnLocksOptions = {
  sessionDir?: string;
  isAlive?: (pid: number) => boolean;
  /** @deprecated SQLite lists no longer read file headers. */
  readHead?: (path: string) => string;
};

export type RecentSessionFile = {
  sessionId: string;
  /** Points to the SQLite database, not to an individual file. */
  sessionPath: string;
  title?: string;
  cwd?: string;
  updatedAt?: string;
  turnState?: string;
  model?: string;
  modifiedAt: string;
};

export type ListRecentSessionsOptions = {
  sessionDir?: string;
  since: number | Date;
  limit?: number;
  /** @deprecated SQLite lists no longer read file headers. */
  readHead?: (path: string) => string;
};

export function listSessionTurnLocks(options: ListSessionTurnLocksOptions = {}): SessionTurnLock[] {
  if (sessionServiceEnabled()) return [];
  const path = databasePathForSessionDirectory(options.sessionDir);
  const database = openLocalSessionDatabase(path, false);
  if (!database) return [];
  const isAlive = options.isAlive ?? isProcessAlive;
  const store = new SessionStore(path);
  return statement(database, 'SELECT session_id, pid, created_at FROM turn_leases ORDER BY created_at, session_id')
    .all()
    .map((owner) => {
      const sessionId = String(owner.session_id);
      const pid = Number(owner.pid);
      const meta = store.metadata(sessionId);
      return {
        sessionId,
        pid,
        startedAt: String(owner.created_at),
        alive: isAlive(pid),
        lockPath: path,
        sessionPath: path,
        title: meta?.title,
        cwd: meta?.cwd,
        updatedAt: meta?.updatedAt,
        turnState: meta?.turnState,
        model: meta?.model,
      };
    });
}

/** Sessions touched within the window, whether or not they still hold a lease. */
export function listRecentSessionFiles(options: ListRecentSessionsOptions): RecentSessionFile[] {
  if (sessionServiceEnabled()) return [];
  const path = databasePathForSessionDirectory(options.sessionDir);
  const since = Number(options.since);
  const limit = Math.max(1, options.limit ?? 20);
  const rows = new SessionStore(path).listMetadata().flatMap((meta) => {
    if (meta.writtenAt < since) return [];
    const updated = Date.parse(meta.updatedAt);
    if (Number.isFinite(updated) && updated < since) return [];
    return [
      {
        timestamp: Number.isFinite(updated) ? updated : meta.writtenAt,
        sessionId: meta.id,
        sessionPath: path,
        title: meta.title,
        cwd: meta.cwd,
        updatedAt: meta.updatedAt,
        turnState: meta.turnState,
        model: meta.model,
        modifiedAt: new Date(meta.writtenAt).toISOString(),
      },
    ];
  });
  return rows
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, limit)
    .map(({ timestamp: _, ...row }) => row);
}
