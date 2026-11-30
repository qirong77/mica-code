import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { SyncChange, SyncDocumentKind, SyncDocumentRecord } from '@packages/mica-sync/types.js';

/**
 * 服务端的落盘布局。
 *
 * 一个账号一个目录，账号由「口令 + 空间名」派生，服务端不保存口令本身。文档按
 * key 的哈希命名——key 里可能有路径分隔符和大小写差异，直接拿它当文件名在某些
 * 文件系统上会撞车；真正给人看的 key 存在 JSON 里。
 *
 * 变更日志是只增的行文件：游标就是行号，客户端靠它回答「我还有哪些没见过」。
 * 它不参与解密，所以服务端可以在完全不懂内容的情况下维护同步关系。
 */
export type MachineRecord = {
  id: string;
  name: string;
  platform: string;
  firstSeenAt: string;
  lastSeenAt: string;
};

/**
 * `cursor` 是**账号级**单调计数器，和文档自己的 `version` 不是一回事。
 *
 * 早期把 `version` 直接当游标写过：同一账号里两份文档都从 1 开始，变更日志里就
 * 出现两条 cursor=1 的记录，第二台机器拉到 1 之后就再也看不见另一份文档的更新
 * ——静默丢数据，而且是最容易漏测的那一类。
 */
type Meta = { version: 1; createdAt: string; cursor: number };

export type PutInput = {
  key: string;
  kind: SyncDocumentKind;
  hash: string;
  size: number;
  updatedAt: string;
  machineId: string;
  baseVersion: number;
  deleted?: boolean;
  sealed?: SyncDocumentRecord['sealed'];
  /**
   * 客户端已经看过冲突、明确要求覆盖。只有这时服务端才把被覆盖的那一份留成
   * 冲突副本——普通编辑（基线版本对得上）不算冲突，不必每改一次存一份历史。
   */
  force?: boolean;
};

export type PutOutcome =
  | { ok: true; version: number; hash: string }
  | { ok: false; conflict: true; current: SyncDocumentRecord | null };

export type SyncStoreOptions = {
  dataDirectory: string;
  /** 单份文档上限，防一个跑飞的客户端把盘写满。 */
  maxDocumentBytes?: number;
  /** 每个 key 保留多少份冲突副本。 */
  conflictHistory?: number;
  now?: () => Date;
};

export const DEFAULT_MAX_DOCUMENT_BYTES = 128 * 1024 * 1024;
export const DEFAULT_CONFLICT_HISTORY = 5;

export function createSyncStore(options: SyncStoreOptions) {
  const root = options.dataDirectory;
  const maxBytes = options.maxDocumentBytes ?? DEFAULT_MAX_DOCUMENT_BYTES;
  const conflictHistory = options.conflictHistory ?? DEFAULT_CONFLICT_HISTORY;
  const now = options.now ?? (() => new Date());

  const accountDirectory = (accountId: string) => join(root, 'accounts', safeName(accountId));
  const documentsDirectory = (accountId: string) => join(accountDirectory(accountId), 'documents');
  const documentPath = (accountId: string, key: string) =>
    join(documentsDirectory(accountId), `${documentId(key)}.json`);
  const changesPath = (accountId: string) => join(accountDirectory(accountId), 'changes.jsonl');
  const metaPath = (accountId: string) => join(accountDirectory(accountId), 'meta.json');
  const machinesPath = (accountId: string) => join(accountDirectory(accountId), 'machines.json');

  function readText(path: string): string | null {
    try {
      return readFileSync(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  function readJson<T>(path: string): T | null {
    const text = readText(path);
    if (text === null) return null;
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Invalid sync data at ${path}`);
    return value as T;
  }

  function writeJson(path: string, value: unknown): void {
    mkdirSync(dirname(path), { recursive: true });
    const temp = `${path}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(temp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
    renameSync(temp, path);
  }

  function ensureAccount(accountId: string): Meta {
    const meta = readJson<Meta>(metaPath(accountId));
    if (meta) return meta;
    const created: Meta = { version: 1, createdAt: now().toISOString(), cursor: 0 };
    writeJson(metaPath(accountId), created);
    mkdirSync(documentsDirectory(accountId), { recursive: true });
    return created;
  }

  /**
   * 下一个全局游标。以内存缓存为准，启动时从日志最后一行续上：游标只需要在
   * 一次进程生命周期内单调，重启后接着最后一条继续即可。
   */
  const cursors = new Map<string, number>();
  function nextCursor(accountId: string): number {
    let current = cursors.get(accountId);
    if (current === undefined) {
      const changes = readChanges(accountId);
      current = changes.at(-1)?.cursor ?? 0;
    }
    const next = current + 1;
    cursors.set(accountId, next);
    return next;
  }

  function readChanges(accountId: string): SyncChange[] {
    const lines = (readText(changesPath(accountId)) ?? '').split('\n');
    const entries: SyncChange[] = [];
    for (const line of lines) {
      if (line.trim()) entries.push(JSON.parse(line) as SyncChange);
    }
    return entries;
  }

  function appendChange(accountId: string, cursor: number, record: SyncDocumentRecord): void {
    mkdirSync(accountDirectory(accountId), { recursive: true });
    const entry = makeChange(cursor, record);
    writeFileSync(changesPath(accountId), `${JSON.stringify(entry)}\n`, { flag: 'a', mode: 0o600 });
  }

  function saveConflictCopy(accountId: string, record: SyncDocumentRecord): void {
    if (!record.sealed) return;
    const directory = join(accountDirectory(accountId), 'conflicts', documentId(record.key));
    mkdirSync(directory, { recursive: true });
    const file = join(directory, `${record.version}-${safeName(record.machineId)}.json`);
    writeFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    // 只保留最近几份：冲突副本是「万一要看一眼」的保险，不是版本库。
    try {
      const files = readdirSync(directory).sort();
      for (const stale of files.slice(0, Math.max(0, files.length - conflictHistory))) {
        rmSync(join(directory, stale), { force: true });
      }
    } catch {
      /* 清理失败不影响正确性 */
    }
  }

  return {
    ensureAccount,

    handshake(machine: { id: string; name: string; platform: string }, accountId: string): void {
      ensureAccount(accountId);
      const machines = readJson<Record<string, MachineRecord>>(machinesPath(accountId)) ?? {};
      const existing = machines[machine.id];
      const timestamp = now().toISOString();
      machines[machine.id] = {
        id: machine.id,
        name: machine.name,
        platform: machine.platform,
        firstSeenAt: existing?.firstSeenAt ?? timestamp,
        lastSeenAt: timestamp,
      };
      writeJson(machinesPath(accountId), machines);
    },

    machines(accountId: string): MachineRecord[] {
      const machines = readJson<Record<string, MachineRecord>>(machinesPath(accountId)) ?? {};
      return Object.values(machines).sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
    },

    status(accountId: string): { documents: number; machines: number; cursor: number } {
      ensureAccount(accountId);
      const changes = readChanges(accountId);
      return {
        documents: new Set(changes.map((entry) => entry.key)).size,
        machines: Object.keys(readJson<Record<string, MachineRecord>>(machinesPath(accountId)) ?? {}).length,
        cursor: changes.at(-1)?.cursor ?? 0,
      };
    },

    listChanges(
      accountId: string,
      since: number,
      limit: number,
    ): { entries: SyncChange[]; nextCursor: number; hasMore: boolean } {
      const changes = readChanges(accountId);
      const pending = changes.filter((entry) => entry.cursor > since);
      const entries = pending.slice(0, limit);
      const nextCursor = entries.at(-1)?.cursor ?? since;
      return { entries, nextCursor, hasMore: pending.length > entries.length };
    },

    getDocument(accountId: string, key: string): SyncDocumentRecord | null {
      return readJson<SyncDocumentRecord>(documentPath(accountId, key));
    },

    putDocument(accountId: string, input: PutInput): PutOutcome {
      if (input.size > maxBytes) throw Object.assign(new Error('文档超过服务端上限'), { status: 413 });
      ensureAccount(accountId);
      const current = readJson<SyncDocumentRecord>(documentPath(accountId, input.key));
      const currentVersion = current?.version ?? 0;
      if (input.baseVersion !== currentVersion) {
        // 版本对不上就一律交回客户端裁决：服务端不知道谁的时钟可信，也不该替用户
        // 决定「谁的时间更新」。它只保证一件事——没经过客户端确认的覆盖不会发生。
        return { ok: false, conflict: true, current: current ?? null };
      }
      if (input.force && current && current.hash !== input.hash) saveConflictCopy(accountId, current);
      const version = currentVersion + 1;
      const record = makeRecord(input, version);
      writeJson(documentPath(accountId, input.key), record);
      appendChange(accountId, nextCursor(accountId), record);
      return { ok: true, version, hash: record.hash };
    },

    /** 仅测试与运维用：直接读某个 key 的当前记录（`getDocument` 已经是它）。 */
    cursorOf(accountId: string): number {
      return cursors.get(accountId) ?? readChanges(accountId).at(-1)?.cursor ?? 0;
    },
  };
}

export type SyncStore = ReturnType<typeof createSyncStore>;

function safeName(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64) || 'default';
}

export function documentId(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 32);
}

export function makeRecord(input: PutInput, version: number): SyncDocumentRecord {
  return {
    key: input.key,
    kind: input.kind,
    hash: input.deleted ? '' : input.hash,
    size: input.deleted ? 0 : input.size,
    updatedAt: input.updatedAt,
    version,
    machineId: input.machineId,
    ...(input.deleted ? { deleted: true as const } : {}),
    ...(!input.deleted && input.sealed ? { sealed: input.sealed } : {}),
  };
}

export function makeChange(cursor: number, record: SyncDocumentRecord): SyncChange {
  const { key, kind, hash, version, updatedAt, machineId } = record;
  return { cursor, key, kind, hash, version, updatedAt, machineId, deleted: record.deleted === true };
}
