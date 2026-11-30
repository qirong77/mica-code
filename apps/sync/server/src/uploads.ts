import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PutInput } from './store.js';

export type BeginUploadInput = Omit<PutInput, 'bytes' | 'deleted'> & { parts: number; partBytes: number };
type UploadMeta = BeginUploadInput & { accountId: string; uploadId: string; createdAt: string };
type Receipt = { ok: true; version: number; hash: string };
export const MAX_PART_BYTES = 4 * 1024 * 1024;

function atomicWrite(path: string, data: Buffer | string) {
  const temp = `${path}.${randomUUID()}`;
  try {
    writeFileSync(temp, data, { mode: 0o600 });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function createUploadManager(options: { directory: string; ttlMs?: number; now?: () => Date }) {
  const now = options.now ?? (() => new Date());
  const ttlMs = options.ttlMs ?? 6 * 60 * 60 * 1000;
  const directory = (account: string, id: string) => join(options.directory, account, id);
  const partPath = (account: string, id: string, index: number) => join(directory(account, id), `part-${index}`);
  function readJson<T>(path: string): T | null {
    try {
      return JSON.parse(readFileSync(path, 'utf8')) as T;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }
  const readMeta = (account: string, id: string) => readJson<UploadMeta>(join(directory(account, id), 'meta.json'));
  const committed = (account: string, id: string) => readJson<Receipt>(join(directory(account, id), 'receipt.json'));
  const missingParts = (meta: UploadMeta) => {
    const present = new Set(readdirSync(directory(meta.accountId, meta.uploadId)));
    const missing: number[] = [];
    for (let i = 0; i < meta.parts; i++) if (!present.has(`part-${i}`)) missing.push(i);
    return missing;
  };
  function begin(accountId: string, input: BeginUploadInput) {
    // The parsed metadata includes machine, CAS baseline and exact chunk geometry.
    const uploadId = createHash('sha256')
      .update(JSON.stringify([accountId, input]))
      .digest('hex')
      .slice(0, 32);
    const path = directory(accountId, uploadId);
    mkdirSync(path, { recursive: true, mode: 0o700 });
    const meta = { ...input, uploadId, accountId, createdAt: now().toISOString() };
    atomicWrite(join(path, 'meta.json'), JSON.stringify(meta));
    const missing = committed(accountId, uploadId) ? [] : missingParts(meta);
    return { uploadId, parts: input.parts, missing };
  }
  function appendPart(account: string, id: string, index: number, bytes: Buffer) {
    const meta = readMeta(account, id);
    if (!meta) throw Object.assign(new Error('上传会话不存在或已过期'), { status: 404 });
    if (!Number.isSafeInteger(index) || index < 0 || index >= meta.parts)
      throw Object.assign(new Error('分片序号超出范围'), { status: 400 });
    if (bytes.length !== Math.min(meta.partBytes, meta.size - index * meta.partBytes))
      throw Object.assign(new Error('分片长度不符'), { status: 400 });
    if (!committed(account, id)) atomicWrite(partPath(account, id, index), bytes);
    return { ok: true, received: index };
  }
  function collect(account: string, id: string) {
    const meta = readMeta(account, id);
    if (!meta) return null;
    const missing = missingParts(meta);
    if (missing.length) return { ok: false as const, missing };
    const bytes = Buffer.allocUnsafe(meta.size);
    for (let i = 0; i < meta.parts; i++) {
      const part = readFileSync(partPath(account, id, i));
      if (part.length !== Math.min(meta.partBytes, meta.size - i * meta.partBytes)) {
        rmSync(partPath(account, id, i));
        return { ok: false as const, missing: [i] };
      }
      part.copy(bytes, i * meta.partBytes);
    }
    return { ok: true as const, meta, bytes };
  }
  function finish(account: string, id: string, result: Receipt) {
    const path = directory(account, id);
    atomicWrite(join(path, 'receipt.json'), JSON.stringify(result));
    for (const name of readdirSync(path)) if (name.startsWith('part-')) rmSync(join(path, name));
  }
  const discard = (account: string, id: string) => rmSync(directory(account, id), { recursive: true, force: true });
  function sweep() {
    if (!existsSync(options.directory)) return 0;
    const cutoff = now().getTime() - ttlMs;
    let removed = 0;
    for (const account of readdirSync(options.directory)) {
      for (const id of readdirSync(join(options.directory, account))) {
        const meta = readMeta(account, id);
        if (!meta || Date.parse(meta.createdAt) < cutoff) {
          discard(account, id);
          removed++;
        }
      }
    }
    return removed;
  }
  return { begin, readMeta, appendPart, collect, finish, committed, sweep, discard };
}
