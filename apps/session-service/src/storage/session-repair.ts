import type { Database } from 'bun:sqlite';
import { IDLE_LEASE_PREFIX, WARM_LEASE_PREFIX } from './repository.js';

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
    // turns 表里的 running 行也会在宿主崩溃/被杀后留下来（客户端只在收尾的 checkpoint
    // 里更新 turn.status）。和 metadata 的 turnState 用同一条判据：没有活着的非预热租约
    // 就没有人还能在写这条会话，这些 running 行不可能再迎来收尾，统一收敛成 aborted。
    db.query(
      `UPDATE turns
          SET status='aborted',
              finished_at=?,
              error_code=COALESCE(error_code, 'stale_turn_reconciled')
        WHERE status='running'
          AND session_id IN (SELECT id FROM sessions WHERE user_id=?)
          AND NOT EXISTS (
            SELECT 1 FROM session_leases l
             WHERE l.session_id=turns.session_id AND l.expires_at > ?
               AND l.owner_id NOT LIKE '${WARM_LEASE_PREFIX}%'
               AND l.owner_id NOT LIKE '${IDLE_LEASE_PREFIX}%'
          )`,
    ).run(now, userId, now);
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
                 AND l.owner_id NOT LIKE '${IDLE_LEASE_PREFIX}%'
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
