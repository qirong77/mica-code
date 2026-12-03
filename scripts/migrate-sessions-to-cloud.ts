#!/usr/bin/env bun
/**
 * 把旧形态会话（`~/.mica/sessions/*.json`）搬进云端 Session Service。
 *
 * 与 `import-legacy-sessions.ts`（进本地 SQLite）不同：这里走的是规范化结构——
 * 每份快照经 `encodeCloudSession` 拆成 messages / parts / usage，超 64 KB 的内容
 * 先传对象存储，再逐批 checkpoint 写入云端。
 *
 * 清洗规则（旧数据本身不干净，按约定可以修）：
 * - 没有 messages 也没有 usage 的空壳会话不迁；
 * - 缺 `conversationMessages` 的老文件补成空数组（正文在 messages 里，UI 行缺失不影响阅读）；
 * - `turnState=running` 改成 `aborted`，并清掉 activeTurn / activeThinking / awaitingInput；
 * - 同一个 session id 的多个快照只保留 updatedAt 最新的那份；不同 id 永不合并。
 *
 * 幂等：云端已存在的 session id 直接跳过，可以反复跑。
 *
 * 用法：
 *   bun scripts/migrate-sessions-to-cloud.ts --dry-run
 *   MICA_SESSION_SERVICE_URL=https://qirong77.com/sessions/ bun scripts/migrate-sessions-to-cloud.ts
 *   … --concurrency 6 --limit 50 --verbose
 *   … --sqlite ~/.mica/session.sqlite3 --only id1,id2 --keep-empty
 */
import { createHash } from 'node:crypto';
import { Database } from 'bun:sqlite';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { encodeCloudSession, type CloudSessionMessage } from '@packages/mica-session/cloud-codec.js';
import { parsePersistedSession, type PersistedSession } from '@packages/mica-session/sessionStore.js';

const argv = process.argv.slice(2);
const flag = (name: string) => argv.includes(`--${name}`);
const opt = (name: string, fallback?: string) => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 && argv[index + 1] ? argv[index + 1]! : fallback;
};

const base = (process.env.MICA_SESSION_SERVICE_URL ?? opt('service', 'https://qirong77.com/sessions/')!).replace(/\/?$/, '/');
const from = resolve(opt('from', join(homedir(), '.mica', 'sessions'))!);
const sqlitePath = opt('sqlite');
const dryRun = flag('dry-run');
const verbose = flag('verbose');
const concurrency = Number(opt('concurrency', '6'));
const limit = opt('limit') ? Number(opt('limit')) : Infinity;
const offset = opt('offset') ? Number(opt('offset')) : 0;
const only = new Set(
  (opt('only', '') ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean),
);
const keepEmpty = flag('keep-empty');
const batchBytes = 16 * 1024 * 1024;

type Failure = { id: string; step: string; error: string };
const failures: Failure[] = [];

async function request<T>(path: string, body?: unknown, binary?: Uint8Array): Promise<T> {
  const response = await fetch(new URL(path, base), {
    method: body === undefined && binary === undefined ? 'GET' : 'POST',
    headers: body !== undefined ? { 'content-type': 'application/json' } : binary ? { 'content-type': 'application/octet-stream' } : {},
    signal: AbortSignal.timeout(180_000),
    body: binary ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
  const text = await response.text();
  let value: { ok?: boolean; data?: T; error?: { message?: string; code?: string } } | null = null;
  try {
    value = JSON.parse(text);
  } catch {
    value = null;
  }
  if (!response.ok || value?.ok !== true) {
    throw new Error(`${path} → HTTP ${response.status} ${value?.error?.code ?? ''} ${value?.error?.message ?? text.slice(0, 120)}`);
  }
  return value.data as T;
}

/** 对象上传：按内容哈希全局去重，一次会话里同图多次出现只传一次。 */
const uploaded = new Map<string, Promise<string>>();
function uploader(bytes: Uint8Array): Promise<string> {
  const hash = createHash('sha256').update(bytes).digest('hex');
  let pending = uploaded.get(hash);
  if (!pending) {
    pending = request<{ hash: string }>('v1/objects', undefined, bytes).then((result) => {
      if (result.hash !== hash) throw new Error('object upload returned a different hash');
      return hash;
    });
    uploaded.set(hash, pending);
  }
  return pending;
}

function clean(session: PersistedSession): PersistedSession {
  const snapshot = session.snapshot as PersistedSession['snapshot'] & { conversationMessages?: unknown };
  const patched: PersistedSession = {
    ...session,
    title: cleanTitle(session),
    snapshot: {
      ...snapshot,
      conversationMessages: Array.isArray(snapshot.conversationMessages) ? snapshot.conversationMessages : [],
    } as PersistedSession['snapshot'],
  };
  if (patched.turnState === 'running') {
    patched.turnState = 'aborted';
    patched.awaitingInput = undefined;
    patched.snapshot = { ...patched.snapshot, activeTurn: undefined, activeThinking: undefined } as PersistedSession['snapshot'];
  }
  return patched;
}

/**
 * 旧标题里混着渲染用的占位（`[Image](~/.mica/images/xxx.png)`、`[Image]`），
 * 直接搬进云端侧栏会变成一屏路径。这里剥掉占位、压平空白；剥空了就退回
 * 第一条用户消息的开头，再空就统一叫「未命名会话」。
 */
/** 旧标题里的系统噪音前缀（压缩标记、截断提示、媒体占位）。 */
const NOISE_PREFIX = /^\[(Mica|truncated|Image|Video|Audio|File|Attachment)[^\]]*\]\s*/i;
/** 去掉噪音后还是一坨载荷（JSON / 分隔线 / 代码块），说明这不是人写的标题。 */
const looksLikePayload = (text: string) => !text || text.startsWith('{') || text.startsWith('---') || text.startsWith('```');

function cleanTitle(session: PersistedSession): string {
  const strip = (text: string) =>
    text
      // 旧标题常被截断成 `[Image](~/.mica/images/image-xxx…`（没有右括号），
      // 所以收尾的括号必须可选，否则会漏掉半个 markdown 链接。
      .replace(/!?\[[^\]]*\]\([^)]*\)?/g, ' ')
      .replace(/\[(Image|Video|Audio|File|Attachment)\]/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  // 还有一类标题是压缩标记本身：`[Mica compact boundary] {"mode":"pruned",…}`、
  // `[truncated: original 82435 chars…]`。去掉前缀后若剩下的是载荷，就退回用户消息。
  const direct = strip(session.title ?? '').replace(NOISE_PREFIX, '').trim();
  if (!looksLikePayload(direct)) return direct.slice(0, 120);
  // 兜底也要过滤压缩标记：压缩过的会话第一条 user 消息往往就是
  // `[Mica compact boundary] {…}` 本身，用它当标题一样是噪音。
  for (const message of session.snapshot.messages) {
    if (message.role !== 'user') continue;
    const content =
      typeof message.content === 'string'
        ? message.content
        : Array.isArray(message.content)
          ? message.content.map((part) => ('text' in part ? part.text : '')).join(' ')
          : '';
    const candidate = strip(content).replace(NOISE_PREFIX, '').trim();
    if (!looksLikePayload(candidate)) return candidate.slice(0, 60);
  }
  return '未命名会话';
}

function chunkMessages(messages: CloudSessionMessage[]): CloudSessionMessage[][] {
  const batches: CloudSessionMessage[][] = [];
  let current: CloudSessionMessage[] = [];
  let size = 0;
  for (const message of messages) {
    const bytes = Buffer.byteLength(JSON.stringify(message));
    if (current.length > 0 && size + bytes > batchBytes) {
      batches.push(current);
      current = [];
      size = 0;
    }
    current.push(message);
    size += bytes;
  }
  if (current.length) batches.push(current);
  return batches;
}

async function migrateOne(session: PersistedSession): Promise<'imported' | 'exists'> {
  // 用 metadata.legacyImported 作为「这份已经完整迁完」的标记：只看消息条数会被
  // 中断在半截的会话骗过去（写了几条就断，再跑会被当成已完成）。
  const existing = await request<{
    session?: { contentRevision?: number; metadata?: Record<string, unknown> };
    metadata?: Record<string, unknown>;
    contentRevision?: number;
    revision?: number;
  }>(
    `v1/sessions/${encodeURIComponent(session.id)}`,
  ).catch(() => null);
  const seenMetadata = existing?.session?.metadata ?? existing?.metadata ?? {};
  if (seenMetadata.legacyImported === true) return 'exists';
  const startRevision = existing ? (existing.session?.contentRevision ?? existing.contentRevision ?? existing.revision ?? 0) : 0;
  let leaseId: string | null = null;
  try {
    if (!existing)
      await request('v1/sessions', {
        id: session.id,
        title: session.title,
        cwd: session.cwd,
        // 列表按 updated_at 排序、按它显示「几天前」，历史会话必须带真实时间。
        createdAt: Date.parse(session.createdAt) || undefined,
        updatedAt: Date.parse(session.updatedAt) || undefined,
      });
    const lease = await request<{ id: string }>(`v1/sessions/${encodeURIComponent(session.id)}/lease`, {
      ownerId: 'legacy-migration',
      ttlMs: 15 * 60_000,
    });
    leaseId = lease.id;
    const bundle = await encodeCloudSession(session, uploader);
    const batches = chunkMessages(bundle.messages);
    if (batches.length === 0) batches.push([]);
    let revision = startRevision;
    let kept = 0;
    for (const [index, batch] of batches.entries()) {
      const first = index === 0;
      const result = await request<{ revision: number }>(`v1/sessions/${encodeURIComponent(session.id)}/checkpoint`, {
        leaseId: lease.id,
        expectedRevision: revision,
        // 中断重跑：第一批发 keepMessages=0，把上次写了一半的尾部一起换掉。
        keepMessages: first ? 0 : kept,
        messages: batch,
        ...(first ? { metadata: bundle.metadata, plugins: bundle.plugins } : {}),
        ...(first && bundle.usage.length ? { usage: bundle.usage } : {}),
      });
      revision = result.revision;
      kept += batch.length;
    }
    // 收尾标记：只有走进这里才算这份会话完整迁完。
    await request(`v1/sessions/${encodeURIComponent(session.id)}/checkpoint`, {
      leaseId: lease.id,
      expectedRevision: revision,
      keepMessages: kept,
      messages: [],
      metadata: { ...bundle.metadata, legacyImported: true, legacyUpdatedAt: session.updatedAt },
    });
    return 'imported';
  } finally {
    if (leaseId)
      await request(`v1/sessions/${encodeURIComponent(session.id)}/lease`, {
        action: 'release',
        leaseId,
      }).catch(() => {});
  }
}

// ---- 读取 + 清洗 + 去重 ----
const fileNames = sqlitePath ? [] : readdirSync(from).filter((name) => name.endsWith('.json'));
const sqliteSessions: { name: string; raw: unknown }[] = [];
if (sqlitePath) {
  const db = new Database(resolve(sqlitePath), { readonly: true });
  try {
    for (const row of db
      .query<{ id: string; session_json: string }, []>(
        `SELECT s.id, ss.session_json
         FROM sessions s JOIN session_snapshots ss ON ss.id = s.id
         ORDER BY s.updated_at`,
      )
      .all()) {
      if (only.size && !only.has(row.id)) continue;
      try {
        sqliteSessions.push({ name: `${row.id}.json`, raw: JSON.parse(row.session_json) });
      } catch {
        sqliteSessions.push({ name: `${row.id}.json`, raw: null });
      }
    }
  } finally {
    db.close();
  }
}
const inputs = sqlitePath
  ? sqliteSessions
  : fileNames
      .filter((name) => only.size === 0 || only.has(name.slice(0, -'.json'.length)))
      .map((name) => ({
        name,
        raw: (() => {
          try {
            return JSON.parse(readFileSync(join(from, name), 'utf8')) as unknown;
          } catch {
            return null;
          }
        })(),
      }));
// Duplicate snapshots of the same session are reconciled by id. Content-hash
// deduplication is not valid across ids: two genuinely separate, empty sessions
// can have identical content and still must both survive the import.
const byId = new Map<string, PersistedSession>();
let invalid = 0;
let empty = 0;
let missingConv = 0;
for (const { raw } of inputs) {
  let parsed: PersistedSession | null = null;
  let repaired = false;
  try {
    const record = raw as { snapshot?: { conversationMessages?: unknown } } | null;
    parsed = parsePersistedSession(record);
    if (!parsed && record) {
      // 8 个 6 月的老文件缺 conversationMessages：补空数组后重试一次。
      if (record.snapshot && !Array.isArray(record.snapshot.conversationMessages)) {
        record.snapshot.conversationMessages = [];
        parsed = parsePersistedSession(record);
        repaired = parsed !== null;
      }
    }
  } catch {
    parsed = null;
  }
  if (!parsed) {
    invalid++;
    continue;
  }
  if (repaired) missingConv++;
  if (Date.parse(parsed.updatedAt) <= 0) {
    invalid++;
    continue;
  }
  const conversationCount = Array.isArray(parsed.snapshot.conversationMessages)
    ? parsed.snapshot.conversationMessages.length
    : 0;
  if (
    !keepEmpty &&
    parsed.snapshot.messages.length === 0 &&
    parsed.snapshot.usageHistory.length === 0 &&
    conversationCount === 0
  ) {
    empty++;
    continue;
  }
  const cleaned = clean(parsed);
  const previous = byId.get(cleaned.id);
  if (!previous || previous.updatedAt < cleaned.updatedAt) byId.set(cleaned.id, cleaned);
}

const sessions = [...byId.values()]
  .sort((a, b) => (a.updatedAt < b.updatedAt ? -1 : 1))
  .slice(offset, Number.isFinite(limit) ? offset + limit : undefined);

console.log(
  JSON.stringify(
    {
      service: base,
      files: inputs.length,
      去重后可迁移: sessions.length,
      本批范围: `${offset}..${offset + sessions.length}`,
      重复快照合并: inputs.length - invalid - empty - byId.size,
      补上conversationMessages: missingConv,
      空会话跳过: empty,
      无效跳过: invalid,
      dryRun,
      concurrency,
    },
    null,
    1,
  ),
);
if (dryRun) process.exit(0);

// ---- 并发迁移 ----
const started = Date.now();
let imported = 0;
let existed = 0;
let done = 0;
const queue = [...sessions];
async function worker(): Promise<void> {
  for (;;) {
    const session = queue.shift();
    if (!session) return;
    try {
      const result = await migrateOne(session);
      if (result === 'imported') imported++;
      else existed++;
      if (verbose) console.log(`  ✓ ${session.id} ${session.title.slice(0, 24)}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push({ id: session.id, step: 'migrate', error: message });
      console.error(`  ✗ ${session.id}: ${message}`);
    }
    done++;
    if (done % 50 === 0) console.log(`  … ${done}/${sessions.length}（新增 ${imported}，已存在 ${existed}，失败 ${failures.length}）`);
  }
}
await Promise.all(Array.from({ length: Math.max(1, concurrency) }, () => worker()));

writeFileSync('/tmp/migrate-sessions-failures.json', JSON.stringify(failures, null, 1));
console.log(
  JSON.stringify(
    {
      迁移完成: sessions.length,
      新增: imported,
      已存在: existed,
      失败: failures.length,
      对象上传: uploaded.size,
      耗时秒: Math.round((Date.now() - started) / 1000),
      失败明细: failures.length ? '/tmp/migrate-sessions-failures.json' : undefined,
    },
    null,
    1,
  ),
);
