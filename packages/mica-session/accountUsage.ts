import { sessionServiceEnabled } from '@packages/mica-config/sessionServiceConfig.js';
import { localSessionDatabasePath, openLocalSessionDatabase, statement, transaction } from './localSqliteStore.js';

/**
 * Account-level model usage for commands that intentionally run without a session.
 *
 * This lives in the same local database as sessions, behind the same storage
 * protocol as cloud account receipts. CLI callers never append a side-channel
 * file and desktop readers never need to know which backend produced the rows.
 */
export type LocalAccountUsageRecord = {
  id: string;
  occurredAt: string;
  model: string;
  providerId?: string;
  provider?: string;
  pluginId: string;
  purpose?: string | null;
  cwd?: string | null;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
  durationMs?: number;
  firstTokenMs?: number;
  responseWaitMs?: number;
  generationDurationMs?: number;
  generationOutputTokens?: number;
};

export type RecordAccountUsageOptions = {
  /** Test or alternate-home override. Runtime callers use the configured MICA_HOME. */
  databasePath?: string;
};

export type ListAccountUsageOptions = {
  /** Test or alternate-home override. Runtime callers use the configured MICA_HOME. */
  databasePath?: string;
  since?: number | Date;
  limit?: number;
};

export function recordLocalAccountUsage(
  entries: readonly LocalAccountUsageRecord[],
  options: RecordAccountUsageOptions = {},
): number {
  if (sessionServiceEnabled() || entries.length === 0) return 0;
  const database = openLocalSessionDatabase(options.databasePath ?? localSessionDatabasePath(), true);
  const insert = statement(
    database,
    `INSERT OR IGNORE INTO account_usage (
      id, occurred_at, model, provider_id, provider, plugin_id, purpose, cwd,
      input_tokens, cached_input_tokens, output_tokens, total_tokens,
      duration_ms, first_token_ms, response_wait_ms, generation_duration_ms, generation_output_tokens
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  return transaction(database, () => {
    let changed = 0;
    for (const entry of entries) {
      const occurredAt = Date.parse(entry.occurredAt);
      if (!Number.isFinite(occurredAt) || !entry.id || !entry.pluginId) continue;
      const result = insert.run(
        entry.id,
        occurredAt,
        entry.model || 'Unknown',
        entry.providerId ?? null,
        entry.provider ?? null,
        entry.pluginId,
        entry.purpose ?? null,
        entry.cwd ?? null,
        tokenCount(entry.inputTokens),
        tokenCount(entry.cachedInputTokens),
        tokenCount(entry.outputTokens),
        tokenCount(entry.totalTokens),
        optionalNumber(entry.durationMs),
        optionalNumber(entry.firstTokenMs),
        optionalNumber(entry.responseWaitMs),
        optionalNumber(entry.generationDurationMs),
        optionalNumber(entry.generationOutputTokens),
      );
      changed += Number(result.changes);
    }
    return changed;
  });
}

export function listLocalAccountUsage(options: ListAccountUsageOptions = {}): LocalAccountUsageRecord[] {
  if (sessionServiceEnabled()) return [];
  const database = openLocalSessionDatabase(options.databasePath ?? localSessionDatabasePath(), false);
  if (!database) return [];
  const since = options.since instanceof Date ? options.since.getTime() : Number(options.since ?? 0);
  const limit = Math.max(1, Math.min(500_000, Math.trunc(options.limit ?? 500_000)));
  return statement(
    database,
    `SELECT * FROM account_usage WHERE occurred_at >= ? ORDER BY occurred_at, id LIMIT ?`,
  )
    .all(Number.isFinite(since) ? since : 0, limit)
    .map(readAccountUsage);
}

function readAccountUsage(row: Record<string, unknown>): LocalAccountUsageRecord {
  const optional = (value: unknown) => (value === null || value === undefined ? undefined : Number(value));
  return {
    id: String(row.id),
    occurredAt: new Date(Number(row.occurred_at)).toISOString(),
    model: String(row.model),
    ...(typeof row.provider_id === 'string' ? { providerId: row.provider_id } : {}),
    ...(typeof row.provider === 'string' ? { provider: row.provider } : {}),
    pluginId: String(row.plugin_id),
    purpose: typeof row.purpose === 'string' ? row.purpose : null,
    cwd: typeof row.cwd === 'string' ? row.cwd : null,
    inputTokens: Number(row.input_tokens),
    cachedInputTokens: Number(row.cached_input_tokens),
    outputTokens: Number(row.output_tokens),
    totalTokens: Number(row.total_tokens),
    ...optionalField('durationMs', optional(row.duration_ms)),
    ...optionalField('firstTokenMs', optional(row.first_token_ms)),
    ...optionalField('responseWaitMs', optional(row.response_wait_ms)),
    ...optionalField('generationDurationMs', optional(row.generation_duration_ms)),
    ...optionalField('generationOutputTokens', optional(row.generation_output_tokens)),
  };
}

function optionalField<K extends keyof LocalAccountUsageRecord>(
  key: K,
  value: number | undefined,
): Partial<Pick<LocalAccountUsageRecord, K>> {
  return value === undefined || !Number.isFinite(value)
    ? {}
    : ({ [key]: value } as Partial<Pick<LocalAccountUsageRecord, K>>);
}

function tokenCount(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

function optionalNumber(value: number | undefined): number | null {
  return value === undefined || !Number.isFinite(value) ? null : value;
}
