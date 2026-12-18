import type { Database } from 'bun:sqlite';
import type { ThreadDocument, ThreadRecord } from '../application/ports.js';

const MAX_BYTES = 2 * 1024 * 1024;

export class ThreadRevisionConflictError extends Error {
  readonly status = 409;
  readonly code = 'revision_conflict';
  readonly details: { revision: number };
  constructor(readonly revision: number) {
    super(`thread revision is ${revision}`);
    this.details = { revision };
  }
}

export class ThreadNotFoundError extends Error {
  readonly status = 404;
  readonly code = 'not_found';
  readonly details: { entity: string; id: string };
  constructor(readonly id: string) {
    super(`Thread ${id} does not exist`);
    this.details = { entity: 'thread', id };
  }
}

export class ThreadPayloadTooLargeError extends Error {
  readonly status = 422;
  readonly code = 'payload_too_large';
  constructor() {
    super(`Thread document exceeds ${MAX_BYTES} bytes`);
  }
}

function encodeDocument(doc: ThreadDocument): string {
  let encoded: string | undefined;
  try {
    encoded = JSON.stringify(doc);
  } catch {
    throw new ThreadPayloadTooLargeError();
  }
  if (encoded === undefined) throw new Error('thread document must be JSON');
  if (Buffer.byteLength(encoded) > MAX_BYTES) throw new ThreadPayloadTooLargeError();
  return encoded;
}

interface ThreadRow {
  id: string;
  document_json: string;
  revision: number;
  updated_at: number;
}

interface ThreadsRepositoryShape {
  listThreads(): ThreadRecord[];
  getThread(id: string): ThreadRecord | null;
  putThread(id: string, document: ThreadDocument, expectedRevision?: number): ThreadRecord;
  deleteThread(id: string, expectedRevision?: number): { id: string; deleted: true };
}

export class SqliteThreadsRepository implements ThreadsRepositoryShape {
  constructor(private readonly db: Database, private readonly userId: string) {}

  private row(id: string): ThreadRow | null {
    return (
      this.db
        .query<ThreadRow, [string]>(
          'SELECT id, document_json, revision, updated_at FROM threads WHERE id = ?',
        )
        .get(id) ?? null
    );
  }

  private record(row: ThreadRow): ThreadRecord {
    return {
      id: row.id,
      revision: row.revision,
      document: JSON.parse(row.document_json) as ThreadDocument,
      updatedAt: row.updated_at,
    };
  }

  private logChange(id: string, action: string, revision: number, updatedAt: number): void {
    const sequence =
      (this.db.query<{ sequence: number | null }, []>('SELECT MAX(sequence) AS sequence FROM change_log').get()
        ?.sequence ?? 0) + 1;
    this.db
      .query(
        `INSERT INTO change_log(id, sequence, user_id, entity_type, entity_id, action, revision, payload_json, created_at)
         VALUES (?, ?, ?, 'thread', ?, ?, ?, '{}', ?)`,
      )
      .run(crypto.randomUUID(), sequence, this.userId, id, action, revision, updatedAt);
  }

  listThreads(): ThreadRecord[] {
    return this.db
      .query<ThreadRow, []>(
        'SELECT id, document_json, revision, updated_at FROM threads ORDER BY updated_at DESC, id ASC',
      )
      .all()
      .map((row) => this.record(row));
  }

  getThread(id: string): ThreadRecord | null {
    const row = this.row(id);
    return row ? this.record(row) : null;
  }

  putThread(id: string, document: ThreadDocument, expectedRevision?: number): ThreadRecord {
    const encoded = encodeDocument(document);
    return this.db
      .transaction(() => {
        const current = this.row(id);
        const revision = current?.revision ?? 0;
        if (expectedRevision !== undefined && expectedRevision !== revision) {
          throw new ThreadRevisionConflictError(revision);
        }
        const nextRevision = revision + 1;
        const updatedAt = Date.now();
        this.db
          .query(
            `INSERT INTO threads(id, document_json, revision, updated_at) VALUES (?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET document_json=excluded.document_json, revision=excluded.revision, updated_at=excluded.updated_at`,
          )
          .run(id, encoded, nextRevision, updatedAt);
        this.logChange(id, 'updated', nextRevision, updatedAt);
        return { id, revision: nextRevision, document, updatedAt };
      })
      .immediate();
  }

  deleteThread(id: string, expectedRevision?: number): { id: string; deleted: true } {
    return this.db
      .transaction(() => {
        const current = this.row(id);
        if (!current) throw new ThreadNotFoundError(id);
        if (expectedRevision !== undefined && expectedRevision !== current.revision) {
          throw new ThreadRevisionConflictError(current.revision);
        }
        this.db.query('DELETE FROM threads WHERE id = ?').run(id);
        this.logChange(id, 'deleted', current.revision, Date.now());
        return { id, deleted: true as const };
      })
      .immediate();
  }
}
