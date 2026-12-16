import type { Database } from 'bun:sqlite';
import { NotFoundError, type Session } from './types.js';

export interface WriterMutation {
  leaseId: string;
  expectedRevision: number;
}

type Metadata = {
  title?: string | null;
  cwd?: string | null;
  titleSource?: 'derived' | 'auto' | 'manual';
};
export type PatchSessionInput = WriterMutation & Metadata & { parentSessionId?: string | null };
export type ForkSessionInput = Metadata & { id?: string; expectedRevision?: number };

type Change = (sessionId: string, action: 'created' | 'updated' | 'deleted', revision: number, payload?: Record<string, unknown>) => void;

export class SessionTreeConflict extends Error {
  readonly status = 409;
}

export function checkParent(db: Database, userId: string, sessionId: string, parentId: string | null): void {
  if (parentId === null) return;
  if (parentId === sessionId) throw new SessionTreeConflict('A session cannot parent itself');
  if (!db.query("SELECT 1 FROM sessions WHERE user_id = ? AND id = ? AND status <> 'deleted'").get(userId, parentId))
    throw new NotFoundError('parent session', parentId);
  // UNION, not UNION ALL: even a corrupt preexisting chain terminates.
  const cycle = db.query(`WITH RECURSIVE ancestors(id) AS (
    SELECT ? UNION SELECT s.parent_session_id FROM sessions s JOIN ancestors a ON s.id = a.id
    WHERE s.user_id = ? AND s.parent_session_id IS NOT NULL
  ) SELECT 1 FROM ancestors WHERE id = ?`).get(parentId, userId, sessionId);
  if (cycle) throw new SessionTreeConflict('The proposed parent would create a session cycle');
}

export function patchSession(db: Database, session: Session, input: PatchSessionInput, at: number, change: Change): void {
  const title = input.title === undefined ? session.title : input.title;
  const cwd = input.cwd === undefined ? session.cwd : input.cwd;
  const parent = input.parentSessionId === undefined ? session.parentSessionId : input.parentSessionId;
  const metadataChanged = input.titleSource !== undefined && input.titleSource !== session.metadata.titleSource;
  const metadata = metadataChanged ? { ...session.metadata, titleSource: input.titleSource } : session.metadata;
  if (title === session.title && cwd === session.cwd && parent === session.parentSessionId && !metadataChanged) return;
  // The execution workspace is part of a conversation's identity. Once a real
  // message exists, moving the session would make the same transcript refer to
  // a different machine/project. Enforce this at the service boundary rather
  // than relying on the desktop picker being disabled.
  if (cwd !== session.cwd) {
    const hasConversation = db.query(
      "SELECT 1 FROM messages WHERE session_id = ? LIMIT 1",
    ).get(session.id);
    if (hasConversation) throw new SessionTreeConflict('A session with conversation cannot change its execution directory');
  }
  checkParent(db, session.userId, session.id, parent);
  db.query(`UPDATE sessions SET title = ?, cwd = ?, parent_session_id = ?, metadata_json = ?, updated_at = ?,
    content_revision = content_revision + 1 WHERE id = ? AND user_id = ?`)
    .run(title, cwd, parent, JSON.stringify(metadata), at, session.id, session.userId);
  change(session.id, 'updated', session.contentRevision + 1);
}

/** Copies only rows still in the live normalized representation, never a cached input or old revision. */
export function forkSession(db: Database, source: Session, input: ForkSessionInput, at: number, change: Change): string {
  const target = input.id ?? crypto.randomUUID();
  const prefix = crypto.randomUUID();
  const metadata = { ...source.metadata, id: target, parentSessionId: null, turnState: 'completed', awaitingInput: undefined, lastUsage: undefined, lastUsageKey: null, inheritedUsage: undefined };
  const originMachineId =
    typeof source.metadata.originMachineId === 'string' && source.metadata.originMachineId.trim()
      ? source.metadata.originMachineId
      : null;
  db.query(`INSERT INTO sessions
    (id, user_id, title, cwd, created_at, updated_at, metadata_json, origin_machine_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(target, source.userId, input.title === undefined ? source.title : input.title,
      input.cwd === undefined ? source.cwd : input.cwd, at, at, JSON.stringify(metadata),
      originMachineId);

  // Seq/ordinal are unique in their respective scopes. Use a fresh namespace so
  // all foreign keys can be remapped in SQL without loading the conversation into JS.
  db.query(`INSERT INTO turns
    (id, session_id, seq, kind, status, started_at, finished_at, provider, model, error_code, metadata_json, created_at)
    SELECT ? || seq, ?, seq, kind, CASE WHEN status = 'running' THEN 'aborted' ELSE status END,
      started_at, finished_at, provider, model, error_code, metadata_json, created_at
    FROM turns WHERE session_id = ?`).run(`${prefix}:t:`, target, source.id);
  db.query(`INSERT INTO messages (id, session_id, turn_id, seq, role, kind, compressible, metadata_json, created_at)
    SELECT ? || m.seq, ?, ? || t.seq, m.seq, m.role, m.kind, m.compressible, m.metadata_json, m.created_at
    FROM messages m LEFT JOIN turns t ON t.id = m.turn_id AND t.session_id = m.session_id
    WHERE m.session_id = ?`).run(`${prefix}:m:`, target, `${prefix}:t:`, source.id);
  db.query(`INSERT INTO parts
    (id, message_id, ordinal, part_type, inline_payload, object_hash, mime_type, byte_size, sha256, compressible, metadata_json)
    SELECT ? || m.seq || ':' || p.ordinal, ? || m.seq, p.ordinal, p.part_type, p.inline_payload,
      p.object_hash, p.mime_type, p.byte_size, p.sha256, p.compressible, p.metadata_json
    FROM parts p JOIN messages m ON m.id = p.message_id WHERE m.session_id = ?`)
    .run(`${prefix}:p:`, `${prefix}:m:`, source.id);
  db.query(`INSERT INTO plugin_data (session_id, plugin_id, kind, value_json, version)
    SELECT ?, plugin_id, kind, value_json, version FROM plugin_data WHERE session_id = ?`).run(target, source.id);
  db.query(`INSERT INTO object_refs (id, user_id, session_id, part_id, object_hash, object_key, byte_size, mime_type, created_at)
    SELECT lower(hex(randomblob(16))), r.user_id, ?, ? || m.seq || ':' || p.ordinal,
      r.object_hash, r.object_key, r.byte_size, r.mime_type, ?
    FROM object_refs r LEFT JOIN parts p ON p.id = r.part_id
      LEFT JOIN messages m ON m.id = p.message_id AND m.session_id = r.session_id
    WHERE r.user_id = ? AND r.session_id = ? AND r.deleted_at IS NULL
      AND (r.part_id IS NULL OR m.id IS NOT NULL)`)
    .run(target, `${prefix}:p:`, at, source.userId, source.id);

  change(target, 'created', 0, { forkedFromSessionId: source.id, sourceRevision: source.contentRevision });
  return target;
}

export function deleteSession(db: Database, session: Session, at: number, change: Change) {
  const { userId, id, contentRevision } = session;
  const children = db.query<{ id: string; content_revision: number }, [number, string, string]>(`
    UPDATE sessions SET parent_session_id = NULL, content_revision = content_revision + 1, updated_at = ?
    WHERE user_id = ? AND parent_session_id = ? AND status <> 'deleted' RETURNING id, content_revision`)
    .all(at, userId, id);
  for (const child of children) change(child.id, 'updated', child.content_revision);

  db.query('UPDATE object_refs SET deleted_at = ? WHERE user_id = ? AND session_id = ? AND deleted_at IS NULL')
    .run(at, userId, id);
  db.query('DELETE FROM messages WHERE session_id = ?').run(id); // cascades parts, nulls their retired refs
  db.query('DELETE FROM turns WHERE session_id = ?').run(id);
  db.query('DELETE FROM compaction_runs WHERE session_id = ?').run(id);
  db.query('DELETE FROM plugin_data WHERE session_id = ?').run(id);
  db.query('DELETE FROM session_leases WHERE session_id = ?').run(id);
  db.query(`UPDATE sessions SET status = 'deleted', title = NULL, cwd = NULL, parent_session_id = NULL,
    metadata_json = '{}', origin_machine_id = NULL, content_revision = content_revision + 1,
    updated_at = ? WHERE id = ? AND user_id = ?`).run(at, id, userId);
  const revision = contentRevision + 1;
  change(id, 'deleted', revision);
  return { id, deleted: true as const, revision };
}
