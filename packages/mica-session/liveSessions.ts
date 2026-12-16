import { sessionServiceEnabled } from '@packages/mica-config/sessionServiceConfig.js';
import { readMachineSelfIds } from '@packages/mica-config/machineIdentity.js';
import { CloudSessionClient } from './cloudSession.js';
import { localSessionDatabasePath, openLocalSessionDatabase, statement } from './localSqliteStore.js';
import { isProcessAlive } from './sessionStore.js';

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
  /** 云模式下枚举会话列表的来源；测试注入用，默认新建 `CloudSessionClient`。 */
  cloudClient?: Pick<CloudSessionClient, 'list'>;
  /** 云模式下「本机」的机器身份（当前 id + 用过的旧 id）；默认读 `$MICA_HOME/machine.json`。 */
  selfMachineIds?: string[];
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

/** 云模式列表每页条数：服务端按 `updated_at` 倒序分页，最近的会话通常一页就盖住窗口。 */
const CLOUD_RECENT_PAGE = 500;
/** 翻页上限：窗口里全是更早的会话时也不能一直翻下去。 */
const CLOUD_RECENT_MAX_PAGES = 20;

type CloudSessionListRow = {
  id?: unknown;
  title?: unknown;
  cwd?: unknown;
  updatedAt?: unknown;
  running?: unknown;
  status?: unknown;
  originMachineId?: unknown;
};

/**
 * 云模式下「最近结束的会话」：事实来源是会话服务，不是本地 SQLite（云模式没有本地会话库）。
 *
 * 只留本机写的会话（`originMachineId` 命中本机身份）：别的电脑上的会话改不到这台机器的工作区，
 * 路径字符串却可能恰好一样，混进来只会让「谁动过工作区」判断错。身份不明（读不到
 * `machine.json`）时不按机器过滤；行上没有归属机器的老会话照旧保留。
 */
async function listCloudRecentSessions(options: {
  since: number;
  limit: number;
  cloudClient?: Pick<CloudSessionClient, 'list'>;
  selfMachineIds?: string[];
}): Promise<RecentSession[]> {
  const selfIds = new Set((options.selfMachineIds ?? readMachineSelfIds()).map((id) => id.toLowerCase()));
  const client = options.cloudClient ?? new CloudSessionClient();
  const recent: RecentSession[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < CLOUD_RECENT_MAX_PAGES; page += 1) {
    const result = await client.list(CLOUD_RECENT_PAGE, cursor);
    const sessions = Array.isArray(result?.sessions) ? (result.sessions as CloudSessionListRow[]) : [];
    let passedWindow = false;
    for (const row of sessions) {
      const updatedAt = Number(row?.updatedAt);
      if (!Number.isFinite(updatedAt)) continue;
      if (updatedAt < options.since) {
        passedWindow = true;
        continue;
      }
      const sessionId = typeof row.id === 'string' ? row.id : '';
      // 还在跑（服务端按租约给了 running: true）或已删除的会话不进「已结束」清单。
      if (!sessionId || row.running === true || row.status === 'deleted') continue;
      const machine = typeof row.originMachineId === 'string' ? row.originMachineId.toLowerCase() : '';
      if (selfIds.size > 0 && machine && !selfIds.has(machine)) continue;
      const timestamp = new Date(updatedAt).toISOString();
      recent.push({
        sessionId,
        ...(typeof row.title === 'string' ? { title: row.title } : {}),
        ...(typeof row.cwd === 'string' ? { cwd: row.cwd } : {}),
        updatedAt: timestamp,
        writtenAt: timestamp,
      });
      if (recent.length >= options.limit) return recent;
    }
    const nextCursor = typeof result?.nextCursor === 'string' && result.nextCursor ? result.nextCursor : undefined;
    if (passedWindow || !nextCursor) break;
    cursor = nextCursor;
  }
  return recent;
}

/** Sessions written within the window, whether or not they still hold a lease. 本地读 SQLite，云模式读会话服务。 */
export async function listRecentSessions(options: ListRecentSessionsOptions): Promise<RecentSession[]> {
  const since = Number(options.since);
  const limit = Math.max(1, options.limit ?? 20);
  if (!Number.isFinite(since)) return [];
  if (sessionServiceEnabled()) return listCloudRecentSessions({ ...options, since, limit });
  const path = options.databasePath ?? localSessionDatabasePath();
  const database = openLocalSessionDatabase(path, false);
  if (!database) return [];
  return statement(
    database,
    `SELECT summary_json, updated_at, written_at
       FROM sessions
      WHERE visible = 1 AND written_at >= ?
      ORDER BY updated_at DESC, id
      LIMIT ?`,
  )
    .all(since, limit)
    .flatMap((row) => {
      let summary: Record<string, unknown>;
      try {
        const parsed = JSON.parse(String(row.summary_json));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
        summary = parsed as Record<string, unknown>;
      } catch {
        return [];
      }
      const sessionId = typeof summary.id === 'string' ? summary.id : '';
      const writtenAt = Number(row.written_at);
      const updatedAt = typeof row.updated_at === 'string' ? row.updated_at : undefined;
      const updated = Date.parse(updatedAt ?? '');
      if (!sessionId || !Number.isFinite(writtenAt)) return [];
      if (Number.isFinite(updated) && updated < since) return [];
      return [
        {
          sessionId,
          ...(typeof summary.title === 'string' ? { title: summary.title } : {}),
          ...(typeof summary.cwd === 'string' ? { cwd: summary.cwd } : {}),
          ...(updatedAt ? { updatedAt } : {}),
          ...(typeof summary.turnState === 'string' ? { turnState: summary.turnState } : {}),
          ...(typeof summary.model === 'string' ? { model: summary.model } : {}),
          writtenAt: new Date(writtenAt).toISOString(),
        },
      ];
    });
}
