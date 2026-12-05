import type { Database } from 'bun:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { PluginSnapshot } from './types.js';
import { NotFoundError } from './types.js';

const MAX_BYTES = 64 * 1024;
export const PLUGIN_DATA_SCHEMA = `
  CREATE TABLE plugin_data (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    plugin_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('state', 'overrides')),
    value_json TEXT NOT NULL CHECK (length(CAST(value_json AS BLOB)) <= ${MAX_BYTES}),
    version INTEGER NOT NULL CHECK (version >= 1),
    PRIMARY KEY (session_id, plugin_id, kind)
  );`;

export type PluginDataKind = 'state' | 'overrides';
export interface PluginDataRecord {
  sessionId: string;
  pluginId: string;
  kind: PluginDataKind;
  value: unknown;
  version: number;
}
/** Version zero means absent. PUT replaces the whole value; {} clears all setting overrides
 * but retains the version, so clearing cannot resurrect a stale writer. No defaults are merged. */
export interface PluginDataRepository {
  get(sessionId: string, pluginId: string, kind: PluginDataKind): PluginDataRecord | Promise<PluginDataRecord>;
  put(
    sessionId: string,
    pluginId: string,
    kind: PluginDataKind,
    value: unknown,
    expectedVersion: number,
  ): PluginDataRecord | Promise<PluginDataRecord>;
}
export class PluginDataConflictError extends Error {
  readonly status = 409;
  constructor(
    readonly expectedVersion: number,
    readonly actualVersion: number,
  ) {
    super(`plugin data version is ${actualVersion}; expected ${expectedVersion}`);
  }
}
class InvalidPluginData extends Error {
  readonly status = 422;
}
function plainObject(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
function encode(value: unknown, kind: PluginDataKind): string {
  if (kind === 'overrides' && !plainObject(value)) throw new InvalidPluginData('overrides must be an object');
  let encoded: string;
  try {
    encoded = JSON.stringify(value, function (key, item) {
      const original = this[key]; // reject Date/toJSON and lossy coercions such as NaN -> null
      if (
        original !== item ||
        !(
          item === null ||
          typeof item === 'boolean' ||
          typeof item === 'string' ||
          Number.isFinite(item) ||
          Array.isArray(item) ||
          plainObject(item)
        )
      )
        throw new Error();
      return item;
    });
  } catch {
    throw new InvalidPluginData('value must be plain JSON data');
  }
  if (Buffer.byteLength(encoded) > MAX_BYTES) throw new InvalidPluginData('value exceeds 64 KiB');
  return encoded;
}

function validatePluginId(id: string): void {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,199}$/.test(id))
    throw new InvalidPluginData('Invalid session or plugin id');
}

function write(db: Database, sessionId: string, pluginId: string, kind: PluginDataKind, encoded: string): void {
  db.query(`INSERT INTO plugin_data(session_id, plugin_id, kind, value_json, version) VALUES (?, ?, ?, ?, 1)
    ON CONFLICT(session_id, plugin_id, kind) DO UPDATE SET value_json = excluded.value_json, version = plugin_data.version + 1`)
    .run(sessionId, pluginId, kind, encoded);
}

/** A checkpoint already holds the session CAS and SQLite write transaction. */
export function writePluginSnapshot(db: Database, sessionId: string, plugins: Partial<PluginSnapshot>): void {
  for (const kind of ['state', 'overrides'] as const) {
    for (const [pluginId, value] of Object.entries(plugins[kind] ?? {})) {
      validatePluginId(pluginId);
      const encoded = encode(value, kind);
      const existing = db.query<{ value_json: string }, [string, string, string]>(
        'SELECT value_json FROM plugin_data WHERE session_id=? AND plugin_id=? AND kind=?',
      ).get(sessionId, pluginId, kind);
      if (!existing || !isDeepStrictEqual(JSON.parse(existing.value_json), value))
        write(db, sessionId, pluginId, kind, encoded);
    }
  }
}

export class SqlitePluginDataRepository implements PluginDataRepository {
  constructor(
    private readonly db: Database,
    private readonly userId: string,
  ) {}

  get(sessionId: string, pluginId: string, kind: PluginDataKind): PluginDataRecord {
    validatePluginId(sessionId);
    validatePluginId(pluginId);
    if (kind !== 'state' && kind !== 'overrides') throw new InvalidPluginData('Invalid plugin data kind');
    const row = this.db
      .query<{ value_json: string | null; version: number | null }, [string, string, string, string]>(
        `SELECT p.value_json, p.version FROM sessions s LEFT JOIN plugin_data p
       ON p.session_id = s.id AND p.plugin_id = ? AND p.kind = ? WHERE s.id = ? AND s.user_id = ? AND s.status <> 'deleted'`,
      )
      .get(pluginId, kind, sessionId, this.userId);
    if (!row) throw new NotFoundError('session', sessionId);
    return {
      sessionId,
      pluginId,
      kind,
      version: row.version ?? 0,
      value: row.value_json === null ? (kind === 'state' ? null : {}) : JSON.parse(row.value_json),
    };
  }

  put(
    sessionId: string,
    pluginId: string,
    kind: PluginDataKind,
    value: unknown,
    expectedVersion: number,
  ): PluginDataRecord {
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0)
      throw new InvalidPluginData('expectedVersion must be a non-negative integer');
    const encoded = encode(value, kind);
    return this.db
      .transaction(() => {
        const current = this.get(sessionId, pluginId, kind);
        if (current.version !== expectedVersion) throw new PluginDataConflictError(expectedVersion, current.version);
        const version = current.version + 1;
        write(this.db, sessionId, pluginId, kind, encoded);
        // The checkpoint wire shape has bare plugin values, so advance its CAS too.
        // Otherwise a client holding an older snapshot could silently restore this value.
        const timestamp = Date.now();
        const row = this.db.query<{ content_revision: number }, [number, string, string]>(
          'UPDATE sessions SET content_revision = content_revision + 1, updated_at=? WHERE id=? AND user_id=? RETURNING content_revision',
        ).get(timestamp, sessionId, this.userId)!;
        this.db.query(`INSERT INTO change_log(id, sequence, user_id, entity_type, entity_id, action, revision, payload_json, created_at)
          VALUES (?, (SELECT COALESCE(MAX(sequence),0)+1 FROM change_log), ?, 'session', ?, 'plugin_updated', ?, ?, ?)`)
          .run(crypto.randomUUID(), this.userId, sessionId, row.content_revision, JSON.stringify({ pluginId, kind, version }), timestamp);
        return { sessionId, pluginId, kind, version, value: JSON.parse(encoded) };
      })
      .immediate();
  }
}
