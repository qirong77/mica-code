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
  // Keep this as one read. The old implementation opened/read the sessions table
  // once per lease via SessionStore.metadata(), which made session_peers an N+1
  // query and was especially visible when several stale leases accumulated.
  return statement(
    database,
    `SELECT l.session_id, l.pid, l.created_at,
            json_extract(s.summary_json, '$.title') AS title,
            json_extract(s.summary_json, '$.cwd') AS cwd,
            s.updated_at AS updated_at,
            json_extract(s.summary_json, '$.turnState') AS turn_state,
            json_extract(s.summary_json, '$.model') AS model
       FROM turn_leases l
       LEFT JOIN sessions s ON s.id = l.session_id
      ORDER BY l.created_at, l.session_id`,
  )
    .all()
    .map((owner) => {
      const sessionId = String(owner.session_id);
      const pid = Number(owner.pid);
      return {
        sessionId,
        pid,
        startedAt: String(owner.created_at),
        alive: isAlive(pid),
        title: typeof owner.title === 'string' ? owner.title : undefined,
        cwd: typeof owner.cwd === 'string' ? owner.cwd : undefined,
        updatedAt: typeof owner.updated_at === 'string' ? owner.updated_at : undefined,
        turnState: typeof owner.turn_state === 'string' ? owner.turn_state : undefined,
        model: typeof owner.model === 'string' ? owner.model : undefined,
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
