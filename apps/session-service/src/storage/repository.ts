import { objectKeyFor } from './paths.js';
import type { Database } from 'bun:sqlite';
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
  type CreateSessionInput,
  type Turn,
  type UsageEvent,
  type UsageInput,
  type PluginSnapshot,
  type CheckpointInput,
  CheckpointConflictError,
  InvalidCheckpointError,
} from './types.js';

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
export interface SessionRepository {
  createSession(input?: CreateSessionInput): Session;
  listSessions(options?: { limit?: number; offset?: number }): Session[];
  liveLeaseSessionIds(at?: number): string[];
  accountStats(): ReturnType<typeof readAccountStats>;
  getSessionMeta(sessionId: string): Record<string, unknown>;
  searchContents(query: string, limit: number): { sessionId: string; title: string | null; updatedAt: number; text: string }[];
  getSession(sessionId: string): Session;
  getSessionContents(sessionId: string): SessionContents;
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
  acquireLease(sessionId: string, ownerId: string, ttlMs?: number, at?: number): Lease & { revision: number; usageCount: number };
  requireLease(sessionId: string, leaseId: string, at?: number): void;
  releaseLease(sessionId: string, leaseId: string): boolean;
  listChanges(options?: ChangeListOptions): Change[];
  createObjectRef(input: ObjectRefInput): ObjectRef;
  deleteObjectRef(refId: string): boolean;
  listObjectDeleteCandidates(limit?: number): ObjectCandidate[];
  objectState(hash: string): 'live' | 'retired' | 'unlinked';
  forgetRetired(hash: string): void;
  liveHashes(): Set<string>;
  ownsMessage(sessionId: string, messageId: string): boolean;
  ownsTurn(sessionId: string, turnId: string): boolean;
  listUsage(sessionId: string): UsageEvent[];
}

export class SqliteRepository implements SessionRepository {
  constructor(
    private readonly db: Database,
    private readonly userId: string,
  ) {}

  private transaction<T>(callback: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = callback();
      this.db.exec('COMMIT');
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
    run(
      this.db,
      'UPDATE sessions SET content_revision = content_revision + 1, updated_at = ? WHERE id = ? AND user_id = ?',
      [timestamp, sessionId, this.userId],
    );
    const row = get<{ content_revision: number }>(this.db, 'SELECT content_revision FROM sessions WHERE id = ?', [
      sessionId,
    ]);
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
        (id, user_id, title, cwd, parent_session_id, status, created_at, updated_at, content_revision, metadata_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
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
    return all<SessionRow>(
      this.db,
      `SELECT * FROM sessions WHERE user_id = ? AND status <> 'deleted'
      ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`,
      [this.userId, limit, offset],
    ).map(mapSession);
  }

  /**
   * 现在还有人持有租约的会话：侧栏拿它点亮「正在跑」。
   *
   * 租约是唯一能说明「这个会话此刻真的有人在写」的事实——快照里的 turnState 在宿主崩溃后
   * 会一直停在 running，按它画呼吸灯就等于让一条已死的会话永远闪下去。过期的租约行我们
   * 不清扫也不参与判断，只按 expires_at 过滤，所以客户端重连晚到一点也不会让灯闪断。
   */
  liveLeaseSessionIds(at = Date.now()): string[] {
    return all<{ session_id: string }>(
      this.db,
      'SELECT session_id FROM session_leases WHERE expires_at > ?',
      [at],
    ).map((row) => row.session_id);
  }

  accountStats(): ReturnType<typeof readAccountStats> {
    return readAccountStats(this.db, this.userId);
  }

  getSessionMeta(sessionId: string): Record<string, unknown> {
    const session = this.requireSession(sessionId);
    const metadata = parseJson(session.metadata_json);
    const latest = get<{
      id: string;
      created_at: number;
      provider: string | null;
      provider_id: string | null;
      model: string | null;
      input_tokens: number | null;
      cached_input_tokens: number | null;
      output_tokens: number | null;
      total_tokens: number | null;
    }>(
      this.db,
      `SELECT id, created_at, provider, provider_id, model, input_tokens,
        cached_input_tokens, output_tokens, total_tokens
       FROM usage_events WHERE user_id = ? AND session_id = ?
       ORDER BY sequence DESC LIMIT 1`,
      [this.userId, sessionId],
    );
    const messages =
      get<{ count: number }>(this.db, 'SELECT COUNT(*) AS count FROM messages WHERE session_id = ?', [sessionId])
        ?.count ?? 0;
    const todo = get<{ value_json: string }>(
      this.db,
      `SELECT value_json FROM plugin_data
       WHERE session_id = ? AND plugin_id = 'todo' AND kind = 'state'`,
      [sessionId],
    );
    const todoValue = todo ? parseJson(todo.value_json) : {};
    const lastUsage = latest
      ? {
          usageId: latest.id,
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
      contextUsage: lastUsage ? { totalTokens: lastUsage.totalTokens, estimated: true } : null,
      lastUsage,
      messageCount: messages,
      todoInput: Array.isArray(todoValue.items) ? todoValue.items : null,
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
   */
  searchContents(query: string, limit: number): { sessionId: string; title: string | null; updatedAt: number; text: string }[] {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const max = Math.max(1, Math.min(2000, Math.floor(limit)));
    // 3 个字符以上走 FTS（trigram 索引），更短的走 LIKE：trigram 不支持 1–2 字符的子串。
    if ([...trimmed].length >= 3) {
      const phrase = `"${trimmed.replace(/"/g, '""')}"`;
      return all<{ sessionId: string; title: string | null; updatedAt: number; text: string }>(
        this.db,
        `SELECT parts_fts.session_id AS sessionId, s.title AS title, s.updated_at AS updatedAt,
                snippet(parts_fts, 0, '', '', '…', 16) AS text
         FROM parts_fts JOIN sessions s ON s.id = parts_fts.session_id
         WHERE parts_fts MATCH ? AND s.user_id = ? AND s.status <> 'deleted'
         ORDER BY rank LIMIT ?`,
        [phrase, this.userId, max],
      );
    }
    const escaped = trimmed.replace(/[\\%_]/g, (match) => `\\${match}`);
    return all<{ sessionId: string; title: string | null; updatedAt: number; text: string }>(
      this.db,
      `SELECT m.session_id AS sessionId, s.title AS title, s.updated_at AS updatedAt, p.inline_payload AS text
       FROM parts p
       JOIN messages m ON m.id = p.message_id
       JOIN sessions s ON s.id = m.session_id
       WHERE s.user_id = ? AND s.status <> 'deleted'
         AND p.inline_payload IS NOT NULL
         AND p.inline_payload LIKE ? ESCAPE '\\'
       ORDER BY s.updated_at DESC, m.seq DESC, p.ordinal ASC
       LIMIT ?`,
      [this.userId, `%${escaped}%`, max],
    );
  }

  getSessionContents(sessionId: string): SessionContents {
    return this.db.transaction(() => this.readContents(sessionId)).deferred();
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
    const messages = rows.map((row) => ({
      ...mapMessage(row),
      parts: all<PartRow>(this.db, 'SELECT * FROM parts WHERE message_id = ? ORDER BY ordinal', [row.id]).map(mapPart),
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
      (id, message_id, ordinal, part_type, inline_payload, object_hash, mime_type, byte_size, sha256, compressible, metadata_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [partId, messageId, ordinal, input.partType, inlinePayload, objectHash,
      input.mimeType ?? null, size, input.sha256 ?? null, compressible ? 1 : 0, json(input.metadata)]);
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
    this.requireLease(sessionId, input.leaseId);
    const session = this.requireSession(sessionId);
    const receipt = input.idempotencyKey === undefined ? null : get<{ revision: number; request_hash: string }>(this.db,
      'SELECT revision, request_hash FROM checkpoint_receipts WHERE session_id=? AND idempotency_key=?', [sessionId, input.idempotencyKey]);
    if (receipt && receipt.request_hash !== requestHash) throw new CheckpointConflictError('Checkpoint idempotency key was already used for a different request');
    const expected = receipt?.revision ?? input.expectedRevision;
    if (session.content_revision !== expected) throw new RevisionConflictError(sessionId, expected, session.content_revision);
    return receipt?.revision;
  }

  checkpointSession(sessionId: string, input: CheckpointInput, requestHash: string): SessionContents;
  checkpointSession(sessionId: string, input: CheckpointInput, requestHash: string, revisionOnly: true): number;
  checkpointSession(sessionId: string, input: CheckpointInput, requestHash: string, revisionOnly = false) {
    return this.transaction(() => {
      const replay = this.checkCheckpoint(sessionId, input, requestHash);
      if (replay !== undefined) return revisionOnly ? replay : this.readContents(sessionId);
      const timestamp = now();
      const { keepMessages, messages, metadata, turn } = input;
      if (!Number.isSafeInteger(keepMessages) || keepMessages < 0) throw new InvalidCheckpointError('keepMessages must be a non-negative integer');
      const boundary = keepMessages === 0 ? null : get<{ seq: number }>(this.db,
        'SELECT seq FROM messages WHERE session_id=? ORDER BY seq LIMIT 1 OFFSET ?', [sessionId, keepMessages - 1]);
      if (keepMessages > 0 && !boundary) throw new InvalidCheckpointError('keepMessages exceeds the existing message count');
      const tail = 'session_id=?' + (boundary ? ' AND seq > ?' : '');
      const args = boundary ? [sessionId, boundary.seq] : [sessionId];
      const tailParts = `SELECT p.id FROM parts p JOIN messages m ON m.id=p.message_id WHERE m.${tail}`;
      run(this.db, `UPDATE object_refs SET deleted_at=? WHERE user_id=? AND part_id IN (${tailParts}) AND deleted_at IS NULL`, [timestamp, this.userId, ...args]);
      run(this.db, `DELETE FROM messages WHERE ${tail}`, args);
      if (turn) this.checkpointTurn(sessionId, turn, timestamp);
      let seq = boundary?.seq ?? 0;
      for (const message of messages) {
        const messageId = id();
        this.insertMessage(sessionId, { ...message, turnId: turn?.id }, messageId, ++seq, timestamp);
        for (const [ordinal, part] of message.parts.entries()) this.insertPart(sessionId, messageId, part, id(), ordinal, timestamp);
      }
      if (metadata !== undefined) {
        const session = this.requireSession(sessionId);
        const title = typeof metadata.title === 'string' || metadata.title === null ? metadata.title : session.title;
        const cwd = typeof metadata.cwd === 'string' || metadata.cwd === null ? metadata.cwd : session.cwd;
        const requestedParent = metadata.parentSessionId;
        if (requestedParent !== undefined && requestedParent !== null && typeof requestedParent !== 'string')
          throw new InvalidCheckpointError('metadata.parentSessionId must be a session id or null');
        const parentSessionId = requestedParent === undefined ? session.parent_session_id : requestedParent;
        checkParent(this.db, this.userId, sessionId, parentSessionId);
        run(this.db, 'UPDATE sessions SET metadata_json=?, title=?, cwd=?, parent_session_id=? WHERE id=? AND user_id=?', [json(metadata), title, cwd, parentSessionId, sessionId, this.userId]);
      }
      if (input.plugins) writePluginSnapshot(this.db, sessionId, input.plugins);
      for (const usage of input.usage ?? []) insertUsageInTransaction(this.db, this.userId, sessionId, usage, (event, revision) => this.change('usage_event', event.id, 'created', revision, { sessionId }, timestamp));
      const revision = this.bumpRevision(sessionId, timestamp);
      // 客户端把会话自身的更新时间放在 metadata.updatedAt（ISO 字符串）。历史会话导入时
      // 必须按它落库，否则列表里整批都显示成「刚刚」；写入本身的先后仍用 timestamp。
      const declaredUpdatedAt = typeof metadata?.updatedAt === 'string' ? Date.parse(metadata.updatedAt) : NaN;
      if (Number.isFinite(declaredUpdatedAt) && declaredUpdatedAt > 0)
        run(this.db, 'UPDATE sessions SET updated_at=? WHERE id=? AND user_id=?', [declaredUpdatedAt, sessionId, this.userId]);
      this.change('session', sessionId, 'checkpoint', revision, { keepMessages, messageCount: keepMessages + messages.length }, timestamp);
      if (input.idempotencyKey !== undefined) run(this.db, `INSERT INTO checkpoint_receipts
        (session_id, idempotency_key, request_hash, revision, created_at) VALUES (?, ?, ?, ?, ?)`, [sessionId, input.idempotencyKey, requestHash, revision, timestamp]);
      return revisionOnly ? revision : this.readContents(sessionId);
    });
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
        (id, message_id, ordinal, part_type, inline_payload, object_hash, mime_type, byte_size, sha256, compressible, metadata_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          partId,
          messageId,
          ordinal,
          input.partType,
          inlinePayload,
          objectHash,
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

  acquireLease(sessionId: string, ownerId: string, ttlMs = 30_000, at = now()): Lease & { revision: number; usageCount: number } {
    return this.transaction(() => {
      const session = this.requireSession(sessionId);
      const existing = get<LeaseRow>(this.db, 'SELECT * FROM session_leases WHERE session_id = ?', [sessionId]);
      if (existing && existing.expires_at > at && existing.owner_id !== ownerId)
        throw new LeaseConflictError(sessionId, mapLease(existing));
      if (!ownerId || !Number.isSafeInteger(ttlMs) || ttlMs <= 0 || !Number.isSafeInteger(at + ttlMs))
        throw new TypeError('Invalid lease parameters');
      const leaseId = existing && existing.expires_at > at ? existing.id : id();
      if (existing) {
        run(
          this.db,
          'UPDATE session_leases SET id=?, owner_id=?, expires_at=?, updated_at=?, created_at=? WHERE id=?',
          [leaseId, ownerId, at + ttlMs, at, leaseId === existing.id ? existing.created_at : at, existing.id],
        );
      } else {
        run(
          this.db,
          `INSERT INTO session_leases (id, session_id, owner_id, expires_at, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?)`,
          [leaseId, sessionId, ownerId, at + ttlMs, at, at],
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
    run(this.db, 'DELETE FROM object_refs WHERE object_hash=? AND user_id=? AND deleted_at IS NOT NULL', [
      hash,
      this.userId,
    ]);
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
