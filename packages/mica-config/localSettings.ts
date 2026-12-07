import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { resolveMicaHome } from './brand.js';

/**
 * 本地模式的配置存储。
 *
 * 云模式下配置是账号在 Session Service 里的 `app_settings`；没有服务地址时（本机会话快照
 * 那一套还没删干净），配置落在本机同一份 schema 的 SQLite 里，而不是再写一份 JSON 文件：
 * 一个 `settings` 表、每个 key 一行、revision 做乐观并发。两种模式共用同一份读取/写入语义，
 * 上层（`configStore.ts`、配置页）不需要知道自己连的是谁。
 *
 * 运行时差异只在这里：Bun 用 `bun:sqlite`，Node / Electron 用 `node:sqlite`。
 */

type SqliteStatement = {
  get(...params: unknown[]): Record<string, unknown> | null;
  all(...params: unknown[]): Record<string, unknown>[];
  run(...params: unknown[]): unknown;
};

/** Bun 与 Node 的 SQLite 只在「怎么拿 statement」上不同：`query()` vs `prepare()`。 */
type SqliteDatabase = {
  exec(sql: string): void;
  query?(sql: string): SqliteStatement;
  prepare?(sql: string): SqliteStatement;
  close(): void;
};

export class LocalSettingsError extends Error {
  constructor(
    message: string,
    readonly code: 'revision_conflict' | 'unavailable' | 'invalid_key' | 'payload_too_large',
    readonly revision?: number,
  ) {
    super(message);
    this.name = 'LocalSettingsError';
  }
}

const KEY_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const MAX_VALUE_BYTES = 2 * 1024 * 1024;
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY NOT NULL,
    value_json TEXT NOT NULL,
    revision INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
`;

const databases = new Map<string, SqliteDatabase>();

export function localSettingsPath(): string {
  return resolve(resolveMicaHome(), 'settings.sqlite3');
}

function open(path: string): SqliteDatabase {
  const cached = databases.get(path);
  if (cached) return cached;
  mkdirSync(dirname(path), { recursive: true });
  const database = createDatabase(path);
  database.exec('PRAGMA journal_mode = WAL;');
  database.exec('PRAGMA busy_timeout = 5000;');
  database.exec(SCHEMA);
  databases.set(path, database);
  return database;
}

/** 统一的语句入口：Bun 用 `query`，Node 用 `prepare`。 */
function statement(database: SqliteDatabase, sql: string): SqliteStatement {
  const query = database.query ?? database.prepare;
  if (!query) throw new LocalSettingsError('SQLite driver exposes neither query() nor prepare()', 'unavailable');
  return query.call(database, sql);
}

function createDatabase(path: string): SqliteDatabase {
  // 两种运行时的 SQLite 都只能同步加载：本机配置读写是同步接口，不能等 await。
  const load = createRequire(import.meta.url);
  const bun = (globalThis as { Bun?: unknown }).Bun;
  if (bun) {
    const { Database } = load('bun:sqlite') as { Database: new (path: string) => SqliteDatabase };
    return new Database(path);
  }
  try {
    const { DatabaseSync } = load('node:sqlite') as { DatabaseSync: new (path: string) => SqliteDatabase };
    return new DatabaseSync(path);
  } catch (error) {
    throw new LocalSettingsError(
      `本机配置存储不可用（当前运行时既没有 bun:sqlite 也没有 node:sqlite）：${
        error instanceof Error ? error.message : String(error)
      }。设置 MICA_SESSION_SERVICE_URL 使用云端配置。`,
      'unavailable',
    );
  }
}

function canonical(value: unknown): string {
  return JSON.stringify(sortJson(value));
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, sortJson(item)]),
  );
}

function assertKey(key: string): void {
  if (!KEY_PATTERN.test(key)) throw new LocalSettingsError(`Invalid settings key: ${key}`, 'invalid_key');
}

export function readLocalSetting(
  key: string,
  path = localSettingsPath(),
): { revision: number; value: unknown; updatedAt: number } | null {
  assertKey(key);
  const row = statement(open(path), 'SELECT key, value_json, revision, updated_at FROM settings WHERE key = ?').get(key);
  if (!row) return null;
  return { revision: Number(row.revision), value: JSON.parse(String(row.value_json)), updatedAt: Number(row.updated_at) };
}

export function writeLocalSetting(
  key: string,
  value: unknown,
  expectedRevision?: number,
  path = localSettingsPath(),
): { revision: number; value: unknown; updatedAt: number } {
  assertKey(key);
  const serialized = JSON.stringify(value);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_VALUE_BYTES) {
    throw new LocalSettingsError(`Setting ${key} exceeds ${MAX_VALUE_BYTES} bytes`, 'payload_too_large');
  }
  const stored = canonical(value);
  const database = open(path);
  const now = Date.now();
  database.exec('BEGIN IMMEDIATE');
  try {
    const row = statement(database, 'SELECT revision FROM settings WHERE key = ?').get(key);
    const current = row ? Number(row.revision) : 0;
    if (expectedRevision !== undefined && expectedRevision !== current) {
      throw new LocalSettingsError(
        `Setting ${key} was modified elsewhere (expected revision ${expectedRevision}, current ${current})`,
        'revision_conflict',
        current,
      );
    }
    const revision = current + 1;
    statement(
      database,
      'INSERT INTO settings (key, value_json, revision, updated_at) VALUES (?, ?, ?, ?) ' +
        'ON CONFLICT(key) DO UPDATE SET value_json = ?, revision = ?, updated_at = ?',
    ).run(key, stored, revision, now, stored, revision, now);
    database.exec('COMMIT');
    return { revision, value: JSON.parse(stored), updatedAt: now };
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

/** Persist a read-through copy with the remote revision, without pretending it is a local edit. */
export function cacheLocalSetting(
  key: string,
  value: unknown,
  revision: number,
  path = localSettingsPath(),
): void {
  assertKey(key);
  if (!Number.isSafeInteger(revision) || revision < 0) throw new LocalSettingsError('Invalid revision', 'unavailable');
  const serialized = JSON.stringify(value);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_VALUE_BYTES) {
    throw new LocalSettingsError(`Setting ${key} exceeds ${MAX_VALUE_BYTES} bytes`, 'payload_too_large');
  }
  const stored = canonical(value);
  const database = open(path);
  const now = Date.now();
  statement(
    database,
    'INSERT INTO settings (key, value_json, revision, updated_at) VALUES (?, ?, ?, ?) ' +
      'ON CONFLICT(key) DO UPDATE SET value_json = ?, revision = ?, updated_at = ?',
  ).run(key, stored, revision, now, stored, revision, now);
}

/**
 * 给一个隔离的 `MICA_HOME` 预置配置文档。
 *
 * 子进程（`mica exec`、桌面宿主）起来后读的是同一份 `settings.sqlite3`；测试用它替代过去
 * Versioned settings fixture. It lives here instead of a test helper because
 * it does not depend on any test framework.
 */
export function seedLocalSettings(home: string, documents: Record<string, unknown>): void {
  const path = resolve(home, 'settings.sqlite3');
  for (const [key, value] of Object.entries(documents)) writeLocalSetting(key, value, undefined, path);
}
