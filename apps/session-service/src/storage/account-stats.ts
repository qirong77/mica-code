import type { Database } from 'bun:sqlite';

type TokenTotals = {
  requests: number;
  inputTokens: number;
  cachedInputTokens: number;
  uncachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
};

type SpeedRow = {
  provider: string | null;
  model: string;
  outputTokens: number;
  durationMs: number;
  throughputSamples: number;
  firstTokenMs: number;
  firstTokenSamples: number;
  responseWaitMs: number;
  responseWaitSamples: number;
  generationOutputTokens: number;
  generationDurationMs: number;
  generationSamples: number;
};

type SourceRow = TokenTotals & {
  kind: 'main' | 'delegation' | 'plugin' | 'helper';
  id: string;
  pluginId: string | null;
  tasks: Set<string>;
  purposes: Set<string>;
};

type DayRow = TokenTotals & {
  day: string;
  at: number;
  turns: Set<string>;
  models: Map<string, { model: string } & TokenTotals>;
  speedModels: Map<string, SpeedRow>;
  sources: Map<string, SourceRow>;
};

type SessionStats = {
  id: string | null;
  ledger?: true;
  title: string | null;
  cwd: string | null;
  createdAtMs: number;
  updatedAtMs: number;
  turnState: 'running' | 'completed' | 'aborted' | 'error';
  model: string | null;
  providerId: string | null;
  turns: number;
  durationMs: number;
  days: Map<string, DayRow>;
};

interface SessionRow {
  id: string;
  title: string | null;
  cwd: string | null;
  created_at: number;
  updated_at: number;
  /** `json_extract(metadata_json, '$.model', '$.providerId', '$.turnState')` 的结果数组。 */
  meta: string | null;
}

interface AggregateRow {
  group_key: string;
  session_id: string | null;
  cwd: string | null;
  day: string;
  source: string;
  provider: string | null;
  provider_id: string | null;
  model: string | null;
  plugin_id: string | null;
  helper_id: string | null;
  requests: number;
  input_tokens: number;
  cached_input_tokens: number;
  uncached_input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  first_at: number;
  at: number;
  turn_ids: string | null;
  task_ids: string | null;
  purposes: string | null;
  throughput_samples: number;
  speed_output_tokens: number;
  speed_duration_ms: number;
  first_token_samples: number;
  first_token_ms: number;
  response_wait_samples: number;
  response_wait_ms: number;
  generation_samples: number;
  generation_output_tokens: number;
  generation_duration_ms: number;
}

export interface AccountStatsRange {
  from?: string;
  to?: string;
}

const TOKEN_KEYS = [
  'inputTokens',
  'cachedInputTokens',
  'uncachedInputTokens',
  'outputTokens',
  'totalTokens',
] as const;

function normalizedTurnState(value: unknown): SessionStats['turnState'] {
  return value === 'running' || value === 'aborted' || value === 'error' ? value : 'completed';
}

function emptyTotals(): TokenTotals {
  return {
    requests: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    uncachedInputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
  };
}

function addTotals(target: TokenTotals, source: TokenTotals): void {
  target.requests += source.requests;
  for (const key of TOKEN_KEYS) target[key] += source[key];
}

function list(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function emptySession(row: {
  id: string | null;
  title: string | null;
  cwd: string | null;
  createdAtMs: number;
  updatedAtMs: number;
  model?: string | null;
  providerId?: string | null;
  turnState?: SessionStats['turnState'];
  ledger?: true;
}): SessionStats {
  return {
    id: row.id,
    ...(row.ledger ? { ledger: true as const } : {}),
    title: row.title,
    cwd: row.cwd,
    createdAtMs: row.createdAtMs,
    updatedAtMs: row.updatedAtMs,
    turnState: row.turnState ?? 'completed',
    model: row.model ?? null,
    providerId: row.providerId ?? null,
    turns: 0,
    durationMs: Math.max(0, row.updatedAtMs - row.createdAtMs),
    days: new Map(),
  };
}

function dayRow(day: string): DayRow {
  return {
    day,
    at: 0,
    ...emptyTotals(),
    turns: new Set(),
    models: new Map(),
    speedModels: new Map(),
    sources: new Map(),
  };
}

function sourceOf(row: AggregateRow): { kind: SourceRow['kind']; id: string; pluginId: string | null } {
  if (row.source === 'session') return { kind: 'main', id: 'main', pluginId: null };
  if (row.source === 'plugin') {
    return { kind: 'plugin', id: row.plugin_id || 'plugin', pluginId: row.plugin_id };
  }
  if (row.source === 'delegation') {
    const task = list(row.task_ids)[0];
    return { kind: 'delegation', id: task || 'delegation', pluginId: row.plugin_id };
  }
  return { kind: 'helper', id: row.helper_id || 'helper', pluginId: row.plugin_id };
}

function groupFor(
  groups: Map<string, SessionStats>,
  row: AggregateRow,
): SessionStats {
  let group = groups.get(row.group_key);
  if (!group) {
    group = row.session_id
      ? emptySession({
          id: row.session_id,
          title: null,
          cwd: row.cwd,
      createdAtMs: row.first_at,
          updatedAtMs: row.at,
        })
      : emptySession({
          id: null,
          ledger: true,
          title: '一次性命令',
          cwd: row.cwd,
          createdAtMs: row.first_at,
          updatedAtMs: row.at,
        });
    groups.set(row.group_key, group);
  }
  group.createdAtMs = Math.min(group.createdAtMs, row.first_at);
  group.updatedAtMs = Math.max(group.updatedAtMs, row.at);
  group.durationMs = Math.max(0, group.updatedAtMs - group.createdAtMs);
  return group;
}

function aggregate(groups: Map<string, SessionStats>, row: AggregateRow): void {
  const group = groupFor(groups, row);
  const totals: TokenTotals = {
    requests: Number(row.requests),
    inputTokens: Number(row.input_tokens),
    cachedInputTokens: Number(row.cached_input_tokens),
    uncachedInputTokens: Number(row.uncached_input_tokens),
    outputTokens: Number(row.output_tokens),
    totalTokens: Number(row.total_tokens),
  };
  let day = group.days.get(row.day);
  if (!day) {
    day = dayRow(row.day);
    group.days.set(row.day, day);
  }
  day.at = Math.max(day.at, Number(row.at));
  addTotals(day, totals);
  for (const turnId of list(row.turn_ids)) day.turns.add(turnId);

  const model = row.model || group.model || 'Unknown';
  let modelRow = day.models.get(model);
  if (!modelRow) {
    modelRow = { model, ...emptyTotals() };
    day.models.set(model, modelRow);
  }
  addTotals(modelRow, totals);

  const provider = row.provider_id || row.provider || null;
  const speedKey = JSON.stringify([provider, model]);
  let speed = day.speedModels.get(speedKey);
  if (!speed) {
    speed = {
      provider,
      model,
      outputTokens: 0,
      durationMs: 0,
      throughputSamples: 0,
      firstTokenMs: 0,
      firstTokenSamples: 0,
      responseWaitMs: 0,
      responseWaitSamples: 0,
      generationOutputTokens: 0,
      generationDurationMs: 0,
      generationSamples: 0,
    };
    day.speedModels.set(speedKey, speed);
  }
  speed.outputTokens += Number(row.speed_output_tokens);
  speed.durationMs += Number(row.speed_duration_ms);
  speed.throughputSamples += Number(row.throughput_samples);
  speed.firstTokenMs += Number(row.first_token_ms);
  speed.firstTokenSamples += Number(row.first_token_samples);
  speed.responseWaitMs += Number(row.response_wait_ms);
  speed.responseWaitSamples += Number(row.response_wait_samples);
  speed.generationOutputTokens += Number(row.generation_output_tokens);
  speed.generationDurationMs += Number(row.generation_duration_ms);
  speed.generationSamples += Number(row.generation_samples);

  const source = sourceOf(row);
  const sourceKey = `${source.kind}:${source.id}`;
  let sourceRow = day.sources.get(sourceKey);
  if (!sourceRow) {
    sourceRow = { ...source, tasks: new Set(), purposes: new Set(), ...emptyTotals() };
    day.sources.set(sourceKey, sourceRow);
  }
  for (const task of list(row.task_ids)) sourceRow.tasks.add(task);
  for (const purpose of list(row.purposes)) sourceRow.purposes.add(purpose);
  addTotals(sourceRow, totals);
}

function serializeSession(group: SessionStats) {
  const totals = emptyTotals();
  const days = [...group.days.values()]
    .map((day) => {
      addTotals(totals, day);
      return {
        ...day,
        turns: day.turns.size,
        models: [...day.models.values()],
        speedModels: [...day.speedModels.values()],
        speedMinutes: [],
        sources: [...day.sources.values()].map((source) => ({
          ...source,
          tasks: [...source.tasks],
          purposes: [...source.purposes],
        })),
      };
    })
    .sort((a, b) => a.day.localeCompare(b.day));
  return { ...group, ...totals, days };
}

/** `json_extract` 多路径返回一个 JSON 数组字符串；解析失败按「没有元数据」处理。 */
function parseMeta(value: string | null): unknown[] {
  if (typeof value !== 'string') return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * Account-level stats projection used by `GET /v1/stats`.
 *
 * One SQL GROUP BY pass does the dimension aggregation. Sending every raw usage
 * receipt into Bun first made a 338k-row ledger take tens of seconds and starved
 * unrelated list/search requests on the same service.
 */
export function readAccountStats(db: Database, userId: string, range: AccountStatsRange = {}) {
  const usageDays: string[] = [];
  const usageArgs: string[] = [];
  if (range.from) {
    usageDays.push('u.day >= ?');
    usageArgs.push(range.from);
  }
  if (range.to) {
    usageDays.push('u.day <= ?');
    usageArgs.push(range.to);
  }
  const dayFilter = usageDays.length ? ` AND ${usageDays.join(' AND ')}` : '';
  // 只取投影要用的三个元数据字段，不要把 metadata_json 整份搬进 JS：线上这张表
  // 合计 63MB、单行最大 1MB，整份 JSON.parse 一次就要近 1 秒，直接卡住事件循环。
  // 三个路径写在同一次 json_extract 里：多一条路径 SQLite 就要把那 1MB 再解析一遍。
  const sessionRows = db
    .query<SessionRow, string[]>(`SELECT s.id, s.title, s.cwd, s.created_at, s.updated_at,
        json_extract(s.metadata_json, '$.model', '$.providerId', '$.turnState') AS meta
      FROM sessions s
      WHERE s.user_id = ? AND s.status <> 'deleted'
        AND s.id IN (
          SELECT u.session_id FROM usage_daily u
          WHERE u.user_id = ? AND u.session_id IS NOT NULL${dayFilter}
        )
      `)
    .all(userId, userId, ...usageArgs);
  const groups = new Map<string, SessionStats>();
  for (const row of sessionRows) {
    const [model, providerId, turnState] = parseMeta(row.meta);
    groups.set(
      `session:${row.id}`,
      emptySession({
        id: row.id,
        title: row.title,
        cwd: row.cwd,
        createdAtMs: row.created_at,
        updatedAtMs: row.updated_at,
        model: typeof model === 'string' ? model : null,
        providerId: typeof providerId === 'string' ? providerId : null,
        turnState: normalizedTurnState(turnState),
      }),
    );
  }

  const rows = db
    .query<AggregateRow, string[]>(`
      SELECT
        CASE WHEN s.id IS NOT NULL AND s.status <> 'deleted' THEN 'session:' || u.session_id
          ELSE 'ledger:' || COALESCE(u.cwd, '') END AS group_key,
        CASE WHEN s.id IS NOT NULL AND s.status <> 'deleted' THEN u.session_id ELSE NULL END AS session_id,
        COALESCE(u.cwd, s.cwd) AS cwd,
        u.day AS day,
        u.source AS source,
        NULLIF(u.provider, '') AS provider,
        NULLIF(u.provider_id, '') AS provider_id,
        -- 不要在这里 json_extract(s.metadata_json)：这条 GROUP BY 一行对一条 usage_daily，
        -- 每次解析会话 metadata（线上单行可达 1MB）会把 stats 拖到秒级。会话元数据里的
        -- model 已由上面的 sessionRows 读出来并放进 group，JS 聚合时再回退。
        NULLIF(u.model, '') AS model,
        NULLIF(u.plugin_id, '') AS plugin_id,
        NULLIF(u.helper_id, '') AS helper_id,
        u.requests AS requests,
        u.input_tokens AS input_tokens,
        u.cached_input_tokens AS cached_input_tokens,
        u.uncached_input_tokens AS uncached_input_tokens,
        u.output_tokens AS output_tokens,
        u.total_tokens AS total_tokens,
        u.first_at AS first_at,
        u.max_at AS at,
        u.turn_ids AS turn_ids,
        u.task_ids AS task_ids,
        u.purposes AS purposes,
        u.throughput_samples AS throughput_samples,
        u.speed_output_tokens AS speed_output_tokens,
        u.speed_duration_ms AS speed_duration_ms,
        u.first_token_samples AS first_token_samples,
        u.first_token_ms AS first_token_ms,
        u.response_wait_samples AS response_wait_samples,
        u.response_wait_ms AS response_wait_ms,
        u.generation_samples AS generation_samples,
        u.generation_output_tokens AS generation_output_tokens,
        u.generation_duration_ms AS generation_duration_ms
      FROM usage_daily u
      LEFT JOIN sessions s ON s.user_id = u.user_id AND s.id = u.session_id
      WHERE u.user_id = ?${dayFilter}
      `)
    .all(userId, ...usageArgs);
  for (const row of rows) aggregate(groups, row);

  // 日历与连续活跃天数看的是账号完整历史，但完整会话×日明细只在用户选择的
  // 区间内传输。这条聚合把日历所需数据压成每日一行，避免为了 7 天视图下载
  // 多年历史后又全丢在浏览器里。
  const activity = db
    .query<
      { day: string; sessions: number; requests: number; turns: number; tokens: number },
      [string]
    >(`SELECT day,
        COUNT(DISTINCT group_key) AS sessions,
        SUM(requests) AS requests,
        SUM(json_array_length(turn_ids)) AS turns,
        SUM(total_tokens) AS tokens
      FROM usage_daily
      WHERE user_id = ?
      GROUP BY day
      ORDER BY day`)
    .all(userId)
    .map((row) => ({
      day: row.day,
      sessions: Number(row.sessions),
      requests: Number(row.requests),
      turns: Number(row.turns),
      tokens: Number(row.tokens),
    }));

  return {
    sessions: [...groups.values()]
      .filter((group) => group.days.size > 0)
      .map(serializeSession)
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs),
    activity,
    scannedAt: Date.now(),
  };
}
