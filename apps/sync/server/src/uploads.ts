import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SyncDocumentKind, SyncDocumentRecord } from '@packages/mica-sync/types.js';

/**
 * 大文档的分片接收。
 *
 * 单份会话可能有几十 MB，而同步服务通常躲在反向隧道后面——隧道对「一次传完一个
 * 大对象」很不友好（实测 1MB 稳、10MB 必断）。所以把密文当字节流切开，每片单独
 * 一个请求：断一片只重传那一片，不必从头再来。
 *
 * 分片内容本身仍是密文，服务端拼装时看不见明文；它唯一能做的是「把顺序排好」。
 * 每一片都带自己的序号，缺片时 commit 直接失败——宁可让客户端重传，也不要用一
 * 份缺了几段的密文去覆盖已有版本。
 */
export type UploadMeta = {
  uploadId: string;
  accountId: string;
  key: string;
  kind: SyncDocumentKind;
  hash: string;
  size: number;
  updatedAt: string;
  machineId: string;
  baseVersion: number;
  /** 期望的分片总数，commit 时用它判断有没有缺片。 */
  parts: number;
  algorithm: 'aes-256-gcm';
  iv: string;
  tag: string;
  force: boolean;
  createdAt: string;
};

export type BeginUploadInput = Omit<UploadMeta, 'uploadId' | 'accountId' | 'createdAt' | 'force'> & {
  force?: boolean;
};

export type UploadManagerOptions = {
  /** 未完成的分片落在这里；它与真正的文档目录分开，半成品永远不会被读到。 */
  directory: string;
  /** 超过这个时间还没 commit 的上传会被清掉，避免中断的客户端把盘占满。 */
  ttlMs?: number;
  /** 单片上限：超过就拒绝，防止有人绕过 parts 数一次塞满整个文档。 */
  maxPartBytes?: number;
  now?: () => Date;
};

const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_MAX_PART_BYTES = 4 * 1024 * 1024;

export function createUploadManager(options: UploadManagerOptions) {
  const root = options.directory;
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const maxPartBytes = options.maxPartBytes ?? DEFAULT_MAX_PART_BYTES;
  const now = options.now ?? (() => new Date());
  type Receipt = { ok: true; version: number; hash: string };
  const receipts = new Map<string, { expiresAt: number; result: Receipt }>();

  // uploadId 由账号 + 随机数组成：同一个账号的多个上传互不干扰，跨账号也猜不到。
  const sessionDirectory = (accountId: string, uploadId: string) =>
    join(root, safeName(accountId), safeName(uploadId));

  function begin(accountId: string, input: BeginUploadInput): UploadMeta {
    const uploadId = randomBytes(16).toString('hex');
    const meta: UploadMeta = {
      uploadId,
      accountId,
      key: input.key,
      kind: input.kind,
      hash: input.hash,
      size: input.size,
      updatedAt: input.updatedAt,
      machineId: input.machineId,
      baseVersion: input.baseVersion,
      parts: input.parts,
      algorithm: input.algorithm,
      iv: input.iv,
      tag: input.tag,
      force: input.force === true,
      createdAt: now().toISOString(),
    };
    const directory = sessionDirectory(accountId, uploadId);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(join(directory, 'meta.json'), `${JSON.stringify(meta)}\n`, { mode: 0o600 });
    return meta;
  }

  function readMeta(accountId: string, uploadId: string): UploadMeta | null {
    const path = join(sessionDirectory(accountId, uploadId), 'meta.json');
    if (!existsSync(path)) return null;
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as UploadMeta;
      // 账号必须对上：uploadId 是随机串，但真被猜到也不该跨账号写别人的文档。
      return parsed.accountId === accountId ? parsed : null;
    } catch {
      return null;
    }
  }

  function partPath(accountId: string, uploadId: string, index: number): string {
    return join(sessionDirectory(accountId, uploadId), `part-${String(index).padStart(6, '0')}.txt`);
  }

  function appendPart(accountId: string, uploadId: string, index: number, data: string): { ok: true; received: number } {
    const meta = readMeta(accountId, uploadId);
    if (!meta) throw Object.assign(new Error('上传会话不存在或已过期'), { status: 404 });
    if (!Number.isInteger(index) || index < 0 || index >= meta.parts) {
      throw Object.assign(new Error('分片序号超出范围'), { status: 400 });
    }
    if (Buffer.byteLength(data, 'utf8') > maxPartBytes) {
      throw Object.assign(new Error('分片过大'), { status: 413 });
    }
    // 分片是 base64 文本，必须原样落盘：任何「顺手解码再编码」都会改变字节，
    // 拼起来就对不上客户端算出的哈希。
    writeFileSync(partPath(accountId, uploadId, index), data, { mode: 0o600 });
    return { ok: true, received: index };
  }

  /**
   * 把收到的分片拼成完整密文。缺任何一片都返回 `missing`，由调用方转成 409 让
   * 客户端补齐——静默用残缺数据入库是这个模块最不能犯的错。
   */
  function collect(
    accountId: string,
    uploadId: string,
  ): { ok: true; meta: UploadMeta; sealed: SyncDocumentRecord['sealed'] } | { ok: false; missing: number[] } | null {
    const meta = readMeta(accountId, uploadId);
    if (!meta) return null;
    const chunks: string[] = [];
    const missing: number[] = [];
    for (let index = 0; index < meta.parts; index += 1) {
      const path = partPath(accountId, uploadId, index);
      if (!existsSync(path)) {
        missing.push(index);
        continue;
      }
      chunks.push(readFileSync(path, 'utf8'));
    }
    if (missing.length > 0) return { ok: false, missing };
    return {
      ok: true,
      meta,
      sealed: { algorithm: 'aes-256-gcm', iv: meta.iv, tag: meta.tag, ciphertext: chunks.join('') },
    };
  }

  function finish(accountId: string, uploadId: string, result: Receipt): void {
    receipts.set(`${accountId}/${uploadId}`, { result, expiresAt: now().getTime() + ttlMs });
    rmSync(sessionDirectory(accountId, uploadId), { recursive: true, force: true });
  }

  function committed(accountId: string, uploadId: string) {
    const receipt = receipts.get(`${accountId}/${uploadId}`);
    return receipt && receipt.expiresAt > now().getTime() ? receipt.result : null;
  }

  /** 清掉超时未完成的上传：客户端被杀、网络断掉都会留下半截目录。 */
  function sweep(): number {
    const time = now().getTime();
    for (const [id, receipt] of receipts) if (receipt.expiresAt <= time) receipts.delete(id);
    if (!existsSync(root)) return 0;
    let removed = 0;
    const cutoff = now().getTime() - ttlMs;
    for (const account of readdirSync(root)) {
      const accountDirectory = join(root, account);
      let uploads: string[];
      try {
        uploads = readdirSync(accountDirectory);
      } catch {
        continue;
      }
      for (const uploadId of uploads) {
        const metaPath = join(accountDirectory, uploadId, 'meta.json');
        if (!existsSync(metaPath)) {
          rmSync(join(accountDirectory, uploadId), { recursive: true, force: true });
          removed += 1;
          continue;
        }
        try {
          const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as UploadMeta;
          if (new Date(meta.createdAt).getTime() < cutoff) {
            rmSync(join(accountDirectory, uploadId), { recursive: true, force: true });
            removed += 1;
          }
        } catch {
          rmSync(join(accountDirectory, uploadId), { recursive: true, force: true });
          removed += 1;
        }
      }
    }
    return removed;
  }

  /** 仅测试用：给定密文算出的分片内容，与服务端拼接结果应当逐字节相同。 */
  function digestOf(parts: string[]): string {
    return createHash('sha256').update(parts.join('')).digest('hex');
  }

  return { begin, readMeta, appendPart, collect, finish, committed, sweep, digestOf };
}

export type UploadManager = ReturnType<typeof createUploadManager>;

function safeName(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64) || 'default';
}
