import type { Database } from 'bun:sqlite';
import { SEARCH_INDEX_TEXT_CHARS, searchIndexText } from '../search-index-text.js';

/**
 * Trigram FTS indexing is expensive: every inserted part rewrites a large
 * number of postings, and on a multi-hundred-thousand-row index a single
 * checkpoint can hold the only SQLite writer for many seconds. Parts now
 * enqueue a tiny row in the same transaction; this module applies those rows
 * to `parts_fts` in bounded batches outside the user's write transaction.
 *
 * A batch is bounded by both job count and text volume because one large tool
 * result costs far more than a short reasoning chunk. Large object-backed
 * parts carry a bounded `search_text` preview, so commands at the start and
 * errors at the end remain searchable without duplicating the whole payload.
 */
export const FTS_MAX_TEXT_CHARS = SEARCH_INDEX_TEXT_CHARS;

export interface FtsDrainLimits {
  maxJobs?: number;
  maxBytes?: number;
  /** Soft wall-clock budget between rows, including queue selection. */
  maxMs?: number;
}

export interface FtsDrainResult {
  applied: number;
  bytes: number;
  hasMore: boolean;
}

interface QueueRow {
  part_id: string;
  op: 'upsert' | 'delete';
  byte_size: number;
}

export const indexedText = searchIndexText;

function deleteFtsRow(db: Database, partId: string): void {
  // New parts and parts removed before their first drain have no posting.
  // Don't touch the trigram virtual table for these jobs. Both deletes are
  // in the same transaction, so a failure restores the mapping as well.
  const mapped = db.query<{ fts_rowid: number }, [string]>(
    'DELETE FROM parts_fts_map WHERE part_id = ? RETURNING fts_rowid',
  ).get(partId);
  if (mapped) db.query('DELETE FROM parts_fts WHERE rowid = ?').run(mapped.fts_rowid);
}

/**
 * Apply one bounded batch. Safe to call when the queue is empty. Every job is
 * idempotent: an upsert replaces the previous row for the part, and a delete
 * removes whatever row exists. A crash before COMMIT replays the queue.
 */
export function drainPartsFtsQueue(
  db: Database,
  limits: FtsDrainLimits = {},
): FtsDrainResult {
  const deadline = performance.now() + (limits.maxMs ?? Infinity);
  const maxJobs = Math.max(1, Math.floor(limits.maxJobs ?? 16));
  const maxBytes = Math.max(1, Math.floor(limits.maxBytes ?? 8 * 1024));
  // Read a bounded window; the byte cap below decides how much of it to apply.
  const candidates = db
    .query<QueueRow, [number]>(
      `SELECT part_id, op, byte_size FROM parts_fts_queue
       ORDER BY queued_at, part_id LIMIT ?`,
    )
    .all(Math.min(maxJobs * 8, 512));
  const batch: QueueRow[] = [];
  let bytes = 0;
  let upserts = 0;
  for (const row of candidates) {
    if (batch.length >= maxJobs) break;
    // The indexer caps text, so charge the capped size rather than the raw
    // payload length. A 64KB tool result costs one bounded job, not 64KB of
    // budget that would starve every queued delete behind it.
    const cost = row.op === 'upsert' ? Math.min(row.byte_size, FTS_MAX_TEXT_CHARS * 3) : 0;
    // Deletes are free and must be able to lead the batch. A large upsert is
    // always allowed as the first indexed job; only a second upsert that would
    // exceed the byte budget waits for the next drain.
    if (upserts > 0 && row.op === 'upsert' && bytes + cost > maxBytes) break;
    batch.push(row);
    bytes += cost;
    if (row.op === 'upsert') upserts += 1;
  }
  if (batch.length === 0) return { applied: 0, bytes: 0, hasMore: false };

  let applied = 0;
  let appliedBytes = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const row of batch) {
      if (applied && performance.now() >= deadline) break;
      if (row.op === 'upsert') appliedBytes += Math.min(row.byte_size, FTS_MAX_TEXT_CHARS * 3);
      deleteFtsRow(db, row.part_id);
      if (row.op === 'upsert') {
        const part = db
          .query<{ search_text: string | null; inline_payload: string | null; session_id: string | null }, [string]>(
            `SELECT p.search_text, p.inline_payload, m.session_id
               FROM parts p LEFT JOIN messages m ON m.id = p.message_id
              WHERE p.id = ?`,
          )
          .get(row.part_id);
        const text = part?.search_text ?? part?.inline_payload;
        if (text != null && part?.session_id) {
          db.query('INSERT INTO parts_fts (text, session_id, part_id) VALUES (?, ?, ?)').run(
            indexedText(text),
            part.session_id,
            row.part_id,
          );
          db.query('INSERT INTO parts_fts_map (part_id, fts_rowid) VALUES (?, last_insert_rowid())').run(
            row.part_id,
          );
        }
      }
      db.query('DELETE FROM parts_fts_queue WHERE part_id = ?').run(row.part_id);
      applied += 1;
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  const hasMore =
    db.query<{ more: number }, []>('SELECT 1 AS more FROM parts_fts_queue LIMIT 1').get() !== null;
  return { applied, bytes: appliedBytes, hasMore };
}
