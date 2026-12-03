import type { Database } from 'bun:sqlite';

const MAX_BYTES = 2 * 1024 * 1024;
export interface SettingRecord { key: string; revision: number; value: unknown; updatedAt: number }
export interface SettingsRepository { getSetting(key: string): SettingRecord; putSetting(key: string, value: unknown, expectedRevision?: number): SettingRecord }
export class SettingsRevisionConflictError extends Error {
  readonly status = 409; readonly code = 'revision_conflict';
  readonly details: { revision: number };
  constructor(readonly revision: number) { super(`setting revision is ${revision}`); this.details = { revision }; }
}
export class SettingsPayloadTooLargeError extends Error {
  readonly status = 422; readonly code = 'payload_too_large';
  constructor() { super(`Setting value exceeds ${MAX_BYTES} bytes`); }
}
function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map((key) => [key, stable(record[key])]));
  }
  return value;
}
function encode(value: unknown): string {
  let encoded: string | undefined;
  try { encoded = JSON.stringify(stable(value)); } catch { throw new SettingsPayloadTooLargeError(); }
  if (encoded === undefined) throw new Error('setting value must be JSON');
  if (Buffer.byteLength(encoded) > MAX_BYTES) throw new SettingsPayloadTooLargeError();
  return encoded;
}
interface SettingRow { value_json: string; revision: number; updated_at: number }
export class SqliteSettingsRepository implements SettingsRepository {
  constructor(private readonly db: Database, private readonly userId: string) {}
  getSetting(key: string): SettingRecord {
    const row = this.db.query<SettingRow, [string]>('SELECT value_json, revision, updated_at FROM app_settings WHERE key = ?').get(key);
    return row ? { key, revision: row.revision, value: JSON.parse(row.value_json), updatedAt: row.updated_at } : { key, revision: 0, value: null, updatedAt: 0 };
  }
  putSetting(key: string, value: unknown, expectedRevision?: number): SettingRecord {
    const encoded = encode(value);
    return this.db.transaction(() => {
      const current = this.getSetting(key);
      if (expectedRevision !== undefined && current.revision !== expectedRevision) throw new SettingsRevisionConflictError(current.revision);
      const revision = current.revision + 1, updatedAt = Date.now();
      this.db.query(`INSERT INTO app_settings(key, value_json, revision, updated_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, revision=excluded.revision, updated_at=excluded.updated_at`).run(key, encoded, revision, updatedAt);
      const sequence = (this.db.query<{ sequence: number | null }, []>('SELECT MAX(sequence) AS sequence FROM change_log').get()?.sequence ?? 0) + 1;
      this.db.query(`INSERT INTO change_log(id, sequence, user_id, entity_type, entity_id, action, revision, payload_json, created_at)
        VALUES (?, ?, ?, 'settings', ?, 'updated', ?, '{}', ?)`).run(crypto.randomUUID(), sequence, this.userId, key, revision, updatedAt);
      return { key, revision, value: JSON.parse(encoded), updatedAt };
    }).immediate();
  }
}
