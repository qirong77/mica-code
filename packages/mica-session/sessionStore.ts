import { sessionServiceEnabled } from '@packages/mica-config/sessionServiceConfig.js';
import type { LiveTurnDisplay } from './liveTurn.js';
import type { DisplayUsage } from '@packages/mica-context/contextUsage.js';
import { randomUUID } from 'node:crypto';
import type { Message } from '@earendil-works/pi-ai';
import { basename } from 'node:path';
import { assertLocalSessionEdit } from '@packages/mica-config/machineIdentity.js';
import { stripMediaPlaceholders } from '@packages/mica-common/promptText.js';
import { PI_MESSAGE_FORMAT, PI_MESSAGE_FORMAT_ERROR } from '@packages/mica-common/messageFormat.js';
import { normalizeTurnTimings, type TurnTimingRecord } from '@packages/mica-common/turnTiming.js';
import type { CapabilitySelection } from '@packages/mica-common/capabilities.js';
import {
  normalizeAgentToolSchemas,
  type AgentQueryContent,
  type AgentToolSchemas,
  type AgentUsageRecord,
  type SubagentUsageRecord,
} from '@packages/mica-agent/index.js';
import {
  isEffortLevelName,
  isProviderProtocol,
  type EffortOption,
  type ProviderProtocol,
} from '@packages/mica-config/index.js';
import {
  localSessionDatabasePath,
  openLocalSessionDatabase,
  statement,
  transaction,
  type SqliteRow,
} from './localSqliteStore.js';
export { localSessionDatabasePath } from './localSqliteStore.js';

export type PersistedRuntimeSnapshot = {
  providerId: string;
  protocol: ProviderProtocol;
  model: string;
  effort: EffortOption;
  role: string;
  /**
   * Per-session capability selection (skills / tools / MCP servers). Only used
   * when {@link capabilitiesCustomized} is true; otherwise the config defaults
   * (the config document's `capabilityDefaults`) apply at runtime.
   */
  capabilitySelection?: CapabilitySelection;
  /**
   * True when the user changed capabilities inside this session, so it keeps its
   * own selection. Missing (including every session written before this flag
   * existed) means "follow the config defaults".
   */
  capabilitiesCustomized?: boolean;
  /**
   * 插件在本会话里的持久状态：插件 id → 插件自己的 JSON。
   *
   * 属于会话而不进对话历史：compact 改不到它，所以插件能把长期有效的内容（会话
   * 插件会话状态、循环任务说明）留在 system prompt 里。缺失表示没有任何插件写过状态。
   */
  pluginState?: Record<string, unknown>;
  /**
   * 插件设置的会话级覆盖：插件 id → 该会话里改过的键。
   *
   * 与 `pluginState` 分开：这一份是用户对插件配置的显式选择，界面按字段渲染，
   * 插件自己不该有机会改写它。只存改过的键，其余继续跟随全局设置。
   */
  pluginSessionSettings?: Record<string, Record<string, string>>;
  /** Model context window in tokens; informational for the web console's
   *  context usage display. Optional so older snapshots parse cleanly. */
  contextWindowSize?: number;
  /** Context occupancy to display after a compact. Compacting deliberately keeps
   *  `lastUsage` / `usageHistory` untouched so Stats stays continuous, so the
   *  post-compact figure is stored separately and dropped as soon as a newer
   *  usage record exists. Display-only; optional for older snapshots. */
  displayUsage?: PersistedSnapshotDisplayUsage;
  /**
   * 最近一次请求实际发给模型的 system prompt 全文。
   *
   * 只用于展示与排查（配置页 / 桌面端的「系统提示词」页签）：它像上下文一样是现场拼出来的
   * ——角色提示词 + 项目说明 + skills 索引 + 环境信息 + 插件段落——只有把发出去的那一份
   * 存下来，界面才答得出「这次请求到底带了什么」。恢复会话不会拿它重建提示词，下一轮请求
   * 仍然重新拼装。缺失表示这条会话还没发过请求（或早于本字段出现）。
   */
  systemPrompt?: string;
  /** Compact metadata for the last actual provider tool payload; tokens are approximate. */
  lastToolSchemas?: AgentToolSchemas;
  messageFormat?: 'pi-ai-v1';
  messages: Message[];
  conversationMessages: unknown[];
  /** Completed display text from an interrupted turn; never sent to the model. */
  interruptedThinking?: PersistedThinking;
  /** Completed display text in a running turn. */
  activeThinking?: PersistedThinking;
  /** The input and its commit state relative to the saved provider messages. */
  activeTurn?: { input: AgentQueryContent; committed: boolean };
  usageHistory: AgentUsageRecord[];
  lastUsage: AgentUsageRecord | undefined;
  /** Subagent task usage appended by the Agent tool; optional for older snapshots. */
  subagentUsageHistory?: SubagentUsageRecord[];
  /**
   * 最近若干轮的时间去向（新的在后）。
   *
   * 属于会话事实：桌面端与会话详情页读的是它，而不是自己再算一遍。缺少表示这条
   * 会话还没有记录（早于本字段出现），界面如实说「没有记录」。
   */
  turnTimings?: TurnTimingRecord[];
};

type PersistedThinking = {
  providerId: string;
  protocol: ProviderProtocol;
  model: string;
  apiBase: string;
  text: string;
};

export type PersistedSnapshotDisplayUsage = DisplayUsage;

export type PersistedSessionTurnState = 'running' | 'completed' | 'aborted' | 'error';

export type PersistedSession = {
  version: 1;
  revision?: number;
  id: string;
  title: string;
  titleSource?: 'derived' | 'auto' | 'manual';
  createdAt: string;
  updatedAt: string;
  cwd: string;
  /**
   * 这条会话在会话树中的父会话（委派或手动嵌套），不是手动 Fork 的来源。
   *
   * 只用于展示与检索，不是权限或生命周期约束：父会话被删掉、被改名、正在
   * 另一个进程里跑，都不影响子会话能不能打开。侧栏据此把子会话挂到父会话
   * 下面，父会话不在当前列表里时子会话按顶层渲染。
   */
  parentSessionId?: string;
  /**
   * 从哪条会话的某条消息节点分叉而来；存在时这条会话是「fork」子会话：
   * 与 subagent 一样固定在父会话下，但可以继续对话（不是只读派生会话）。
   */
  forkedFromSessionId?: string;
  /**
   * 这条会话是在哪台机器上创建的（`$MICA_HOME/machine.json` 的 id）。
   *
   * 云同步据此区分「本机写的」和「别的电脑同步来的」：同步读回时保留原值，绝不
   * 用当前机器覆盖它，否则两台电脑会互相改写同一批会话的归属。可缺失：本字段
   * 出现之前写下的会话没有它，第一次保存时补上当时所在的机器。
   */
  originMachineId?: string;
  turnState: PersistedSessionTurnState;
  /**
   * 这条会话正在等用户做一个选择（一句话，给侧栏看）；缺省表示没有在等。
   *
   * 「这一轮还没跑完」的附属信息：宿主在插件的工具等回答时写下，答案回来即清。
   * 侧栏据此在会话列表上提醒——即使用户正待在别的会话里。
   */
  awaitingInput?: string;
  snapshot: PersistedRuntimeSnapshot;
};

export type SessionSummary = {
  id: string;
  title: string;
  createdAt?: string;
  updatedAt: string;
  cwd: string;
  /** 派生自哪条会话，见 {@link PersistedSession.parentSessionId}。 */
  parentSessionId?: string;
  /** 从哪条会话分叉而来；见 {@link PersistedSession.forkedFromSessionId}。 */
  forkedFromSessionId?: string;
  /** 这条会话的创建机器，见 {@link PersistedSession.originMachineId}。 */
  originMachineId?: string;
  /** Server-resolved display name for the creating machine. */
  originMachineName?: string;
  providerId: string;
  model: string;
  uncompleted: boolean;
  turnState?: PersistedSessionTurnState;
  effort?: EffortOption;
  role?: string;
  /** True when the persisted snapshot holds user/assistant conversation data.
   *  Carried on the summary so the list path can apply the junk rule (which
   *  must not hide a session that has content) without parsing session bodies. */
  hasConversation: boolean;
  /** True when the snapshot recorded model usage; a session that was already
   *  used for a request is never junk even if its title is still a placeholder. */
  hasUsage: boolean;
};

export type SessionStoreLike = {
  list(limit?: number): SessionSummary[];
  listRecent(limit?: number): SessionSummary[];
  listChildren?(parentSessionId: string, limit?: number): SessionSummary[];
  listAllForUsage?(): PersistedSession[];
  load(id: string): PersistedSession | null;
  statSignature?(id: string): string | null;
  save(session: PersistedSession): void;
  /** 只改「正在等你选」这一个顶层标记；会话不存在返回 false。 */
  patchAwaitingInput?(id: string, text: string | null): boolean;
  replaceValidated?(id: string, content: string): PersistedSession;
  /** Acquires the turn lease; returns false if the session is missing or a writer holds the lease. */
  delete(id: string): boolean;
};

export type SessionTurnLease = {
  sessionId: string;
  /** Best-effort local display of an active turn, never needed by metadata writers. */
  publishLive(display: LiveTurnDisplay): void;
  /** True only while this handle is unreleased and its token still owns the lease. */
  isHeld(): boolean;
  release(): void;
};

const UNTITLED_SESSION_TITLE = 'Untitled session';
const METADATA = 'summary_json, awaiting_input, written_at, size_bytes, write_token';

export type SessionMetadata = SessionSummary & {
  awaitingInput?: string;
  writtenAt: number;
  sizeBytes: number;
  signature: string;
  revision?: number;
  titleSource?: PersistedSession['titleSource'];
};

/**
 * 最近一次 `save()` 写出去的紧凑 JSON，一次性交回给调用方。
 *
 * `SessionController` 每次保存完都要算一个内容签名，而签名就是
 * `sha256(JSON.stringify(session))`——也就是 `save` 刚刚算过的那份字符串。长会话
 * （实测最大的 20MB）每次 checkpoint 因此要多序列化一整份，约 16–20ms 的纯分配，
 * 而且每个模型请求边界都会走一次。这里把刚写出去的那份交回去，省掉第二次。
 *
 * 只对**同一个对象**、**紧接着**的那一次调用有效，拿走即清：对象之后被改动
 * 也不会再拿到过期文本。
 */
let lastSerialized: { session: PersistedSession; text: string } | null = null;

export function takeLastSerializedSession(session: PersistedSession): string | null {
  if (!lastSerialized || lastSerialized.session !== session) return null;
  const text = lastSerialized.text;
  lastSerialized = null;
  return text;
}

/** Synchronous local adapter. Runtime writers coordinate through acquireSessionTurnLease. */
export class SessionStore implements SessionStoreLike {
  constructor(readonly databasePath = localSessionDatabasePath()) {}

  list(limit = 20): SessionSummary[] {
    const database = openLocalSessionDatabase(this.databasePath, false);
    if (!database) return [];
    const count = Math.trunc(limit);
    if (!(count > 0)) return [];
    const rows = statement(
      database,
      'SELECT summary_json FROM sessions WHERE visible = 1 ORDER BY updated_at DESC, id LIMIT ?',
    ).all(Number.isSafeInteger(count) ? count : -1);
    return rows.map(readSummary).filter((summary) => summary !== null);
  }

  listRecent(limit = 20): SessionSummary[] {
    return this.list(limit);
  }

  listChildren(parentSessionId: string, limit = 20): SessionSummary[] {
    const parent = parentSessionId.trim();
    if (!parent) return [];
    const database = openLocalSessionDatabase(this.databasePath, false);
    if (!database) return [];
    const count = Math.max(1, Math.min(100, Math.trunc(limit)));
    return statement(
      database,
      `SELECT summary_json FROM sessions
       WHERE visible = 1 AND json_extract(summary_json, '$.parentSessionId') = ?
       ORDER BY updated_at DESC, id LIMIT ?`,
    )
      .all(parent, count)
      .map(readSummary)
      .filter((summary) => summary !== null);
  }

  listMetadata(limit?: number): SessionMetadata[] {
    const database = openLocalSessionDatabase(this.databasePath, false);
    if (!database) return [];
    return statement(database, `SELECT ${METADATA} FROM sessions ORDER BY updated_at DESC, id LIMIT ?`)
      .all(limit === undefined ? -1 : Math.max(0, Math.trunc(limit)))
      .map(readMetadata)
      .filter((item) => item !== null);
  }

  metadata(id: string): SessionMetadata | null {
    const safeId = sanitizeSessionId(id);
    const database = safeId && openLocalSessionDatabase(this.databasePath, false);
    if (!database) return null;
    return readMetadata(statement(database, `SELECT ${METADATA} FROM sessions WHERE id = ?`).get(safeId));
  }

  *iterateForUsage(): IterableIterator<PersistedSession> {
    const database = openLocalSessionDatabase(this.databasePath, false);
    if (!database) return;
    for (const row of statement(
      database,
      'SELECT session_json, awaiting_input FROM sessions JOIN session_snapshots USING(id)',
    ).iterate()) {
      const session = readSession(row);
      if (session) yield session;
    }
  }

  listAllForUsage(): PersistedSession[] {
    return [...this.iterateForUsage()];
  }

  load(id: string): PersistedSession | null {
    const safeId = sanitizeSessionId(id);
    const database = safeId && openLocalSessionDatabase(this.databasePath, false);
    return database
      ? readSession(
          statement(
            database,
            'SELECT session_json, awaiting_input FROM sessions JOIN session_snapshots USING(id) WHERE id = ?',
          ).get(safeId),
        )
      : null;
  }

  statSignature(id: string): string | null {
    const safeId = sanitizeSessionId(id);
    const database = safeId && openLocalSessionDatabase(this.databasePath, false);
    if (!database) return null;
    const row = statement(database, 'SELECT write_token FROM sessions WHERE id = ?').get(safeId);
    return row ? String(row.write_token) : null;
  }

  save(session: PersistedSession): void {
    if (session.snapshot.messageFormat !== PI_MESSAGE_FORMAT) throw new Error(PI_MESSAGE_FORMAT_ERROR);
    if (sanitizeSessionId(session.id) !== session.id) throw new Error(`Invalid session id: ${session.id}`);
    const text = JSON.stringify(session);
    const summary = toSessionSummary(session);
    const visible =
      summary.turnState === 'running' ||
      summary.title !== UNTITLED_SESSION_TITLE ||
      summary.hasConversation ||
      summary.hasUsage;
    const database = openLocalSessionDatabase(this.databasePath, true);
    transaction(database, () => {
      statement(
        database,
        `
        INSERT INTO sessions (id, updated_at, written_at, write_token, size_bytes, visible, awaiting_input, summary_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at, written_at = excluded.written_at,
          write_token = excluded.write_token, size_bytes = excluded.size_bytes, visible = excluded.visible,
          awaiting_input = excluded.awaiting_input, summary_json = excluded.summary_json
      `,
      ).run(
        session.id,
        session.updatedAt,
        Date.now(),
        randomUUID(),
        Buffer.byteLength(text),
        Number(visible),
        normalizeAwaitingInput(session.awaitingInput, summary.turnState ?? 'completed') ?? null,
        JSON.stringify({ ...summary, revision: session.revision, titleSource: session.titleSource }),
      );
      statement(
        database,
        `
        INSERT INTO session_snapshots (id, session_json) VALUES (?, ?)
        ON CONFLICT(id) DO UPDATE SET session_json = excluded.session_json
      `,
      ).run(session.id, text);
    });
    lastSerialized = { session, text };
  }

  /** The separate column is authoritative; do not deserialize or rewrite the checkpoint for this marker. */
  patchAwaitingInput(id: string, text: string | null): boolean {
    const safeId = sanitizeSessionId(id);
    const database = safeId && openLocalSessionDatabase(this.databasePath, false);
    if (!database) return false;
    const marker = normalizeAwaitingInput(text, 'running') ?? null;
    return (
      Number(
        statement(
          database,
          `
      UPDATE sessions SET awaiting_input = CASE WHEN json_extract(summary_json, '$.turnState') = 'completed'
        THEN NULL ELSE ? END, write_token = ?, written_at = ? WHERE id = ?
    `,
        ).run(marker, randomUUID(), Date.now(), safeId).changes,
      ) > 0
    );
  }

  replaceValidated(id: string, content: string): PersistedSession {
    const safeId = sanitizeSessionId(id);
    if (!safeId || safeId !== id.trim()) throw new Error('Invalid session id');
    const lease = acquireSqliteTurnLease(safeId, this.databasePath);
    if (!lease) throw new Error(`Cannot replace running session: ${safeId}`);
    try {
      const current = this.load(safeId);
      if (!current) throw new Error(`Session not found: ${safeId}`);
      if (current.turnState === 'running') throw new Error(`Cannot replace running session: ${safeId}`);
      let value: unknown;
      try {
        value = JSON.parse(content);
      } catch (error) {
        throw new Error(`Invalid session JSON: ${error instanceof Error ? error.message : String(error)}`);
      }
      const session = parsePersistedSession(value);
      if (!session) throw new Error('Invalid persisted session');
      if (session.id !== safeId) throw new Error(`Session id mismatch: expected ${safeId}, received ${session.id}`);
      if (session.turnState === 'running') throw new Error(`Cannot save running session: ${safeId}`);
      assertLocalSessionEdit(current.originMachineId, session.originMachineId);
      this.save(session);
      return session;
    } finally {
      lease.release();
    }
  }

  delete(id: string): boolean {
    const safeId = sanitizeSessionId(id);
    if (!safeId) return false;
    const database = openLocalSessionDatabase(this.databasePath, false);
    if (!database) return false;
    // A lease can exist before the first checkpoint, and a crashed owner can leave an orphan lease.
    const lease = acquireSqliteTurnLease(safeId, this.databasePath);
    if (!lease) return false;
    try {
      return transaction(database, () => {
        const deleted = statement(database, 'DELETE FROM sessions WHERE id = ?').run(safeId);
        statement(database, 'DELETE FROM session_writes WHERE session_id = ?').run(safeId);
        return Number(deleted.changes) > 0;
      });
    } finally {
      lease.release();
    }
  }
}

function readSession(row: SqliteRow | null | undefined): PersistedSession | null {
  if (!row) return null;
  try {
    const session = parsePersistedSession(JSON.parse(String(row.session_json)));
    if (session) session.awaitingInput = normalizeAwaitingInput(row.awaiting_input, session.turnState);
    return session;
  } catch {
    return null;
  }
}

function readSummary(row: SqliteRow): SessionSummary | null {
  try {
    const { revision: _revision, titleSource: _titleSource, ...summary } = JSON.parse(String(row.summary_json));
    return summary as SessionSummary;
  } catch {
    return null;
  }
}

function readMetadata(row: SqliteRow | null | undefined): SessionMetadata | null {
  if (!row) return null;
  try {
    return {
      ...JSON.parse(String(row.summary_json)),
      awaitingInput: typeof row.awaiting_input === 'string' ? row.awaiting_input : undefined,
      writtenAt: Number(row.written_at),
      sizeBytes: Number(row.size_bytes),
      signature: String(row.write_token),
    } as SessionMetadata;
  } catch {
    return null;
  }
}

function toSessionSummary(session: PersistedSession): SessionSummary {
  const hasRole = (message: unknown): boolean => {
    if (!message || typeof message !== 'object') return false;
    const { role } = message as { role?: unknown };
    return role === 'user' || role === 'assistant';
  };
  const { snapshot } = session;
  const turnState = isPersistedSessionTurnState(session.turnState) ? session.turnState : 'completed';
  return {
    id: session.id,
    title: stripMediaPlaceholders(session.title).replace(/\s+/g, ' ').trim() || session.title,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    cwd: session.cwd,
    parentSessionId: normalizeParentSessionId(session.parentSessionId, session.id),
    forkedFromSessionId: normalizeParentSessionId(session.forkedFromSessionId, session.id),
    originMachineId: normalizeOriginMachineId(session.originMachineId),
    providerId: snapshot.providerId,
    model: snapshot.model,
    uncompleted: turnState !== 'completed',
    turnState,
    effort: snapshot.effort,
    role: snapshot.role,
    hasConversation: Boolean(snapshot.conversationMessages?.some(hasRole) || snapshot.messages?.some(hasRole)),
    hasUsage: Boolean(snapshot.usageHistory?.length || snapshot.subagentUsageHistory?.length),
  };
}

export const micaSessionStore = {
  get dir() {
    return localSessionDatabasePath();
  },
  createStore: () => new SessionStore(),
  createId: createSessionId,
  acquireTurnLease: acquireSessionTurnLease,
  SessionStore,
};

export function acquireSessionTurnLease(
  sessionId: string,
  databasePath = localSessionDatabasePath(),
): SessionTurnLease | null {
  return acquireSqliteTurnLease(sessionId, databasePath);
}

function acquireSqliteTurnLease(sessionId: string, path: string): SessionTurnLease | null {
  if (sessionServiceEnabled() || sanitizeSessionId(sessionId) !== sessionId) return null;
  const database = openLocalSessionDatabase(path, true);
  const token = randomUUID();
  const acquired = transaction(database, () => {
    const owner = statement(database, 'SELECT pid FROM turn_leases WHERE session_id = ?').get(sessionId);
    if (owner && isProcessAlive(Number(owner.pid))) return false;
    statement(
      database,
      `
      INSERT INTO turn_leases (session_id, pid, token, created_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET pid = excluded.pid, token = excluded.token,
        created_at = excluded.created_at, live_json = NULL
    `,
    ).run(sessionId, process.pid, token, new Date().toISOString());
    return true;
  });
  if (!acquired) return null;
  let released = false;
  let sequence = 0;
  return {
    sessionId,
    publishLive(display) {
      if (released) return;
      // Live display is best-effort and must never interrupt a turn.
      try {
        const text = JSON.stringify({ ...display, version: 1, sessionId, token, sequence: sequence + 1 });
        if (Buffer.byteLength(text) > 512 * 1024) return;
        const db = openLocalSessionDatabase(path, false);
        if (
          db &&
          Number(
            statement(db, 'UPDATE turn_leases SET live_json = ? WHERE session_id = ? AND token = ?').run(
              text,
              sessionId,
              token,
            ).changes,
          ) > 0
        )
          sequence++;
      } catch {
        /* best effort */
      }
    },
    isHeld: () => !released && readLocalTurnLease(sessionId, path)?.token === token,
    release() {
      if (released) return;
      const db = openLocalSessionDatabase(path, false);
      if (db) statement(db, 'DELETE FROM turn_leases WHERE session_id = ? AND token = ?').run(sessionId, token);
      released = true;
    },
  };
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code !== 'ESRCH';
  }
}

type LocalTurnOwner = { pid: number; token: string; createdAt: string };

export function readLocalTurnLease(sessionId: string, path = localSessionDatabasePath()): LocalTurnOwner | null {
  if (sessionServiceEnabled() || sanitizeSessionId(sessionId) !== sessionId) return null;
  const db = openLocalSessionDatabase(path, false);
  const row = db && statement(db, 'SELECT pid, token, created_at FROM turn_leases WHERE session_id = ?').get(sessionId);
  return row ? { pid: Number(row.pid), token: String(row.token), createdAt: String(row.created_at) } : null;
}

export type LocalLiveTurn = LiveTurnDisplay & { version: 1; sessionId: string; token: string; sequence: number };

export function readLocalLiveTurn(sessionId: string, path = localSessionDatabasePath()): LocalLiveTurn | null {
  if (sessionServiceEnabled() || sanitizeSessionId(sessionId) !== sessionId) return null;
  const db = openLocalSessionDatabase(path, false);
  const row = db && statement(db, 'SELECT pid, token, live_json FROM turn_leases WHERE session_id = ?').get(sessionId);
  if (!row || !row.live_json || !isProcessAlive(Number(row.pid))) return null;
  try {
    const display = JSON.parse(String(row.live_json)) as LocalLiveTurn;
    return display.token === row.token && display.sessionId === sessionId && display.version === 1 ? display : null;
  } catch {
    return null;
  }
}

export function createSessionId(date = new Date()): string {
  const stamp = date
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z');
  return `${stamp}-${Math.random().toString(36).slice(2, 8)}`;
}

function sanitizeSessionId(id: string): string | null {
  const trimmed = id.trim();
  if (!trimmed || basename(trimmed) !== trimmed) return null;
  const safe = trimmed.replace(/\.json$/, '');
  return safe && /^[a-zA-Z0-9_.-]+$/.test(safe) ? safe : null;
}

export function parsePersistedSession(value: unknown): PersistedSession | null {
  if (!value || typeof value !== 'object') return null;
  const session = value as Partial<PersistedSession>;
  if (session.version !== 1) return null;
  if (!isNonEmptyString(session.id) || sanitizeSessionId(session.id) !== session.id) return null;
  if (!isNonEmptyString(session.title)) return null;
  if (!isNonEmptyString(session.createdAt) || !isNonEmptyString(session.updatedAt) || !isNonEmptyString(session.cwd)) {
    return null;
  }
  if (!session.snapshot || typeof session.snapshot !== 'object') return null;
  // 只接受当前的消息形态，加载时不做旧格式转换。
  if (session.snapshot.messageFormat !== PI_MESSAGE_FORMAT) return null;
  if (!isNonEmptyString(session.snapshot.providerId) || !isNonEmptyString(session.snapshot.model)) return null;
  if (!Array.isArray(session.snapshot.messages)) return null;
  if (!session.snapshot.messages.every(isPiMessage)) return null;
  if (!Array.isArray(session.snapshot.conversationMessages)) return null;
  if (!Array.isArray(session.snapshot.usageHistory)) return null;
  if (session.snapshot.subagentUsageHistory !== undefined && !Array.isArray(session.snapshot.subagentUsageHistory)) {
    return null;
  }
  // 耗时记录是纯展示数据：坏掉的条目丢掉就好，不值得为它拒掉整份会话。
  if (session.snapshot.turnTimings !== undefined) {
    session.snapshot.turnTimings = normalizeTurnTimings(session.snapshot.turnTimings);
  }
  // 插件状态缺失允许（没有任何插件写过），存在就必须是普通对象——它是「插件 id →
  // JSON」的映射，别的形状进不了读写路径，只会让每次保存都原样写回脏数据。
  if (session.snapshot.pluginState !== undefined && !isPlainRecord(session.snapshot.pluginState)) return null;
  // 覆盖只可能是「插件 id → 字符串映射」；别的形状读进来会让界面按字段渲染出一堆
  // 不存在的项，所以在解析阶段就拒绝，而不是留到运行期再清洗。
  if (session.snapshot.pluginSessionSettings !== undefined) {
    const record = session.snapshot.pluginSessionSettings;
    if (!isPlainRecord(record)) return null;
    for (const value of Object.values(record)) {
      if (!isPlainRecord(value)) return null;
      if (!Object.values(value).every((item) => typeof item === 'string')) return null;
    }
  }
  const turnState = isPersistedSessionTurnState(session.turnState) ? session.turnState : 'completed';
  // 「在等你选」只属于还没跑完的那一轮：轮次结束后残留的标记会让侧栏一直亮着一个
  // 不存在的问题。形状不对按缺省处理（同 parentSessionId），不为一个提示字段拒绝整条会话。
  const awaitingInput = normalizeAwaitingInput(session.awaitingInput, turnState);
  const protocol = session.snapshot.protocol;
  if (!isProviderProtocol(protocol)) return null;
  // 档位名随模型而变（`max`、`minimal`、`on` …），只做语法校验；是否被当前模型支持由
  // `normalizeModelEffort` 在恢复会话时收敛。
  if (!isEffortLevelName(session.snapshot.effort)) return null;
  const role = isNonEmptyString(session.snapshot.role) ? session.snapshot.role : 'default';
  const systemPrompt = normalizeSystemPrompt(session.snapshot.systemPrompt);
  const lastToolSchemas = normalizeAgentToolSchemas(session.snapshot.lastToolSchemas);
  return {
    ...session,
    // 父会话只是展示线索：坏值（不存在的形状、自指）丢掉就行，不为了一个
    // 可选的展示字段拒绝整条会话。
    parentSessionId: normalizeParentSessionId(session.parentSessionId, session.id),
    forkedFromSessionId: normalizeParentSessionId(session.forkedFromSessionId, session.id),
    // 机器归属同理：缺失表示「本字段出现之前写的会话」，由保存路径补当前机器；
    // 形状不对也当缺失，不能让一个脏字符串把会话永久判成别的机器的。
    originMachineId: normalizeOriginMachineId(session.originMachineId),
    turnState,
    ...(awaitingInput ? { awaitingInput } : { awaitingInput: undefined }),
    snapshot: {
      ...session.snapshot,
      protocol,
      role,
      // 宽松解析：只认 true，其他值当作「未定制」，不因此拒绝整条会话。
      capabilitiesCustomized: session.snapshot.capabilitiesCustomized === true ? true : undefined,
      displayUsage: normalizeDisplayUsage(session.snapshot.displayUsage),
      systemPrompt,
      lastToolSchemas,
      interruptedThinking: normalizeInterruptedThinking(
        session.snapshot.interruptedThinking,
        session.snapshot.providerId,
        protocol,
        session.snapshot.model,
      ),
      activeThinking: normalizeInterruptedThinking(
        session.snapshot.activeThinking,
        session.snapshot.providerId,
        protocol,
        session.snapshot.model,
      ),
      activeTurn: turnState === 'running' ? normalizeActiveTurn(session.snapshot.activeTurn) : undefined,
    },
  } as PersistedSession;
}

/** Validate the persisted transcript without dropping signed or provider metadata. */
function isPiMessage(value: unknown): value is Message {
  if (!isPlainRecord(value) || !isNonnegativeNumber(value.timestamp)) return false;
  if (value.role === 'user' || value.role === 'system') {
    return (
      typeof value.content === 'string' ||
      (Array.isArray(value.content) &&
        value.content.every((block) => isPiText(block) || (value.role === 'user' && isPiImage(block))))
    );
  }
  if (value.role === 'toolResult') {
    return (
      typeof value.toolCallId === 'string' &&
      isNonEmptyString(value.toolName) &&
      typeof value.isError === 'boolean' &&
      Array.isArray(value.content) &&
      value.content.every((block) => isPiText(block) || isPiImage(block))
    );
  }
  if (value.role !== 'assistant' || !Array.isArray(value.content)) return false;
  if (!isNonEmptyString(value.api) || !isNonEmptyString(value.provider) || !isNonEmptyString(value.model)) return false;
  if (!['pending', 'stop', 'length', 'toolUse', 'error', 'aborted', 'deferred'].includes(String(value.stopReason)))
    return false;
  const usage = value.usage;
  if (!isPlainRecord(usage) || !isPlainRecord(usage.cost)) return false;
  if (!['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'].every((key) => isNonnegativeNumber(usage[key])))
    return false;
  const cost = usage.cost;
  if (!['input', 'output', 'cacheRead', 'cacheWrite', 'total'].every((key) => isNonnegativeNumber(cost[key])))
    return false;
  return value.content.every((block) => {
    if (isPiText(block)) return true;
    if (!isPlainRecord(block)) return false;
    if (block.type === 'thinking')
      return (
        typeof block.thinking === 'string' &&
        (block.thinkingSignature === undefined || typeof block.thinkingSignature === 'string') &&
        (block.redacted === undefined || typeof block.redacted === 'boolean')
      );
    return (
      block.type === 'toolCall' &&
      typeof block.id === 'string' &&
      isNonEmptyString(block.name) &&
      isPlainRecord(block.arguments) &&
      (block.thoughtSignature === undefined || typeof block.thoughtSignature === 'string') &&
      (block.argumentsError === undefined || typeof block.argumentsError === 'string')
    );
  });
}

function isPiText(value: unknown): boolean {
  return (
    isPlainRecord(value) &&
    value.type === 'text' &&
    typeof value.text === 'string' &&
    (value.textSignature === undefined || typeof value.textSignature === 'string')
  );
}

function isPiImage(value: unknown): boolean {
  return (
    isPlainRecord(value) && value.type === 'image' && typeof value.data === 'string' && isNonEmptyString(value.mimeType)
  );
}

function isNonnegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function normalizeActiveTurn(value: unknown): PersistedRuntimeSnapshot['activeTurn'] {
  if (!isPlainRecord(value) || typeof value.committed !== 'boolean') return undefined;
  if (typeof value.input === 'string') return { input: value.input, committed: value.committed };
  if (!Array.isArray(value.input)) return undefined;
  const input: Exclude<AgentQueryContent, string> = [];
  for (const part of value.input) {
    if (!isPlainRecord(part)) return undefined;
    if (part.type === 'text' && typeof part.text === 'string') {
      input.push({ type: 'text', text: part.text });
    } else if (
      part.type === 'image' &&
      isPlainRecord(part.source) &&
      part.source.type === 'base64' &&
      typeof part.source.data === 'string' &&
      (part.source.media_type === 'image/jpeg' ||
        part.source.media_type === 'image/png' ||
        part.source.media_type === 'image/gif' ||
        part.source.media_type === 'image/webp')
    ) {
      input.push({
        type: 'image',
        source: { type: 'base64', media_type: part.source.media_type, data: part.source.data },
      });
    } else {
      return undefined;
    }
  }
  return { input, committed: value.committed };
}

function normalizeInterruptedThinking(
  value: unknown,
  providerId: string,
  protocol: ProviderProtocol,
  model: string,
): PersistedRuntimeSnapshot['interruptedThinking'] {
  if (!value || typeof value !== 'object') return undefined;
  const thinking = value as Partial<NonNullable<PersistedRuntimeSnapshot['interruptedThinking']>>;
  if (
    thinking.protocol !== protocol ||
    thinking.providerId !== providerId ||
    thinking.model !== model ||
    typeof thinking.apiBase !== 'string' ||
    typeof thinking.text !== 'string' ||
    !thinking.text
  )
    return undefined;
  return { providerId, protocol, model, apiBase: thinking.apiBase, text: thinking.text };
}

/** 父会话 id 必须是能落到磁盘的会话 id，且不能是自己（自指会让侧栏嵌套成环）。 */
function normalizeParentSessionId(value: unknown, selfId: string): string | undefined {
  if (!isNonEmptyString(value)) return undefined;
  const id = value.trim();
  if (id === selfId) return undefined;
  return sanitizeSessionId(id) === id ? id : undefined;
}

/**
 * 机器 id 是同步用来判断归属的键，形状不对就当作没有：宁可在本机保存时补一个
 * 当前机器，也不能让脏字符串把这条会话错判成「别人的」而在写回时被跳过。
 */
function normalizeOriginMachineId(value: unknown): string | undefined {
  if (!isNonEmptyString(value)) return undefined;
  const id = value.trim();
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ? id : undefined;
}

/**
 * 「在等你选」最多一百来个字：它要显示在侧栏一行里，长句子只会被省略号吃掉。
 * 类型不对或那一轮已经结束就丢掉——它只是提示，不该让整条会话读不出来。
 */
const MAX_AWAITING_INPUT = 120;

function normalizeAwaitingInput(value: unknown, turnState: PersistedSessionTurnState): string | undefined {
  if (turnState === 'completed') return undefined;
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text) return undefined;
  return text.length > MAX_AWAITING_INPUT ? text.slice(0, MAX_AWAITING_INPUT) : text;
}

function normalizeDisplayUsage(value: unknown): PersistedSnapshotDisplayUsage | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Partial<PersistedSnapshotDisplayUsage>;
  const totalTokens = record.totalTokens;
  if (typeof totalTokens !== 'number' || !Number.isFinite(totalTokens) || totalTokens < 0) return undefined;
  if (!isNonEmptyString(record.compactedAt)) return undefined;
  return {
    totalTokens,
    compactedAt: record.compactedAt,
    ...(typeof record.messageCount === 'number' && Number.isSafeInteger(record.messageCount) && record.messageCount >= 0
      ? { messageCount: record.messageCount }
      : {}),
    ...(record.usageId === null || isNonEmptyString(record.usageId) ? { usageId: record.usageId } : {}),
  };
}

/** 提示词只用于展示：坏值（不是字符串 / 空串）丢掉就行，不为了一个可选镜像拒绝整条会话。 */
function normalizeSystemPrompt(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return value.trim() ? value : undefined;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** 普通对象（不是数组、不是 Date/Map 这类实例）。插件状态只接受这种形状。 */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isPersistedSessionTurnState(value: unknown): value is PersistedSessionTurnState {
  return value === 'running' || value === 'completed' || value === 'aborted' || value === 'error';
}
