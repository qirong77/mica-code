#!/usr/bin/env bun
/**
 * 方案 A 第二步（在服务器上跑）：把导出的包直接灌进本机 Session Service。
 *
 * 走 127.0.0.1 回环，一条请求 ~1ms，所以可以并发拉满；对象先按内容哈希传一次，
 * 之后每个会话只发 checkpoint。
 *
 * 用法（服务器上）：
 *   bun scripts/server-import-bundles.ts --dir /tmp/mica-bundles --base http://127.0.0.1:9877/ [--concurrency 24]
 *
 * 幂等：metadata.legacyImported 为 true 且已有正文的会话直接跳过；中断留下的
 * 半截会话会用 keepMessages=0 整段重写。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const argv = process.argv.slice(2);
const value = (name: string, fallback: string) => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 && argv[index + 1] ? argv[index + 1]! : fallback;
};

const dir = value('dir', '/tmp/mica-bundles');
const base = value('base', 'http://127.0.0.1:9877/').replace(/\/?$/, '/');
const concurrency = Number(value('concurrency', '24'));
const sessionsDir = join(dir, 'sessions');
const objectsDir = join(dir, 'objects');

type Bundle = {
  id: string;
  title: string;
  cwd: string;
  createdAt: string;
  updatedAt: string;
  metadata: Record<string, unknown>;
  messages: { role: string; metadata: Record<string, unknown>; parts: unknown[] }[];
  usage: unknown[];
  plugins: unknown[];
};

async function call<T>(path: string, body?: unknown, binary?: Uint8Array): Promise<T> {
  const response = await fetch(new URL(path, base), {
    method: body === undefined && binary === undefined ? 'GET' : 'POST',
    headers: body !== undefined ? { 'content-type': 'application/json' } : binary ? { 'content-type': 'application/octet-stream' } : {},
    // 没有超时的话，一个卡住的请求会永远占住一个 worker，整个导入看起来「没进度」。
    signal: AbortSignal.timeout(120_000),
    body: binary ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
  const text = await response.text();
  let parsed: { ok?: boolean; data?: T } | null = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  if (!response.ok || parsed?.ok !== true) throw new Error(`${path} → HTTP ${response.status} ${text.slice(0, 160)}`);
  return parsed.data as T;
}

const uploadedObjects = new Set<string>();
const objectQueue = new Set<string>();
let objectUploads = 0;

async function uploadObjects(bundle: Bundle): Promise<void> {
  for (const message of bundle.messages) {
    for (const part of message.parts as { objectHash?: string }[]) {
      const hash = part.objectHash;
      if (!hash || uploadedObjects.has(hash) || objectQueue.has(hash)) continue;
      const bytes = new Uint8Array(readFileSync(join(objectsDir, hash)));
      const result = await call<{ hash: string }>('v1/objects', undefined, bytes);
      if (result.hash !== hash) throw new Error(`object hash mismatch for ${hash}`);
      uploadedObjects.add(hash);
      objectUploads++;
    }
  }
}

/** 按 8MB 切批，避免单请求过大。 */
type CheckpointReply = { contentRevision?: number; revision?: number; session?: { contentRevision?: number } };

const revisionOf = (reply: CheckpointReply | null | undefined): number =>
  reply?.session?.contentRevision ?? reply?.contentRevision ?? reply?.revision ?? 0;

function batches(messages: Bundle['messages']): Bundle['messages'][] {
  const out: Bundle['messages'][] = [];
  let current: Bundle['messages'] = [];
  let size = 0;
  for (const message of messages) {
    const bytes = Buffer.byteLength(JSON.stringify(message));
    if (current.length && size + bytes > 8 * 1024 * 1024) {
      out.push(current);
      current = [];
      size = 0;
    }
    current.push(message);
    size += bytes;
  }
  if (current.length) out.push(current);
  return out;
}

let imported = 0;
let skipped = 0;
const failures: { id: string; error: string }[] = [];

async function importOne(bundle: Bundle): Promise<void> {
  const existing = await call<{ metadata?: Record<string, unknown>; contentRevision?: number; session?: { metadata?: Record<string, unknown>; contentRevision?: number } }>(
    `v1/sessions/${encodeURIComponent(bundle.id)}`,
  ).catch(() => null);
  const metadata = existing?.session?.metadata ?? existing?.metadata ?? {};
  if (metadata.legacyImported === true) {
    skipped++;
    return;
  }
  if (!existing)
    await call('v1/sessions', {
      id: bundle.id,
      title: bundle.title,
      cwd: bundle.cwd,
      createdAt: Date.parse(bundle.createdAt) || undefined,
      updatedAt: Date.parse(bundle.updatedAt) || undefined,
    });
  const startRevision = existing?.session?.contentRevision ?? existing?.contentRevision ?? 0;
  const lease = await call<{ id: string }>(`v1/sessions/${encodeURIComponent(bundle.id)}/lease`, { ownerId: 'bundle-import', ttlMs: 30 * 60_000 });
  await uploadObjects(bundle);
  const chunks = batches(bundle.messages);
  let revision = startRevision;
  let kept = 0;
  for (const [index, chunk] of chunks.entries()) {
    const first = index === 0;
    // checkpoint 回的是整份 detail（不是 `{revision}`）：直接取会拿到 undefined，
    // 下一批就会带着 expectedRevision=0 撞 409。
    const result = await call<CheckpointReply>(`v1/sessions/${encodeURIComponent(bundle.id)}/checkpoint`, {
      leaseId: lease.id,
      expectedRevision: revision,
      keepMessages: first ? 0 : kept,
      messages: chunk,
      ...(first ? { metadata: bundle.metadata, plugins: bundle.plugins } : {}),
      ...(first && bundle.usage.length ? { usage: bundle.usage } : {}),
    });
    revision = revisionOf(result);
    kept += chunk.length;
  }
  await call<CheckpointReply>(`v1/sessions/${encodeURIComponent(bundle.id)}/checkpoint`, {
    leaseId: lease.id,
    expectedRevision: revision,
    keepMessages: kept,
    messages: [],
    metadata: bundle.metadata,
  });
  imported++;
}

// macOS 的 tar 会带出 `._xxx.json` 资源叉文件（AppleDouble），它们不是会话，
// 误当成条目会让「失败数」虚高并且拖慢扫描。
const files = readdirSync(sessionsDir).filter((name) => name.endsWith('.json') && !name.startsWith('._'));
console.log(`导入 ${files.length} 个会话，并发 ${concurrency}，目标 ${base}`);
const queue = files.map((name) => join(sessionsDir, name));
const started = Date.now();
let done = 0;

async function worker(): Promise<void> {
  for (;;) {
    const file = queue.shift();
    if (!file) return;
    let bundle: Bundle | null = null;
    try {
      bundle = JSON.parse(readFileSync(file, 'utf8')) as Bundle;
      await importOne(bundle);
    } catch (error) {
      failures.push({ id: bundle?.id ?? file, error: error instanceof Error ? error.message : String(error) });
    }
    done++;
    if (done % 250 === 0) console.log(`  … ${done}/${files.length}（新增 ${imported}，跳过 ${skipped}，失败 ${failures.length}）`);
  }
}

await Promise.all(Array.from({ length: concurrency }, () => worker()));

console.log(
  JSON.stringify(
    {
      会话: files.length,
      新增: imported,
      跳过: skipped,
      失败: failures.length,
      对象上传: objectUploads,
      耗时秒: Math.round((Date.now() - started) / 1000),
      失败示例: failures.slice(0, 5),
    },
    null,
    1,
  ),
);
