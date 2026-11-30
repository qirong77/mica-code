/**
 * 多机同步的线格式与本地状态。
 *
 * 普通同步以 sealed-v3 传送密文；客户端转换为引擎的逻辑文档。
 */

/**
 * 一个可同步文件的类别。
 *
 * `session` 会被「正在跑的一轮」挡下；`asset` 是会话正文引用的图片，体积大、
 * 内容一旦写下就不再改，冲突时总是取更新的那一份；`config` 是配置，两边同时改
 * 是正常情况，需要按时间戳定胜负。
 */
export type SyncDocumentKind = 'session' | 'config' | 'asset';

/** A small host-owned config document; its cloud key is not a path under MICA_HOME. */
export type ManagedSyncDocument = {
  read(): Buffer | null;
  /** Compare the exported hash and apply under the same lock as local edits. */
  replace(bytes: Buffer | null, expectedHash: string | null): boolean;
  /** The base is the last confirmed cloud content, not the last local export. */
  merge(base: Buffer | null, local: Buffer | null, remote: Buffer | null): { bytes: Buffer | null; conflict: boolean };
};

/** 扫描本地目录得到的一份文件身份，不含正文。 */
export type SyncDocumentMeta = {
  /** POSIX 文档键：MICA_HOME 相对路径，或宿主明确提供的 `desktop/*.json`。 */
  key: string;
  kind: SyncDocumentKind;
  /** 明文的 sha256（hex）。内容没变就不必上传，这是省流量的唯一依据。 */
  hash: string;
  size: number;
  /**
   * 普通文件的冲突按内容时间戳判断：会话取 `updatedAt`，其余文件取 mtime。
   * 托管文档由宿主按已确认基线合并，不使用这个时间戳判断胜负。
   */
  updatedAt: string;
};

/** 协议层 content 是密文的 base64；引擎接收校验后的逻辑内容。墓碑无正文。 */
export type SyncDocumentRecord = SyncDocumentMeta & {
  version: number;
  machineId: string;
  deleted?: boolean;
  content?: string;
  /** v3 sealed transport proof; only the v3 client interprets it. */
  proof?: string;
};

/** `GET /v3/changes` 的一行。不含正文，客户端按需再取。 */
export type SyncChange = {
  cursor: number;
  key: string;
  kind: SyncDocumentKind;
  hash: string;
  version: number;
  updatedAt: string;
  machineId: string;
  deleted: boolean;
  proof?: string;
};

/**
 * 本机的同步游标与已应用版本。
 *
 * 存在 `$MICA_HOME/plugin-data/cloud-sync/sealed-v3-state.json`，属于插件私有数据、**不参与
 * 同步**：它记录的是「这台机器已经看到哪一步」，本身就是一台机器一份。
 */
export type SyncState = {
  version: 1;
  /** 已确认或已持久记录为待处理的服务端变更游标。 */
  cursor: number;
  machineId: string;
  serverUrl: string;
  spaceId: string;
  /** 每个文档键已核对的云端版本及本地指纹。未建立基线的本机缺失文件不会产生删除。 */
  documents: Record<string, SyncBaseline>;
  /** Latest unhandled change per key, independent of the account cursor. */
  pending?: Record<string, SyncPendingChange>;
  /**
   * 显式恢复意图：云端文档已经是墓碑，但本机要把这一份放回来。
   *
   * 只由人写（把备份复制回 `sessions/` 之后在 `sealed-v3-state.json` 里记一条），同步引擎
   * 读到它就以墓碑的版本为基础重新上传；上传成功后清掉。它挡住的是「自动复活」，
   * 不是「有意恢复」。
   */
  restore?: Record<string, boolean>;
  lastSyncAt?: string;
  lastError?: string;
};

export type SyncBaseline = {
  hash: string;
  version: number;
  updatedAt: string;
  size: number;
  mtimeMs: number;
  /** dev/inode/ctimeNs/mtimeNs/size. Older baselines without this field require one local hash. */
  signature?: string;
  /** Hash on disk when a local-only origin or plugin setting differs from the cloud copy. */
  localHash?: string;
  /** The local representation of a tombstone may retain machine-specific plugin switches. */
  deleted?: boolean;
  /** Where this copy was received from, not necessarily where it was created. */
  sourceMachineId?: string;
  /** Feed hint for an old recovery baseline, promoted only after checking the current file hash. */
  recoverySourceMachineId?: string;
  /** Last version actually seen in the account feed, which can lag a GET or CAS receipt. */
  feedVersion?: number;
  /** Session JSON digest with the optional creation-machine field omitted. */
  sessionDigest?: string;
  originMachineId?: string;
  /** Explicit creation machine retained on disk when the cloud representation omits it. */
  retainedOriginMachineId?: string;
  /** Base64 of the last confirmed cloud value for a managed document. */
  managedContent?: string;
};

export type SyncPendingChange = SyncChange & {
  /** Exact local hash already reconciled to win against this version. */
  pushHash?: string;
  /** Recheck current bytes even when this version was previously confirmed. */
  review?: boolean;
  /** CAS reported no current record. Verify by reading the key in the next pull phase. */
  checkMissing?: boolean;
  feedVersion?: number;
  /** Conflicting explicit creation machines require a new cloud version or a changed local copy. */
  blockedOriginHash?: string;
  /** Received this session for a missing local file. Survives a crash just after its atomic rename. */
  receivedFrom?: string;
  /** Retry this revision after increasing the local transfer limit. */
  requiredBytes?: number;
};

export function emptyState(input: { machineId: string; serverUrl: string; spaceId: string }): SyncState {
  return {
    version: 1,
    cursor: 0,
    machineId: input.machineId,
    serverUrl: input.serverUrl,
    spaceId: input.spaceId,
    documents: {},
  };
}

/** 一次同步的结果，给状态页与日志用。 */
export type SyncReport = {
  /** `pending` also covers an upload stopped by a concurrent cloud revision. */
  outcome: 'ok' | 'idle' | 'offline' | 'error' | 'pending';
  uploaded: number;
  downloaded: number;
  deleted: number;
  conflicts: number;
  skipped: number;
  /** True if at least one session was added, updated or removed locally. */
  sessionsChanged?: boolean;
  /** A host-managed non-session document was applied locally. */
  metadataChanged?: boolean;
  message?: string;
};

export function emptyReport(outcome: SyncReport['outcome'] = 'ok'): SyncReport {
  return { outcome, uploaded: 0, downloaded: 0, deleted: 0, conflicts: 0, skipped: 0 };
}
