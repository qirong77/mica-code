import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { SyncChange, SyncDocumentRecord } from '@packages/mica-sync/types.js';
import {
  type DocumentHeader,
  DEFAULT_MAX_DOCUMENT_BYTES,
  documentId,
  makeChange,
  makeRecord,
  type MachineRecord,
  type PutInput,
  type PutOutcome,
} from './store.js';
import { StorageError, type StoreClient } from './store-client.js';

export const PAGE_SIZE = 128;

type Pending = { created: boolean; record: DocumentHeader; previousHash?: string };
export type Meta = {
  version: 2 | 3 | 4;
  createdAt: string;
  cursor: number;
  documents: number;
  pending?: Pending;
};
const encode = (value: unknown) => Buffer.from(`${JSON.stringify(value)}\n`);
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const LEGACY_STORE = '旧文档库不支持加密同步；请保留旧库，在独立新库中使用新账号。';
const count = (value: number) => Number.isSafeInteger(value) && value >= 0;
function invalid(key: string): never {
  throw new StorageError(`Invalid or missing sync data at ${key}`);
}
function decode<T>(bytes: Buffer, key: string): T {
  try {
    return JSON.parse(bytes.toString('utf8')) ?? invalid(key);
  } catch {
    return invalid(key);
  }
}
function validFields(entry: SyncChange | SyncDocumentRecord) {
  return (
    entry &&
    typeof entry.key === 'string' &&
    entry.key.length > 0 &&
    ['session', 'config', 'asset'].includes(entry.kind) &&
    typeof entry.hash === 'string' &&
    typeof entry.machineId === 'string' &&
    typeof entry.updatedAt === 'string' &&
    Number.isFinite(Date.parse(entry.updatedAt)) &&
    count(entry.version) &&
    entry.version > 0
  );
}
export function checkChange(entry: SyncChange, key: string) {
  if (!validFields(entry) || !count(entry.cursor) || !entry.cursor || typeof entry.deleted !== 'boolean') invalid(key);
}
function checkRecord(record: DocumentHeader, key: string) {
  if (
    !validFields(record) ||
    record.key !== key ||
    !count(record.size) ||
    (record.deleted !== undefined && typeof record.deleted !== 'boolean') ||
    'sealed' in record ||
    'content' in record ||
    (record.deleted ? record.hash !== '' || record.size !== 0 : !/^[a-f0-9]{64}$/.test(record.hash))
  )
    invalid(documentId(key));
  return record;
}

// The HTTP server serializes operations within an account. meta.json is the
// commit point. Every reader goes through ready(), including after an error in
// this same process. A durable intent can be replayed at every write boundary.
export function createObjectSyncStore(
  objects: Pick<StoreClient, 'read' | 'write' | 'remove' | 'list'>,
  maxBytes = DEFAULT_MAX_DOCUMENT_BYTES,
  format: 3 | 4 = 3,
  accountPrefix = format === 4 ? 'accounts-v3' : 'accounts',
) {
  const verifiedCursors = new Map<string, number>();
  let cached: { path: string; bytes: Buffer } | undefined;
  const contentPath = (root: string, key: string, hash: string) => `${root}/content/${documentId(key)}/${hash}`;
  const account = (id: string) => {
    if (!/^[a-f0-9]{32}$/.test(id)) throw new Error('Invalid account id');
    return `${accountPrefix}/${id}`;
  };
  const docPath = (root: string, key: string) => `${root}/documents/${documentId(key)}.json`;
  const pagePath = (root: string, page: number) => `${root}/changes/${page}.json`;
  const pageOf = (cursor: number) => Math.floor((cursor - 1) / PAGE_SIZE);
  async function json<T>(key: string): Promise<T | null> {
    const bytes = await objects.read(key);
    return bytes && decode<T>(bytes, key);
  }
  async function readPage(root: string, meta: Meta, page: number, publishing = false) {
    const key = pagePath(root, page);
    const entries = (await json<SyncChange[]>(key)) ?? [];
    const start = page * PAGE_SIZE;
    const expected = Math.min(PAGE_SIZE, meta.cursor - start);
    if (!Array.isArray(entries) || (entries.length !== expected && !(publishing && entries.length === expected + 1)))
      invalid(key);
    for (const [index, entry] of entries.entries()) {
      checkChange(entry, key);
      if (entry.cursor !== start + index + 1) invalid(key);
    }
    return entries;
  }

  async function publish(root: string, meta: Meta, pending: Pending): Promise<Meta> {
    const record = checkRecord(pending.record, pending.record.key);
    const path = docPath(root, record.key);
    const cursor = meta.cursor + 1;
    const page = pageOf(cursor);
    const entries = await readPage(root, meta, page, true);
    const change = makeChange(cursor, record);
    if (entries.at(-1)?.cursor === cursor) {
      if (JSON.stringify(entries.at(-1)) !== JSON.stringify(change)) invalid(pagePath(root, page));
    } else {
      await objects.write(path, encode(record));
      entries.push(change);
      await objects.write(pagePath(root, page), encode(entries));
    }
    if (pending.previousHash && pending.previousHash !== record.hash) {
      await objects.remove(contentPath(root, record.key, pending.previousHash));
    }
    const committed = { ...meta, cursor, documents: meta.documents + Number(pending.created) };
    delete committed.pending;
    await objects.write(`${root}/meta.json`, encode(committed));

    verifiedCursors.set(root, cursor);
    return committed;
  }

  async function ready(root: string, initialize = false): Promise<Meta> {
    const path = `${root}/meta.json`;
    const meta = await json<Meta>(path);
    if (meta === null) {
      if (verifiedCursors.has(root) || (await objects.list(`${root}/`)).length) invalid(path);
      const empty: Meta = { version: format, createdAt: new Date().toISOString(), cursor: 0, documents: 0 };
      if (initialize) {
        // An authorized new account must not introduce v3 writes into a legacy namespace.
        // Existing accounts check only their own manifest on the normal read/write path.
        const accounts = new Set((await objects.list(`${accountPrefix}/`)).map((key) => key.split('/')[1]));
        for (const id of accounts) {
          if (!id || !/^[a-f0-9]{32}$/.test(id) || (await json<Meta>(`${accountPrefix}/${id}/meta.json`))?.version !== format)
            throw new StorageError(format === 4 ? LEGACY_STORE : 'Migrate existing accounts into a separate v3 namespace before adding an account');
        }
        await objects.write(path, encode(empty));
        verifiedCursors.set(root, 0);
      }
      return empty;
    }
    if (meta.version !== format)
      throw new StorageError(
        format === 4 ? LEGACY_STORE : `Unsupported ${path} format. Migrate the encrypted account into a separate v3 namespace before serving files.`,
      );
    if (
      typeof meta.createdAt !== 'string' ||
      !count(meta.cursor) ||
      !count(meta.documents) ||
      meta.documents > meta.cursor ||
      (meta.cursor > 0 && !meta.documents)
    )
      invalid(path);
    if (!('pending' in meta)) {
      if (verifiedCursors.get(root) !== meta.cursor) {
        if (meta.cursor) await readPage(root, meta, pageOf(meta.cursor));
        else if ((await objects.list(`${root}/documents/`)).length) invalid(path);
        verifiedCursors.set(root, meta.cursor);
      }
      return meta;
    }
    const pending = meta.pending;
    if (
      !pending ||
      !pending.record ||
      typeof pending.record.key !== 'string' ||
      typeof pending.created !== 'boolean' ||
      (pending.previousHash !== undefined && !/^[a-f0-9]{64}$/.test(pending.previousHash))
    )
      invalid(path);
    const record = checkRecord(pending.record, pending.record.key);
    if (!record.deleted) {
      const bodyPath = contentPath(root, record.key, record.hash);
      const bytes = await objects.read(bodyPath);
      if (!bytes) {
        // The process stopped after recording the intent and before storing the body.
        // Only the previous published header is safe to expose in that case.
        const current = await document(root, record.key);
        if ((current?.version ?? 0) !== record.version - 1 || current?.hash === record.hash) invalid(bodyPath);
        await objects.remove(`${bodyPath}.partial`);
        const previous = { ...meta };
        delete previous.pending;
        await objects.write(path, encode(previous));
        return previous;
      }
      if (bytes.length !== record.size || digest(bytes) !== record.hash) invalid(bodyPath);
    }
    return publish(root, meta, pending);
  }
  async function document(root: string, key: string) {
    const record = await json<DocumentHeader>(docPath(root, key));
    return record && checkRecord(record, key);
  }
  async function machines(root: string) {
    const path = `${root}/machines.json`;
    const records = (await json<Record<string, MachineRecord>>(path)) ?? {};
    if (typeof records !== 'object' || Array.isArray(records)) invalid(path);
    for (const [id, machine] of Object.entries(records)) {
      if (!machine || machine.id !== id || typeof machine.lastSeenAt !== 'string') invalid(path);
    }
    return records;
  }

  return {
    async handshake(machine: { id: string; name: string; platform: string; previousIds?: string[] }, id: string) {
      const root = account(id);
      await ready(root, true);
      const records = await machines(root);
      const timestamp = new Date().toISOString();
      // 同一台电脑换过 id 之后，旧记录只是它的历史，不该继续算作另一台机器：
      // 认领过来（沿用最早的 firstSeenAt）并从登记表里删掉。
      let firstSeenAt = records[machine.id]?.firstSeenAt ?? timestamp;
      const previousIds: string[] = [];
      for (const previous of machine.previousIds ?? []) {
        const old = records[previous];
        if (!old || previous === machine.id) continue;
        if (old.firstSeenAt < firstSeenAt) firstSeenAt = old.firstSeenAt;
        previousIds.push(previous);
        delete records[previous];
      }
      records[machine.id] = {
        ...machine,
        ...(previousIds.length ? { previousIds: [...new Set([...(records[machine.id]?.previousIds ?? []), ...previousIds])] } : {}),
        firstSeenAt,
        lastSeenAt: timestamp,
      };
      await objects.write(`${root}/machines.json`, encode(records));
    },
    async status(id: string) {
      const root = account(id);
      const meta = await ready(root);
      const { cursor, documents } = meta;
      return { cursor, documents, machines: Object.keys(await machines(root)).length };
    },
    async listChanges(id: string, since: number, limit: number) {
      const root = account(id);
      const meta = await ready(root);
      if (since > meta.cursor) throw new StorageError('服务器游标落后于本机检查点，拒绝同步');
      const entries: SyncChange[] = [];
      let cursor = Math.floor(since) + 1;
      while (cursor <= meta.cursor && entries.length < limit) {
        const page = pageOf(cursor);
        const changes = await readPage(root, meta, page);
        const offset = (cursor - 1) % PAGE_SIZE;
        const slice = changes.slice(offset, offset + limit - entries.length);
        entries.push(...slice);
        cursor += slice.length;
      }
      const nextCursor = entries.at(-1)?.cursor ?? since;
      return { entries, nextCursor, hasMore: nextCursor < meta.cursor };
    },
    async getDocument(id: string, key: string) {
      const root = account(id);
      await ready(root);
      const header = await document(root, key);
      if (!header) return null;
      if (header.deleted) return { header, bytes: Buffer.alloc(0) };
      const path = contentPath(root, key, header.hash);
      const bytes = cached?.path === path ? cached.bytes : await objects.read(path);
      if (!bytes || bytes.length !== header.size || (bytes !== cached?.bytes && digest(bytes) !== header.hash))
        invalid(path);
      cached = { path, bytes };
      return { header, bytes };
    },
    async putDocument(id: string, input: PutInput): Promise<PutOutcome> {
      if (input.size > maxBytes || (input.bytes?.length ?? 0) > maxBytes) {
        throw Object.assign(new Error('文档超过服务端上限'), { status: 413 });
      }
      const { bytes } = input;
      if (
        input.deleted
          ? input.size !== 0 || input.hash !== '' || bytes !== undefined
          : !bytes || bytes.length !== input.size || digest(bytes) !== input.hash
      ) {
        throw Object.assign(new Error('文档正文与 hash 或 size 不符'), { status: 400 });
      }
      const root = account(id);
      const meta = await ready(root, true);
      const current = await document(root, input.key);
      const record = makeRecord(input, input.baseVersion + 1);
      if ((current?.version ?? 0) !== input.baseVersion) {
        if (isDeepStrictEqual(record, current)) {
          return { ok: true, version: record.version, hash: record.hash };
        }
        return { ok: false, conflict: true, current };
      }
      const pending: Pending = { created: !current, record, previousHash: current?.hash || undefined };
      await objects.write(`${root}/meta.json`, encode({ ...meta, pending }));
      if (bytes) await objects.write(contentPath(root, input.key, input.hash), bytes);
      await publish(root, meta, pending);
      return { ok: true, version: record.version, hash: record.hash };
    },
  };
}
