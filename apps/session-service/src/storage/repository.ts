import { createHash } from 'node:crypto';
import { objectKeyFor } from './paths.js';
import type { Database } from 'bun:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { timings } from '../request-timing.js';
import { readAccountStats } from './account-stats.js';
import {
  checkParent,
  deleteSession,
  forkSession,
  patchSession,
  type ForkSessionInput,
  type PatchSessionInput,
  type WriterMutation,
} from './lifecycle.js';
import { insertUsageInTransaction, readSessionUsage, readUsagePage, type UsagePageInput } from './usage.js';
import { writePluginSnapshot } from './plugin-data.js';
import {
  type AppendMessageInput,
  type AppendPartInput,
  type AppendTurnInput,
  type Change,
  type ChangeListOptions,
  type CompactInput,
  type CompactionRun,
  type CheckpointMessageInput,
  LeaseConflictError,
  LeaseRequiredError,
  type Lease,
  type Message,
  type ObjectCandidate,
  type ObjectRef,
  type ObjectRefInput,
  type Part,
  NotFoundError,
  RevisionConflictError,
  type Session,
  type SessionContents,
  type SessionHistoryContents,
  type SessionUsageContents,
  type CreateSessionInput,
  type Turn,
  type UsageEvent,
  type UsageInput,
  type PluginSnapshot,
  type CheckpointInput,
  CheckpointConflictError,
  InvalidCheckpointError,
  WARM_LEASE_PREFIX,
  IDLE_LEASE_PREFIX,
} from './types.js';

export { WARM_LEASE_PREFIX, IDLE_LEASE_PREFIX } from './types.js';

const SQLITE_VALUES = [] as const;
type SqlValue = string | number | null;
type Row = Record<string, unknown>;

function now(): number {
  return Date.now();
}

function id(): string {
  return crypto.randomUUID();
}

function json(value: Record<string, unknown> | undefined): string {
  return JSON.stringify(value ?? {});
}

function parseJson(value: unknown): Record<string, unknown> {
  if (typeof value !== 'string') return {};
  const parsed: unknown = JSON.parse(value);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  return parsed as Record<string, unknown>;
}

function run(db: Database, sql: string, params: readonly SqlValue[] = SQLITE_VALUES): void {
  db.query(sql).run(...params);
}

function get<T extends Row>(db: Database, sql: string, params: readonly SqlValue[] = SQLITE_VALUES): T | null {
  return (db.query(sql).get(...params) as T | undefined) ?? null;
}

function all<T extends Row>(db: Database, sql: string, params: readonly SqlValue[] = SQLITE_VALUES): T[] {
  return db.query(sql).all(...params) as T[];
}

/** 1–2 个字符搜索的总预算：到点就返回已扫到的部分，绝不长时间占住事件循环。 */
const SHORT_QUERY_BUDGET_MS = 2_000;
/** 每个同步分片最多跑这么久，跑满就让出一次事件循环，让别的请求先过。 */
const SHORT_QUERY_SLICE_MS = 40;
/** 一次读多少行正文：单个会话的巨型工具输出也不会独占一整个分片。 */
const SHORT_QUERY_ROWS_PER_PAGE = 120;
/** 一次翻多少个会话（走 sessions_user_updated_idx，从新到旧）。 */
const SHORT_QUERY_SESSION_PAGE = 12;
/** 每条命中只保留命中点前后这么长的一段：工具结果动辄几十 KB，整段留在内存里没意义。 */
const SHORT_QUERY_WINDOW = 2_000;
/** 同一个短词在这段时间内重复问（打字时不罕见）直接复用结果，不再扫一遍。 */
const SHORT_QUERY_REUSE_MS = 5_000;
/** 复用表最多留几条，防止长时间运行堆出几十 MB。 */
const SHORT_QUERY_REUSE_ENTRIES = 8;
/** 会话列表复用表的上限：侧栏只翻前面几页，留 8 组够用。 */
const SESSION_LIST_CACHE_ENTRIES = 8;
/** Limit checkpoint prefix comparison so an early rewrite mismatch does not load the whole history. */
const CHECKPOINT_COMPARE_BATCH = 128;
/**
 * 压缩写下的 `displayUsage` 是否还作数：它描述的是「压缩之后」的占用，比压缩前那条
 * 用量回执新。压缩之后又来了新回执，就以回执为准（回执才是真实请求量出来的）。
 *
 * 客户端按同一套规则判断（`packages/mica-context/contextUsage.js` 的
 * `activeDisplayUsage`）。服务端只看时刻：`displayUsage.usageId` 与这里的用量行 id
 * 不是同一个 id，拿它比对永远对不上。
 */
function activeDisplayUsage(
  value: unknown,
  lastUsage: { usageId?: string; occurredAt: string } | null,
): { totalTokens: number } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const display = value as Row;
  const totalTokens = display.totalTokens;
  if (typeof totalTokens !== 'number' || !Number.isFinite(totalTokens) || totalTokens < 0) return null;
  // 客户端按回执 id 判断（`packages/mica-context/contextUsage.js` 的
  // `activeDisplayUsage`）：压缩基线只在「它记的那次请求仍是最后一条回执」时
  // 成立。仅比时刻会被同一时刻附近的子代理 / 辅助请求骗过去，读数和会话详情
  // 就会各说各的。
  if (display.usageId !== undefined) {
    const displayUsageId = typeof display.usageId === 'string' ? display.usageId : null;
    return displayUsageId === (lastUsage?.usageId ?? null) ? { totalTokens } : null;
  }
  const compactedAt = Date.parse(typeof display.compactedAt === 'string' ? display.compactedAt : '');
  if (!Number.isFinite(compactedAt)) return null;
  const reportedAt = Date.parse(lastUsage?.occurredAt ?? '');
  return reportedAt > compactedAt ? null : { totalTokens };
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** 命中点前后各留一段就够拼 snippet 了，别把整段工具输出顶进内存和响应体。 */
function clipAround(text: string, at: number): string {
  if (text.length <= SHORT_QUERY_WINDOW) return text;
  const from = Math.max(0, at - 600);
  return text.slice(from, from + SHORT_QUERY_WINDOW);
}

interface ContentSearchRow extends Row {
  sessionId: string;
  title: string | null;
  updatedAt: number;
  text: string;
}

/** 列表投影：只有侧栏/机器归属要用的字段，metadata 只剩 originMachineId。 */
interface SessionListRow extends Row {
  id: string;
  user_id: string;
  title: string | null;
  cwd: string | null;
  parent_session_id: string | null;
  status: string;
  created_at: number;
  updated_at: number;
  content_revision: number;
  origin_machine_id: string | null;
  origin_machine_name: string | null;
  forked_from_session_id: string | null;
}

// These fields follow metadata_json on disk or are extracted from it. Reading
// them can require overflow pages even for a tiny directory response.
type DirectoryLinks = Pick<SessionListRow, 'id' | 'content_revision' | 'parent_session_id' | 'origin_machine_id' | 'forked_from_session_id'>;
const DIRECTORY_LINKS = `s.parent_session_id, s.origin_machine_id,
  json_extract(s.metadata_json, '$.forkedFromSessionId') AS forked_from_session_id`;
const DIRECTORY_LINK_LIMIT = 5000;

interface SessionRow extends Row {
  id: string;
  user_id: string;
  title: string | null;
  cwd: string | null;
  parent_session_id: string | null;
  status: string;
  created_at: number;
  updated_at: number;
  content_revision: number;
  metadata_json: string;
}

interface TurnRow extends Row {
  id: string;
  session_id: string;
  seq: number;
  kind: string;
  status: string;
  client_request_id: string | null;
  started_at: number | null;
  finished_at: number | null;
  provider: string | null;
  model: string | null;
  error_code: string | null;
  metadata_json: string;
  created_at: number;
}

interface MessageRow extends Row {
  id: string;
  session_id: string;
  turn_id: string | null;
  seq: number;
  role: string;
  kind: string;
  metadata_json: string;
  created_at: number;
}

interface PartRow extends Row {
  id: string;
  message_id: string;
  ordinal: number;
  part_type: string;
  inline_payload: string | null;
  object_hash: string | null;
  mime_type: string | null;
  byte_size: number;
  sha256: string | null;
  metadata_json: string;
}

interface CompactionRow extends Row {
  id: string;
  session_id: string;
  expected_revision: number;
  resulting_revision: number;
  deleted_messages: number;
  deleted_parts: number;
  deleted_bytes: number;
  metadata_json: string;
  created_at: number;
}

interface LeaseRow extends Row {
  id: string;
  session_id: string;
  owner_id: string;
  expires_at: number;
  created_at: number;
  updated_at: number;
}

interface ChangeRow extends Row {
  id: string;
  sequence: number;
  user_id: string;
  entity_type: string;
  entity_id: string;
  action: string;
  revision: number | null;
  payload_json: string;
  created_at: number;
}

interface ObjectRefRow extends Row {
  id: string;
  user_id: string;
  session_id: string | null;
  object_hash: string;
  object_key: string;
  byte_size: number;
  mime_type: string | null;
  created_at: number;
  deleted_at: number | null;
}

function mapSession(row: SessionRow): Session {
  return {
    id: row.id,
    userId: row.user_id,
    title: row.title,
    cwd: row.cwd,
    parentSessionId: row.parent_session_id,
    status: row.status as Session['status'],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    contentRevision: row.content_revision,
    metadata: parseJson(row.metadata_json),
  };
}

function mapSessionListRow(row: SessionListRow): Session {
  return {
    id: row.id,
    userId: row.user_id,
    title: row.title,
    cwd: row.cwd,
    parentSessionId: row.parent_session_id,
    status: row.status as Session['status'],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    contentRevision: row.content_revision,
    // 列表投影只带这一个元数据字段，别在这里指望拿到完整 metadata。
    metadata: {
      ...(row.origin_machine_id === null
        ? {}
        : {
            originMachineId: row.origin_machine_id,
            ...(row.origin_machine_name ? { originMachineName: row.origin_machine_name } : {}),
          }),
      ...(row.forked_from_session_id ? { forkedFromSessionId: row.forked_from_session_id } : {}),
    },
  };
}

function mapTurn(row: TurnRow): Turn {
  return {
    id: row.id,
    sessionId: row.session_id,
    seq: row.seq,
    kind: row.kind as Turn['kind'],
    status: row.status as Turn['status'],
    clientRequestId: row.client_request_id,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    provider: row.provider,
    model: row.model,
    errorCode: row.error_code,
    metadata: parseJson(row.metadata_json),
    createdAt: row.created_at,
  };
}

function mapMessage(row: MessageRow): Message {
  return {
    id: row.id,
    sessionId: row.session_id,
    turnId: row.turn_id,
    seq: row.seq,
    role: row.role,
    kind: row.kind,
    metadata: parseJson(row.metadata_json),
    createdAt: row.created_at,
  };
}

function mapPart(row: PartRow): Part {
  return {
    id: row.id,
    messageId: row.message_id,
    ordinal: row.ordinal,
    partType: row.part_type,
    inlinePayload: row.inline_payload,
    objectHash: row.object_hash,
    mimeType: row.mime_type,
    byteSize: row.byte_size,
    sha256: row.sha256,
    metadata: parseJson(row.metadata_json),
  };
}

function mapCompaction(row: CompactionRow): CompactionRun {
  return {
    id: row.id,
    sessionId: row.session_id,
    expectedRevision: row.expected_revision,
    resultingRevision: row.resulting_revision,
    deletedMessages: row.deleted_messages,
    deletedParts: row.deleted_parts,
    deletedBytes: row.deleted_bytes,
    metadata: parseJson(row.metadata_json),
    createdAt: row.created_at,
  };
}

function mapLease(row: LeaseRow): Lease {
  return {
    id: row.id,
    sessionId: row.session_id,
    ownerId: row.owner_id,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapObjectRef(row: ObjectRefRow): ObjectRef {
  return {
    id: row.id,
    userId: row.user_id,
    sessionId: row.session_id,
    objectHash: row.object_hash,
    objectKey: row.object_key,
    byteSize: row.byte_size,
    mimeType: row.mime_type,
    createdAt: row.created_at,
    deletedAt: row.deleted_at,
  };
}

/**
 * The concrete storage port consumed by the application adapter.
 *
 * Keep this separate from application/ports.ts: that port is the HTTP-facing
 * command boundary, while this one exposes the normalized SQLite operations.
 * In particular, checkpointPreflight and checkpointSession are deliberately
 * both public.  The adapter must preflight before staging object bytes, then
 * call checkpointSession which repeats the lease/CAS check inside the write
 * transaction.
 */
export interface ContentSearchHit {
  sessionId: string;
  title: string | null;
  updatedAt: number;
  text: string;
}

export interface ContentSearchResult {
  hits: ContentSearchHit[];
  /** 已经捞到调用方要的行数，库里可能还有更多命中。 */
  truncated: boolean;
  /** 预算用完了就收工：更早的会话没扫到，结果可能不全。 */
  partial: boolean;
  /** 实际扫过多少个会话，用于告诉用户「搜了多大范围」。 */
  scannedSessions: number;
}

export interface SessionRepository {
  createSession(input?: CreateSessionInput): Session;
  listSessions(options?: { limit?: number; offset?: number }): Session[];
  syncSessionList(since?: string): {
    sessions: Session[]; runningIds: string[]; awaitingIds: string[]; removed: string[]; delta: boolean; version?: string;
  };
  liveLeaseSessions(at?: number): Array<{
    id: string;
    title: string | null;
    cwd: string | null;
    updatedAt: number;
    originMachineId?: string;
    /** 这一轮正在等用户做一个选择（侧栏换成「在等你选」形态）。 */
    awaiting?: boolean;
  }>;
  accountStats(range?: Parameters<typeof readAccountStats>[2]): ReturnType<typeof readAccountStats>;
  getSessionMeta(sessionId: string, includeTurnTimings?: boolean, includeSystemPrompt?: boolean): Record<string, unknown>;
  getCheckpointReceipt(sessionId: string, idempotencyKey: string): { revision: number; createdAt: number } | null;
  getSessionDiagnostics(sessionId: string): Record<string, unknown>;
  searchContents(query: string, limit: number): Promise<ContentSearchResult>;
  getSession(sessionId: string): Session;
  getSessionContents(sessionId: string): SessionContents;
  getSessionUsageContents(sessionId: string): SessionUsageContents;
  getSessionHistoryContents(sessionId: string): SessionHistoryContents;
  checkpointPreflight(sessionId: string, input: CheckpointInput, requestHash: string): SessionContents | undefined;
  checkpointPreflight(sessionId: string, input: CheckpointInput, requestHash: string, revisionOnly: true): number | undefined;
  checkpointSession(sessionId: string, input: CheckpointInput, requestHash: string): SessionContents;
  checkpointSession(sessionId: string, input: CheckpointInput, requestHash: string, revisionOnly: true): number;
  appendTurn(sessionId: string, input?: AppendTurnInput, expectedRevision?: number): Turn;
  appendMessage(sessionId: string, input: AppendMessageInput, expectedRevision?: number): Message;
  appendPart(messageId: string, input: AppendPartInput, expectedRevision?: number): Part;
  recordUsage(sessionId: string, input: UsageInput): UsageEvent;
  recordAccountUsage(sessionId: string | null, input: UsageInput, requireLiveSession?: boolean): UsageEvent;
  listAccountUsage(input?: UsagePageInput): ReturnType<typeof readUsagePage>;
  forkSession(sessionId: string, input?: ForkSessionInput): Session;
  patchSession(sessionId: string, input: PatchSessionInput): Session;
  deleteSession(sessionId: string, input: WriterMutation): { id: string; deleted: true; revision: number };
  compactSession(sessionId: string, input: CompactInput): CompactionRun;
  acquireLease(sessionId: string, ownerId: string, ttlMs?: number, at?: number, warm?: boolean, idle?: boolean): Lease & { revision: number; usageCount: number };
  requireLease(sessionId: string, leaseId: string, at?: number): void;
  releaseLease(sessionId: string, leaseId: string): boolean;
  listChanges(options?: ChangeListOptions): Change[];
  createObjectRef(input: ObjectRefInput): ObjectRef;
  deleteObjectRef(refId: string): boolean;
  listObjectDeleteCandidates(limit?: number): ObjectCandidate[];
  objectState(hash: string): 'live' | 'retired' | 'unlinked';
  forgetRetired(hash: string): void;
  forgetRetiredMany(hashes: readonly string[]): number;
  liveHashes(): Set<string>;
  ownsMessage(sessionId: string, messageId: string): boolean;
  ownsTurn(sessionId: string, turnId: string): boolean;
  listUsage(sessionId: string): UsageEvent[];
}

export class SqliteRepository implements SessionRepository {
  /** 短词搜索的复用表：同一查询在几秒内重复问就不再扫一遍（见 searchShortQuery）。 */
  private readonly shortQueryCache = new Map<string, { at: number; result: Promise<ContentSearchResult> }>();
  /** 会话列表的复用表：键是 `limit:offset`，写入后整表作废（见 listSessions）。 */
  private readonly sessionListCache = new Map<string, Session[]>();
  // Unlike page snapshots, these are revalidated by revision on every use.
  private readonly directoryLinks = new Map<string, DirectoryLinks>();

  constructor(
    private readonly db: Database,
    private readonly userId: string,
  ) {}

  /** Drop projections derived from current WAL state after another connection writes. */
  invalidateReadCaches(): void {
    this.shortQueryCache.clear();
    this.sessionListCache.clear();
  }

  private transaction<T>(callback: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = callback();
      this.db.exec('COMMIT');
      // 正文变了，短词搜索的复用结果就得作废：压缩/删除之后不能再把旧片段答给用户。
      this.invalidateReadCaches();
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private requireSession(sessionId: string): SessionRow {
    const row = get<SessionRow>(this.db, "SELECT * FROM sessions WHERE id = ? AND user_id = ? AND status <> 'deleted'", [
      sessionId,
      this.userId,
    ]);
    if (!row) throw new NotFoundError('session', sessionId);
    return row;
  }

  private requireRevision(sessionId: string, expected: number): SessionRow {
    const row = this.requireSession(sessionId);
    if (row.content_revision !== expected) {
      throw new RevisionConflictError(sessionId, expected, row.content_revision);
    }
    return row;
  }

  private bumpRevision(sessionId: string, timestamp: number): number {
    const row = get<{ content_revision: number }>(
      this.db,
      'UPDATE sessions SET content_revision = content_revision + 1, updated_at = ? WHERE id = ? AND user_id = ? RETURNING content_revision',
      [timestamp, sessionId, this.userId],
    );
    if (!row) throw new NotFoundError('session', sessionId);
    return row.content_revision;
  }

  private change(
    entityType: string,
    entityId: string,
    action: string,
    revision: number | null,
    payload: Record<string, unknown>,
    timestamp: number,
  ): void {
    const sequence =
      (get<{ sequence: number | null }>(this.db, 'SELECT MAX(sequence) AS sequence FROM change_log')?.sequence ?? 0) +
      1;
    run(
      this.db,
      `INSERT INTO change_log
      (id, sequence, user_id, entity_type, entity_id, action, revision, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id(), sequence, this.userId, entityType, entityId, action, revision, JSON.stringify(payload), timestamp],
    );
  }

  createSession(input: CreateSessionInput = {}): Session {
    const createdAt = input.createdAt ?? now();
    const updatedAt = input.updatedAt ?? createdAt;
    const sessionId = input.id ?? id();
    return this.transaction(() => {
      checkParent(this.db, this.userId, sessionId, input.parentSessionId ?? null);
      run(
        this.db,
        `INSERT INTO sessions
        (id, user_id, title, cwd, parent_session_id, status, created_at, updated_at,
         content_revision, metadata_json, origin_machine_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        [
          sessionId,
          this.userId,
          input.title ?? null,
          input.cwd ?? null,
          input.parentSessionId ?? null,
          input.status ?? 'active',
          createdAt,
          updatedAt,
          json(input.metadata),
          typeof input.metadata?.originMachineId === 'string'
            ? input.metadata.originMachineId
            : null,
        ],
      );
      this.change('session', sessionId, 'created', 0, {}, createdAt);
      return this.getSession(sessionId);
    });
  }

  listSessions(options: { limit?: number; offset?: number } = {}): Session[] {
    // HTTP pageQuery accepts up to 5000 rows. Keep the storage cap aligned: otherwise a
    // request for 2000 silently returns only 500 and reports no next cursor, so callers
    // (the desktop sidebar in particular) believe the account has only 500 sessions.
    const limit = Math.max(1, Math.min(5000, Math.floor(options.limit ?? 100)));
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const key = `${limit}:${offset}`;
    const cached = this.sessionListCache.get(key);
    if (cached) return cached;
    // 列表只要很少几个元数据字段（`summary()` 里就一个 originMachineId），绝不能把
    // metadata_json 整份搬进 JS：线上这张表 metadata_json 合计 63MB、单行最大 1MB，
    // `SELECT *` + JSON.parse 让一次 limit=5000 的列表要 0.6 秒，而侧栏每秒都在问。
    const value = this.db.transaction(() => this.readListRows(limit, offset)).deferred();
    if (this.sessionListCache.size >= SESSION_LIST_CACHE_ENTRIES) {
      const oldest = this.sessionListCache.keys().next();
      if (!oldest.done) this.sessionListCache.delete(oldest.value);
    }
    this.sessionListCache.set(key, value);
    return value;
  }

  private rememberLinks({ id, content_revision, parent_session_id, origin_machine_id, forked_from_session_id }: DirectoryLinks) {
    this.directoryLinks.set(id, { id, content_revision, parent_session_id, origin_machine_id, forked_from_session_id });
    if (this.directoryLinks.size > DIRECTORY_LINK_LIMIT) this.directoryLinks.delete(this.directoryLinks.keys().next().value!);
  }

  private readListRows(limit: number, offset: number, ids?: string[]): Session[] {
    if (ids?.length === 0) return [];
    // First read and small/delta queries stay single-pass. On later large
    // pages read order/status/revisions, not every JSON blob. Both queries
    // run in one snapshot, including when called from syncSessionList.
    const reuse = !ids && limit > 200 && this.directoryLinks.size > 0;
    const rows = all<SessionListRow>(
      this.db,
      `SELECT s.id, s.user_id, s.title, s.cwd, s.status,
              s.created_at, s.updated_at, s.content_revision${reuse ? '' : `, ${DIRECTORY_LINKS}`}
         FROM sessions s
        WHERE s.user_id = ? AND s.status <> 'deleted'
          ${ids ? 'AND s.id IN (SELECT value FROM json_each(?))' : ''}
        ORDER BY s.updated_at DESC, s.id DESC LIMIT ? OFFSET ?`,
      [this.userId, ...(ids ? [JSON.stringify(ids)] : []), limit, offset],
    );
    if (reuse) {
      const missing = new Map<string, SessionListRow>();
      for (const row of rows) {
        const links = this.directoryLinks.get(row.id);
        if (links?.content_revision === row.content_revision) Object.assign(row, links);
        else missing.set(row.id, row);
      }
      if (missing.size) {
        const fresh = all<DirectoryLinks>(this.db,
          `SELECT s.id, s.content_revision, ${DIRECTORY_LINKS} FROM sessions s
           WHERE s.user_id=? AND s.id IN (SELECT value FROM json_each(?))`,
          [this.userId, JSON.stringify([...missing.keys()])]);
        for (const links of fresh) {
          Object.assign(missing.get(links.id)!, links);
          this.rememberLinks(links);
        }
      }
    } else {
      for (const row of rows) this.rememberLinks(row);
    }
    const machineNames = new Map<string, string>();
    for (const machine of all<{
      machine_id: string;
      machine_name: string;
      previous_ids_json: string;
    }>(this.db, 'SELECT machine_id, machine_name, previous_ids_json FROM machines')) {
      machineNames.set(machine.machine_id, machine.machine_name);
      let previousIds: unknown = [];
      try {
        previousIds = JSON.parse(machine.previous_ids_json);
      } catch {
        // A malformed historical alias must not break the whole session list.
      }
      for (const previousId of Array.isArray(previousIds) ? previousIds : []) {
        if (typeof previousId === 'string') machineNames.set(previousId, machine.machine_name);
      }
    }
    return rows.map((row) =>
      mapSessionListRow({
        ...row,
        origin_machine_name:
          row.origin_machine_id === null
            ? null
            : machineNames.get(row.origin_machine_id) ?? null,
      }),
    );
  }

  // Read the cursor, changed rows and expiring leases from one SQLite snapshot.
  // A changed machine alias or replaced DB invalidates the entire client view.
  syncSessionList(since?: string) {
    return this.db.transaction(() => {
      const latest = get<{ sequence: number; id: string }>(this.db,
        'SELECT sequence, id FROM change_log WHERE user_id=? ORDER BY sequence DESC LIMIT 1', [this.userId]);
      const sequence = latest?.sequence ?? 0;
      const machines = all<Row>(this.db,
        'SELECT machine_id, machine_name, previous_ids_json FROM machines ORDER BY machine_id');
      const registry = createHash('sha256').update(JSON.stringify(machines)).digest('hex').slice(0, 24);
      const version = `${sequence}.${latest?.id ?? 'empty'}.${registry}`;
      const liveLeases = all<{ id: string; awaiting: number }>(this.db,
        `SELECT l.session_id AS id,
                CASE WHEN json_extract(s.metadata_json, '$.turnState') = 'running'
                      AND COALESCE(TRIM(json_extract(s.metadata_json, '$.awaitingInput')), '') <> ''
                     THEN 1 ELSE 0 END AS awaiting
           FROM session_leases l
           JOIN sessions s ON s.id = l.session_id
          WHERE l.expires_at > ? AND l.owner_id NOT LIKE '${WARM_LEASE_PREFIX}%'
            AND l.owner_id NOT LIKE '${IDLE_LEASE_PREFIX}%'
          ORDER BY l.session_id`, [now()]);
      const runningIds = liveLeases.map((r) => r.id);
      const awaitingIds = liveLeases.filter((r) => Number(r.awaiting) === 1).map((r) => r.id);
      const [offset, anchor, names] = (since ?? '').split('.');
      const after = Number(offset);
      if (registry === names && Number.isSafeInteger(after) && after >= 0 && after <= sequence && sequence - after <= 512) {
        const base = after === 0 ? 'empty' : get<{ id: string }>(this.db,
          'SELECT id FROM change_log WHERE user_id=? AND sequence=?', [this.userId, after])?.id;
        if (base && base === anchor) {
          const changes = this.listChanges({ after, limit: 512 });
          const ids = new Set<string>();
          let complete = changes.length === sequence - after;
          for (const change of changes) {
            if (change.entityType === 'settings' || change.entityType === 'object_ref' || change.entityType === 'usage_event') continue;
            const id = change.entityType === 'session' ? change.entityId : change.payload.sessionId;
            if (typeof id !== 'string') { complete = false; break; }
            ids.add(id);
          }
          if (complete) {
            const sessions = this.readListRows(512, 0, [...ids]);
            for (const row of sessions) ids.delete(row.id);
            return { sessions, runningIds, awaitingIds, removed: [...ids], delta: true, version };
          }
        }
      }
      const sessions = this.readListRows(5000, 0);
      return { sessions, runningIds, awaitingIds, removed: [], delta: false, version: sessions.length < 5000 ? version : undefined };
    }).deferred();
  }

  /**
   * 现在还有人持有租约的会话：侧栏拿它点亮「正在跑」。
   *
   * 租约是唯一能说明「这个会话此刻真的有人在写」的事实——快照里的 turnState 在宿主崩溃后
   * 会一直停在 running，按它画呼吸灯就等于让一条已死的会话永远闪下去。过期的租约行我们
   * 不清扫也不参与判断，只按 expires_at 过滤，所以客户端重连晚到一点也不会让灯闪断。
   *
   * 休眠预热租约（owner 带 `warm:` 前缀）不算：它只是「用户刚点进输入框/刚敲了字，下一轮
   * 想省一次取锁往返」，没有轮次在跑，不能点亮呼吸灯（否则一聚焦会话灯就一直闪）。
   *
   * 安静租约（owner 带 `idle:` 前缀）同样不算：那是轮次结束之后的维护写入（迟到 notice、
   * 记账、UI 动作落盘、自动改名），灯不该在回答结束之后又亮起来。
   */
  liveLeaseSessions(at = Date.now()) {
    return all<{
      id: string;
      title: string | null;
      cwd: string | null;
      updated_at: number;
      origin_machine_id: string | null;
      awaiting: number;
    }>(
      this.db,
      `SELECT s.id, s.title, s.cwd, s.updated_at, s.origin_machine_id,
              CASE WHEN json_extract(s.metadata_json, '$.turnState') = 'running'
                    AND COALESCE(TRIM(json_extract(s.metadata_json, '$.awaitingInput')), '') <> ''
                   THEN 1 ELSE 0 END AS awaiting
         FROM session_leases l
         JOIN sessions s ON s.id = l.session_id
        WHERE l.expires_at > ? AND l.owner_id NOT LIKE '${WARM_LEASE_PREFIX}%'
          AND l.owner_id NOT LIKE '${IDLE_LEASE_PREFIX}%'
        ORDER BY l.updated_at DESC, s.id`,
      [at],
    ).map((row) => {
      return {
        id: row.id,
        title: row.title,
        cwd: row.cwd,
        updatedAt: Number(row.updated_at),
        ...(typeof row.origin_machine_id === 'string'
          ? { originMachineId: row.origin_machine_id }
          : {}),
        ...(Number(row.awaiting) === 1 ? { awaiting: true } : {}),
      };
    });
  }

  accountStats(range?: Parameters<typeof readAccountStats>[2]): ReturnType<typeof readAccountStats> {
    return readAccountStats(this.db, this.userId, range);
  }

  getSessionMeta(
    sessionId: string,
    includeTurnTimings = false,
    includeSystemPrompt = false,
  ): Record<string, unknown> {
    const session = this.requireSession(sessionId);
    const metadata = parseJson(session.metadata_json);
    type UsageRow = {
      id: string;
      idempotency_key: string;
      created_at: number;
      provider: string | null;
      provider_id: string | null;
      model: string | null;
      input_tokens: number | null;
      cached_input_tokens: number | null;
      output_tokens: number | null;
      total_tokens: number | null;
    };
    const usageByKey = (key: string) =>
      get<UsageRow>(
        this.db,
        `SELECT id, idempotency_key, created_at, provider, provider_id, model, input_tokens,
          cached_input_tokens, output_tokens, total_tokens
         FROM usage_events WHERE user_id = ? AND session_id = ? AND idempotency_key = ?
         LIMIT 1`,
        [this.userId, sessionId, key],
      );
    // 快照里的 `lastUsageKey` 才是这条会话的主回执（客户端解码也是按它取）。
    // 直接取 `sequence` 最大的一条会把随后记账的子代理 / 辅助请求当成主用量，
    // 客户端的占用读数与会话详情因此对不上。只有 key 缺失或已找不到时才回退。
    const lastUsageKey = typeof metadata.lastUsageKey === 'string' ? metadata.lastUsageKey : '';
    const latest = (lastUsageKey ? usageByKey(lastUsageKey) : null) ?? get<UsageRow>(
      this.db,
      `SELECT id, idempotency_key, created_at, provider, provider_id, model, input_tokens,
        cached_input_tokens, output_tokens, total_tokens
       FROM usage_events WHERE user_id = ? AND session_id = ?
       ORDER BY (turn_id IS NOT NULL) DESC, sequence DESC LIMIT 1`,
      [this.userId, sessionId],
    );
    const messages =
      get<{ count: number }>(this.db, 'SELECT COUNT(*) AS count FROM messages WHERE session_id = ?', [sessionId])
        ?.count ?? 0;
    const usageCount =
      get<{ count: number }>(
        this.db,
        'SELECT COUNT(*) AS count FROM usage_events WHERE user_id = ? AND session_id = ?',
        [this.userId, sessionId],
      )?.count ?? 0;
    const todo = get<{ value_json: string }>(
      this.db,
      `SELECT value_json FROM plugin_data
       WHERE session_id = ? AND plugin_id = 'todo' AND kind = 'state'`,
      [sessionId],
    );
    const todoValue = todo ? parseJson(todo.value_json) : {};
    const systemPrompt = includeSystemPrompt
      ? get<{ inline_payload: string | null; object_hash: string | null }>(
          this.db,
          `SELECT p.inline_payload, p.object_hash
             FROM parts p JOIN messages m ON m.id = p.message_id
            WHERE m.session_id = ? AND m.kind = 'system_prompt' AND p.part_type = 'text'
            ORDER BY m.seq DESC, p.ordinal DESC LIMIT 1`,
          [sessionId],
        )
      : null;
    const lastUsage = latest
      ? {
          // 客户端认的是快照里的 usageId（写入时就是 idempotency_key），不是这一行的
          // 数据库主键；返回行 id 会让 `mergeSavedContext` / `activeDisplayUsage` 把
          // 同一条回执当成两条。
          usageId: latest.idempotency_key,
          occurredAt: new Date(latest.created_at).toISOString(),
          provider: latest.provider,
          providerId: latest.provider_id,
          model: latest.model,
          inputTokens: latest.input_tokens ?? 0,
          cachedInputTokens: latest.cached_input_tokens ?? 0,
          outputTokens: latest.output_tokens ?? 0,
          totalTokens:
            latest.total_tokens ?? (latest.input_tokens ?? 0) + (latest.output_tokens ?? 0),
        }
      : null;
    // 压缩之后上下文会一下小很多，但最后一条用量回执还是压缩前那次的数：只看回执，
    // 客户端的占用读数会一直停在旧值，直到下一次请求为止。
    const displayUsage = activeDisplayUsage(metadata.displayUsage, lastUsage);
    return {
      id: session.id,
      title: session.title,
      cwd: session.cwd,
      revision: session.content_revision,
      createdAt: session.created_at,
      updatedAt: session.updated_at,
      providerId: metadata.providerId ?? null,
      model: metadata.model ?? null,
      effort: metadata.effort ?? null,
      role: metadata.role ?? 'default',
      turnState: metadata.turnState ?? 'completed',
      awaitingInput: metadata.awaitingInput ?? null,
      contextWindowSize: metadata.contextWindowSize ?? null,
      contextUsage: displayUsage
        ? { totalTokens: displayUsage.totalTokens, estimated: true }
        : lastUsage
          ? { totalTokens: lastUsage.totalTokens, estimated: true }
          : null,
      lastUsage,
      messageCount: messages,
      usageCount,
      ...(includeTurnTimings && Array.isArray(metadata.turnTimings)
        ? { turnTimings: metadata.turnTimings }
        : {}),
      todoInput: Array.isArray(todoValue.items) ? todoValue.items : null,
      ...(includeSystemPrompt && (systemPrompt || typeof metadata.systemPrompt === 'string')
        ? {
            systemPrompt:
              systemPrompt?.inline_payload ??
              (typeof metadata.systemPrompt === 'string' ? metadata.systemPrompt : undefined),
            ...(systemPrompt?.object_hash ? { systemPromptObjectHash: systemPrompt.object_hash } : {}),
          }
        : {}),
    };
  }

  getCheckpointReceipt(sessionId: string, idempotencyKey: string): { revision: number; createdAt: number } | null {
    this.requireSession(sessionId);
    const row = get<{ revision: number; created_at: number }>(
      this.db,
      `SELECT revision, created_at FROM checkpoint_receipts
        WHERE session_id = ? AND idempotency_key = ?`,
      [sessionId, idempotencyKey],
    );
    return row ? { revision: row.revision, createdAt: row.created_at } : null;
  }

  /** Small incident snapshot; deliberately excludes transcript bodies. */
  getSessionDiagnostics(sessionId: string): Record<string, unknown> {
    const session = this.requireSession(sessionId);
    const lease = get<LeaseRow>(
      this.db,
      `SELECT id, owner_id, expires_at, created_at, updated_at
         FROM session_leases WHERE session_id = ?`,
      [sessionId],
    );
    const metadata = parseJson(session.metadata_json);
    const turns = all<TurnRow>(
      this.db,
      `SELECT id, seq, kind, status, client_request_id, started_at, finished_at,
              provider, model, error_code, created_at
         FROM turns WHERE session_id = ? ORDER BY seq DESC LIMIT 10`,
      [sessionId],
    ).map((turn) => ({
      id: turn.id,
      seq: turn.seq,
      kind: turn.kind,
      status: turn.status,
      ...(turn.client_request_id ? { clientRequestId: turn.client_request_id } : {}),
      startedAt: turn.started_at,
      finishedAt: turn.finished_at,
      ...(turn.provider ? { provider: turn.provider } : {}),
      ...(turn.model ? { model: turn.model } : {}),
      ...(turn.error_code ? { errorCode: turn.error_code } : {}),
      createdAt: turn.created_at,
    }));
    const latestChange = get<{ sequence: number; revision: number | null; created_at: number }>(
      this.db,
      `SELECT sequence, revision, created_at FROM change_log
        WHERE user_id = ? AND entity_id = ? ORDER BY sequence DESC LIMIT 1`,
      [this.userId, sessionId],
    );
    const latestReceipt = get<{ idempotency_key: string; revision: number; created_at: number }>(
      this.db,
      `SELECT idempotency_key, revision, created_at FROM checkpoint_receipts
        WHERE session_id = ? ORDER BY created_at DESC LIMIT 1`,
      [sessionId],
    );
    const owner = lease?.owner_id ?? '';
    const kind = owner.startsWith(WARM_LEASE_PREFIX)
      ? 'warm'
      : owner.startsWith(IDLE_LEASE_PREFIX)
        ? 'idle'
        : owner
          ? 'turn'
          : undefined;
    return {
      session: {
        id: session.id,
        revision: session.content_revision,
        status: session.status,
        turnState: metadata.turnState ?? 'completed',
        updatedAt: session.updated_at,
      },
      lease: lease
        ? {
            id: lease.id,
            ...(kind ? { kind } : {}),
            expiresAt: lease.expires_at,
            createdAt: lease.created_at,
            updatedAt: lease.updated_at,
            expired: lease.expires_at <= Date.now(),
          }
        : null,
      turns,
      latestChange: latestChange
        ? { cursor: latestChange.sequence, revision: latestChange.revision, createdAt: latestChange.created_at }
        : null,
      latestCheckpointReceipt: latestReceipt
        ? {
            idempotencyKey: latestReceipt.idempotency_key,
            revision: latestReceipt.revision,
            createdAt: latestReceipt.created_at,
          }
        : null,
    };
  }

  getSession(sessionId: string): Session {
    return mapSession(this.requireSession(sessionId));
  }

  /**
   * 全库文本搜索：直接扫 parts 里的行内正文，按会话去重后返回命中片段。
   *
   * 客户端以前是「先把每个会话的快照整份拉下来再搜」，2500+ 会话时等于不可用；
   * 下沉到服务端后只回传命中行，网络代价从 GB 降到 KB。
   *
   * 两条路，都不允许出现「一次搜索拖死整个服务」：
   *
   * - ≥3 个字符：trigram 索引（`parts_fts`），一次查询几十毫秒到 1 秒；
   * - 1–2 个字符：trigram 索引不支持两个字以下的子串，全表 `LIKE`/`instr` 在这台机器上
   *   实测 40 秒以上（57 万 parts、4.6 亿字节正文，磁盘 228MB/s，瓶颈是逐字符比对的 CPU），
   *   而 `bun:sqlite` 是同步的，这 40 秒里整个进程不响应任何请求，其它请求全部撞上客户端
   *   的 30 秒超时。所以短词改成**按会话从新到旧分片扫描**：扫到的命中已经够用就停，
   *   每跑 40ms 让出一次事件循环，总预算 2 秒封顶，超了返回已扫到的部分并标记 `partial`。
   *   常见的两字词几乎总能在最近几个会话里命中，等于毫秒级；冷门词也有确定的上限。
   */
  async searchContents(query: string, limit: number): Promise<ContentSearchResult> {
    const trimmed = query.trim();
    const max = Math.max(1, Math.min(2000, Math.floor(limit)));
    if (!trimmed) return { hits: [], truncated: false, partial: false, scannedSessions: 0 };
    if ([...trimmed].length < 3) return this.searchShortQuery(trimmed, max);
    const phrase = `"${trimmed.replace(/"/g, '""')}"`;
    const hits = all<ContentSearchRow>(
      this.db,
      `SELECT parts_fts.session_id AS sessionId, s.title AS title, s.updated_at AS updatedAt,
              snippet(parts_fts, 0, '', '', '…', 16) AS text
       FROM parts_fts
       JOIN parts p ON p.id = parts_fts.part_id
       JOIN sessions s ON s.id = parts_fts.session_id
       WHERE parts_fts MATCH ? AND s.user_id = ? AND s.status <> 'deleted'
       ORDER BY rank LIMIT ?`,
      [phrase, this.userId, max],
    );
    return { hits, truncated: hits.length >= max, partial: false, scannedSessions: 0 };
  }

  /**
   * 短词的入口：合并并发相同查询，并在几秒内复用结果。
   *
   * 打字时同一个词被连发好几次是常态（线上日志里 `q=压缩` 一次连发 4 条），
   * 每次重扫一遍既拖慢界面又白占 CPU；并发相同查询本来就该共用一次扫描。
   */
  private searchShortQuery(query: string, limit: number): Promise<ContentSearchResult> {
    const key = `${limit}\u0000${query}`;
    const cached = this.shortQueryCache.get(key);
    if (cached && performance.now() - cached.at < SHORT_QUERY_REUSE_MS) return cached.result;
    const result = this.searchRecentContents(query, limit).catch((error: unknown) => {
      // 失败不要留在复用表里：下次同一个词应当重新扫，而不是把上次的错再抛一遍。
      this.shortQueryCache.delete(key);
      throw error;
    });
    this.shortQueryCache.set(key, { at: performance.now(), result });
    while (this.shortQueryCache.size > SHORT_QUERY_REUSE_ENTRIES) {
      const oldest = this.shortQueryCache.keys().next();
      if (oldest.done) break;
      this.shortQueryCache.delete(oldest.value);
    }
    return result;
  }

  /**
   * 1–2 个字符的正文搜索。
   *
   * 会话按 `updated_at` 倒序翻页（走 `sessions_user_updated_idx`），每个会话的正文再按
   * rowid 分页读，比对放在 JS 里做 `includes`——比让 SQLite 逐字节跑 `LIKE` 快一个量级，
   * 而且每页之间可以让出事件循环。停止条件有三个：够数、超预算、扫完。
   */
  private async searchRecentContents(query: string, limit: number): Promise<ContentSearchResult> {
    const hits: ContentSearchHit[] = [];
    const deadline = performance.now() + SHORT_QUERY_BUDGET_MS;
    // LIKE 对 ASCII 不区分大小写，短词路径得跟上；纯中文查询没有大小写，省掉折叠开销。
    const folded = /[a-z]/i.test(query) ? query.toLowerCase() : null;
    const matchAt = (text: string): number => {
      const direct = text.indexOf(query);
      if (direct >= 0) return direct;
      return folded === null ? -1 : text.toLowerCase().indexOf(folded);
    };
    let scannedSessions = 0;
    let cursorUpdatedAt = Number.MAX_SAFE_INTEGER;
    let cursorId = '\uffff';
    let sliceStart = performance.now();

    for (;;) {
      const sessions = all<{ id: string; title: string | null; updated_at: number }>(
        this.db,
        `SELECT id, title, updated_at FROM sessions
         WHERE user_id = ? AND status <> 'deleted'
           AND (updated_at < ? OR (updated_at = ? AND id < ?))
         ORDER BY updated_at DESC, id DESC LIMIT ?`,
        [this.userId, cursorUpdatedAt, cursorUpdatedAt, cursorId, SHORT_QUERY_SESSION_PAGE],
      );
      if (!sessions.length) return { hits, truncated: false, partial: false, scannedSessions };

      for (const session of sessions) {
        let afterRowId = -1;
        for (;;) {
          const rows = all<{ rowid: number; inline: string }>(
            this.db,
            `SELECT p.rowid AS rowid, p.inline_payload AS inline
             FROM parts p JOIN messages m ON m.id = p.message_id
             WHERE m.session_id = ? AND p.rowid > ? AND p.inline_payload IS NOT NULL
             ORDER BY p.rowid LIMIT ?`,
            [session.id, afterRowId, SHORT_QUERY_ROWS_PER_PAGE],
          );
          if (!rows.length) break;
          for (const row of rows) {
            afterRowId = row.rowid;
            const at = matchAt(row.inline);
            if (at < 0) continue;
            hits.push({
              sessionId: session.id,
              title: session.title,
              updatedAt: session.updated_at,
              text: clipAround(row.inline, at),
            });
            if (hits.length >= limit) return { hits, truncated: true, partial: false, scannedSessions };
          }
          // 预算按页检查：一条超长正文也不会把「2 秒封顶」顶穿。
          if (performance.now() >= deadline) return { hits, truncated: false, partial: true, scannedSessions };
          if (rows.length < SHORT_QUERY_ROWS_PER_PAGE) break;
          // 一片扫完先让出事件循环：一次搜索最多占用 40ms，别的请求不必排队等它。
          if (performance.now() - sliceStart >= SHORT_QUERY_SLICE_MS) {
            await yieldToEventLoop();
            sliceStart = performance.now();
          }
        }
        scannedSessions += 1;
        if (performance.now() >= deadline) return { hits, truncated: false, partial: true, scannedSessions };
      }

      const last = sessions[sessions.length - 1];
      cursorUpdatedAt = last.updated_at;
      cursorId = last.id;
      if (sessions.length < SHORT_QUERY_SESSION_PAGE) return { hits, truncated: false, partial: false, scannedSessions };
      await yieldToEventLoop();
      sliceStart = performance.now();
      if (performance.now() >= deadline) return { hits, truncated: false, partial: true, scannedSessions };
    }
  }

  getSessionContents(sessionId: string): SessionContents {
    return this.db.transaction(() => this.readContents(sessionId)).deferred();
  }

  getSessionUsageContents(sessionId: string): SessionUsageContents {
    return this.db.transaction(() => {
      const session = this.requireSession(sessionId);
      return {
        session: mapSession(session),
        usageEvents: readSessionUsage(this.db, this.userId, sessionId),
      };
    }).deferred();
  }

  /**
   * First paint only needs rows that can become conversation text. Provider
   * context, tool payloads, reasoning blocks and the usage ledger can make a
   * large session multi-megabyte, so keep them out of this read entirely.
   */
  getSessionHistoryContents(sessionId: string): SessionHistoryContents {
    return this.db.transaction(() => {
      const session = this.requireSession(sessionId);
      const messages = all<MessageRow>(
        this.db,
        `SELECT * FROM messages m
         WHERE m.session_id = ? AND m.role IN ('user', 'assistant', 'notice', 'ui')
           AND EXISTS (
             SELECT 1 FROM parts p
             WHERE p.message_id = m.id AND p.part_type IN ('text', 'display_text', 'image')
           )
         ORDER BY seq`,
        [sessionId],
      ).map((row) => ({ ...mapMessage(row), parts: [] as Part[] }));
      const byId = new Map(messages.map((message) => [message.id, message]));
      const parts = all<PartRow>(
        this.db,
        `SELECT p.*
         FROM parts p JOIN messages m ON m.id = p.message_id
         WHERE m.session_id = ?
           AND m.role IN ('user', 'assistant', 'notice', 'ui')
           AND p.part_type IN ('text', 'display_text', 'image')
         ORDER BY m.seq, p.ordinal`,
        [sessionId],
      );
      for (const row of parts) byId.get(row.message_id)?.parts.push(mapPart(row));
      const pluginRows = all<{ plugin_id: string; kind: 'state' | 'overrides'; value_json: string }>(
        this.db,
        'SELECT plugin_id, kind, value_json FROM plugin_data WHERE session_id = ? ORDER BY plugin_id, kind',
        [sessionId],
      );
      const plugins: PluginSnapshot = { state: {}, overrides: {} };
      for (const row of pluginRows) plugins[row.kind][row.plugin_id] = JSON.parse(row.value_json);
      return { session: mapSession(session), messages, plugins };
    }).deferred();
  }

  private readContents(sessionId: string): SessionContents {
    this.requireSession(sessionId);
    const turns = all<TurnRow>(this.db, 'SELECT * FROM turns WHERE session_id = ? ORDER BY seq', [sessionId]).map(
      mapTurn,
    );
    const rows = all<MessageRow>(this.db, 'SELECT * FROM messages WHERE session_id = ? ORDER BY seq', [sessionId]);
    const partsByMessage = new Map<string, Part[]>();
    for (const part of all<PartRow>(
      this.db,
      `SELECT p.* FROM parts p JOIN messages m ON m.id = p.message_id
       WHERE m.session_id = ? ORDER BY m.seq, p.ordinal`,
      [sessionId],
    )) {
      const list = partsByMessage.get(part.message_id);
      if (list) list.push(mapPart(part));
      else partsByMessage.set(part.message_id, [mapPart(part)]);
    }
    const messages = rows.map((row) => ({
      ...mapMessage(row),
      parts: partsByMessage.get(row.id) ?? [],
    }));
    const usageEvents = readSessionUsage(this.db, this.userId, sessionId);
    const compactionRuns = all<CompactionRow>(
      this.db,
      'SELECT * FROM compaction_runs WHERE session_id = ? ORDER BY created_at, id',
      [sessionId],
    ).map(mapCompaction);
    const pluginRows = all<{ plugin_id: string; kind: 'state' | 'overrides'; value_json: string }>(
      this.db,
      'SELECT plugin_id, kind, value_json FROM plugin_data WHERE session_id = ? ORDER BY plugin_id, kind',
      [sessionId],
    );
    const plugins: PluginSnapshot = { state: {}, overrides: {} };
    for (const row of pluginRows) plugins[row.kind][row.plugin_id] = JSON.parse(row.value_json);
    return { session: this.getSession(sessionId), turns, messages, usageEvents, compactionRuns, plugins };
  }

  private insertMessage(sessionId: string, input: AppendMessageInput, messageId: string, seq: number, timestamp: number): void {
    run(this.db, `INSERT INTO messages
      (id, session_id, turn_id, seq, role, kind, compressible, metadata_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [messageId, sessionId, input.turnId ?? null, seq, input.role,
      input.kind ?? 'message', (input.role === 'tool' || input.role === 'toolResult') && input.compressible !== false ? 1 : 0,
      json(input.metadata), timestamp]);
  }

  private insertPart(sessionId: string, messageId: string, input: AppendPartInput, partId: string, ordinal: number, timestamp: number): void {
    const inlinePayload = input.inlinePayload ?? null;
    const objectHash = input.objectHash ?? null;
    if ((inlinePayload === null) === (objectHash === null)) throw new TypeError('part requires exactly one of inlinePayload or objectHash');
    const size = inlinePayload === null ? input.byteSize : Buffer.byteLength(inlinePayload);
    if (size === undefined || !Number.isSafeInteger(size) || size < 0) throw new TypeError('Invalid part byteSize');
    const compressible = input.compressible !== false && (['tool_call', 'tool_result', 'toolCall', 'toolResult', 'reasoning', 'thinking', 'image', 'attachment'].includes(input.partType) || (input.compressible === true && input.partType !== 'text'));
    run(this.db, `INSERT INTO parts
      (id, message_id, ordinal, part_type, inline_payload, object_hash, search_text, mime_type, byte_size, sha256, compressible, metadata_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [partId, messageId, ordinal, input.partType, inlinePayload, objectHash,
      input.searchText ?? null, input.mimeType ?? null, size, input.sha256 ?? null, compressible ? 1 : 0, json(input.metadata)]);
    if (objectHash !== null) run(this.db, `INSERT INTO object_refs
      (id,user_id,session_id,part_id,object_hash,object_key,byte_size,mime_type,created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [id(), this.userId, sessionId, partId, objectHash,
      objectKeyFor(this.userId, objectHash), size, input.mimeType ?? null, timestamp]);
  }

  private checkpointTurn(sessionId: string, turn: NonNullable<CheckpointInput['turn']>, timestamp: number): void {
    const existing = get<TurnRow>(this.db, 'SELECT * FROM turns WHERE id=?', [turn.id]);
    if (existing && existing.session_id !== sessionId) throw new CheckpointConflictError('Turn id belongs to another session');
    const finishedAt = turn.status === 'running' ? null : existing?.finished_at ?? timestamp;
    if (existing) run(this.db, 'UPDATE turns SET status=?, finished_at=? WHERE id=?', [turn.status, finishedAt, turn.id]);
    else {
      const seq = (get<{ seq: number | null }>(this.db, 'SELECT MAX(seq) AS seq FROM turns WHERE session_id=?', [sessionId])?.seq ?? 0) + 1;
      run(this.db, `INSERT INTO turns (id, session_id, seq, status, started_at, finished_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`, [turn.id, sessionId, seq, turn.status, timestamp, finishedAt, timestamp]);
    }
  }

  checkpointPreflight(sessionId: string, input: CheckpointInput, requestHash: string): SessionContents | undefined;
  checkpointPreflight(sessionId: string, input: CheckpointInput, requestHash: string, revisionOnly: true): number | undefined;
  checkpointPreflight(sessionId: string, input: CheckpointInput, requestHash: string, revisionOnly = false) {
    return this.db.transaction(() => {
      const replay = this.checkCheckpoint(sessionId, input, requestHash);
      return replay === undefined || revisionOnly ? replay : this.readContents(sessionId);
    }).deferred();
  }

  private checkCheckpoint(sessionId: string, input: CheckpointInput, requestHash: string): number | undefined {
    // Only the revision is needed here. `requireSession` would read and parse the
    // whole metadata_json row (hundreds of KB) again for every preflight/commit.
    const session = get<{ content_revision: number }>(
      this.db,
      "SELECT content_revision FROM sessions WHERE id = ? AND user_id = ? AND status <> 'deleted'",
      [sessionId, this.userId],
    );
    if (!session) throw new NotFoundError('session', sessionId);
    const receipt = input.idempotencyKey === undefined ? null : get<{ revision: number; request_hash: string }>(this.db,
      'SELECT revision, request_hash FROM checkpoint_receipts WHERE session_id=? AND idempotency_key=?', [sessionId, input.idempotencyKey]);
    if (receipt && receipt.request_hash !== requestHash) throw new CheckpointConflictError('Checkpoint idempotency key was already used for a different request');
    // 带 release 的 checkpoint 已在同一事务里删掉租约：丢了 ACK 的客户端重发同一个
    // idempotencyKey 时应拿回同一个 revision，而不是 lease_required。普通重放仍要求租约。
    if (receipt && input.release === true) return receipt.revision;
    this.requireLease(sessionId, input.leaseId);
    const expected = receipt?.revision ?? input.expectedRevision;
    if (session.content_revision !== expected) throw new RevisionConflictError(sessionId, expected, session.content_revision);
    return receipt?.revision;
  }

  /** Resolve positions once. A compacted session can have gaps in seq. Never
   * replace a different message if the caller's view of the prefix is wrong. */
  private replaceToolResults(sessionId: string, input: CheckpointInput, timestamp: number) {
    const updates = input.toolResultUpdates ?? [];
    if (!updates.length) return { parts: 0, bytes: 0 };
    const prefix = all<{ id: string; role: string; callId: string | null }>(this.db,
      `SELECT id, role, json_extract(metadata_json, '$.toolCallId') AS callId FROM messages
       WHERE session_id=? ORDER BY seq LIMIT ?`, [sessionId, input.keepMessages]);
    let previous = -1;
    const ids = updates.map(({ index, toolCallId, parts }) => {
      const row = prefix[index];
      if (!Number.isSafeInteger(index) || index <= previous || !row || row.role !== 'toolResult' ||
          !toolCallId || row.callId !== toolCallId || !parts.length)
        throw new InvalidCheckpointError('Tool update does not match the retained result');
      previous = index;
      return row.id;
    });
    const targets = 'message_id IN (SELECT value FROM json_each(?))';
    const idsJson = JSON.stringify(ids);
    const removed = get<{ parts: number; bytes: number }>(this.db,
      `SELECT COUNT(*) AS parts, COALESCE(SUM(byte_size),0) AS bytes FROM parts WHERE ${targets}`, [idsJson])!;
    run(this.db, `UPDATE object_refs SET deleted_at=? WHERE part_id IN
      (SELECT id FROM parts WHERE ${targets}) AND deleted_at IS NULL`, [timestamp, idsJson]);
    run(this.db, `DELETE FROM parts WHERE ${targets}`, [idsJson]);
    for (const [i, update] of updates.entries()) {
      for (const [ordinal, part] of update.parts.entries())
        this.insertPart(sessionId, ids[i]!, part, id(), ordinal, timestamp);
    }
    return removed;
  }

  checkpointSession(sessionId: string, input: CheckpointInput, requestHash: string): SessionContents;
  checkpointSession(sessionId: string, input: CheckpointInput, requestHash: string, revisionOnly: true): number;
  checkpointSession(sessionId: string, input: CheckpointInput, requestHash: string, revisionOnly = false) {
    // Do not materialize the complete response while holding BEGIN IMMEDIATE.
    // Detail responses can contain a large message/part and usage history; doing
    // that read before COMMIT unnecessarily extends the single writer lock and
    // makes unrelated lease/settings writes wait behind response assembly.
    const started = performance.now();
    let checked = 0, compared = 0, replaced = 0, retired = 0, deleted = 0, inserted = 0, beforeCommit = 0;
    let deletedRows = 0, retainedTail = 0;
    const result = this.transaction(() => {
      const replay = this.checkCheckpoint(sessionId, input, requestHash);
      if (replay !== undefined) return replay;
      const timestamp = now();
      const { messages, metadata, turn } = input;
      if (!Number.isSafeInteger(input.keepMessages) || input.keepMessages < 0)
        throw new InvalidCheckpointError('keepMessages must be a non-negative integer');
      const existingCount =
        get<{ count: number }>(this.db, 'SELECT COUNT(*) AS count FROM messages WHERE session_id=?', [sessionId])
          ?.count ?? 0;
      if (input.keepMessages > existingCount)
        throw new InvalidCheckpointError('keepMessages exceeds the existing message count');
      checked = performance.now();
      // A compaction or a stale client baseline can send keepMessages=0 with
      // the entire history unchanged. Deleting and reinserting those rows
      // fires every FTS/object trigger and can hold the only SQLite writer for
      // 10+ seconds. Extend the retained prefix whenever the logical content is
      // identical, preserving message/part IDs and skipping that rewrite. Read
      // candidates in bounded chunks and stop at the first mismatch: a rewrite
      // normally differs at the first changed row, so loading the entire old
      // history just to discover that fact needlessly holds BEGIN IMMEDIATE.
      let keepMessages = input.keepMessages;
      const comparableCount = Math.min(messages.length, existingCount - input.keepMessages);
      for (let offset = 0; offset < comparableCount;) {
        // Probe the first row alone: full-history rewrites usually diverge
        // immediately, while unchanged replays can switch to larger chunks.
        const batchSize = offset === 0 ? 1 : CHECKPOINT_COMPARE_BATCH;
        const count = Math.min(batchSize, comparableCount - offset);
        const existingRows = all<MessageRow>(
          this.db,
          'SELECT * FROM messages WHERE session_id=? ORDER BY seq LIMIT ? OFFSET ?',
          [sessionId, count, input.keepMessages + offset],
        );
        if (existingRows.length === 0) break;
        const existingParts = new Map<string, PartRow[]>();
        const firstSeq = existingRows[0]!.seq;
        const lastSeq = existingRows.at(-1)!.seq;
        for (const part of all<PartRow>(
          this.db,
          `SELECT p.* FROM parts p JOIN messages m ON m.id=p.message_id
           WHERE m.session_id=? AND m.seq BETWEEN ? AND ? ORDER BY m.seq, p.ordinal`,
          [sessionId, firstSeq, lastSeq],
        )) {
          const parts = existingParts.get(part.message_id) ?? [];
          parts.push(part);
          existingParts.set(part.message_id, parts);
        }
        let mismatch = false;
        for (let index = 0; index < existingRows.length; index += 1) {
          const existing = existingRows[index]!;
          const message = messages[offset + index]!;
          if (!checkpointMessageMatches(existing, existingParts.get(existing.id) ?? [], message)) {
            mismatch = true;
            break;
          }
          keepMessages += 1;
        }
        if (mismatch || existingRows.length < count) break;
        offset += count;
      }
      const boundary = keepMessages === 0
        ? null
        : get<{ seq: number }>(
            this.db,
            'SELECT seq FROM messages WHERE session_id=? ORDER BY seq LIMIT 1 OFFSET ?',
            [sessionId, keepMessages - 1],
          );
      if (keepMessages > 0 && !boundary)
        throw new InvalidCheckpointError('keepMessages exceeds the existing message count');
      const boundarySeq = boundary?.seq ?? 0;
      // 前缀没覆盖到的部分也常常只改了中间一段：客户端整段重发时尾部一般原样
      // 不变（例如历史里替换一条工具结果或系统提示词）。从末尾往回比对，把不变
      // 的后缀留在原地：不删、不重插、不产生 FTS 队列任务；只重写真正变了的中段。
      // 反向比对在遇到第一处不同时立刻停下，代价与保住的后缀长度成正比。
      const pending = messages.slice(keepMessages - input.keepMessages);
      let keepTail = 0;
      let suffixFirstSeq: number | null = null;
      // A compact notice is appended after the last visible row, before any
      // session diagnostics. It is an insertion, not a change to the entire
      // protected transcript preceding it. Only skip it if the old row really
      // matches the row just before the notice, including every part.
      let notice: { message: CheckpointMessageInput; seq: number } | undefined;
      if (pending.length > 0 && existingCount > keepMessages) {
        const limit = Math.min(pending.length, existingCount - keepMessages);
        let upperSeq: number | null = null;
        while (keepTail < limit) {
          const batchSize = Math.min(keepTail === 0 ? 1 : CHECKPOINT_COMPARE_BATCH, limit - keepTail);
          const existingRows: MessageRow[] = upperSeq === null
            ? all<MessageRow>(
                this.db,
                'SELECT * FROM messages WHERE session_id=? AND seq > ? ORDER BY seq DESC LIMIT ?',
                [sessionId, boundarySeq, batchSize],
              )
            : all<MessageRow>(
                this.db,
                'SELECT * FROM messages WHERE session_id=? AND seq > ? AND seq < ? ORDER BY seq DESC LIMIT ?',
                [sessionId, boundarySeq, upperSeq, batchSize],
              );
          if (existingRows.length === 0) break;
          const existingParts = new Map<string, PartRow[]>();
          const firstSeq: number = existingRows[existingRows.length - 1]!.seq;
          const lastSeq: number = existingRows[0]!.seq;
          for (const part of all<PartRow>(
            this.db,
            `SELECT p.* FROM parts p JOIN messages m ON m.id=p.message_id
             WHERE m.session_id=? AND m.seq BETWEEN ? AND ? ORDER BY m.seq, p.ordinal`,
            [sessionId, firstSeq, lastSeq],
          )) {
            const parts = existingParts.get(part.message_id) ?? [];
            parts.push(part);
            existingParts.set(part.message_id, parts);
          }
          let mismatch = false;
          for (const existing of existingRows) {
            const index = pending.length - 1 - keepTail - (notice ? 1 : 0);
            const message = pending[index];
            const parts = existingParts.get(existing.id) ?? [];
            if (message && checkpointMessageMatches(existing, parts, message)) {
              // Exact suffix match.
            } else if (input.compaction && !notice && index > 0 && message?.role === 'notice' &&
                message.kind === 'ui' && message.metadata?.variant === 'compact' &&
                pending.slice(index + 1).every(row => row.role === 'session') &&
                checkpointMessageMatches(existing, parts, pending[index - 1]!)) {
              notice = { message, seq: existing.seq + 1 };
            } else {
              mismatch = true;
              break;
            }
            keepTail += 1;
            suffixFirstSeq = existing.seq;
          }
          if (mismatch || existingRows.length < batchSize) break;
          upperSeq = firstSeq;
        }
        // 新中段要落在 boundary 与后缀第一条之间：seq 空位不够（新中段比老中段
        // 长）就退回整段重写，不在事务里搬后缀的 seq。
        if (keepTail > 0 && pending.length - keepTail - (notice ? 1 : 0) > suffixFirstSeq! - boundarySeq - 1) {
          keepTail = 0;
          suffixFirstSeq = null;
          notice = undefined;
        }
      }
      compared = performance.now();
      const tail = ['session_id=?', ...(boundary ? ['seq > ?'] : []), ...(keepTail > 0 ? ['seq < ?'] : [])].join(' AND ');
      const args = [sessionId, ...(boundary ? [boundarySeq] : []), ...(keepTail > 0 ? [suffixFirstSeq!] : [])];
      const tailParts = `SELECT p.id FROM parts p JOIN messages m ON m.id=p.message_id WHERE m.${tail}`;
      const removed = this.replaceToolResults(sessionId, input, timestamp);
      replaced = performance.now();
      const deletedCount = existingCount - keepMessages - keepTail;
      deletedRows = deletedCount;
      retainedTail = keepTail;
      retired = replaced;
      if (deletedCount > 0) {
        if (input.compaction) {
          const suffix = get<{ parts: number; bytes: number }>(this.db,
            `SELECT COUNT(*) AS parts, COALESCE(SUM(byte_size),0) AS bytes FROM parts WHERE id IN (${tailParts})`, args)!;
          removed.parts += suffix.parts;
          removed.bytes += suffix.bytes;
        }
        run(this.db, `UPDATE object_refs SET deleted_at=? WHERE user_id=? AND part_id IN (${tailParts}) AND deleted_at IS NULL`, [timestamp, this.userId, ...args]);
        retired = performance.now();
        run(this.db, `DELETE FROM messages WHERE ${tail}`, args);
      }
      deleted = performance.now();
      if (turn) this.checkpointTurn(sessionId, turn, timestamp);
      const insert = (message: CheckpointMessageInput, seq: number) => {
        const messageId = id();
        this.insertMessage(sessionId, { ...message, turnId: turn?.id }, messageId, seq, timestamp);
        for (const [ordinal, part] of message.parts.entries()) this.insertPart(sessionId, messageId, part, id(), ordinal, timestamp);
      };
      const middle = pending.length - keepTail - (notice ? 1 : 0);
      for (let i = 0; i < middle; i++) insert(pending[i]!, boundarySeq + i + 1);
      if (notice) {
        // Only the matched auxiliary rows move. Descending order respects the
        // unique (session_id, seq) constraint and preserves their part IDs.
        const diagnostics = all<{ id: string }>(this.db,
          'SELECT id FROM messages WHERE session_id=? AND seq>=? ORDER BY seq DESC', [sessionId, notice.seq]);
        for (const row of diagnostics) run(this.db, 'UPDATE messages SET seq=seq+1 WHERE id=?', [row.id]);
        insert(notice.message, notice.seq);
      }
      inserted = performance.now();
      let revision: number;
      if (metadata !== undefined) {
        // 只读轻列：metadata_json 整行（线上单行可达 1MB）不该为了取 origin/title/cwd
        // 每次都读出来再 JSON.parse；origin_machine_id 列已由迁移从 metadata 回填。
        const session = get<{
          title: string | null;
          cwd: string | null;
          parent_session_id: string | null;
          origin_machine_id: string | null;
        }>(
          this.db,
          'SELECT title, cwd, parent_session_id, origin_machine_id FROM sessions WHERE id = ? AND user_id = ?',
          [sessionId, this.userId],
        );
        if (!session) throw new NotFoundError('session', sessionId);
        const existingOrigin =
          typeof session.origin_machine_id === 'string' && session.origin_machine_id.trim()
            ? session.origin_machine_id
            : undefined;
        const nextMetadata = existingOrigin
          ? { ...metadata, originMachineId: existingOrigin }
          : metadata;
        const title = typeof metadata.title === 'string' || metadata.title === null ? metadata.title : session.title;
        const cwd = typeof metadata.cwd === 'string' || metadata.cwd === null ? metadata.cwd : session.cwd;
        const requestedParent = metadata.parentSessionId;
        if (requestedParent !== undefined && requestedParent !== null && typeof requestedParent !== 'string')
          throw new InvalidCheckpointError('metadata.parentSessionId must be a session id or null');
        const parentSessionId = requestedParent === undefined ? session.parent_session_id : requestedParent;
        checkParent(this.db, this.userId, sessionId, parentSessionId);
        const originMachineId =
          typeof nextMetadata.originMachineId === 'string' && nextMetadata.originMachineId.trim()
            ? nextMetadata.originMachineId
            : null;
        // 元数据、标题/目录与 revision/updatedAt 合成一次 UPDATE：分开写会让同一行
        // （连同几百 KB 的 metadata_json）在一个事务里被反复重写 2-3 遍。
        const declaredUpdatedAt = typeof metadata.updatedAt === 'string' ? Date.parse(metadata.updatedAt) : NaN;
        const updatedAt = Number.isFinite(declaredUpdatedAt) && declaredUpdatedAt > 0 ? declaredUpdatedAt : timestamp;
        const metadataJson = json(nextMetadata);
        // keepTurnTimings：metadata 里没带 turnTimings（客户端没变就不重传这 100KB+），
        // 在 SQL 里把旧值并回去，避免把整行 metadata_json 读进 JS 再解析。
        const keepTurnTimings = input.keepTurnTimings === true;
        const row = get<{ content_revision: number }>(this.db, `UPDATE sessions
          SET metadata_json=${
            keepTurnTimings
              ? `CASE WHEN json_type(metadata_json, '$.turnTimings') IS NOT NULL
                    THEN json_set(?, '$.turnTimings', json(json_extract(metadata_json, '$.turnTimings')))
                    ELSE ? END`
              : '?'
          }, title=?, cwd=?, parent_session_id=?, origin_machine_id=?,
              content_revision = content_revision + 1, updated_at=?
          WHERE id=? AND user_id=? RETURNING content_revision`,
        [
          ...(keepTurnTimings ? [metadataJson, metadataJson] : [metadataJson]),
          title, cwd, parentSessionId, originMachineId, updatedAt, sessionId, this.userId,
        ]);
        if (!row) throw new NotFoundError('session', sessionId);
        revision = row.content_revision;
      } else {
        // 客户端把会话自身的更新时间放在 metadata.updatedAt（ISO 字符串）。历史会话导入时
        // 必须按它落库，否则列表里整批都显示成「刚刚」；写入本身的先后仍用 timestamp。
        revision = this.bumpRevision(sessionId, timestamp);
      }
      if (input.plugins) writePluginSnapshot(this.db, sessionId, input.plugins);
      for (const usage of input.usage ?? []) insertUsageInTransaction(this.db, this.userId, sessionId, usage, (event, revision) => this.change('usage_event', event.id, 'created', revision, { sessionId }, timestamp));
      const replacedMessages = input.toolResultUpdates?.length ?? 0;
      if (input.compaction) {
        const runId = id();
        const deletedMessages = deletedCount;
        run(this.db, `INSERT INTO compaction_runs
          (id,session_id,expected_revision,resulting_revision,deleted_messages,deleted_parts,deleted_bytes,metadata_json,created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [runId, sessionId, input.expectedRevision, revision,
          deletedMessages, removed.parts, removed.bytes, json({ mode: input.compaction, replacedMessages }), timestamp]);
        this.change('compaction_run', runId, 'completed', revision,
          { sessionId, deletedMessages, deletedParts: removed.parts, replacedMessages }, timestamp);
      }
      this.change('session', sessionId, 'checkpoint', revision, {
        keepMessages, messageCount: input.keepMessages + messages.length, replacedMessages,
      }, timestamp);
      if (input.idempotencyKey !== undefined) run(this.db, `INSERT INTO checkpoint_receipts
        (session_id, idempotency_key, request_hash, revision, created_at) VALUES (?, ?, ?, ?, ?)`, [sessionId, input.idempotencyKey, requestHash, revision, timestamp]);
      // 回合最后一次 checkpoint：保存和释放租约塞进同一个事务，客户端不必再发一次 release。
      if (input.release) run(this.db, 'DELETE FROM session_leases WHERE session_id=? AND id=?', [sessionId, input.leaseId]);
      // 预热租约（owner 带 warm: 前缀）一旦真正开始写（第一笔 checkpoint）就摘掉标记，
      // 之后它像普通租约一样不能被别的 writer 抢走。
      else run(
        this.db,
        `UPDATE session_leases SET owner_id = substr(owner_id, ${WARM_LEASE_PREFIX.length + 1})
         WHERE session_id=? AND id=? AND owner_id LIKE 'warm:%'`,
        [sessionId, input.leaseId],
      );
      beforeCommit = performance.now();
      return revision;
    });
    const finished = performance.now();
    if (beforeCommit && finished - started >= 200) {
      console.warn(`[checkpoint-db] ${Math.round(finished - started)}ms trace=${timings.getStore()?.trace ?? '-'} ` +
        `checkMs=${Math.round(checked - started)} compareMs=${Math.round(compared - checked)} ` +
        `toolsMs=${Math.round(replaced - compared)} refsMs=${Math.round(retired - replaced)} ` +
        `deleteMs=${Math.round(deleted - retired)} insertMs=${Math.round(inserted - deleted)} ` +
        `finalizeMs=${Math.round(beforeCommit - inserted)} commitMs=${Math.round(finished - beforeCommit)} ` +
        `deleted=${deletedRows} keptTail=${retainedTail}`);
    }
    if (revisionOnly) return result;
    return this.getSessionContents(sessionId);
  }

  appendTurn(sessionId: string, input: AppendTurnInput = {}, expectedRevision?: number): Turn {
    return this.transaction(() => {
      if (expectedRevision === undefined) this.requireSession(sessionId);
      else this.requireRevision(sessionId, expectedRevision);
      const timestamp = input.createdAt ?? now();
      const turnId = input.id ?? id();
      if (input.clientRequestId) {
        const existing = get<TurnRow>(this.db, 'SELECT * FROM turns WHERE session_id = ? AND client_request_id = ?', [
          sessionId,
          input.clientRequestId,
        ]);
        if (existing) return mapTurn(existing);
      }
      const seq =
        input.seq ??
        (get<{ seq: number | null }>(this.db, 'SELECT MAX(seq) AS seq FROM turns WHERE session_id = ?', [sessionId])
          ?.seq ?? 0) + 1;
      run(
        this.db,
        `INSERT INTO turns
        (id, session_id, seq, kind, status, client_request_id, started_at, finished_at, provider, model, error_code, metadata_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          turnId,
          sessionId,
          seq,
          input.kind ?? 'normal',
          input.status ?? 'running',
          input.clientRequestId ?? null,
          input.startedAt ?? null,
          input.finishedAt ?? null,
          input.provider ?? null,
          input.model ?? null,
          input.errorCode ?? null,
          json(input.metadata),
          timestamp,
        ],
      );
      const revision = this.bumpRevision(sessionId, timestamp);
      this.change('turn', turnId, 'created', revision, { sessionId, seq }, timestamp);
      const row = get<TurnRow>(this.db, 'SELECT * FROM turns WHERE id = ?', [turnId]);
      if (!row) throw new NotFoundError('turn', turnId);
      return mapTurn(row);
    });
  }

  appendMessage(sessionId: string, input: AppendMessageInput, expectedRevision?: number): Message {
    return this.transaction(() => {
      this.requireSession(sessionId);
      if (expectedRevision !== undefined) this.requireRevision(sessionId, expectedRevision);
      const timestamp = input.createdAt ?? now();
      const messageId = input.id ?? id();
      const seq =
        input.seq ??
        (get<{ seq: number | null }>(this.db, 'SELECT MAX(seq) AS seq FROM messages WHERE session_id = ?', [sessionId])
          ?.seq ?? 0) + 1;
      run(
        this.db,
        `INSERT INTO messages
        (id, session_id, turn_id, seq, role, kind, compressible, metadata_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          messageId,
          sessionId,
          input.turnId ?? null,
          seq,
          input.role,
          input.kind ?? 'message',
          (input.role === 'tool' || input.role === 'toolResult') && input.compressible !== false ? 1 : 0,
          json(input.metadata),
          timestamp,
        ],
      );
      const revision = this.bumpRevision(sessionId, timestamp);
      this.change('message', messageId, 'created', revision, { sessionId, seq }, timestamp);
      const row = get<MessageRow>(this.db, 'SELECT * FROM messages WHERE id = ?', [messageId]);
      if (!row) throw new NotFoundError('message', messageId);
      return mapMessage(row);
    });
  }

  appendPart(messageId: string, input: AppendPartInput, expectedRevision?: number): Part {
    return this.transaction(() => {
      const message = get<MessageRow>(this.db, 'SELECT * FROM messages WHERE id = ?', [messageId]);
      if (!message) throw new NotFoundError('message', messageId);
      if (expectedRevision !== undefined) this.requireRevision(message.session_id, expectedRevision);
      const timestamp = now();
      const partId = input.id ?? id();
      const ordinal =
        input.ordinal ??
        (get<{ ordinal: number | null }>(this.db, 'SELECT MAX(ordinal) AS ordinal FROM parts WHERE message_id = ?', [
          messageId,
        ])?.ordinal ?? -1) + 1;
      const inlinePayload = input.inlinePayload ?? null;
      const objectHash = input.objectHash ?? null;
      if ((inlinePayload === null) === (objectHash === null))
        throw new TypeError('part requires exactly one of inlinePayload or objectHash');
      const size = inlinePayload === null ? input.byteSize : Buffer.byteLength(inlinePayload);
      if (size === undefined || !Number.isSafeInteger(size) || size < 0) throw new TypeError('Invalid part byteSize');
      const compactible =
        input.compressible !== false &&
        ([
          'tool_call',
          'tool_result',
          'toolCall',
          'toolResult',
          'reasoning',
          'thinking',
          'image',
          'attachment',
        ].includes(input.partType) ||
          (input.compressible === true && input.partType !== 'text'));
      run(
        this.db,
        `INSERT INTO parts
        (id, message_id, ordinal, part_type, inline_payload, object_hash, search_text, mime_type, byte_size, sha256, compressible, metadata_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          partId,
          messageId,
          ordinal,
          input.partType,
          inlinePayload,
          objectHash,
          input.searchText ?? null,
          input.mimeType ?? null,
          size,
          input.sha256 ?? null,
          compactible ? 1 : 0,
          json(input.metadata),
        ],
      );
      if (objectHash !== null) {
        run(
          this.db,
          `INSERT INTO object_refs (id,user_id,session_id,part_id,object_hash,object_key,byte_size,mime_type,created_at)
          VALUES (?,?,?,?,?,?,?,?,?)`,
          [
            id(),
            this.userId,
            message.session_id,
            partId,
            objectHash,
            objectKeyFor(this.userId, objectHash),
            size,
            input.mimeType ?? null,
            timestamp,
          ],
        );
      }
      const revision = this.bumpRevision(message.session_id, timestamp);
      this.change(
        'part',
        partId,
        'created',
        revision,
        { sessionId: message.session_id, messageId, ordinal },
        timestamp,
      );
      const row = get<PartRow>(this.db, 'SELECT * FROM parts WHERE id = ?', [partId]);
      if (!row) throw new NotFoundError('part', partId);
      return mapPart(row);
    });
  }

  recordUsage(sessionId: string, input: UsageInput): UsageEvent {
    return this.recordAccountUsage(sessionId, input, true);
  }

  recordAccountUsage(sessionId: string | null, input: UsageInput, requireLiveSession = false): UsageEvent {
    return this.transaction(() => {
      if (requireLiveSession && sessionId !== null) this.requireSession(sessionId);
      return insertUsageInTransaction(this.db, this.userId, sessionId, input, (event, revision) => {
        this.change('usage_event', event.id, 'created', revision, { sessionId }, Date.now());
      });
    });
  }

  listAccountUsage(input: UsagePageInput = {}) {
    return readUsagePage(this.db, this.userId, input);
  }

  private sessionLifecycleChange(at: number) {
    return (sessionId: string, action: string, revision: number, payload: Record<string, unknown> = {}) =>
      this.change('session', sessionId, action, revision, payload, at);
  }

  forkSession(sessionId: string, input: ForkSessionInput = {}): Session {
    return this.transaction(() => {
      const source = input.expectedRevision === undefined
        ? this.requireSession(sessionId)
        : this.requireRevision(sessionId, input.expectedRevision);
      const at = now();
      const target = forkSession(this.db, mapSession(source), input, at, this.sessionLifecycleChange(at));
      return this.getSession(target);
    });
  }

  patchSession(sessionId: string, input: PatchSessionInput): Session {
    return this.transaction(() => {
      const at = now();
      this.requireLease(sessionId, input.leaseId, at);
      const session = mapSession(this.requireRevision(sessionId, input.expectedRevision));
      patchSession(this.db, session, input, at, this.sessionLifecycleChange(at));
      return this.getSession(sessionId);
    });
  }

  deleteSession(sessionId: string, input: WriterMutation): { id: string; deleted: true; revision: number } {
    return this.transaction(() => {
      const at = now();
      this.requireLease(sessionId, input.leaseId, at);
      const session = mapSession(this.requireRevision(sessionId, input.expectedRevision));
      return deleteSession(this.db, session, at, this.sessionLifecycleChange(at));
    });
  }

  compactSession(sessionId: string, input: CompactInput): CompactionRun {
    if (input.toolResultsOnly) return this.compactToolResultsSession(sessionId, input);
    return this.transaction(() => {
      this.requireRevision(sessionId, input.expectedContentRevision);
      const timestamp = input.createdAt ?? now();
      let deletedMessages = 0,
        deletedParts = 0,
        deletedBytes = 0;
      // Bound the number of SQL parameters; never load inline payloads to compact them.
      const selected = input.messageIds === undefined ? null : [...new Set(input.messageIds)];
      for (let offset = 0; offset < (selected?.length ?? 1); offset += 400) {
        const ids = selected?.slice(offset, offset + 400) ?? [];
        const scope = `m.session_id = ?${selected ? ` AND m.id IN (${ids.map(() => '?').join(',')})` : ''}`;
        const args = [sessionId, ...ids];
        const targetParts = `SELECT p.id FROM parts p JOIN messages m ON p.message_id=m.id WHERE ${scope} AND (p.compressible=1 OR m.compressible=1)`;
        const stats = get<{ count: number; bytes: number }>(
          this.db,
          `SELECT COUNT(*) AS count, COALESCE(SUM(byte_size),0) AS bytes FROM parts WHERE id IN (${targetParts})`,
          args,
        )!;
        deletedParts += stats.count;
        deletedBytes += stats.bytes;
        // 只删掉分片的助手消息会变成"空壳"：正文、工具调用都在分片里，分片删了这条消息
        // 就没有任何内容。这里记下被删过分片的 message，等分片删完后把这些空壳一并删掉。
        const touchedMessages = get<{ ids: string | null }>(
          this.db,
          `SELECT group_concat(DISTINCT message_id) AS ids FROM parts WHERE id IN (${targetParts})`,
          args,
        )?.ids;
        run(this.db, `UPDATE object_refs SET deleted_at=? WHERE part_id IN (${targetParts}) AND deleted_at IS NULL`, [
          timestamp,
          ...args,
        ]);
        run(this.db, `DELETE FROM parts WHERE id IN (${targetParts})`, args);
        // `changes` includes rows modified by SQLite triggers (the FTS virtual table
        // has several shadow rows), so it is not a message count. Count explicitly.
        const removedMessages = get<{ count: number }>(
          this.db,
          `SELECT COUNT(*) AS count FROM messages m WHERE ${scope} AND m.compressible=1`,
          args,
        )?.count ?? 0;
        deletedMessages += removedMessages;
        run(
          this.db,
          `DELETE FROM messages WHERE id IN (SELECT m.id FROM messages m WHERE ${scope} AND m.compressible=1)`,
          args,
        );
        const touched = touchedMessages ? touchedMessages.split(',') : [];
        if (touched.length > 0) {
          const placeholders = touched.map(() => '?').join(',');
          const emptyShells = get<{ count: number }>(
            this.db,
            `SELECT COUNT(*) AS count FROM messages
              WHERE id IN (${placeholders})
                AND NOT EXISTS (SELECT 1 FROM parts WHERE parts.message_id = messages.id)`,
            touched,
          )?.count ?? 0;
          deletedMessages += emptyShells;
          run(
            this.db,
            `DELETE FROM messages WHERE id IN (${placeholders})
              AND NOT EXISTS (SELECT 1 FROM parts WHERE parts.message_id = messages.id)`,
            touched,
          );
        }
      }
      const resultingRevision = this.bumpRevision(sessionId, timestamp);
      const runId = input.id ?? id();
      run(
        this.db,
        `INSERT INTO compaction_runs
        (id, session_id, expected_revision, resulting_revision, deleted_messages, deleted_parts, deleted_bytes, metadata_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          runId,
          sessionId,
          input.expectedContentRevision,
          resultingRevision,
          deletedMessages,
          deletedParts,
          deletedBytes,
          json(input.metadata),
          timestamp,
        ],
      );
      this.change(
        'compaction_run',
        runId,
        'completed',
        resultingRevision,
        { sessionId, deletedMessages: deletedMessages, deletedParts },
        timestamp,
      );
      const row = get<CompactionRow>(this.db, 'SELECT * FROM compaction_runs WHERE id = ?', [runId]);
      if (!row) throw new NotFoundError('compaction run', runId);
      return mapCompaction(row);
    });
  }

  private compactToolResultsSession(sessionId: string, input: CompactInput): CompactionRun {
    return this.transaction(() => {
      this.requireRevision(sessionId, input.expectedContentRevision);
      const timestamp = input.createdAt ?? now();
      const placeholder = '[Tool output cleared]';
      // Keep this as one set-based operation. The previous per-message loop
      // issued 3–4 statements for every tool result, so a normal coding turn
      // with dozens of tool calls held the single writer lock for ~1 second.
      const targets = `SELECT m.id FROM messages m
        WHERE m.session_id = ? AND m.role = 'toolResult'
          AND EXISTS (
            SELECT 1 FROM parts p
             WHERE p.message_id = m.id
               AND NOT (p.part_type = 'tool_result' AND p.inline_payload IS ?)
          )`;
      const targetParts = `SELECT p.id FROM parts p WHERE p.message_id IN (${targets})`;
      const stats = get<{ count: number; bytes: number }>(
        this.db,
        `SELECT COUNT(*) AS count, COALESCE(SUM(byte_size),0) AS bytes
           FROM parts WHERE id IN (${targetParts})`,
        [sessionId, placeholder],
      ) ?? { count: 0, bytes: 0 };
      const deletedParts = Number(stats.count);
      const deletedBytes = Number(stats.bytes);
      const replaced = get<{ count: number }>(
        this.db,
        `SELECT COUNT(*) AS count FROM messages m
          WHERE m.session_id = ? AND m.role = 'toolResult'
            AND EXISTS (
              SELECT 1 FROM parts p
               WHERE p.message_id = m.id
                 AND NOT (p.part_type = 'tool_result' AND p.inline_payload IS ?)
            )`,
        [sessionId, placeholder],
      )?.count ?? 0;
      run(
        this.db,
        `UPDATE object_refs SET deleted_at = ?
          WHERE part_id IN (${targetParts}) AND deleted_at IS NULL`,
        [timestamp, sessionId, placeholder],
      );
      run(
        this.db,
        `DELETE FROM parts WHERE id IN (${targetParts})`,
        [sessionId, placeholder],
      );
      if (replaced > 0) {
        run(
          this.db,
          `INSERT INTO parts
            (id, message_id, ordinal, part_type, inline_payload, object_hash, search_text, mime_type, byte_size, sha256, compressible, metadata_json)
           SELECT lower(hex(randomblob(16))), m.id, 0, 'tool_result', ?, NULL, NULL, NULL, ?, NULL, 1, '{}'
             FROM messages m
            WHERE m.session_id = ? AND m.role = 'toolResult'
              AND NOT EXISTS (SELECT 1 FROM parts p WHERE p.message_id = m.id)`,
          [placeholder, Buffer.byteLength(placeholder), sessionId],
        );
      }
      const resultingRevision = this.bumpRevision(sessionId, timestamp);
      const runId = input.id ?? id();
      run(
        this.db,
        `INSERT INTO compaction_runs
          (id, session_id, expected_revision, resulting_revision, deleted_messages, deleted_parts, deleted_bytes, metadata_json, created_at)
         VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?)`,
        [
          runId,
          sessionId,
          input.expectedContentRevision,
          resultingRevision,
          deletedParts,
          deletedBytes,
          json({ ...(input.metadata ?? {}), toolResultsOnly: true, replacedMessages: replaced }),
          timestamp,
        ],
      );
      this.change(
        'compaction_run',
        runId,
        'completed',
        resultingRevision,
        { sessionId, deletedMessages: 0, deletedParts, replacedMessages: replaced },
        timestamp,
      );
      const row = get<CompactionRow>(this.db, 'SELECT * FROM compaction_runs WHERE id = ?', [runId]);
      if (!row) throw new NotFoundError('compaction run', runId);
      return mapCompaction(row);
    });
  }

  acquireLease(sessionId: string, ownerId: string, ttlMs = 30_000, at = now(), warm = false, idle = false): Lease & { revision: number; usageCount: number } {
    return this.transaction(() => {
      const session = this.requireSession(sessionId);
      const existing = get<LeaseRow>(this.db, 'SELECT * FROM session_leases WHERE session_id = ?', [sessionId]);
      const sameOwner =
        existing != null &&
        (existing.owner_id === ownerId ||
          existing.owner_id === `${WARM_LEASE_PREFIX}${ownerId}` ||
          existing.owner_id === `${IDLE_LEASE_PREFIX}${ownerId}`);
      if (
        existing &&
        existing.expires_at > at &&
        !sameOwner &&
        !existing.owner_id.startsWith(WARM_LEASE_PREFIX)
      )
        throw new LeaseConflictError(sessionId, mapLease(existing));
      if (warm && idle) throw new TypeError('Invalid lease kind');
      if (!ownerId || !Number.isSafeInteger(ttlMs) || ttlMs <= 0 || !Number.isSafeInteger(at + ttlMs))
        throw new TypeError('Invalid lease parameters');
      // 换手（首次领取，或从别的 owner / 过期租约手里接过来）说明上一位 writer 已经不在
      // 或已经被判定为死租约：它还挂着的 running turn 行不可能再有收尾的 checkpoint，
      // 在这里顺手收敛，避免新的一轮开始时 turns 表里叠着一条永远 running 的旧行。
      // 同一 owner 续租 / 过期后恢复（recover）不动它，那是自己还在跑的那一轮。
      if (!existing || !sameOwner) {
        run(
          this.db,
          `UPDATE turns SET status='aborted', finished_at=?, error_code=COALESCE(error_code, 'lease_reclaimed')
            WHERE session_id=? AND status='running'`,
          [at, sessionId],
        );
      }
      // 休眠预热租约（owner 带 warm: 前缀）不是真正的写锁：别人真要用时直接换新 token 接管，
      // 正在跑的轮次在第一次 checkpoint 成功时就把 owner 升回正式值（见 checkpointSession），
      // 那之后它才像普通租约一样挡住别的 writer。
      const reusable = existing && existing.expires_at > at && sameOwner;
      const leaseId = reusable ? existing.id : id();
      const storedOwner = warm
        ? `${WARM_LEASE_PREFIX}${ownerId}`
        : idle
          ? `${IDLE_LEASE_PREFIX}${ownerId}`
          : ownerId;
      if (existing) {
        run(
          this.db,
          'UPDATE session_leases SET id=?, owner_id=?, expires_at=?, updated_at=?, created_at=? WHERE id=?',
          [leaseId, storedOwner, at + ttlMs, at, reusable ? existing.created_at : at, existing.id],
        );
      } else {
        run(
          this.db,
          `INSERT INTO session_leases (id, session_id, owner_id, expires_at, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?)`,
          [leaseId, sessionId, storedOwner, at + ttlMs, at, at],
        );
      }
      const row = get<LeaseRow>(this.db, 'SELECT * FROM session_leases WHERE id = ?', [leaseId]);
      if (!row) throw new NotFoundError('lease', leaseId);
      // Usage receipts can be added without advancing the content revision.
      const usageCount = get<{ count: number }>(this.db, 'SELECT COUNT(*) AS count FROM usage_events WHERE user_id=? AND session_id=?', [this.userId, sessionId])?.count ?? 0;
      return { ...mapLease(row), revision: session.content_revision, usageCount };
    });
  }

  requireLease(sessionId: string, leaseId: string, at = now()): void {
    this.requireSession(sessionId);
    const row = get<LeaseRow>(this.db, 'SELECT * FROM session_leases WHERE session_id = ? AND id = ?', [
      sessionId,
      leaseId,
    ]);
    if (!row || row.expires_at <= at) throw new LeaseRequiredError(sessionId);
  }

  releaseLease(sessionId: string, leaseId: string): boolean {
    return this.transaction(() => {
      const result = this.db
        .query('DELETE FROM session_leases WHERE session_id = ? AND id = ?')
        .run(sessionId, leaseId);
      return result.changes > 0;
    });
  }

  listChanges(options: ChangeListOptions = {}): Change[] {
    const after = Math.max(0, Math.floor(options.after ?? 0));
    const limit = Math.max(1, Math.min(1000, Math.floor(options.limit ?? 100)));
    return all<ChangeRow>(
      this.db,
      `SELECT * FROM change_log WHERE user_id = ? AND sequence > ?
      ORDER BY sequence LIMIT ?`,
      [this.userId, after, limit],
    ).map((row) => ({
      cursor: row.sequence,
      userId: row.user_id,
      entityType: row.entity_type,
      entityId: row.entity_id,
      action: row.action,
      revision: row.revision,
      payload: parseJson(row.payload_json),
      createdAt: row.created_at,
    }));
  }

  createObjectRef(input: ObjectRefInput): ObjectRef {
    const timestamp = input.createdAt ?? now();
    const refId = input.id ?? id();
    return this.transaction(() => {
      if (
        objectKeyFor(this.userId, input.objectHash) !== input.objectKey ||
        !Number.isSafeInteger(input.byteSize) ||
        input.byteSize < 0
      )
        throw new TypeError('Invalid object reference');
      if (input.sessionId) this.requireSession(input.sessionId);
      run(
        this.db,
        `INSERT INTO object_refs
        (id, user_id, session_id, object_hash, object_key, byte_size, mime_type, created_at, deleted_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        [
          refId,
          this.userId,
          input.sessionId ?? null,
          input.objectHash,
          input.objectKey,
          input.byteSize,
          input.mimeType ?? null,
          timestamp,
        ],
      );
      this.change(
        'object_ref',
        refId,
        'created',
        input.sessionId ? this.getSession(input.sessionId).contentRevision : null,
        { objectHash: input.objectHash },
        timestamp,
      );
      const row = get<ObjectRefRow>(this.db, 'SELECT * FROM object_refs WHERE id = ?', [refId]);
      if (!row) throw new NotFoundError('object ref', refId);
      return mapObjectRef(row);
    });
  }

  deleteObjectRef(refId: string): boolean {
    return this.transaction(() => {
      const row = get<ObjectRefRow>(
        this.db,
        'SELECT * FROM object_refs WHERE id = ? AND user_id = ? AND deleted_at IS NULL AND part_id IS NULL',
        [refId, this.userId],
      );
      if (!row) return false;
      run(this.db, 'UPDATE object_refs SET deleted_at = ? WHERE id = ?', [now(), refId]);
      return true;
    });
  }

  listObjectDeleteCandidates(limit = 100): ObjectCandidate[] {
    const rows = all<{ object_hash: string; object_key: string; byte_size: number; last_referenced_at: number }>(
      this.db,
      `
      SELECT object_hash, object_key, MAX(byte_size) AS byte_size, MAX(deleted_at) AS last_referenced_at
      FROM object_refs
      WHERE user_id = ? AND deleted_at IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM object_refs active
          WHERE active.user_id = object_refs.user_id
            AND active.object_hash = object_refs.object_hash
            AND active.deleted_at IS NULL
        )
      GROUP BY object_hash, object_key
      ORDER BY last_referenced_at
      LIMIT ?`,
      [this.userId, Math.max(1, Math.min(1000, Math.floor(limit)))],
    );
    return rows.map((row) => ({
      objectHash: row.object_hash,
      objectKey: row.object_key,
      byteSize: row.byte_size,
      lastReferencedAt: row.last_referenced_at,
    }));
  }

  objectState(hash: string): 'live' | 'retired' | 'unlinked' {
    const row = get<{ active: number | null }>(
      this.db,
      `SELECT MAX(CASE WHEN deleted_at IS NULL THEN 1 ELSE 0 END) AS active FROM object_refs WHERE object_hash=? AND user_id=?`,
      [hash, this.userId],
    );
    return row?.active === 1 ? 'live' : row?.active === 0 ? 'retired' : 'unlinked';
  }

  forgetRetired(hash: string): void {
    this.forgetRetiredMany([hash]);
  }

  forgetRetiredMany(hashes: readonly string[]): number {
    const unique = [...new Set(hashes)].filter(Boolean);
    let deleted = 0;
    for (let offset = 0; offset < unique.length; offset += 400) {
      const chunk = unique.slice(offset, offset + 400);
      const result = this.db
        .query(
          `DELETE FROM object_refs
            WHERE user_id = ? AND deleted_at IS NOT NULL
              AND object_hash IN (${chunk.map(() => '?').join(',')})`,
        )
        .run(this.userId, ...chunk);
      deleted += result.changes;
    }
    return deleted;
  }

  liveHashes(): Set<string> {
    return new Set(
      all<{ object_hash: string }>(
        this.db,
        'SELECT DISTINCT object_hash FROM object_refs WHERE user_id=? AND deleted_at IS NULL',
        [this.userId],
      ).map((r) => r.object_hash),
    );
  }

  ownsMessage(sessionId: string, messageId: string): boolean {
    return !!get(this.db, 'SELECT 1 FROM messages WHERE session_id=? AND id=?', [sessionId, messageId]);
  }

  ownsTurn(sessionId: string, turnId: string): boolean {
    return !!get(this.db, 'SELECT 1 FROM turns WHERE session_id=? AND id=?', [sessionId, turnId]);
  }

  listUsage(sessionId: string): UsageEvent[] {
    this.requireSession(sessionId);
    return readSessionUsage(this.db, this.userId, sessionId);
  }

}

function checkpointMessageMatches(
  existing: MessageRow,
  existingParts: PartRow[],
  incoming: CheckpointMessageInput,
): boolean {
  if (
    existing.role !== incoming.role ||
    existing.kind !== (incoming.kind ?? 'message') ||
    !isDeepStrictEqual(parseJson(existing.metadata_json), incoming.metadata ?? {}) ||
    existingParts.length !== incoming.parts.length
  ) return false;
  return existingParts.every((part, index) => {
    const next = incoming.parts[index]!;
    return (
      part.part_type === next.partType &&
      part.inline_payload === (next.inlinePayload ?? null) &&
      part.object_hash === (next.objectHash ?? null) &&
      part.mime_type === (next.mimeType ?? null) &&
      isDeepStrictEqual(parseJson(part.metadata_json), next.metadata ?? {})
    );
  });
}
