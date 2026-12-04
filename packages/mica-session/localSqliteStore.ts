import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { resolveMicaHome } from '@packages/mica-config/brand.js';
import { sessionServiceEnabled } from '@packages/mica-config/sessionServiceConfig.js';

export function localSessionDatabasePath(home = resolveMicaHome()): string {
  return resolve(home, 'session.sqlite3');
}

type SqliteValue = string | number | null;
export type SqliteRow = Record<string, unknown>;
type SqliteStatement = {
  get(...params: SqliteValue[]): SqliteRow | null | undefined;
  all(...params: SqliteValue[]): SqliteRow[];
  iterate(...params: SqliteValue[]): Iterable<SqliteRow>;
  run(...params: SqliteValue[]): { changes: number | bigint };
};
type SqliteDatabase = {
  exec(sql: string): void;
  query?(sql: string): SqliteStatement;
  prepare?(sql: string): SqliteStatement;
  close(): void;
};

const databases = new Map<string, SqliteDatabase>();
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY NOT NULL,
    updated_at TEXT NOT NULL,
    written_at INTEGER NOT NULL,
    write_token TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    visible INTEGER NOT NULL,
    awaiting_input TEXT,
    summary_json TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS session_snapshots (
    id TEXT PRIMARY KEY NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    session_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS sessions_recent ON sessions(visible, updated_at DESC, id);
  CREATE INDEX IF NOT EXISTS sessions_written ON sessions(written_at);
  CREATE TABLE IF NOT EXISTS turn_leases (
    session_id TEXT PRIMARY KEY NOT NULL,
    pid INTEGER NOT NULL,
    token TEXT NOT NULL,
    created_at TEXT NOT NULL,
    live_json TEXT
  );
  CREATE TABLE IF NOT EXISTS session_writes (
    seq INTEGER PRIMARY KEY,
    session_id TEXT NOT NULL,
    path TEXT NOT NULL,
    at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS session_writes_session ON session_writes(session_id, seq DESC);
  CREATE TABLE IF NOT EXISTS account_usage (
    id TEXT PRIMARY KEY NOT NULL,
    occurred_at INTEGER NOT NULL,
    model TEXT NOT NULL,
    provider_id TEXT,
    provider TEXT,
    plugin_id TEXT NOT NULL,
    purpose TEXT,
    cwd TEXT,
    input_tokens INTEGER NOT NULL,
    cached_input_tokens INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL,
    total_tokens INTEGER NOT NULL,
    duration_ms INTEGER,
    first_token_ms INTEGER,
    response_wait_ms INTEGER,
    generation_duration_ms INTEGER,
    generation_output_tokens INTEGER
  );
  CREATE INDEX IF NOT EXISTS account_usage_occurred ON account_usage(occurred_at DESC, id);
`;

/** Keep runtime-specific built-ins out of static imports so both bundles can load this module. */
function createDatabase(path: string): SqliteDatabase {
  const load = createRequire(import.meta.url);
  if ((globalThis as { Bun?: unknown }).Bun) {
    const { Database } = load('bun:sqlite') as { Database: new (path: string) => SqliteDatabase };
    return new Database(path);
  }
  let DatabaseSync: new (path: string) => SqliteDatabase;
  try {
    ({ DatabaseSync } = load('node:sqlite') as { DatabaseSync: typeof DatabaseSync });
  } catch (cause) {
    throw new Error('本机会话存储需要 bun:sqlite 或支持 node:sqlite 的 Node.js / Electron。', { cause });
  }
  return new DatabaseSync(path);
}

export function openLocalSessionDatabase(path: string, create: true): SqliteDatabase;
export function openLocalSessionDatabase(path: string, create: false): SqliteDatabase | null;
export function openLocalSessionDatabase(path: string, create: boolean): SqliteDatabase | null {
  if (sessionServiceEnabled()) {
    throw new Error('Local session storage is disabled in cloud mode');
  }
  const cached = databases.get(path);
  if (cached) return cached;
  if (!existsSync(path)) {
    if (!create) return null;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    // Reserve the file with private permissions before SQLite creates WAL/SHM alongside it.
    try {
      closeSync(openSync(path, 'wx', 0o600));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  const database = createDatabase(path);
  try {
    database.exec('PRAGMA busy_timeout = 5000');
    database.exec('PRAGMA journal_mode = WAL');
    database.exec('PRAGMA foreign_keys = ON');
    database.exec(SCHEMA);
    databases.set(path, database);
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

export function closeLocalSessionDatabase(path: string): void {
  const database = databases.get(path);
  if (!database) return;
  database.close();
  databases.delete(path);
}

export function statement(database: SqliteDatabase, sql: string): SqliteStatement {
  const factory = database.query ?? database.prepare;
  if (!factory) throw new Error('SQLite driver exposes neither query() nor prepare()');
  return factory.call(database, sql);
}

export function transaction<T>(database: SqliteDatabase, use: () => T): T {
  database.exec('BEGIN IMMEDIATE');
  try {
    const value = use();
    database.exec('COMMIT');
    return value;
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}
