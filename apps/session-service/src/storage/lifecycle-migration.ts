/** v2 belongs to existing schema history, v3 to checkpoint. Do not edit either here. */
import type { Database } from 'bun:sqlite';

export const LIFECYCLE_MIGRATION = {
  version: 4,
  sql: `
    ALTER TABLE sessions ADD COLUMN parent_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL;
    CREATE INDEX sessions_parent_idx ON sessions (user_id, parent_session_id);
    CREATE INDEX object_refs_session_idx ON object_refs (user_id, session_id, deleted_at);
    -- Turn attribution is validated on insertion, and survives erasure of turn content.
    CREATE TABLE usage_events_v4 (
      id TEXT PRIMARY KEY NOT NULL, sequence INTEGER NOT NULL UNIQUE, user_id TEXT NOT NULL,
      session_id TEXT REFERENCES sessions(id) ON DELETE RESTRICT, turn_id TEXT, reported_turn_id TEXT,
      idempotency_key TEXT NOT NULL,
      source TEXT NOT NULL CHECK (source IN ('session', 'plugin', 'helper', 'delegation')),
      provider TEXT, provider_id TEXT, model TEXT, plugin_id TEXT, helper_id TEXT, task_id TEXT,
      initiated_by_call_id TEXT, purpose TEXT, cwd TEXT,
      input_tokens INTEGER, cached_input_tokens INTEGER, output_tokens INTEGER,
      reasoning_tokens INTEGER, total_tokens INTEGER, duration_ms REAL, first_token_ms REAL,
      response_wait_ms REAL, generation_duration_ms REAL, generation_output_tokens INTEGER,
      metadata_json TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL,
      CHECK (turn_id IS NULL OR session_id IS NOT NULL)
    );
    INSERT INTO usage_events_v4
      (id, sequence, user_id, session_id, turn_id, reported_turn_id, idempotency_key, source, provider, model, cwd,
       input_tokens, cached_input_tokens, output_tokens, reasoning_tokens, total_tokens,
       duration_ms, metadata_json, created_at)
    SELECT u.id, ROW_NUMBER() OVER (ORDER BY u.created_at, u.id), u.user_id, u.session_id, u.turn_id,
      NULL, u.idempotency_key, 'session', u.provider, u.model, s.cwd, u.input_tokens, u.cached_input_tokens,
      u.output_tokens, u.reasoning_tokens, u.total_tokens, u.duration_ms, u.metadata_json, u.created_at
      FROM usage_events u JOIN sessions s ON s.id = u.session_id;
    DROP TABLE usage_events;
    ALTER TABLE usage_events_v4 RENAME TO usage_events;
    CREATE UNIQUE INDEX usage_session_key_idx ON usage_events (user_id, session_id, idempotency_key)
      WHERE session_id IS NOT NULL;
    CREATE UNIQUE INDEX usage_standalone_key_idx ON usage_events (user_id, idempotency_key)
      WHERE session_id IS NULL;
    CREATE INDEX usage_session_idx ON usage_events (session_id, created_at, id);
    CREATE INDEX usage_account_page_idx ON usage_events (user_id, sequence);
    CREATE INDEX usage_account_session_page_idx ON usage_events (user_id, session_id, sequence);
  `,
} as const;

/** Parent integration may already have checkpoint's reported_turn_id column. */
export function lifecycleMigrationSql(db: Database): string {
  const columns = db.query<{ name: string }, []>('PRAGMA table_info(usage_events)').all();
  return LIFECYCLE_MIGRATION.sql.replace('NULL, u.idempotency_key',
    columns.some((column) => column.name === 'reported_turn_id')
      ? 'u.reported_turn_id, u.idempotency_key'
      : 'NULL, u.idempotency_key');
}
