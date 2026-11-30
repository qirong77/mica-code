import { createHash } from 'node:crypto';
import type { SyncChange, SyncDocumentRecord } from '@packages/mica-sync/types.js';
import {
  DEFAULT_CONFLICT_HISTORY,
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
const INLINE_BYTES = 64 * 1024;
type Pending = { key: string; sha256: string; created: boolean; record?: SyncDocumentRecord };
export type Meta = {
  version: 2;
  createdAt: string;
  cursor: number;
  documents: number;
  pending?: Pending;
};
const encode = (value: unknown) => Buffer.from(`${JSON.stringify(value)}\n`);
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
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
function checkRecord(record: SyncDocumentRecord, key: string) {
  if (
    !validFields(record) ||
    record.key !== key ||
    !count(record.size) ||
    (record.deleted !== undefined && typeof record.deleted !== 'boolean') ||
    (!record.deleted &&
      (record.sealed?.algorithm !== 'aes-256-gcm' ||
        typeof record.sealed.iv !== 'string' ||
        typeof record.sealed.tag !== 'string' ||
        typeof record.sealed.ciphertext !== 'string'))
  )
    invalid(documentId(key));
  return record;
}

// The HTTP server serializes operations within an account. meta.json is the
// commit point. Every reader goes through ready(), including after an error in
// this same process. A durable intent can be replayed at every write boundary.
export function createObjectSyncStore(objects: StoreClient, maxBytes = DEFAULT_MAX_DOCUMENT_BYTES) {
  const verifiedCursors = new Map<string, number>();
  // One ciphertext shared by the incoming chunk requests, bounded by the
  // document size limit. Always check the published cursor before using it.
  let cached: { path: string; cursor: number; record: SyncDocumentRecord } | undefined;
  const account = (id: string) => {
    if (!/^[a-f0-9]{32}$/.test(id)) throw new Error('Invalid account id');
    return `accounts/${id}`;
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

  async function publish(
    root: string,
    meta: Meta,
    pending: Pending,
    prepared?: { bytes: Buffer; record: SyncDocumentRecord },
  ): Promise<Meta> {
    const path = docPath(root, pending.key);
    let bytes = prepared?.bytes;
    if (!bytes) {
      bytes = pending.record ? encode(pending.record) : ((await objects.read(`${root}/staged.json`)) ?? undefined);
      // Cleanup precedes the final meta write. If interrupted between them,
      // the verified canonical copy already contains exactly the staged bytes.
      bytes ??= (await objects.read(path)) ?? undefined;
    }
    if (!bytes || (!prepared && digest(bytes) !== pending.sha256)) invalid(path);
    const record = prepared?.record ?? checkRecord(decode<SyncDocumentRecord>(bytes, path), pending.key);
    const cursor = meta.cursor + 1;
    const page = pageOf(cursor);
    const entries = await readPage(root, meta, page, true);
    const change = makeChange(cursor, record);
    if (entries.at(-1)?.cursor === cursor) {
      if (JSON.stringify(entries.at(-1)) !== JSON.stringify(change)) invalid(pagePath(root, page));
    } else {
      await objects.write(path, bytes);
      entries.push(change);
      await objects.write(pagePath(root, page), encode(entries));
    }
    if (!pending.record) await objects.remove(`${root}/staged.json`);
    const committed = { ...meta, cursor, documents: meta.documents + Number(pending.created) };
    delete committed.pending;
    await objects.write(`${root}/meta.json`, encode(committed));
    cached = { path, cursor, record };
    verifiedCursors.set(root, cursor);
    return committed;
  }

  async function ready(root: string, initialize = false): Promise<Meta> {
    const path = `${root}/meta.json`;
    const meta = await json<Meta>(path);
    if (meta === null) {
      if (verifiedCursors.has(root) || (await objects.list(`${root}/`)).length) invalid(path);
      const empty: Meta = { version: 2, createdAt: new Date().toISOString(), cursor: 0, documents: 0 };
      if (initialize) {
        await objects.write(path, encode(empty));
        verifiedCursors.set(root, 0);
      }
      return empty;
    }
    if (meta.version !== 2)
      throw new StorageError(
        `Unsupported ${path} format. Stop the writer and run scripts/import-store.ts for v1 data.`,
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
      typeof pending.key !== 'string' ||
      typeof pending.created !== 'boolean' ||
      !/^[0-9a-f]{64}$/.test(pending.sha256)
    )
      invalid(path);
    return publish(root, meta, pending);
  }
  async function document(root: string, meta: Meta, key: string) {
    const path = docPath(root, key);
    if (cached?.path === path && cached.cursor === meta.cursor) return cached.record;
    const record = await json<SyncDocumentRecord>(path);
    if (record !== null) cached = { path, cursor: meta.cursor, record: checkRecord(record, key) };
    return record;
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
    async handshake(machine: { id: string; name: string; platform: string }, id: string) {
      const root = account(id);
      await ready(root, true);
      const records = await machines(root);
      const timestamp = new Date().toISOString();
      records[machine.id] = {
        ...machine,
        firstSeenAt: records[machine.id]?.firstSeenAt ?? timestamp,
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
      return document(root, await ready(root), key);
    },
    async putDocument(id: string, input: PutInput): Promise<PutOutcome> {
      if (input.size > maxBytes || (input.sealed?.ciphertext.length ?? 0) > 4 * Math.ceil(maxBytes / 3)) {
        throw Object.assign(new Error('文档超过服务端上限'), { status: 413 });
      }
      const root = account(id);
      const meta = await ready(root, true);
      const current = await document(root, meta, input.key);
      const record = makeRecord(input, input.baseVersion + 1);
      if ((current?.version ?? 0) !== input.baseVersion) {
        // The reply to an already published request may have been lost.
        if (current && current.version === record.version && JSON.stringify(record) === JSON.stringify(current)) {
          return { ok: true, version: record.version, hash: record.hash };
        }
        return { ok: false, conflict: true, current };
      }
      if (input.force && current?.sealed && current.hash !== input.hash) {
        const prefix = `${root}/conflicts/${documentId(input.key)}/`;
        const name = current.machineId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64);
        await objects.write(`${prefix}${current.version}-${name}.json`, encode(current));
        const history = (await objects.list(prefix)).filter((key) =>
          /^\d+-[\w.-]+\.json$/.test(key.slice(prefix.length)),
        );
        history.sort((a, b) => parseInt(b.slice(prefix.length)) - parseInt(a.slice(prefix.length)));
        for (const key of history.slice(DEFAULT_CONFLICT_HISTORY)) await objects.remove(key);
      }
      const bytes = encode(record);
      const pending: Pending = { key: input.key, sha256: digest(bytes), created: !current };
      if (bytes.length <= INLINE_BYTES) pending.record = record;
      else await objects.write(`${root}/staged.json`, bytes);
      await objects.write(`${root}/meta.json`, encode({ ...meta, pending }));
      await publish(root, meta, pending, { bytes, record });
      return { ok: true, version: record.version, hash: record.hash };
    },
  };
}
