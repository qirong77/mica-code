#!/usr/bin/env bun
/**
 * 方案 A 第三步（服务器上跑）：逐会话对账并补齐。
 *
 * 前面几轮中断留下的两类尾巴：
 * 1. 被写了半截的会话（有壳没正文，或正文条数少于 bundle）；
 * 2. 父会话没迁进来的 fork 会话（服务端校验 parent 存在，直接 404）。
 *
 * 对账口径：bundle 里有多少条消息，库里就该有多少条；不一致就整段重写
 * （keepMessages=0 + 全量批次），最后用 legacyImported 标记完成。
 *
 *   bun scripts/reconcile-cloud-sessions.ts --dir /var/tmp/import/probe-bundles
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const argv = process.argv.slice(2);
const value = (name: string, fallback: string) => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 && argv[index + 1] ? argv[index + 1]! : fallback;
};

const dir = value('dir', '/var/tmp/import/probe-bundles');
const base = value('base', 'http://127.0.0.1:9877/').replace(/\/?$/, '/');
const only = value('only', '')
  .split(',')
  .map((id) => id.trim())
  .filter(Boolean);
const sessionsDir = join(dir, 'sessions');
const objectsDir = join(dir, 'objects');

type Bundle = {
  id: string;
  title: string;
  cwd: string;
  createdAt: string;
  updatedAt: string;
  metadata: Record<string, unknown>;
  messages: unknown[];
  usage: unknown[];
  plugins: unknown[];
};
type Detail = {
  messages?: unknown[];
  usageEvents?: unknown[];
  metadata?: Record<string, unknown>;
  contentRevision?: number;
  session?: { metadata?: Record<string, unknown>; contentRevision?: number; parentSessionId?: string | null };
};

async function call<T>(path: string, body?: unknown, binary?: Uint8Array): Promise<T> {
  const response = await fetch(new URL(path, base), {
    method: body === undefined && binary === undefined ? 'GET' : 'POST',
    headers: body !== undefined ? { 'content-type': 'application/json' } : binary ? { 'content-type': 'application/octet-stream' } : {},
    signal: AbortSignal.timeout(180_000),
    body: binary ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
  const text = await response.text();
  const parsed = (() => {
    try {
      return JSON.parse(text) as { ok?: boolean; data?: T };
    } catch {
      return null;
    }
  })();
  if (!response.ok || parsed?.ok !== true) throw new Error(`${path} → ${response.status} ${text.slice(0, 160)}`);
  return parsed.data as T;
}

const detail = (id: string) => call<Detail>(`v1/sessions/${encodeURIComponent(id)}`).catch(() => null);
const revisionOf = (reply: Detail | null) => reply?.session?.contentRevision ?? reply?.contentRevision ?? 0;

const uploaded = new Set<string>();
async function ensureObjects(bundle: Bundle): Promise<void> {
  for (const message of bundle.messages as { parts?: { objectHash?: string }[] }[]) {
    for (const part of message.parts ?? []) {
      const hash = part.objectHash;
      if (!hash || uploaded.has(hash)) continue;
      const result = await call<{ hash: string }>('v1/objects', undefined, new Uint8Array(readFileSync(join(objectsDir, hash))));
      if (result.hash !== hash) throw new Error(`object hash mismatch ${hash}`);
      uploaded.add(hash);
    }
  }
}

function chunks(messages: unknown[], bytesLimit = 8 * 1024 * 1024): unknown[][] {
  const out: unknown[][] = [];
  let current: unknown[] = [];
  let size = 0;
  for (const message of messages) {
    const bytes = Buffer.byteLength(JSON.stringify(message));
    if (current.length && size + bytes > bytesLimit) {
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

const files = readdirSync(sessionsDir)
  .filter((name) => name.endsWith('.json') && !name.startsWith('._'))
  .filter((name) => only.length === 0 || only.includes(name.slice(0, -'.json'.length)));
let ok = 0;
let repaired = 0;
let droppedParent = 0;
const problems: { id: string; error: string }[] = [];

for (const [index, name] of files.entries()) {
  const bundle = JSON.parse(readFileSync(join(sessionsDir, name), 'utf8')) as Bundle;
  // 父会话可能压根没迁进来（空壳被跳过）：meta 里带着 parentSessionId 会被服务端当成
  // 「父必须存在」去校验，整次写入直接 404。历史数据里这条关系断了就算了。
  if (bundle.metadata) delete (bundle.metadata as { parentSessionId?: unknown }).parentSessionId;
  const expected = bundle.messages.length;
  try {
    let existing = await detail(bundle.id);
    const complete = existing?.metadata?.legacyImported === true;
    const actual = existing?.messages?.length ?? 0;
    if (complete && actual === expected) {
      ok++;
      continue;
    }

    // 父会话可能没迁进来：fork 的父会话本身是空壳或已删除。挂一个不存在的父会被服务端拒。
    const parentId = (existing?.session?.parentSessionId ?? null) || (bundle as { parentSessionId?: string }).parentSessionId || null;
    let parentExists = true;
    if (parentId) parentExists = (await detail(parentId)) !== null;
    if (!parentExists) droppedParent++;

    if (!existing)
      await call('v1/sessions', {
        id: bundle.id,
        title: bundle.title,
        cwd: bundle.cwd,
        createdAt: Date.parse(bundle.createdAt) || undefined,
        updatedAt: Date.parse(bundle.updatedAt) || undefined,
      });

    const lease = await call<{ id: string }>(`v1/sessions/${encodeURIComponent(bundle.id)}/lease`, { ownerId: 'reconcile', ttlMs: 30 * 60_000 });
    await ensureObjects(bundle);
    let revision = revisionOf(existing);
    let kept = 0;
    for (const [chunkIndex, chunk] of chunks(bundle.messages).entries()) {
      const reply = await call<Detail>(`v1/sessions/${encodeURIComponent(bundle.id)}/checkpoint`, {
        leaseId: lease.id,
        expectedRevision: revision,
        keepMessages: chunkIndex === 0 ? 0 : kept,
        messages: chunk,
        ...(chunkIndex === 0 ? { metadata: bundle.metadata, plugins: bundle.plugins, ...(bundle.usage.length ? { usage: bundle.usage } : {}) } : {}),
      });
      revision = revisionOf(reply);
      kept += chunk.length;
    }
    await call<Detail>(`v1/sessions/${encodeURIComponent(bundle.id)}/checkpoint`, {
      leaseId: lease.id,
      expectedRevision: revision,
      keepMessages: kept,
      messages: [],
      metadata: bundle.metadata,
    });

    existing = await detail(bundle.id);
    const now = existing?.messages?.length ?? 0;
    if (now !== expected) throw new Error(`消息数对不上：期望 ${expected}，实际 ${now}`);
    repaired++;
  } catch (error) {
    problems.push({ id: bundle.id, error: error instanceof Error ? error.message : String(error) });
  }
  if ((index + 1) % 250 === 0) console.log(`  … ${index + 1}/${files.length}（完好 ${ok}，修好 ${repaired}，问题 ${problems.length}）`);
}

console.log(
  JSON.stringify(
    {
      会话: files.length,
      本来就完整: ok,
      本次修好: repaired,
      父会话缺失改为无父: droppedParent,
      仍有问题: problems.length,
      问题示例: problems.slice(0, 5),
    },
    null,
    1,
  ),
);
