import type { Database } from 'bun:sqlite';
import { PLUGIN_DATA_SCHEMA } from './plugin-data.js';
import { LIFECYCLE_MIGRATION, lifecycleMigrationSql } from './lifecycle-migration.js';
import { drainPartsFtsQueue } from './parts-fts.js';

export const SCHEMA_VERSION = 16;

const SYNC_FTS_TRIGGERS_SQL = `
  DROP TRIGGER IF EXISTS parts_fts_insert;
  DROP TRIGGER IF EXISTS parts_fts_delete;
  DROP TRIGGER IF EXISTS parts_fts_update;
  CREATE TRIGGER parts_fts_insert AFTER INSERT ON parts WHEN new.inline_payload IS NOT NULL
  BEGIN
    INSERT INTO parts_fts (text, session_id, part_id)
    VALUES (new.inline_payload, (SELECT session_id FROM messages WHERE id = new.message_id), new.id);
    INSERT INTO parts_fts_map (part_id, fts_rowid) VALUES (new.id, last_insert_rowid());
  END;
  CREATE TRIGGER parts_fts_delete AFTER DELETE ON parts
  BEGIN
    DELETE FROM parts_fts
    WHERE rowid = (SELECT fts_rowid FROM parts_fts_map WHERE part_id = old.id);
    DELETE FROM parts_fts_map WHERE part_id = old.id;
  END;
  CREATE TRIGGER parts_fts_update AFTER UPDATE OF inline_payload, message_id ON parts
  BEGIN
    DELETE FROM parts_fts
    WHERE rowid = (SELECT fts_rowid FROM parts_fts_map WHERE part_id = old.id);
    DELETE FROM parts_fts_map WHERE part_id = old.id;
    INSERT INTO parts_fts (text, session_id, part_id)
    SELECT new.inline_payload, m.session_id, new.id
    FROM messages m WHERE m.id = new.message_id AND new.inline_payload IS NOT NULL;
    INSERT INTO parts_fts_map (part_id, fts_rowid)
    SELECT new.id, last_insert_rowid() WHERE new.inline_payload IS NOT NULL;
  END;
`;

const ASYNC_FTS_SEARCH_TEXT_TRIGGERS_SQL = `
  DROP TRIGGER IF EXISTS parts_fts_enqueue_insert;
  DROP TRIGGER IF EXISTS parts_fts_enqueue_delete;
  DROP TRIGGER IF EXISTS parts_fts_enqueue_update;
  CREATE TRIGGER parts_fts_enqueue_insert
  AFTER INSERT ON parts
  WHEN new.inline_payload IS NOT NULL OR new.search_text IS NOT NULL
  BEGIN
    INSERT INTO parts_fts_queue (part_id, op, session_id, byte_size, queued_at)
    VALUES (new.id, 'upsert', (SELECT session_id FROM messages WHERE id = new.message_id),
            COALESCE(new.byte_size, 0), CAST(strftime('%s','now') AS INTEGER) * 1000)
    ON CONFLICT(part_id) DO UPDATE SET
      op='upsert', session_id=excluded.session_id, byte_size=excluded.byte_size, queued_at=excluded.queued_at;
  END;
  CREATE TRIGGER parts_fts_enqueue_delete AFTER DELETE ON parts
  BEGIN
    INSERT INTO parts_fts_queue (part_id, op, session_id, byte_size, queued_at)
    VALUES (old.id, 'delete', (SELECT session_id FROM messages WHERE id = old.message_id),
            0, CAST(strftime('%s','now') AS INTEGER) * 1000)
    ON CONFLICT(part_id) DO UPDATE SET
      op='delete', session_id=excluded.session_id, byte_size=0, queued_at=excluded.queued_at;
  END;
  CREATE TRIGGER parts_fts_enqueue_update
  AFTER UPDATE OF inline_payload, object_hash, search_text, message_id ON parts
  BEGIN
    INSERT INTO parts_fts_queue (part_id, op, session_id, byte_size, queued_at)
    VALUES (new.id,
            CASE WHEN new.inline_payload IS NULL AND new.search_text IS NULL THEN 'delete' ELSE 'upsert' END,
            (SELECT session_id FROM messages WHERE id = new.message_id),
            COALESCE(new.byte_size, 0), CAST(strftime('%s','now') AS INTEGER) * 1000)
    ON CONFLICT(part_id) DO UPDATE SET
      op=excluded.op, session_id=excluded.session_id, byte_size=excluded.byte_size, queued_at=excluded.queued_at;
  END;
`;

function searchTextMigrationSql(db: Database): string {
  const hasSearchText = db
    .query<{ name: string }, []>('PRAGMA table_info(parts)')
    .all()
    .some((column) => column.name === 'search_text');
  return `${hasSearchText ? '' : 'ALTER TABLE parts ADD COLUMN search_text TEXT;'}
${ASYNC_FTS_SEARCH_TEXT_TRIGGERS_SQL}`;
}

function machineAliasesMigrationSql(db: Database): string {
  const hasPreviousIds = db
    .query<{ name: string }, []>('PRAGMA table_info(machines)')
    .all()
    .some((column) => column.name === 'previous_ids_json');
  return hasPreviousIds
    ? ''
    : "ALTER TABLE machines ADD COLUMN previous_ids_json TEXT NOT NULL DEFAULT '[]';";
}

function sessionOriginMachineMigrationSql(db: Database): string {
  const hasOriginMachineId = db
    .query<{ name: string }, []>('PRAGMA table_info(sessions)')
    .all()
    .some((column) => column.name === 'origin_machine_id');
  return `${hasOriginMachineId ? '' : 'ALTER TABLE sessions ADD COLUMN origin_machine_id TEXT;'}
UPDATE sessions
   SET origin_machine_id = json_extract(metadata_json, '$.originMachineId')
 WHERE origin_machine_id IS NULL;`;
}

const MIGRATIONS: readonly { version: number; sql: string }[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY NOT NULL,
        user_id TEXT NOT NULL,
        title TEXT,
        cwd TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        content_revision INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX sessions_user_updated_idx
        ON sessions (user_id, updated_at DESC, id DESC);

      CREATE TABLE turns (
        id TEXT PRIMARY KEY NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        kind TEXT NOT NULL DEFAULT 'normal',
        status TEXT NOT NULL DEFAULT 'running',
        client_request_id TEXT,
        started_at INTEGER,
        finished_at INTEGER,
        provider TEXT,
        model TEXT,
        error_code TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        UNIQUE (id, session_id),
        UNIQUE (session_id, seq),
        UNIQUE (session_id, client_request_id)
      );
      CREATE INDEX turns_session_idx ON turns (session_id, seq);

      CREATE TABLE messages (
        id TEXT PRIMARY KEY NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        turn_id TEXT,
        seq INTEGER NOT NULL,
        role TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'message',
        compressible INTEGER NOT NULL DEFAULT 0,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        FOREIGN KEY (turn_id, session_id) REFERENCES turns(id, session_id),
        UNIQUE (session_id, seq)
      );
      CREATE INDEX messages_session_idx ON messages (session_id, seq);

      CREATE TABLE parts (
        id TEXT PRIMARY KEY NOT NULL,
        message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        ordinal INTEGER NOT NULL,
        part_type TEXT NOT NULL,
        inline_payload TEXT,
        object_hash TEXT,
        mime_type TEXT,
        byte_size INTEGER NOT NULL DEFAULT 0,
        sha256 TEXT,
        compressible INTEGER NOT NULL DEFAULT 0,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        CHECK ((inline_payload IS NULL) <> (object_hash IS NULL)),
        CHECK (byte_size >= 0),
        UNIQUE (message_id, ordinal)
      );
      CREATE INDEX parts_message_idx ON parts (message_id, ordinal);

      CREATE TABLE usage_events (
        id TEXT PRIMARY KEY NOT NULL,
        user_id TEXT NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        turn_id TEXT,
        idempotency_key TEXT NOT NULL,
        provider TEXT,
        model TEXT,
        input_tokens INTEGER,
        cached_input_tokens INTEGER,
        output_tokens INTEGER,
        reasoning_tokens INTEGER,
        total_tokens INTEGER,
        duration_ms INTEGER,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        FOREIGN KEY (turn_id, session_id) REFERENCES turns(id, session_id),
        UNIQUE (session_id, idempotency_key)
      );
      CREATE INDEX usage_session_idx ON usage_events (session_id, created_at, id);

      CREATE TABLE compaction_runs (
        id TEXT PRIMARY KEY NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        expected_revision INTEGER NOT NULL,
        resulting_revision INTEGER NOT NULL,
        deleted_messages INTEGER NOT NULL DEFAULT 0,
        deleted_parts INTEGER NOT NULL DEFAULT 0,
        deleted_bytes INTEGER NOT NULL DEFAULT 0,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX compaction_session_idx ON compaction_runs (session_id, created_at);

      CREATE TABLE session_leases (
        id TEXT PRIMARY KEY NOT NULL,
        session_id TEXT NOT NULL UNIQUE REFERENCES sessions(id) ON DELETE CASCADE,
        owner_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX leases_expiry_idx ON session_leases (expires_at);

      CREATE TABLE object_refs (
        id TEXT PRIMARY KEY NOT NULL,
        user_id TEXT NOT NULL,
        session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
        object_hash TEXT NOT NULL,
        object_key TEXT NOT NULL,
        byte_size INTEGER NOT NULL,
        mime_type TEXT,
        created_at INTEGER NOT NULL,
        deleted_at INTEGER,
        part_id TEXT UNIQUE REFERENCES parts(id) ON DELETE SET NULL
      );
      CREATE INDEX object_refs_hash_idx ON object_refs (user_id, object_hash, deleted_at);
      CREATE INDEX object_refs_candidates_idx ON object_refs (deleted_at, created_at);

      CREATE TABLE change_log (
        id TEXT PRIMARY KEY NOT NULL,
        sequence INTEGER NOT NULL UNIQUE,
        user_id TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        action TEXT NOT NULL,
        revision INTEGER,
        payload_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX changes_user_id_idx ON change_log (user_id, id);
      CREATE INDEX changes_user_sequence_idx ON change_log (user_id, sequence);



      ${PLUGIN_DATA_SCHEMA}

    `,
  },
  {
    version: 2,
    sql: `
      ALTER TABLE sessions ADD COLUMN metadata_json TEXT NOT NULL DEFAULT '{}';
    `,
  },
  {
    version: 3,
    sql: `
      ALTER TABLE usage_events ADD COLUMN reported_turn_id TEXT;
      CREATE TABLE checkpoint_receipts (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        idempotency_key TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        revision INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, idempotency_key)
      );
    `,
  },
  { version: LIFECYCLE_MIGRATION.version, sql: '' },
  {
    version: 5,
    sql: `CREATE TABLE app_settings (
      key TEXT PRIMARY KEY NOT NULL,
      value_json TEXT NOT NULL,
      revision INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );`,
  },
  {
    version: 6,
    sql: `CREATE TABLE machines (
      machine_id TEXT PRIMARY KEY NOT NULL,
      machine_name TEXT NOT NULL,
      name_key TEXT NOT NULL
    );
    CREATE UNIQUE INDEX machines_name_key_idx ON machines (name_key);`,
  },
  {
    // 全文索引：没有它，搜索只能在 568k 个 part / 1.7GB 正文上做 LIKE 全表扫描（实测 46 秒）。
    // trigram 分词对中文友好（按 3 字符切片做子串匹配），不依赖分词词典。
    version: 7,
    sql: `CREATE VIRTUAL TABLE parts_fts USING fts5(
      text,
      session_id UNINDEXED,
      part_id UNINDEXED,
      tokenize = 'trigram'
    );
    CREATE TRIGGER parts_fts_insert AFTER INSERT ON parts WHEN new.inline_payload IS NOT NULL
    BEGIN
      INSERT INTO parts_fts (text, session_id, part_id)
      VALUES (new.inline_payload, (SELECT session_id FROM messages WHERE id = new.message_id), new.id);
    END;
    CREATE TRIGGER parts_fts_delete AFTER DELETE ON parts
    BEGIN
      DELETE FROM parts_fts WHERE part_id = old.id;
    END;`,
  },
  {
    version: 8,
    sql: `
      CREATE TABLE usage_daily (
        user_id TEXT NOT NULL,
        group_key TEXT NOT NULL,
        session_id TEXT,
        cwd TEXT,
        day TEXT NOT NULL,
        source TEXT NOT NULL,
        provider TEXT NOT NULL DEFAULT '',
        provider_id TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        plugin_id TEXT NOT NULL DEFAULT '',
        helper_id TEXT NOT NULL DEFAULT '',
        requests INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        cached_input_tokens INTEGER NOT NULL DEFAULT 0,
        uncached_input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        first_at INTEGER NOT NULL,
        max_at INTEGER NOT NULL,
        turn_ids TEXT NOT NULL DEFAULT '[]',
        task_ids TEXT NOT NULL DEFAULT '[]',
        purposes TEXT NOT NULL DEFAULT '[]',
        throughput_samples INTEGER NOT NULL DEFAULT 0,
        speed_output_tokens INTEGER NOT NULL DEFAULT 0,
        speed_duration_ms INTEGER NOT NULL DEFAULT 0,
        first_token_samples INTEGER NOT NULL DEFAULT 0,
        first_token_ms INTEGER NOT NULL DEFAULT 0,
        response_wait_samples INTEGER NOT NULL DEFAULT 0,
        response_wait_ms INTEGER NOT NULL DEFAULT 0,
        generation_samples INTEGER NOT NULL DEFAULT 0,
        generation_output_tokens INTEGER NOT NULL DEFAULT 0,
        generation_duration_ms INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (
          user_id, group_key, day, source, provider, provider_id, model, plugin_id, helper_id
        )
      );
      CREATE INDEX usage_daily_owner_idx ON usage_daily (user_id, day, group_key);

      INSERT INTO usage_daily (
        user_id, group_key, session_id, cwd, day, source, provider, provider_id, model,
        plugin_id, helper_id, requests, input_tokens, cached_input_tokens,
        uncached_input_tokens, output_tokens, total_tokens, first_at, max_at,
        turn_ids, task_ids, purposes, throughput_samples, speed_output_tokens,
        speed_duration_ms, first_token_samples, first_token_ms, response_wait_samples,
        response_wait_ms, generation_samples, generation_output_tokens, generation_duration_ms
      )
      SELECT
        user_id,
        CASE WHEN session_id IS NULL THEN 'ledger:' || COALESCE(cwd, '')
          ELSE 'session:' || session_id END,
        MAX(session_id), MAX(cwd),
        date(created_at / 1000, 'unixepoch', 'localtime'),
        source, COALESCE(provider, ''), COALESCE(provider_id, ''), COALESCE(model, ''),
        COALESCE(plugin_id, ''), COALESCE(helper_id, ''),
        COUNT(*),
        SUM(COALESCE(input_tokens, 0)),
        SUM(MIN(COALESCE(cached_input_tokens, 0), COALESCE(input_tokens, 0))),
        SUM(COALESCE(input_tokens, 0) -
          MIN(COALESCE(cached_input_tokens, 0), COALESCE(input_tokens, 0))),
        SUM(COALESCE(output_tokens, 0)),
        SUM(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0)),
        MIN(created_at), MAX(created_at),
        json_group_array(DISTINCT COALESCE(turn_id, reported_turn_id))
          FILTER (WHERE COALESCE(turn_id, reported_turn_id) IS NOT NULL),
        json_group_array(DISTINCT task_id) FILTER (WHERE task_id IS NOT NULL),
        json_group_array(DISTINCT purpose) FILTER (WHERE purpose IS NOT NULL),
        SUM(CASE WHEN duration_ms > 0 AND output_tokens IS NOT NULL THEN 1 ELSE 0 END),
        SUM(CASE WHEN duration_ms > 0 AND output_tokens IS NOT NULL
          THEN COALESCE(output_tokens, 0) ELSE 0 END),
        SUM(CASE WHEN duration_ms > 0 AND output_tokens IS NOT NULL THEN duration_ms ELSE 0 END),
        SUM(CASE WHEN first_token_ms >= 0 THEN 1 ELSE 0 END),
        SUM(CASE WHEN first_token_ms >= 0 THEN first_token_ms ELSE 0 END),
        SUM(CASE WHEN response_wait_ms >= 0 THEN 1 ELSE 0 END),
        SUM(CASE WHEN response_wait_ms >= 0 THEN response_wait_ms ELSE 0 END),
        SUM(CASE WHEN generation_duration_ms > 0 AND generation_output_tokens > 0
          AND output_tokens IS NOT NULL AND generation_output_tokens < output_tokens
          THEN 1 ELSE 0 END),
        SUM(CASE WHEN generation_duration_ms > 0 AND generation_output_tokens > 0
          AND output_tokens IS NOT NULL AND generation_output_tokens < output_tokens
          THEN generation_output_tokens ELSE 0 END),
        SUM(CASE WHEN generation_duration_ms > 0 AND generation_output_tokens > 0
          AND output_tokens IS NOT NULL AND generation_output_tokens < output_tokens
          THEN generation_duration_ms ELSE 0 END)
      FROM usage_events
      GROUP BY user_id,
        CASE WHEN session_id IS NULL THEN 'ledger:' || COALESCE(cwd, '')
          ELSE 'session:' || session_id END,
        date(created_at / 1000, 'unixepoch', 'localtime'),
        source, COALESCE(provider, ''), COALESCE(provider_id, ''), COALESCE(model, ''),
        COALESCE(plugin_id, ''), COALESCE(helper_id, '');
    `,
  },
  {
    version: 9,
    sql: `
      CREATE TABLE parts_fts_map (
        part_id TEXT PRIMARY KEY NOT NULL,
        fts_rowid INTEGER NOT NULL UNIQUE
      );
      INSERT OR IGNORE INTO parts_fts_map (part_id, fts_rowid)
      SELECT part_id, rowid FROM parts_fts;
      ${SYNC_FTS_TRIGGERS_SQL}
    `,
  },
  {
    version: 10,
    sql: `
      ALTER TABLE machines ADD COLUMN runtime_url TEXT;
    `,
  },
  {
    version: 11,
    sql: `
      ALTER TABLE machines DROP COLUMN runtime_url;
    `,
  },
  {
    version: 12,
    sql: `
      DROP TRIGGER IF EXISTS parts_fts_insert;
      DROP TRIGGER IF EXISTS parts_fts_delete;
      DROP TRIGGER IF EXISTS parts_fts_update;
      CREATE TABLE parts_fts_queue (
        part_id TEXT PRIMARY KEY NOT NULL,
        op TEXT NOT NULL CHECK (op IN ('upsert', 'delete')),
        session_id TEXT,
        byte_size INTEGER NOT NULL DEFAULT 0,
        queued_at INTEGER NOT NULL
      );
      CREATE INDEX parts_fts_queue_order_idx ON parts_fts_queue (queued_at, part_id);
      CREATE TRIGGER parts_fts_enqueue_insert AFTER INSERT ON parts WHEN new.inline_payload IS NOT NULL
      BEGIN
        INSERT INTO parts_fts_queue (part_id, op, session_id, byte_size, queued_at)
        VALUES (new.id, 'upsert', (SELECT session_id FROM messages WHERE id = new.message_id),
                new.byte_size, CAST(strftime('%s','now') AS INTEGER) * 1000)
        ON CONFLICT(part_id) DO UPDATE SET
          op='upsert', session_id=excluded.session_id, byte_size=excluded.byte_size, queued_at=excluded.queued_at;
      END;
      CREATE TRIGGER parts_fts_enqueue_delete AFTER DELETE ON parts
      BEGIN
        INSERT INTO parts_fts_queue (part_id, op, session_id, byte_size, queued_at)
        VALUES (old.id, 'delete', (SELECT session_id FROM messages WHERE id = old.message_id),
                0, CAST(strftime('%s','now') AS INTEGER) * 1000)
        ON CONFLICT(part_id) DO UPDATE SET
          op='delete', session_id=excluded.session_id, byte_size=0, queued_at=excluded.queued_at;
      END;
      CREATE TRIGGER parts_fts_enqueue_update AFTER UPDATE OF inline_payload, message_id ON parts
      BEGIN
        INSERT INTO parts_fts_queue (part_id, op, session_id, byte_size, queued_at)
        VALUES (new.id, CASE WHEN new.inline_payload IS NULL THEN 'delete' ELSE 'upsert' END,
                (SELECT session_id FROM messages WHERE id = new.message_id),
                COALESCE(new.byte_size, 0), CAST(strftime('%s','now') AS INTEGER) * 1000)
        ON CONFLICT(part_id) DO UPDATE SET
          op=excluded.op, session_id=excluded.session_id, byte_size=excluded.byte_size, queued_at=excluded.queued_at;
      END;
    `,
  },
  {
    version: 13,
    sql: '',
  },
  {
    version: 14,
    sql: '',
  },
  {
    version: 15,
    sql: '',
  },
  {
    // 应用级 thread 文档：用户的可复用任务上下文（thread.md 与 records 的文本文件快照），
    // 不做会话正文的引用计数，独立于会话生命周期。
    version: 16,
    sql: `CREATE TABLE IF NOT EXISTS threads (
      id TEXT PRIMARY KEY NOT NULL,
      document_json TEXT NOT NULL,
      revision INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );`,
  },
];

export function applyMigrations(db: Database): void {
  db.transaction(() => {
    db.exec(
      'CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY NOT NULL, applied_at INTEGER NOT NULL)',
    );
    const applied = db.query<{ version: number }, []>('SELECT version FROM schema_migrations ORDER BY version').all();
    if (applied.some((row, i) => row.version !== MIGRATIONS[i]?.version)) {
      throw new Error('Unsupported session schema migration history');
    }
    for (const migration of MIGRATIONS.slice(applied.length)) {
      const sql =
        migration.version === 4
          ? lifecycleMigrationSql(db)
          : migration.version === 13
            ? searchTextMigrationSql(db)
            : migration.version === 14
              ? machineAliasesMigrationSql(db)
              : migration.version === 15
                ? sessionOriginMachineMigrationSql(db)
            : migration.sql;
      if (sql.trim()) db.exec(sql);
      db.query('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(migration.version, Date.now());
    }
  }).immediate();
}

/**
 * Reverse the asynchronous FTS migrations to the previous release's schema.
 * The deploy coordinator calls this before restoring an older release. Draining first is essential:
 * otherwise every queued insert/update made by the newer release would disappear
 * from search when the old synchronous triggers come back.
 */
export function rollbackFtsSchema(
  db: Database,
  targetVersion: 11 | 12,
  limits: { maxJobs?: number; maxBytes?: number } = {},
): { drained: number } {
  const latest = db
    .query<{ version: number }, []>('SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1')
    .get();
  let current = latest?.version ?? 0;
  if (current === 16) {
    rollbackThreadsSchema(db, 15);
    current = 15;
  }
  if (current === 15) {
    rollbackSessionOriginSchema(db, 14);
    current = 14;
  }
  if (current === 14) {
    rollbackMachineAliasesSchema(db, 13);
    current = 13;
  }
  if (current === targetVersion) return { drained: 0 };
  if (current !== 13 && current !== 12)
    throw new Error(`Cannot roll back search schema: latest migration is v${current || 'none'}`);
  if (targetVersion === 12 && current !== 13)
    throw new Error(`Cannot roll back schema v${current} to v12`);

  let drained = 0;
  const hasQueue = db
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name='parts_fts_queue'")
    .get();
  if (hasQueue) {
    for (;;) {
      const result = drainPartsFtsQueue(db, {
        maxJobs: limits.maxJobs ?? 64,
        maxBytes: limits.maxBytes ?? 2 * 1024 * 1024,
      });
      drained += result.applied;
      if (!result.hasMore) break;
    }
  }

  db.transaction(() => {
    db.exec(
      'DROP TRIGGER IF EXISTS parts_fts_enqueue_insert;' +
      ' DROP TRIGGER IF EXISTS parts_fts_enqueue_delete;' +
      ' DROP TRIGGER IF EXISTS parts_fts_enqueue_update;',
    );
    if (targetVersion === 12) {
      db.exec(`
        CREATE TRIGGER parts_fts_enqueue_insert AFTER INSERT ON parts WHEN new.inline_payload IS NOT NULL
        BEGIN
          INSERT INTO parts_fts_queue (part_id, op, session_id, byte_size, queued_at)
          VALUES (new.id, 'upsert', (SELECT session_id FROM messages WHERE id = new.message_id),
                  new.byte_size, CAST(strftime('%s','now') AS INTEGER) * 1000)
          ON CONFLICT(part_id) DO UPDATE SET
            op='upsert', session_id=excluded.session_id, byte_size=excluded.byte_size, queued_at=excluded.queued_at;
        END;
        CREATE TRIGGER parts_fts_enqueue_delete AFTER DELETE ON parts
        BEGIN
          INSERT INTO parts_fts_queue (part_id, op, session_id, byte_size, queued_at)
          VALUES (old.id, 'delete', (SELECT session_id FROM messages WHERE id = old.message_id),
                  0, CAST(strftime('%s','now') AS INTEGER) * 1000)
          ON CONFLICT(part_id) DO UPDATE SET
            op='delete', session_id=excluded.session_id, byte_size=0, queued_at=excluded.queued_at;
        END;
        CREATE TRIGGER parts_fts_enqueue_update AFTER UPDATE OF inline_payload, message_id ON parts
        BEGIN
          INSERT INTO parts_fts_queue (part_id, op, session_id, byte_size, queued_at)
          VALUES (new.id, CASE WHEN new.inline_payload IS NULL THEN 'delete' ELSE 'upsert' END,
                  (SELECT session_id FROM messages WHERE id = new.message_id),
                  COALESCE(new.byte_size, 0), CAST(strftime('%s','now') AS INTEGER) * 1000)
          ON CONFLICT(part_id) DO UPDATE SET
            op=excluded.op, session_id=excluded.session_id, byte_size=excluded.byte_size, queued_at=excluded.queued_at;
        END;
        DELETE FROM schema_migrations WHERE version = 13;
      `);
    } else {
      db.exec(`
        DROP TABLE IF EXISTS parts_fts_queue;
        ${SYNC_FTS_TRIGGERS_SQL}
        DELETE FROM schema_migrations WHERE version IN (12, 13);
      `);
    }
  }).immediate();
  return { drained };
}

export type SchemaRollbackTarget = 11 | 12 | 13 | 14 | 15;

/**
 * 将当前数据目录回滚到旧发布版本认识的 schema。v13–v16 的反向步骤只删除
 * schema_migrations 标记并保留额外表/列（旧版本可忽略，重升级时会复用）；
 * v11/12 还要恢复同步 FTS 触发器并排空队列表。必须按版本逐级回退，不能把
 * v16 直接交给只接受相邻版本的单个步骤。
 */
export function rollbackSchema(db: Database, targetVersion: SchemaRollbackTarget): { drained: number } {
  if (!Number.isInteger(targetVersion) || targetVersion < 11 || targetVersion > 15) {
    throw new Error('Schema rollback target must be 11, 12, 13, 14 or 15');
  }
  const latest = db
    .query<{ version: number }, []>('SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1')
    .get();
  let current = latest?.version ?? 0;
  if (current === targetVersion) return { drained: 0 };
  if (current < targetVersion) {
    throw new Error(`Cannot roll back schema v${current || 'none'} to v${targetVersion}`);
  }
  if (current === 16) {
    rollbackThreadsSchema(db, 15);
    current = 15;
  }
  if (current === 15 && targetVersion <= 14) {
    rollbackSessionOriginSchema(db, 14);
    current = 14;
  }
  if (current === 14 && targetVersion <= 13) {
    rollbackMachineAliasesSchema(db, 13);
    current = 13;
  }
  if (targetVersion >= 13) {
    if (current !== targetVersion) {
      throw new Error(`Cannot roll back schema v${current || 'none'} to v${targetVersion}`);
    }
    return { drained: 0 };
  }
  return rollbackFtsSchema(db, targetVersion as 11 | 12);
}

/**
 * Schema v14 only adds machine aliases. Keeping the nullable column while
 * restoring the v13 migration marker is safe: v13 code ignores the extra
 * column, and re-applying v14 detects it instead of issuing ALTER twice.
 */
export function rollbackMachineAliasesSchema(db: Database, targetVersion: 13): void {
  const latest = db
    .query<{ version: number }, []>('SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1')
    .get();
  if (latest?.version === targetVersion) return;
  if (latest?.version !== 14) {
    throw new Error(`Cannot roll back machine aliases from v${latest?.version ?? 'none'} to v13`);
  }
  db.query('DELETE FROM schema_migrations WHERE version = 14').run();
}

/**
 * Schema v15 keeps the denormalized origin machine column after rollback. v14
 * ignores it safely, and a later v15 upgrade detects the existing column.
 */
export function rollbackSessionOriginSchema(db: Database, targetVersion: 14): void {
  const latest = db
    .query<{ version: number }, []>('SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1')
    .get();
  if (latest?.version === targetVersion) return;
  if (latest?.version !== 15) {
    throw new Error(`Cannot roll back session origin cache from v${latest?.version ?? 'none'} to v14`);
  }
  db.query('DELETE FROM schema_migrations WHERE version = 15').run();
}

/**
 * Schema v16 only adds the app-level `threads` table. Keeping the empty table on
 * rollback is safe: v15 code never reads it and a later v16 upgrade creates it
 * only when absent.
 */
export function rollbackThreadsSchema(db: Database, targetVersion: 15): void {
  const latest = db
    .query<{ version: number }, []>('SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1')
    .get();
  if (latest?.version === targetVersion) return;
  if (latest?.version !== 16) {
    throw new Error(`Cannot roll back thread documents from v${latest?.version ?? 'none'} to v15`);
  }
  db.query('DELETE FROM schema_migrations WHERE version = 16').run();
}
