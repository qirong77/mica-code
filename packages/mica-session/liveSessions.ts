import { sessionServiceEnabled } from '@packages/mica-config/sessionServiceConfig.js';
import { localSessionDatabasePath, openLocalSessionDatabase, statement } from './localSqliteStore.js';
import { isProcessAlive, SessionStore } from './sessionStore.js';

export { isProcessAlive } from './sessionStore.js';

/** Cross-process lease information with the metadata projection, never the transcript. */
export type SessionTurnLeaseInfo = {
  sessionId: string;
  pid: number;
  startedAt: string;
  /** False if a crashed process left its lease behind. */
  alive: boolean;
  title?: string;
  cwd?: string;
  updatedAt?: string;
  turnState?: string;
  model?: string;
};

export type ListSessionTurnLeasesOptions = {
  /** Test or alternate-home override. Runtime callers use the configured MICA_HOME. */
  databasePath?: string;
  isAlive?: (pid: number) => boolean;
};

export type RecentSession = {
  sessionId: string;
  title?: string;
  cwd?: string;
  updatedAt?: string;
  turnState?: string;
  model?: string;
  writtenAt: string;
};

export type ListRecentSessionsOptions = {
  /** Test or alternate-home override. Runtime callers use the configured MICA_HOME. */
  databasePath?: string;
  since: number | Date;
  limit?: number;
};

export function listSessionTurnLeases(options: ListSessionTurnLeasesOptions = {}): SessionTurnLeaseInfo[] {
  if (sessionServiceEnabled()) return [];
  const path = options.databasePath ?? localSessionDatabasePath();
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
        title: meta?.title,
        cwd: meta?.cwd,
        updatedAt: meta?.updatedAt,
        turnState: meta?.turnState,
        model: meta?.model,
      };
    });
}

/** Sessions written within the window, whether or not they still hold a lease. */
export function listRecentSessions(options: ListRecentSessionsOptions): RecentSession[] {
  if (sessionServiceEnabled()) return [];
  const path = options.databasePath ?? localSessionDatabasePath();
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
        title: meta.title,
        cwd: meta.cwd,
        updatedAt: meta.updatedAt,
        turnState: meta.turnState,
        model: meta.model,
        writtenAt: new Date(meta.writtenAt).toISOString(),
      },
    ];
  });
  return rows
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, limit)
    .map(({ timestamp: _, ...row }) => row);
}
