import type { Database } from 'bun:sqlite';
import { WARM_LEASE_PREFIX } from './repository.js';

/**
 * Process crashes can leave metadata.turnState=running even though no writer
 * can still renew the session lease. Running indicators already use leases,
 * but detail/history would keep showing a stale spinner forever. Converge
 * these rows once during startup, after the HTTP listener is available and
 * outside the critical readiness path.
 */
export function reconcileStaleTurns(db: Database, userId: string): number {
  return db.transaction(() => {
    const now = Date.now();
    const rows = db
      .query<{ id: string; revision: number }, [string, number]>(
        `UPDATE sessions
            SET metadata_json=json_set(
                  metadata_json,
                  '$.turnState', 'aborted',
                  '$.awaitingInput', json('null')
                ),
                content_revision=content_revision + 1
          WHERE user_id=?
            AND status='active'
            AND json_extract(metadata_json, '$.turnState')='running'
            AND NOT EXISTS (
              SELECT 1 FROM session_leases l
               WHERE l.session_id=sessions.id AND l.expires_at > ?
                 AND l.owner_id NOT LIKE '${WARM_LEASE_PREFIX}%'
            )
        RETURNING id, content_revision AS revision`,
      )
      .all(userId, now);
    if (!rows.length) return 0;

    let sequence =
      db.query<{ sequence: number | null }, []>('SELECT MAX(sequence) AS sequence FROM change_log').get()
        ?.sequence ?? 0;
    const insert = db.query(
      `INSERT INTO change_log
        (id, sequence, user_id, entity_type, entity_id, action, revision, payload_json, created_at)
       VALUES (?, ?, ?, 'session', ?, 'updated', ?, ?, ?)`,
    );
    for (const row of rows) {
      insert.run(
        crypto.randomUUID(),
        ++sequence,
        userId,
        row.id,
        row.revision,
        JSON.stringify({ reason: 'stale_turn_reconciled' }),
        now,
      );
    }
    return rows.length;
  }).immediate();
}
