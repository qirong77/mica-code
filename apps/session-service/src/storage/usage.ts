import type { Database } from 'bun:sqlite';
import { NotFoundError, type UsageEvent, type UsageInput } from './types.js';

function localDayKey(ms: number): string {
  const date = new Date(ms);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(
    date.getDate(),
  ).padStart(2, '0')}`;
}

function jsonList(value: string | null | undefined): string {
  return JSON.stringify(value ? [value] : []);
}

function updateUsageDaily(db: Database, userId: string, event: UsageEvent): void {
  const inputTokens = Math.max(0, Number(event.inputTokens) || 0);
  const cachedInputTokens = Math.min(inputTokens, Math.max(0, Number(event.cachedInputTokens) || 0));
  const outputTokens = Math.max(0, Number(event.outputTokens) || 0);
  const durationMs =
    typeof event.durationMs === 'number' && Number.isFinite(event.durationMs) && event.durationMs > 0
      ? event.durationMs
      : null;
  const firstTokenMs =
    typeof event.firstTokenMs === 'number' && Number.isFinite(event.firstTokenMs) && event.firstTokenMs >= 0
      ? event.firstTokenMs
      : null;
  const responseWaitMs =
    typeof event.responseWaitMs === 'number' && Number.isFinite(event.responseWaitMs) && event.responseWaitMs >= 0
      ? event.responseWaitMs
      : null;
  const generation =
    typeof event.generationDurationMs === 'number' &&
    event.generationDurationMs > 0 &&
    Number.isInteger(event.generationOutputTokens) &&
    Number(event.generationOutputTokens) > 0 &&
    typeof event.outputTokens === 'number' &&
    Number(event.generationOutputTokens) < event.outputTokens;
  const hasOutput = typeof event.outputTokens === 'number' && Number.isFinite(event.outputTokens);
  const groupKey = event.sessionId ? `session:${event.sessionId}` : `ledger:${event.cwd || ''}`;
  const turnId = event.turnId ?? null;
  db.query(
    `INSERT INTO usage_daily (
      user_id, group_key, session_id, cwd, day, source, provider, provider_id, model,
      plugin_id, helper_id, requests, input_tokens, cached_input_tokens,
      uncached_input_tokens, output_tokens, total_tokens, first_at, max_at,
      turn_ids, task_ids, purposes, throughput_samples, speed_output_tokens,
      speed_duration_ms, first_token_samples, first_token_ms, response_wait_samples,
      response_wait_ms, generation_samples, generation_output_tokens, generation_duration_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (
      user_id, group_key, day, source, provider, provider_id, model, plugin_id, helper_id
    ) DO UPDATE SET
      requests = usage_daily.requests + 1,
      input_tokens = usage_daily.input_tokens + excluded.input_tokens,
      cached_input_tokens = usage_daily.cached_input_tokens + excluded.cached_input_tokens,
      uncached_input_tokens = usage_daily.uncached_input_tokens + excluded.uncached_input_tokens,
      output_tokens = usage_daily.output_tokens + excluded.output_tokens,
      total_tokens = usage_daily.total_tokens + excluded.total_tokens,
      first_at = MIN(usage_daily.first_at, excluded.first_at),
      max_at = MAX(usage_daily.max_at, excluded.max_at),
      turn_ids = (
        SELECT json_group_array(value) FROM (
          SELECT value FROM json_each(usage_daily.turn_ids)
          UNION SELECT value FROM json_each(excluded.turn_ids)
        )
      ),
      task_ids = (
        SELECT json_group_array(value) FROM (
          SELECT value FROM json_each(usage_daily.task_ids)
          UNION SELECT value FROM json_each(excluded.task_ids)
        )
      ),
      purposes = (
        SELECT json_group_array(value) FROM (
          SELECT value FROM json_each(usage_daily.purposes)
          UNION SELECT value FROM json_each(excluded.purposes)
        )
      ),
      throughput_samples = usage_daily.throughput_samples + excluded.throughput_samples,
      speed_output_tokens = usage_daily.speed_output_tokens + excluded.speed_output_tokens,
      speed_duration_ms = usage_daily.speed_duration_ms + excluded.speed_duration_ms,
      first_token_samples = usage_daily.first_token_samples + excluded.first_token_samples,
      first_token_ms = usage_daily.first_token_ms + excluded.first_token_ms,
      response_wait_samples = usage_daily.response_wait_samples + excluded.response_wait_samples,
      response_wait_ms = usage_daily.response_wait_ms + excluded.response_wait_ms,
      generation_samples = usage_daily.generation_samples + excluded.generation_samples,
      generation_output_tokens = usage_daily.generation_output_tokens + excluded.generation_output_tokens,
      generation_duration_ms = usage_daily.generation_duration_ms + excluded.generation_duration_ms`,
  ).run(
    userId,
    groupKey,
    event.sessionId,
    event.cwd,
    localDayKey(event.createdAt),
    event.source,
    event.provider || '',
    event.providerId || '',
    event.model || '',
    event.pluginId || '',
    event.helperId || '',
    inputTokens,
    cachedInputTokens,
    inputTokens - cachedInputTokens,
    outputTokens,
    inputTokens + outputTokens,
    event.createdAt,
    event.createdAt,
    jsonList(turnId),
    jsonList(event.taskId),
    jsonList(event.purpose),
    hasOutput && durationMs !== null ? 1 : 0,
    hasOutput && durationMs !== null ? outputTokens : 0,
    hasOutput && durationMs !== null ? durationMs : 0,
    firstTokenMs === null ? 0 : 1,
    firstTokenMs ?? 0,
    responseWaitMs === null ? 0 : 1,
    responseWaitMs ?? 0,
    generation ? 1 : 0,
    generation ? Number(event.generationOutputTokens) : 0,
    generation ? Number(event.generationDurationMs) : 0,
  );
}

export interface UsagePageInput {
  after?: number;
  limit?: number;
  sessionId?: string | null;
  source?: UsageEvent['source'];
}

interface UsageRow {
  id: string;
  sequence: number;
  user_id: string;
  session_id: string | null;
  turn_id: string | null;
  reported_turn_id: string | null;
  idempotency_key: string;
  source: UsageEvent['source'];
  metadata_json: string;
  created_at: number;
  provider: string | null;
  provider_id: string | null;
  model: string | null;
  plugin_id: string | null;
  helper_id: string | null;
  task_id: string | null;
  initiated_by_call_id: string | null;
  purpose: string | null;
  cwd: string | null;
  input_tokens: number | null;
  cached_input_tokens: number | null;
  output_tokens: number | null;
  reasoning_tokens: number | null;
  total_tokens: number | null;
  duration_ms: number | null;
  first_token_ms: number | null;
  response_wait_ms: number | null;
  generation_duration_ms: number | null;
  generation_output_tokens: number | null;
}

function toEvent(row: UsageRow): UsageEvent {
  return {
    id: row.id, userId: row.user_id, sessionId: row.session_id, turnId: row.turn_id ?? row.reported_turn_id,
    idempotencyKey: row.idempotency_key, source: row.source, provider: row.provider, providerId: row.provider_id,
    model: row.model, pluginId: row.plugin_id, helperId: row.helper_id, taskId: row.task_id,
    initiatedByCallId: row.initiated_by_call_id, purpose: row.purpose, cwd: row.cwd,
    inputTokens: row.input_tokens, cachedInputTokens: row.cached_input_tokens, outputTokens: row.output_tokens,
    reasoningTokens: row.reasoning_tokens, totalTokens: row.total_tokens, durationMs: row.duration_ms,
    firstTokenMs: row.first_token_ms, responseWaitMs: row.response_wait_ms, generationDurationMs: row.generation_duration_ms,
    generationOutputTokens: row.generation_output_tokens, metadata: JSON.parse(row.metadata_json), createdAt: row.created_at,
  };
}

type SqlValue = string | number | null;

/** Call under the same immediate transaction as any content / change-log writes. */
export function insertUsageInTransaction(
  db: Database, userId: string, sessionId: string | null, input: UsageInput,
  change: (event: UsageEvent, revision: number | null) => void,
): UsageEvent {
  const existing = db.query<UsageRow, [string, string | null, string]>(`SELECT * FROM usage_events
    WHERE user_id = ? AND session_id IS ? AND idempotency_key = ?`).get(userId, sessionId, input.idempotencyKey);
  if (existing) return toEvent(existing);
  const session = sessionId === null ? null : db.query<{ cwd: string | null; content_revision: number }, [string, string]>(`
    SELECT cwd, content_revision FROM sessions WHERE user_id = ? AND id = ? AND status <> 'deleted'
  `).get(userId, sessionId);
  if (sessionId !== null && !session) throw new NotFoundError('session', sessionId);
  const associatedTurn = input.turnId == null || !!db.query('SELECT 1 FROM turns WHERE session_id = ? AND id = ?').get(sessionId, input.turnId);

  const id = input.id ?? crypto.randomUUID();
  const createdAt = input.createdAt ?? Date.now();
  const row = db.query<UsageRow, SqlValue[]>(`INSERT INTO usage_events
    (sequence, id, user_id, session_id, turn_id, reported_turn_id, idempotency_key, source, provider, provider_id,
      model, plugin_id, helper_id, task_id, initiated_by_call_id, purpose, cwd,
      input_tokens, cached_input_tokens, output_tokens, reasoning_tokens, total_tokens, duration_ms,
      first_token_ms, response_wait_ms, generation_duration_ms, generation_output_tokens, metadata_json, created_at)
    VALUES ((SELECT COALESCE(MAX(sequence), 0) + 1 FROM usage_events), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    RETURNING *`).get(
      id, userId, sessionId, associatedTurn ? input.turnId ?? null : null, associatedTurn ? null : input.turnId ?? null, input.idempotencyKey, input.source ?? 'session',
      input.provider ?? null, input.providerId ?? null, input.model ?? null, input.pluginId ?? null, input.helperId ?? null,
      input.taskId ?? null, input.initiatedByCallId ?? null, input.purpose ?? null,
      input.cwd === undefined ? session?.cwd ?? null : input.cwd, input.inputTokens ?? null, input.cachedInputTokens ?? null,
      input.outputTokens ?? null, input.reasoningTokens ?? null, input.totalTokens ?? null, input.durationMs ?? null,
      input.firstTokenMs ?? null, input.responseWaitMs ?? null, input.generationDurationMs ?? null,
      input.generationOutputTokens ?? null, JSON.stringify(input.metadata ?? {}), createdAt,
    );
  if (!row) throw new Error('Usage insertion returned no receipt');
  const event = toEvent(row);
  updateUsageDaily(db, userId, event);
  change(event, session?.content_revision ?? null);
  return event;
}

export function readSessionUsage(db: Database, userId: string, sessionId: string): UsageEvent[] {
  return db.query<UsageRow, [string, string]>(`SELECT * FROM usage_events WHERE user_id = ? AND session_id = ?
    ORDER BY created_at, id`).all(userId, sessionId).map(toEvent);
}

export function readUsagePage(db: Database, userId: string, input: UsagePageInput) {
  const { after = 0, limit = 100, sessionId, source } = input;
  const fields = ['user_id = ?', 'sequence > ?'];
  const params: SqlValue[] = [userId, after];
  if (sessionId !== undefined) {
    fields.push('session_id IS ?');
    params.push(sessionId);
  }
  if (source !== undefined) {
    fields.push('source = ?');
    params.push(source);
  }
  const rows = db.query<UsageRow, SqlValue[]>(`SELECT * FROM usage_events WHERE ${fields.join(' AND ')}
    ORDER BY sequence LIMIT ?`).all(...params, limit + 1);
  const more = rows.length > limit;
  if (more) rows.pop();
  const last = rows.at(-1)?.sequence;
  return { usageEvents: rows.map(toEvent), nextCursor: more ? String(last) : null, cursor: String(last ?? after) };
}
