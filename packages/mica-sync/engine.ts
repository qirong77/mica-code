import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { acquireSessionTurnLease } from '@packages/mica-session/sessionStore.js';
import { sha256Hex } from './crypto.js';
import {
  checkDirectory,
  classifyDocumentKey,
  createDocumentTracker,
  DEFAULT_MAX_DOCUMENT_BYTES,
  DocumentChanged,
  documentKeys,
  fileIdentity,
  inspectDocument,
  readDocument,
  removeDocument,
  resolveDocumentPath,
  sharedPluginState,
  writeDocument,
  type LocalDocument,
} from './documents.js';
import type { PushResult, SyncClient } from './client.js';
import {
  emptyReport,
  type ManagedSyncDocument,
  type SyncBaseline,
  type SyncChange,
  type SyncDocumentKind,
  type SyncDocumentRecord,
  type SyncPendingChange,
  type SyncReport,
  type SyncState,
} from './types.js';

type Progress = { direction: 'pull' | 'push'; count: number };
type Batch = { sessionListChanged?: boolean };
export type SyncDeps = {
  home: string;
  state: SyncState;
  machineId: string;
  /**
   * 这个数据目录用过的旧身份。云端历史文档记着旧 id，不认这些 id 就会把本机自己写的
   * 会话当成「另一台电脑」：侧栏多一种颜色，本机还会把它的修改当外来冲突拦下来。
   */
  previousMachineIds?: string[];
  machineName: string;
  platform?: string;
  maxDocumentBytes?: number;
  client: Pick<SyncClient, 'handshake' | 'listChanges' | 'getDocument' | 'pushDocument' | 'deleteDocument'>;
  checkActive?: () => void;
  checkpoint?: (state: SyncState, batch?: Batch) => void | Promise<void>;
  progress?: (progress: Progress) => void;
  /** One tracker per active account. Close it when the plugin stops and invalidate it on account changes. */
  tracker?: ReturnType<typeof createDocumentTracker>;
  /** Explicit host exports in the reserved desktop/*.json namespace. */
  managedDocuments?: ReadonlyMap<string, ManagedSyncDocument>;
  /**
   * 用户此刻在看、或正在跑的会话文档键（`sessions/<id>.json`）。
   *
   * 首次同步要处理上千个文件，顺序决定「多久能看见刚写的东西」。这两类键提到最前面，
   * 其余仍按已有的最近改动优先。返回值只影响排序，不改变哪些键会被同步。
   */
  priority?: () => Iterable<string>;
};
export type SyncOutcome = { state: SyncState; report: SyncReport };

type Local = LocalDocument & { bytes?: Buffer };
type Metadata = Omit<SyncChange, 'cursor' | 'deleted'> & { deleted?: boolean };
const machinePattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const sessionId = (key: string) => key.slice('sessions/'.length, -'.json'.length);
const clean = (local: Local, base: SyncBaseline) => local.hash === (base.localHash ?? base.hash);
const emptyPlugins = sha256Hex(sharedPluginState(Buffer.from('{"disabled":[]}')));
const MAX_MANAGED_BYTES = 1024 * 1024;

function validateMeta(row: Metadata, kind: SyncDocumentKind | null) {
  if (
    kind !== row.kind ||
    !Number.isSafeInteger(row.version) ||
    row.version < 1 ||
    (row.deleted !== undefined && typeof row.deleted !== 'boolean') ||
    !Number.isFinite(Date.parse(row.updatedAt)) ||
    typeof row.machineId !== 'string' ||
    !row.machineId ||
    !(row.deleted ? row.hash === '' : /^[a-f0-9]{64}$/.test(row.hash))
  )
    throw new Error(`同步记录无效：${row.key}`);
}
function validateVersion(expected: Metadata, current: Metadata, kind: SyncDocumentKind | null) {
  validateMeta(current, kind);
  if (
    current.key !== expected.key ||
    current.version < expected.version ||
    (current.version === expected.version &&
      (current.hash !== expected.hash || !!current.deleted !== !!expected.deleted))
  )
    throw new Error(`同步记录与版本不符：${expected.key}`);
}
function body(record: SyncDocumentRecord, max: number) {
  if (
    !Number.isSafeInteger(record.size) ||
    record.size < 0 ||
    record.size > max ||
    typeof record.content !== 'string' ||
    record.content.length !== 4 * Math.ceil(record.size / 3)
  )
    throw new Error(`文档长度不符或超过上限：${record.key}`);
  const bytes = Buffer.from(record.content, 'base64');
  if (bytes.length !== record.size || sha256Hex(bytes) !== record.hash)
    throw new Error(`文档校验和不符：${record.key}`);
  return bytes;
}
function sessionFields(bytes: Buffer, key: string): Pick<SyncBaseline, 'originMachineId' | 'sessionDigest'> {
  let session;
  try {
    session = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error(`会话 JSON 无效：${key}`);
  }
  if (
    !session ||
    Array.isArray(session) ||
    typeof session !== 'object' ||
    ('id' in session && session.id !== sessionId(key))
  )
    throw new Error(`会话 ID 与文档键不符：${key}`);
  const origin = session.originMachineId;
  if (origin !== undefined && (typeof origin !== 'string' || !machinePattern.test(origin.trim())))
    throw new Error(`会话来源字段无效：${key}`);
  delete session.originMachineId;
  return {
    sessionDigest: sha256Hex(Buffer.from(JSON.stringify(session))),
    ...(origin ? { originMachineId: origin.trim() } : {}),
  };
}
function retainOrigin(bytes: Buffer, originMachineId: string) {
  const start = bytes.indexOf(0x7b) + 1;
  let firstKey = start;
  while ([0x20, 0x09, 0x0a, 0x0d].includes(bytes[firstKey]!)) firstKey++;
  const field = `"originMachineId":${JSON.stringify(originMachineId)}${bytes[firstKey] === 0x7d ? '' : ','}`;
  return Buffer.concat([bytes.subarray(0, start), Buffer.from(field), bytes.subarray(start)]);
}
function asPending(meta: Metadata, cursor: number): SyncPendingChange {
  const { key, kind, hash, version, updatedAt, machineId } = meta;
  return { key, kind, hash, version, updatedAt, machineId, deleted: !!meta.deleted, cursor };
}

/**
 * Save the losing history before the winning bytes replace it. Content-addressed names make replay idempotent.
 *
 * 云端墓碑删掉本机副本时也用这一份：被删掉的会话不该只活在别人的磁盘上，想找回来时
 * 还能从 `backups/cloud-sync-deleted/` 里捡回来。
 */
function backup(home: string, key: string, bytes: Buffer | null, version: number, bucket = 'cloud-sync-conflicts') {
  let dir = home;
  for (const part of ['backups', bucket, ...key.split('/')]) {
    dir = join(dir, part);
    if (!checkDirectory(dir)) mkdirSync(dir, { mode: 0o700 });
  }
  const target = join(dir, bytes ? `${sha256Hex(bytes)}.bak` : `v${version}.deleted`);
  const temp = join(dir, `.${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, bytes ?? '', { flag: 'wx', mode: 0o600 });
    renameSync(temp, target);
  } finally {
    rmSync(temp, { force: true });
  }
}

class SyncRound {
  readonly state: SyncState & { pending: Record<string, SyncPendingChange> };
  readonly report = emptyReport();
  readonly max: number;
  private readonly selfIds: Set<string>;
  private changes = 0;
  private lastCheckpoint = Date.now();
  private listChanged = false;
  private lastNotification = 0;
  private progressCounts = { pull: 0, push: 0 };
  private progressDirection?: Progress['direction'];
  private managed = new Map<string, ManagedSyncDocument>();
  constructor(private deps: SyncDeps) {
    this.max = deps.maxDocumentBytes ?? DEFAULT_MAX_DOCUMENT_BYTES;
    this.selfIds = new Set(
      [deps.machineId, ...(deps.previousMachineIds ?? [])].map((id) => id.trim().toLowerCase()).filter(Boolean),
    );
    this.state = { ...deps.state, documents: { ...deps.state.documents }, pending: { ...deps.state.pending } };
    for (const [key, document] of deps.managedDocuments ?? []) {
      if (!/^desktop\/[a-z][a-z0-9-]{0,60}\.json$/.test(key)) throw new Error(`无效的桌面同步文档键：${key}`);
      this.managed.set(key, document);
    }
  }
  private active() {
    this.deps.checkActive?.();
  }
  /** 同一个键一轮里可能被两条流各检查一次：跳过只算一项。 */
  private skipped = new Set<string>();
  private skip(key: string) {
    this.deps.tracker?.retry(key);
    if (this.skipped.has(key)) return;
    this.skipped.add(key);
    this.report.skipped++;
  }
  private progress(direction: Progress['direction'], completed = false) {
    if (completed) this.progressCounts[direction]++;
    if (completed || this.progressDirection !== direction)
      this.deps.progress?.({ direction, count: this.progressCounts[direction] });
    this.progressDirection = direction;
  }
  private async save(force = false, final = false) {
    this.active();
    const notify = this.listChanged && (final || Date.now() - this.lastNotification >= 500);
    if ((!this.changes && !notify) || (!force && this.changes < 16 && Date.now() - this.lastCheckpoint < 750)) return;
    if (this.deps.checkpoint) {
      const batch: Batch = {};
      if (notify && this.listChanged) batch.sessionListChanged = true;
      await this.deps.checkpoint(
        { ...this.state, documents: { ...this.state.documents }, pending: { ...this.state.pending } },
        batch,
      );
    }
    if (notify) {
      this.listChanged = false;
      this.lastNotification = Date.now();
    }
    this.changes = 0;
    this.lastCheckpoint = Date.now();
  }
  private remember(key: string, base: SyncBaseline) {
    this.state.documents[key] = base;
    this.changes++;
  }
  private acknowledge(
    row: Metadata,
    local?: Pick<Local, 'hash' | 'size' | 'mtimeMs' | 'signature'>,
    fields: Partial<SyncBaseline> = {},
  ) {
    this.remember(row.key, {
      version: row.version,
      hash: row.hash,
      updatedAt: row.updatedAt,
      feedVersion: this.state.pending[row.key]?.feedVersion ?? this.state.documents[row.key]?.feedVersion,
      size: local?.size ?? 0,
      mtimeMs: local?.mtimeMs ?? -1,
      signature: local?.signature,
      ...(row.deleted ? { deleted: true } : {}),
      ...(local && local.hash !== row.hash ? { localHash: local.hash } : {}),
      ...fields,
    });
    delete this.state.pending[row.key];
  }
  private noteLocalWrite(row: Metadata) {
    if (row.kind === 'session') this.report.sessionsChanged = this.listChanged = true;
  }
  /** 本机（含旧身份）写下的记录不是「别的电脑」：它既不染色，也不该被当外来冲突。 */
  private isSelf(machineId: string | undefined) {
    return !machineId || this.selfIds.has(machineId.trim().toLowerCase());
  }
  private sameOwner(a: string | undefined, b: string | undefined) {
    if (!a || !b) return false;
    return a.trim().toLowerCase() === b.trim().toLowerCase() || (this.isSelf(a) && this.isSelf(b));
  }
  private source(row: Metadata) {
    return row.kind === 'session' && machinePattern.test(row.machineId) && !this.isSelf(row.machineId)
      ? row.machineId
      : undefined;
  }
  private kind(key: string) {
    return this.managed.has(key) ? 'config' : classifyDocumentKey(key);
  }
  private limit(key: string) {
    return this.managed.has(key) ? Math.min(this.max, MAX_MANAGED_BYTES) : this.max;
  }
  private managedMeta(key: string, bytes: Buffer): Local {
    if (bytes.length > this.limit(key)) throw new Error(`桌面同步文档超过大小上限：${key}`);
    const hash = sha256Hex(bytes);
    const mtimeMs = Date.now();
    return { key, kind: 'config', hash, size: bytes.length, signature: hash, mtimeMs, updatedAt: new Date(mtimeMs).toISOString(), bytes };
  }
  private inspect(key: string) {
    const document = this.managed.get(key);
    if (document) {
      const bytes = document.read();
      return bytes ? this.managedMeta(key, bytes) : null;
    }
    return inspectDocument(this.deps.home, key, this.state.documents[key], this.max);
  }
  private identity(key: string) {
    const document = this.managed.get(key);
    if (!document) return fileIdentity(this.deps.home, key);
    const bytes = document.read();
    return bytes ? this.managedMeta(key, bytes).signature : null;
  }
  private managedBase(key: string) {
    const base = this.state.documents[key];
    if (base?.managedContent === undefined) return null;
    return body({ ...base, key, machineId: this.deps.machineId, kind: 'config', content: base.managedContent }, this.limit(key));
  }
  private reconcileManaged(record: Metadata, local: Local | null, remote: Buffer | null) {
    const key = record.key;
    const document = this.managed.get(key)!;
    const previous = local ? this.getBytes(local) : null;
    const { bytes, conflict } = document.merge(this.managedBase(key), previous, remote);
    const merged = bytes ? this.managedMeta(key, bytes) : null;
    if (conflict) {
      backup(this.deps.home, key, previous, record.version);
      backup(this.deps.home, key, remote, record.version);
    }
    if (merged?.hash !== local?.hash) {
      if (!document.replace(bytes, local?.hash ?? null)) throw new DocumentChanged(key);
      this.report.metadataChanged = true;
      if (merged) this.report.downloaded++;
      else this.report.deleted++;
    }
    if (conflict) this.report.conflicts++;
    // The cloud baseline is the downloaded value, not the union. If the next
    // upload loses a CAS, a deletion in the newer cloud version still counts.
    this.acknowledge(record, merged?.hash === record.hash ? merged : undefined, {
      ...(remote ? { managedContent: remote.toString('base64'), size: remote.length } : {}),
    });
  }
  private getBytes(local: Local) {
    return local.bytes ?? readDocument(this.deps.home, local.key, local.signature, this.max);
  }

  private async changesFeed() {
    for (let page = 0; page < 100; page++) {
      this.active();
      const since = this.state.cursor;
      const batch = await this.deps.client.listChanges(since);
      let cursor = since;
      const seen = new Map<string, number>();
      if (!Array.isArray(batch.entries) || typeof batch.hasMore !== 'boolean') throw new Error('同步变更页无效');
      for (const row of batch.entries) {
        if (row.cursor !== ++cursor || typeof row.deleted !== 'boolean' || typeof row.key !== 'string')
          throw new Error('同步变更游标不连续');
        const kind = this.kind(row.key);
        if (kind) {
          validateMeta(row, kind);
          const prior =
            seen.get(row.key) ??
            (since ? (this.state.pending[row.key]?.feedVersion ?? this.state.documents[row.key]?.feedVersion) : 0);
          if (prior && row.version <= prior) throw new Error(`变更日志的文档版本未前进：${row.key}`);
          const base = this.state.documents[row.key];
          if (
            base &&
            row.version === base.version &&
            (row.hash !== base.hash || row.deleted !== (base.deleted ?? base.hash === ''))
          ) {
            throw new Error(`已确认版本的内容发生变化：${row.key}`);
          }
          const pending = this.state.pending[row.key];
          if (pending && !pending.checkMissing && pending.version === row.version) validateVersion(pending, row, kind);
          seen.set(row.key, row.version);
        }
      }
      if (batch.nextCursor !== cursor || (batch.hasMore && cursor === since)) throw new Error('同步变更页游标无效');
      for (const row of batch.entries) {
        if (!this.kind(row.key)) continue;
        const base = this.state.documents[row.key];
        const pending = this.state.pending[row.key];
        if (base && row.version <= base.version) {
          // Recovered v1 baselines carry a verified cloud hash but no machine metadata.
          const recovered =
            !base.signature &&
            !base.sourceMachineId &&
            !base.localHash &&
            base.mtimeMs >= 0 &&
            !row.deleted &&
            row.version === base.version;
          this.remember(row.key, {
            ...base,
            feedVersion: row.version,
            recoverySourceMachineId: recovered ? this.source(row) : base.recoverySourceMachineId,
          });
          if (recovered && this.source(row)) this.deps.tracker?.retry(row.key);
          if (pending) this.state.pending[row.key] = { ...pending, feedVersion: row.version };
          continue;
        }
        const current = !pending || row.version > pending.version ? asPending(row, cursor) : pending;
        this.state.pending[row.key] = { ...current, feedVersion: row.version };
      }
      if (cursor !== since) {
        this.state.cursor = cursor;
        this.changes++;
        await this.save(true);
      }
      if (!batch.hasMore) return true;
    }
    return false;
  }

  /** An older client may have advanced the account cursor past a key it didn't understand. */
  private async discoverManaged() {
    const fetched = new Map<string, SyncDocumentRecord>();
    if (!this.deps.state.cursor) return fetched;
    for (const key of this.managed.keys()) {
      if (this.state.documents[key] || this.state.pending[key]) continue;
      this.active();
      const record = await this.deps.client.getDocument(key);
      this.active();
      if (!record) {
        // Record verified absence as version zero so idle rounds don't keep probing.
        this.remember(key, { version: 0, hash: '', size: 0, mtimeMs: -1, updatedAt: '', deleted: true });
        continue;
      }
      validateMeta(record, 'config');
      if (record.key !== key) throw new Error(`同步记录与文档键不符：${key}`);
      this.state.pending[key] = asPending(record, this.state.cursor);
      this.changes++;
      fetched.set(key, record);
    }
    return fetched;
  }

  /** Only the synchronous snapshot/replace section holds the same turn lease as the session writer. */
  private withLease(key: string, action: () => void) {
    this.active();
    if (classifyDocumentKey(key) !== 'session') {
      action();
      return;
    }
    const dir = dirname(resolveDocumentPath(this.deps.home, key));
    checkDirectory(join(dir, '.turn-locks'));
    const lease = acquireSessionTurnLease(sessionId(key), dir);
    if (!lease) throw new DocumentChanged(`会话正在使用：${key}`);
    try {
      action();
    } finally {
      lease.release();
    }
  }

  private async reconcile(entry: SyncPendingChange, fetched?: SyncDocumentRecord) {
    const key = entry.key;
    const managed = this.managed.has(key);
    const limit = this.limit(key);
    const base = this.state.documents[key];
    if (entry.requiredBytes && entry.requiredBytes > limit) {
      this.report.message = `远端文档超过本机同步大小上限：${key}`;
      this.skip(key);
      return;
    }
    const local = this.inspect(key);
    if (entry.pushHash && (!local || 'reason' in local || local.hash !== entry.pushHash)) {
      this.state.pending[key] = { ...entry, pushHash: undefined, review: true };
      this.changes++;
    }
    if (local && 'reason' in local) {
      this.skip(key);
      return;
    }
    if (entry.blockedOriginHash && entry.blockedOriginHash === (local?.hash ?? 'missing')) {
      this.report.message = `会话的创建机器不一致，请核对本机和备份中的记录：${key}`;
      this.skip(key);
      return;
    }
    if (entry.pushHash && local?.hash === entry.pushHash) return;
    if (!entry.review && !entry.pushHash && base && entry.hash === base.hash && entry.deleted === !!base.deleted) {
      this.remember(key, {
        ...base,
        version: entry.version,
        updatedAt: entry.updatedAt,
        feedVersion: entry.feedVersion ?? base.feedVersion,
      });
      delete this.state.pending[key];
      return;
    }
    if (!entry.review && !entry.checkMissing && !entry.deleted && local?.hash === entry.hash) {
      const fields = entry.kind === 'session' ? sessionFields(this.getBytes(local), key) : {};
      const trusted = base?.retainedOriginMachineId ?? base?.originMachineId;
      if (!trusted || this.sameOwner(trusted, fields.originMachineId)) {
        this.acknowledge(entry, local, {
          // 本机内容与云端一致时同样要记住「这是谁写的」：搬家后的副本、先落地后同步的
          // 文件都走这条路，漏了来源就会被侧栏当成本机会话。
          ...fields, sourceMachineId: entry.receivedFrom ?? base?.sourceMachineId ?? this.source(entry),
          ...(managed ? { managedContent: this.getBytes(local).toString('base64') } : {}),
        });
        if (entry.receivedFrom) this.noteLocalWrite(entry);
        return;
      }
    }
    if (!entry.checkMissing && entry.deleted && !local) {
      this.acknowledge(entry, undefined, { sourceMachineId: this.source(entry) });
      return;
    }

    this.active();
    // A lease is already held during startup/resume, before turnState is written. Avoid repeated large GETs.
    this.withLease(key, () => {});
    this.progress('pull');
    const record = fetched ?? await this.deps.client.getDocument(key);
    this.active();
    if (!record) throw new Error(`服务端缺少变更所指的文档：${key}`);
    if (entry.checkMissing) {
      validateMeta(record, this.kind(key));
      if (
        record.key !== key ||
        (base && (record.version < base.version || (record.version === base.version && record.hash !== base.hash)))
      )
        throw new Error(`同步记录与已确认版本不符：${key}`);
    } else validateVersion(entry, record, this.kind(key));
    if (record.deleted && (record.size !== 0 || record.content !== undefined)) throw new Error(`墓碑含有正文：${key}`);
    if (!record.deleted && Number.isSafeInteger(record.size) && record.size > limit) {
      this.state.pending[key] = {
        ...asPending(record, entry.cursor),
        feedVersion: entry.feedVersion,
        requiredBytes: record.size,
      };
      this.changes++;
      this.report.message = `远端文档超过本机同步大小上限：${key}`;
      this.skip(key);
      return;
    }
    const remoteBytes = record.deleted ? null : body(record, limit);
    if (!local && remoteBytes && this.source(record) && !entry.receivedFrom) {
      this.state.pending[key] = {
        ...asPending(record, entry.cursor),
        feedVersion: entry.feedVersion,
        receivedFrom: this.source(record),
      };
      this.changes++;
      await this.save(true);
    }
    this.progress('pull', true);
    this.active();
    if (managed) {
      if (this.identity(key) !== (local?.signature ?? null)) throw new DocumentChanged(key);
      this.reconcileManaged(record, local, remoteBytes);
      return;
    }
    this.withLease(key, () => {
      if (fileIdentity(this.deps.home, key) !== (local?.signature ?? null)) throw new DocumentChanged(key);
      const remoteFields = remoteBytes && record.kind === 'session' ? sessionFields(remoteBytes, key) : {};
      const localBytes = local ? this.getBytes(local) : null;
      const localFields = localBytes && record.kind === 'session' ? sessionFields(localBytes, key) : {};
      const trusted =
        base?.retainedOriginMachineId ??
        base?.originMachineId ??
        localFields.originMachineId ??
        remoteFields.originMachineId;
      if (
        trusted &&
        [localFields.originMachineId, remoteFields.originMachineId].some(
          (id) => id && !this.sameOwner(id, trusted),
        )
      ) {
        backup(this.deps.home, key, remoteBytes, record.version);
        this.state.pending[key] = {
          ...asPending(record, entry.cursor),
          feedVersion: entry.feedVersion,
          review: true,
          blockedOriginHash: local?.hash ?? 'missing',
        };
        this.report.conflicts++;
        this.report.message = `会话的创建机器不一致，请核对本机和备份中的记录：${key}`;
        this.changes++;
        return;
      }
      const remoteHash =
        remoteBytes && key === 'plugins-state.json' ? sha256Hex(sharedPluginState(remoteBytes)) : record.hash;
      if (local && !record.deleted && local.hash === remoteHash && (!trusted || !!localFields.originMachineId)) {
        this.acknowledge(record, local, { ...remoteFields, sourceMachineId: base?.sourceMachineId });
        return;
      }
      const originOnly =
        remoteFields.sessionDigest &&
        remoteFields.sessionDigest === localFields.sessionDigest &&
        !!remoteFields.originMachineId !== !!localFields.originMachineId;
      if (originOnly && localFields.originMachineId) {
        this.acknowledge(record, local!, {
          ...remoteFields,
          retainedOriginMachineId: localFields.originMachineId,
          sourceMachineId: base?.sourceMachineId,
        });
        return;
      }
      const unchangedCloud = base && record.hash === base.hash && !!record.deleted === !!base.deleted;
      if (!local && base && unchangedCloud && !record.deleted) {
        this.remember(key, {
          ...base,
          version: record.version,
          updatedAt: record.updatedAt,
          feedVersion: entry.feedVersion ?? base.feedVersion,
        });
        delete this.state.pending[key];
        return;
      }
      const dirty = local
        ? !(base && clean(local, base)) &&
          !(record.deleted && key === 'plugins-state.json' && local.hash === emptyPlugins)
        : !!base && !base.deleted;
      // 有意的恢复：本机把备份放回来了，别让墓碑在拉取阶段又删一遍，交给上传阶段。
      if (record.deleted && local && this.state.restore?.[key]) {
        this.state.pending[key] = {
          ...asPending(record, entry.cursor),
          feedVersion: entry.feedVersion,
          pushHash: local.hash,
        };
        this.changes++;
        return;
      }
      // 删除是全局意图，不会被一份「时间戳更新」的本机副本顶掉：离线期间改过、或者
      // 只是时钟更快的那一份，都只能进备份，不能在别的电脑上复活这条会话。
      const deletedElsewhere = !!record.deleted && !!local && !base?.deleted && !this.isSelf(record.machineId);
      const conflict = !originOnly && !deletedElsewhere && dirty && !unchangedCloud;
      const localWins =
        local &&
        !originOnly &&
        !record.deleted &&
        dirty &&
        (unchangedCloud || Date.parse(local.updatedAt) > Date.parse(record.updatedAt));
      if (conflict) {
        backup(this.deps.home, key, localWins ? remoteBytes : localBytes, record.version);
        this.report.conflicts++;
      }
      if (deletedElsewhere) {
        // 本机还有副本（可能带着没传上去的修改）：先整份存进删除备份，再从磁盘移除。
        backup(this.deps.home, key, localBytes, record.version, 'cloud-sync-deleted');
        this.report.message = `有 ${this.report.deleted + 1} 个会话在其它电脑上被删除，本机副本已移到 backups/cloud-sync-deleted/`;
      }
      if (localWins) {
        // The disk version is deliberately kept. Bind the CAS decision to these exact local bytes.
        let pushHash = local.hash;
        if (trusted && !localFields.originMachineId) {
          const patched = retainOrigin(localBytes!, trusted);
          writeDocument(this.deps.home, key, patched, local.signature);
          this.noteLocalWrite(record);
          pushHash = sha256Hex(patched);
        }
        this.state.pending[key] = { ...asPending(record, entry.cursor), feedVersion: entry.feedVersion, pushHash };
        this.changes++;
        return;
      }
      if (record.deleted) {
        if (local && removeDocument(this.deps.home, key, local.signature)) {
          this.report.deleted++;
          this.noteLocalWrite(record);
        }
        const retained = key === 'plugins-state.json' ? inspectDocument(this.deps.home, key) : null;
        this.acknowledge(
          record,
          retained && !('reason' in retained) && retained.hash === emptyPlugins ? retained : undefined,
          // 墓碑也记下是谁删的：本机删掉之后又把文件放回来是「重做」，别的电脑删的才拦住副本。
          { sourceMachineId: this.source(record) },
        );
        return;
      }
      const retainedOriginMachineId = !remoteFields.originMachineId ? trusted : undefined;
      const bytes = retainedOriginMachineId ? retainOrigin(remoteBytes!, retainedOriginMachineId) : remoteBytes!;
      const written = writeDocument(this.deps.home, key, bytes, local?.signature ?? null);
      this.acknowledge(
        record,
        {
          ...written,
          hash: retainedOriginMachineId ? sha256Hex(bytes) : remoteHash,
          size: key === 'plugins-state.json' ? sharedPluginState(bytes).length : bytes.length,
        },
        { ...remoteFields, retainedOriginMachineId, sourceMachineId: this.source(record) },
      );
      this.report.downloaded++;
      this.noteLocalWrite(record);
    });
  }
  private async pull(entry: SyncPendingChange, fetched?: SyncDocumentRecord) {
    try {
      await this.reconcile(entry, fetched);
    } catch (error) {
      if (!(error instanceof DocumentChanged)) throw error;
      this.skip(entry.key);
    }
    await this.save();
  }

  /** Resolve legacy/removed origin fields while downloads are still allowed. Keep only keys in the upload plan. */
  private async plan(keys: Iterable<string>) {
    const writes = new Map<string, string | null>();
    for (const key of keys) {
      if (!this.kind(key)) continue;
      const base = this.state.documents[key];
      const approved = this.state.pending[key]?.pushHash;
      if (!base && !approved) {
        // For brand-new keys there is no origin/baseline to reconcile. Read their bytes once, at send time.
        try {
          const identity = this.identity(key);
          if (identity) writes.set(key, identity);
        } catch {
          this.skip(key);
        }
        continue;
      }
      const local = this.inspect(key);
      if (approved && (!local || 'reason' in local || local.hash !== approved)) {
        this.state.pending[key] = { ...this.state.pending[key]!, pushHash: undefined, review: true };
        this.changes++;
        this.skip(key);
        continue;
      }
      if (local && 'reason' in local) {
        this.skip(key);
        continue;
      }
      if (!local) {
        const document = this.managed.get(key);
        if (document) {
          // A missing desktop store (e.g. a fresh runtime) isn't an explicit clear.
          const bytes = this.managedBase(key);
          if (bytes && !document.replace(bytes, null)) this.skip(key);
        } else if (base && !base.deleted && base.hash && base.mtimeMs >= 0) writes.set(key, null);
        continue;
      }
      // 墓碑之后又冒出来的会话副本（把旧文件复制回来、恢复错目录）：删除意图仍然有效，
      // 只有 `state.restore` 里明确写下的一次恢复才放行。这里就地清掉并留备份，
      // 不要再推一条墓碑——版本会一直涨，删除却没有任何新信息。
      // 自己删掉的会话在被自己放回来时是「重做一份」；只有**别的电脑**删掉的墓碑才挡副本。
      const foreignTombstone = Boolean(base?.deleted && base.sourceMachineId)
      if (foreignTombstone && local.kind === 'session' && !this.managed.has(key) && !this.state.restore?.[key]) {
        try {
          const bytes = this.getBytes(local);
          backup(this.deps.home, key, bytes, base.version, 'cloud-sync-deleted');
          this.withLease(key, () => removeDocument(this.deps.home, key, local.signature));
          this.report.deleted++;
          this.listChanged = this.report.sessionsChanged = true;
        } catch (error) {
          if (!(error instanceof DocumentChanged)) throw error;
          this.skip(key);
        }
        continue;
      }
      if (
        base &&
        (clean(local, base) || (key === 'plugins-state.json' && base.deleted && local.hash === emptyPlugins))
      ) {
        if (base.signature !== local.signature) {
          const fields =
            local.kind === 'session' && !base.localHash && local.bytes ? sessionFields(local.bytes, key) : {};
          this.remember(key, {
            ...base,
            ...fields,
            sourceMachineId:
              base.sourceMachineId ?? (local.hash === base.hash ? base.recoverySourceMachineId : undefined),
            recoverySourceMachineId: undefined,
            signature: local.signature,
            size: local.size,
            mtimeMs: local.mtimeMs,
            ...(base.deleted ? { localHash: local.hash } : {}),
          });
        }
        continue;
      }
      if (local.kind === 'session' && base && !base.deleted && !this.state.pending[key]?.pushHash) {
        const bytes = this.getBytes(local);
        const fields = sessionFields(bytes, key);
        const trusted = base.retainedOriginMachineId ?? base.originMachineId;
        const originConflict = trusted && fields.originMachineId && !this.sameOwner(trusted, fields.originMachineId);
        if (
          trusted &&
          !fields.originMachineId &&
          (base.retainedOriginMachineId || fields.sessionDigest !== base.sessionDigest)
        ) {
          const patched = retainOrigin(bytes, trusted);
          try {
            this.withLease(key, () => writeDocument(this.deps.home, key, patched, local.signature));
          } catch (error) {
            if (!(error instanceof DocumentChanged)) throw error;
            this.skip(key);
            continue;
          }
          this.listChanged = this.report.sessionsChanged = true;
          const next = this.inspect(key);
          if (!next || 'reason' in next || next.hash !== sha256Hex(patched)) {
            this.skip(key);
            continue;
          }
          if (base.sessionDigest === fields.sessionDigest) {
            this.remember(key, {
              ...base,
              localHash: next.hash,
              signature: next.signature,
              size: next.size,
              mtimeMs: next.mtimeMs,
            });
          } else writes.set(key, next.signature);
          continue;
        }
        if (
          !originConflict &&
          base.sessionDigest &&
          base.sessionDigest === fields.sessionDigest &&
          fields.originMachineId &&
          !base.originMachineId
        ) {
          this.remember(key, {
            ...base,
            retainedOriginMachineId: fields.originMachineId,
            signature: local.signature,
            localHash: local.hash,
            size: local.size,
            mtimeMs: local.mtimeMs,
          });
          continue;
        }
        if (
          originConflict ||
          !base.sessionDigest ||
          (base.sessionDigest === fields.sessionDigest && !fields.originMachineId && base.originMachineId)
        ) {
          const review = {
            key,
            kind: local.kind,
            hash: base.hash,
            version: base.version,
            updatedAt: base.updatedAt,
            machineId: base.sourceMachineId ?? this.deps.machineId,
            cursor: this.state.cursor,
            feedVersion: base.feedVersion,
            deleted: false,
            review: true,
          };
          this.state.pending[key] = review;
          this.changes++;
          await this.pull(review);
          if (!this.state.pending[key]?.pushHash) continue;
          writes.set(key, fileIdentity(this.deps.home, key));
          continue;
        }
      }
      writes.set(key, local.signature);
    }
    return writes;
  }

  private async upload(key: string, planned: string | null): Promise<boolean> {
    const base = this.state.documents[key];
    const approved = this.state.pending[key];
    const local = this.inspect(key);
    if (local && 'reason' in local) {
      this.skip(key);
      return !approved;
    }
    if ((local?.signature ?? null) !== planned) {
      this.skip(key);
      return !approved;
    }
    if (approved && local?.hash !== approved.pushHash) {
      this.skip(key);
      return false;
    }
    if (!approved && (local ? base && clean(local, base) : !base || base.deleted || base.mtimeMs < 0)) return true;
    const kind = this.kind(key)!;
    const version = approved?.version ?? base?.version ?? 0;
    let bytes: Buffer | undefined;
    this.active();
    try {
      this.withLease(key, () => {
        if (this.identity(key) !== (local?.signature ?? null)) throw new DocumentChanged(key);
        if (local) bytes = this.getBytes(local);
      });
    } catch (error) {
      if (!(error instanceof DocumentChanged)) throw error;
      this.skip(key);
      return !approved;
    }
    const request = {
      key,
      kind,
      machineId: this.deps.machineId,
      updatedAt: local?.updatedAt ?? new Date().toISOString(),
      baseVersion: version,
      size: bytes?.length ?? 0,
      hash: local?.bytes ? local.hash : bytes ? sha256Hex(bytes) : '',
    };
    if (local && request.hash !== local.hash) throw new DocumentChanged(key);
    const fields = bytes && kind === 'session' ? sessionFields(bytes, key) : {};
    this.progress('push');
    this.active();
    if (this.identity(key) !== planned) {
      this.skip(key);
      return !approved;
    }
    const result: PushResult = bytes
      ? await this.deps.client.pushDocument({ ...request, content: bytes.toString('base64') })
      : await this.deps.client.deleteDocument({ ...request, deleted: true });
    this.active();
    let remote: Metadata;
    if (result.ok) {
      if (result.hash !== request.hash || result.version !== version + 1) throw new Error(`同步写入回执无效：${key}`);
      remote = { ...request, version: result.version, deleted: !bytes };
      if (bytes) this.report.uploaded++;
      else this.report.deleted++;
    } else {
      const current = result.current;
      if (!current) {
        this.state.pending[key] = {
          ...asPending({ ...request, version: Math.max(1, version), deleted: !bytes }, this.state.cursor),
          review: true,
          checkMissing: true,
        };
        this.changes++;
        await this.save(true);
        return false;
      }
      if (current.key !== key || current.version <= version) throw new Error(`同步冲突缺少可核对的版本：${key}`);
      validateMeta(current, kind);
      if (current.hash !== request.hash || !!current.deleted !== !bytes) {
        this.state.pending[key] = { ...asPending(current, this.state.cursor), review: true };
        this.changes++;
        await this.save(true);
        return false;
      }
      if (current.size !== request.size) throw new Error(`同步回执的文档长度不符：${key}`);
      remote = current;
    }
    this.acknowledge(remote, local ?? undefined, {
      ...fields,
      // 上传撞上「内容已经一样」的 CAS 冲突时，这份文档其实是别人先写上去的：
      // 不把来源记下来，侧栏就会把它当成本机自己的会话（另一台电脑会看不到归属）。
      sourceMachineId: bytes ? base?.sourceMachineId ?? this.source(remote) : undefined,
      ...(bytes && this.managed.has(key) ? { managedContent: bytes.toString('base64') } : {}),
    });
    if (bytes && this.state.restore?.[key]) {
      // 恢复意图已经兑现，下一次再出现墓碑就该按删除处理。
      delete this.state.restore[key];
      this.changes++;
    }
    this.progress('push', true);
    await this.save(true);
    return true;
  }

  /** 本轮要检查的本机键：watcher 报过的变更，或（没有可信增量时）整份目录。 */
  private localKeys(changed: string[] | null) {
    const keys = changed
      ? new Set(changed)
      : new Set([...documentKeys(this.deps.home), ...Object.keys(this.state.documents)]);
    for (const key of Object.keys(this.state.pending)) if (this.kind(key)) keys.add(key);
    for (const key of this.managed.keys()) keys.add(key);
    return keys;
  }

  /** 用户正在看/正在跑的键排到最前，其余保持调用方给的顺序。 */
  private prioritize(keys: Iterable<string>): string[] {
    const list = [...keys];
    let hot: Set<string>;
    try {
      hot = new Set(this.deps.priority?.() ?? []);
    } catch {
      return list;
    }
    if (!hot.size) return list;
    const first: string[] = [];
    const rest: string[] = [];
    for (const key of list) (hot.has(key) ? first : rest).push(key);
    return [...first, ...rest];
  }

  /** 下载流：逐条核对远端变更。首次同步要拉很多文件，它慢不该拖住本机上传。 */
  private async downloadPhase(keys: string[], discovered?: Map<string, SyncDocumentRecord>) {
    for (const key of this.prioritize(keys)) {
      const entry = this.state.pending[key];
      // 上传流可能已经确认或替换了这条待处理记录。
      if (!entry) continue;
      await this.pull(entry, discovered?.get(key));
    }
  }

  /** 上传流：只碰本轮不下载的键——一条键同一时刻只交给一条流，CAS 基线才不会互相打架。 */
  private async uploadPhase(changed: string[] | null, downloading: ReadonlySet<string>) {
    const keys = this.localKeys(changed);
    for (const key of downloading) keys.delete(key);
    const writes = await this.plan(this.prioritize(keys));
    await this.save(true);
    for (const [key, planned] of writes) if (!(await this.upload(key, planned))) return;
  }

  private async transfer() {
    this.active();
    await this.deps.client.handshake({
      id: this.deps.machineId,
      name: this.deps.machineName,
      platform: this.deps.platform ?? `${process.platform}-${process.arch}`,
      previousIds: this.deps.previousMachineIds ?? [],
    });
    const caughtUp = await this.changesFeed();
    const discovered = caughtUp ? await this.discoverManaged() : undefined;
    const changed = this.deps.tracker?.take() ?? null;
    // 先同步最近动过的：正在跑的会话每轮都会改写，自然排在最前，用户能及时看到；
    // 很久没动静的会话慢慢补齐，不占住开头的几轮。
    const pendingKeys = Object.values(this.state.pending)
      .filter((entry) => this.kind(entry.key))
      .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))
      .map((entry) => entry.key);

    // 下载与上传并行：本机的会话与配置不必等云端全量拉取跑完才发出去。两条流各有
    // 自己的游标（云端变更日志 / 本机文件），唯一的交汇点是同一条键的 CAS 基线，
    // 所以本轮要下载的键一律留给下载流，上传流绕开它们。
    const downloading = new Set(pendingKeys);
    const [pulled, uploaded] = await Promise.allSettled([
      this.downloadPhase(pendingKeys, discovered),
      caughtUp ? this.uploadPhase(changed, downloading) : Promise.resolve(),
    ]);
    if (pulled.status === 'rejected') throw pulled.reason;
    if (uploaded.status === 'rejected') throw uploaded.reason;

    const blocked = () => Object.values(this.state.pending).some((entry) => this.kind(entry.key) && !entry.pushHash);
    let complete = caughtUp && !blocked();
    if (complete && pendingKeys.length) {
      // 第二轮补上刚拉下来的键：它们的落盘指纹与基线由下载流写定，得再看一眼本机。
      const keys = this.localKeys(changed);
      for (const key of pendingKeys) keys.add(key);
      const writes = await this.plan(this.prioritize(keys));
      await this.save(true);
      complete = !blocked();
      if (complete)
        for (const [key, planned] of writes) {
          if (!(await this.upload(key, planned))) {
            complete = false;
            break;
          }
        }
    }
    if (!complete) {
      this.report.outcome = 'pending';
      this.deps.tracker?.invalidate();
    } else if (
      !this.state.lastSyncAt ||
      this.state.lastError ||
      this.state.cursor !== this.deps.state.cursor ||
      this.progressDirection ||
      pendingKeys.length
    ) {
      this.state.lastSyncAt = new Date().toISOString();
      this.state.lastError = undefined;
      this.changes++;
    }
  }

  async run() {
    try {
      await this.transfer();
    } finally {
      await this.save(true, true);
    }
  }
}

export async function syncOnce(deps: SyncDeps): Promise<SyncOutcome> {
  const round = new SyncRound(deps);
  try {
    await round.run();
  } catch (error) {
    deps.tracker?.invalidate();
    round.report.outcome =
      error instanceof TypeError || (error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name))
        ? 'offline'
        : 'error';
    round.report.message = error instanceof Error ? error.message : String(error);
    round.state.lastError = round.report.message;
  }
  return { state: round.state, report: round.report };
}
