/**
 * 多机同步的线格式与本地状态。
 *
 * 设计前提：服务端是一个**不可信的存储**。会话正文、配置里的 API key、插件口令
 * 都不以明文离开本机，服务端只看到「哪台机器、什么时候、哪个路径、多少字节」，
 * 正文是客户端加密后的密文。因此这里的 `ciphertext` 是唯一能读到内容的地方，
 * 类型名一律用 `sealed` 开头，避免有人顺手把 `plaintext` 传到网络层。
 */

/**
 * 一个可同步文件的类别。
 *
 * `session` 会被「正在跑的一轮」挡下；`asset` 是会话正文引用的图片，体积大、
 * 内容一旦写下就不再改，冲突时总是取更新的那一份；`config` 是配置，两边同时改
 * 是正常情况，需要按时间戳定胜负。
 */
export type SyncDocumentKind = 'session' | 'config' | 'asset';

/** 扫描本地目录得到的一份文件身份，不含正文。 */
export type SyncDocumentMeta = {
  /** 相对 MICA_HOME 的 posix 路径，例如 `sessions/01H….json`。 */
  key: string;
  kind: SyncDocumentKind;
  /** 明文的 sha256（hex）。内容没变就不必上传，这是省流量的唯一依据。 */
  hash: string;
  size: number;
  /**
   * 内容自己的时间戳：会话取 `updatedAt`，其余文件取 mtime。
   * 冲突时用它判断谁更新——不能用上传时间，否则「先上线的那台」永远赢。
   */
  updatedAt: string;
};

/** 服务端保存的一份文档。正文只有密文。 */
export type SyncDocumentRecord = SyncDocumentMeta & {
  version: number;
  machineId: string;
  deleted?: boolean;
  sealed?: {
    algorithm: 'aes-256-gcm';
    iv: string;
    tag: string;
    ciphertext: string;
  };
};

/** `GET /v1/changes` 的一行。不含正文，客户端按需再取。 */
export type SyncChange = {
  cursor: number;
  key: string;
  kind: SyncDocumentKind;
  hash: string;
  version: number;
  updatedAt: string;
  machineId: string;
  deleted: boolean;
};

/**
 * 本机的同步游标与已应用版本。
 *
 * 存在 `$MICA_HOME/plugin-data/cloud-sync/state.json`，属于插件私有数据、**不参与
 * 同步**：它记录的是「这台机器已经看到哪一步」，本身就是一台机器一份。
 */
export type SyncState = {
  version: 1;
  /** 已应用的服务端变更游标。 */
  cursor: number;
  machineId: string;
  serverUrl: string;
  spaceId: string;
  /**
   * key → 本机已知的服务端版本。缺一个就等于「服务端没有它」。
   *
   * 同时存 `size` / `mtimeMs`：扫描时用它判断这个文件自上次同步后有没有变过，
   * 没变就不再读一遍正文重算哈希（会话目录 861MB，每 30 秒全量哈希不可接受）。
   */
  documents: Record<string, { hash: string; version: number; updatedAt: string; size: number; mtimeMs: number }>;
  lastSyncAt?: string;
  lastError?: string;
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
  /** `ok` 跑完；`idle` 未配置或关闭；`offline` 连不上；`error` 出错。 */
  outcome: 'ok' | 'idle' | 'offline' | 'error';
  uploaded: number;
  downloaded: number;
  deleted: number;
  conflicts: number;
  skipped: number;
  /** 已经推送但服务端判定冲突、按 LWW 覆盖掉他人的次数。 */
  message?: string;
};

export function emptyReport(outcome: SyncReport['outcome'] = 'ok'): SyncReport {
  return { outcome, uploaded: 0, downloaded: 0, deleted: 0, conflicts: 0, skipped: 0 };
}
