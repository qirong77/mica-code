import { statSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { openDocument, sealDocument, sha256Hex } from './crypto.js';
import {
  classifyDocumentKey,
  DEFAULT_MAX_DOCUMENT_BYTES,
  documentExists,
  readDocument,
  removeDocument,
  resolveDocumentPath,
  scanDocuments,
  sessionIsRunning,
  writeDocument,
} from './documents.js';
import type { SyncClient, SyncHttpError } from './client.js';
import { emptyReport, type SyncDocumentRecord, type SyncReport, type SyncState } from './types.js';

/**
 * 一次同步 = 先把自己变过的推上去，再把别人变过的拉下来。
 *
 * 顺序不能反过来：先拉会把本机还没上传的修改当成「旧版本」覆盖掉。推完再拉，
 * 本机的改动已经在服务端，拉回来的变更列表里自己那条会被机器 id 过滤掉。
 */
export type SyncDeps = {
  home: string;
  state: SyncState;
  encryptionKey: Buffer;
  client: Pick<SyncClient, 'handshake' | 'listChanges' | 'getDocument' | 'pushDocument' | 'deleteDocument'>;
  machineId: string;
  machineName: string;
  platform?: string;
  maxDocumentBytes?: number;
  /** Recheck the local connection before transfer or a write to this machine. */
  checkActive?: () => void;
};

export type SyncOutcome = { state: SyncState; report: SyncReport };

/** 网络层失败与「服务端说不行」要分开：前者下次重试，后者要记下来给人看。 */
function isNetworkFailure(error: unknown): boolean {
  if (error instanceof Error && error.name === 'AbortError') return true;
  const status = (error as SyncHttpError | undefined)?.status;
  if (typeof status === 'number') return false;
  return error instanceof TypeError || (error instanceof Error && error.name === 'TimeoutError');
}

function isNewer(candidate: { updatedAt: string }, reference: { updatedAt: string }): boolean {
  // 相同时取服务端：否则两台机器会在「同一毫秒各写一次」时反复互相覆盖。
  return Date.parse(candidate.updatedAt) > Date.parse(reference.updatedAt);
}

export async function syncOnce(deps: SyncDeps): Promise<SyncOutcome> {
  const report = emptyReport();
  // 拷贝一份：中途失败时把已经完成的部分留下，下次不用重传一遍。
  const state: SyncState = { ...deps.state, documents: { ...deps.state.documents } };

  try {
    await deps.client.handshake({
      id: deps.machineId,
      name: deps.machineName,
      platform: deps.platform ?? `${process.platform}-${process.arch}`,
    });
  } catch (error) {
    report.outcome = isNetworkFailure(error) ? 'offline' : 'error';
    report.message = error instanceof Error ? error.message : String(error);
    return { state, report };
  }

  deps.checkActive?.();
  const { documents, skipped } = scanDocuments({
    home: deps.home,
    cache: state.documents,
    ...(deps.maxDocumentBytes ? { maxDocumentBytes: deps.maxDocumentBytes } : {}),
  });
  report.skipped = skipped.length;
  const localByKey = new Map(documents.map((document) => [document.key, document]));

  try {
    await pushChangedDocuments(deps, state, documents, report);
    await pushDeletions(deps, state, localByKey, report);
    await pullChanges(deps, state, localByKey, report);
    state.lastSyncAt = new Date().toISOString();
    state.lastError = undefined;
    report.outcome = 'ok';
  } catch (error) {
    if (isNetworkFailure(error)) {
      report.outcome = 'offline';
      report.message = error instanceof Error ? error.message : String(error);
    } else {
      report.outcome = 'error';
      report.message = error instanceof Error ? error.message : String(error);
    }
    state.lastError = report.message;
    // 已经推成功的部分仍然要记住，否则下一轮会重传一遍。
    state.lastSyncAt = new Date().toISOString();
  }
  return { state, report };
}

async function pushChangedDocuments(
  deps: SyncDeps,
  state: SyncState,
  documents: ReturnType<typeof scanDocuments>['documents'],
  report: SyncReport,
): Promise<void> {
  for (const document of documents) {
    const known = state.documents[document.key];
    if (known?.hash === document.hash) continue;
    deps.checkActive?.();
    const plaintext = readDocument(deps.home, document.key);
    const result = await deps.client.pushDocument({
      key: document.key,
      kind: document.kind,
      hash: document.hash,
      size: document.size,
      updatedAt: document.updatedAt,
      machineId: deps.machineId,
      baseVersion: known?.version ?? 0,
      sealed: sealDocument(plaintext, deps.encryptionKey, document.key),
    });
    if (result.ok) {
      state.documents[document.key] = {
        hash: document.hash,
        version: result.version,
        updatedAt: document.updatedAt,
        size: document.size,
        mtimeMs: document.mtimeMs,
      };
      report.uploaded += 1;
      continue;
    }
    const current = result.current;
    deps.checkActive?.();
    if (current && !current.deleted && current.hash === document.hash) {
      state.documents[document.key] = {
        hash: document.hash, version: current.version, updatedAt: current.updatedAt,
        size: document.size, mtimeMs: document.mtimeMs,
      };
      continue;
    }
    if (!current) {
      // 服务端说「你基于的版本不存在」：要么它被删了，要么本机状态被重置过。
      // 当作新建推一次，而不是卡在原地。
      const recreated = await deps.client.pushDocument({
        key: document.key,
        kind: document.kind,
        hash: document.hash,
        size: document.size,
        updatedAt: document.updatedAt,
        machineId: deps.machineId,
        baseVersion: 0,
        force: true,
        sealed: sealDocument(plaintext, deps.encryptionKey, document.key),
      });
      if (recreated.ok) {
        state.documents[document.key] = {
          hash: document.hash,
          version: recreated.version,
          updatedAt: document.updatedAt,
          size: document.size,
          mtimeMs: document.mtimeMs,
        };
        report.uploaded += 1;
      } else {
        report.skipped += 1;
      }
      continue;
    }
    if (!isNewer(document, current)) {
      /**
       * 服务端不旧于本地：接受服务端那一份。
       *
       * 时间戳相同也走这一支——两边的时间一样就等于「没有谁更新」，这时必须有一侧
       * 退让，否则两台机器会各推各的、每轮都互相覆盖一遍。固定让服务端赢是确定的，
       * 谁先写谁赢，且下一轮两边都稳定。
       */
      await applyRemote(deps, state, current, report);
      report.conflicts += 1;
      continue;
    }
    // 本地确实更新：覆盖服务端，但要带上服务端的当前版本号，否则永远推不上去。
    const forced = await deps.client.pushDocument({
      key: document.key,
      kind: document.kind,
      hash: document.hash,
      size: document.size,
      updatedAt: document.updatedAt,
      machineId: deps.machineId,
      baseVersion: current.version,
      force: true,
      sealed: sealDocument(plaintext, deps.encryptionKey, document.key),
    });
    if (forced.ok) {
      state.documents[document.key] = {
        hash: document.hash,
        version: forced.version,
        updatedAt: document.updatedAt,
        size: document.size,
        mtimeMs: document.mtimeMs,
      };
      report.uploaded += 1;
      report.conflicts += 1;
    } else {
      report.skipped += 1;
    }
  }
}

async function pushDeletions(
  deps: SyncDeps,
  state: SyncState,
  localByKey: Map<string, { hash: string }>,
  report: SyncReport,
): Promise<void> {
  for (const [key, known] of Object.entries(state.documents)) {
    if (!classifyDocumentKey(key)) continue;
    if (localByKey.has(key)) continue;
    // 只有确认文件真的不在了才当作删除：扫描会因为「正在跑」「读不了」「超限」
    // 把文件排除在外，把那些当成用户删除会误删另一台机器上的会话。
    if (documentExists(deps.home, key)) continue;
    deps.checkActive?.();
    const result = await deps.client.deleteDocument({
      key,
      kind: 'config',
      hash: '',
      size: 0,
      updatedAt: new Date().toISOString(),
      machineId: deps.machineId,
      baseVersion: known.version,
      deleted: true,
    });
    if (result.ok) {
      report.deleted += 1;
      delete state.documents[key];
      continue;
    }
    // 别的机器在这之后改过它：这一轮不删，下一轮会先把新版拉下来，再由用户决定。
    report.skipped += 1;
  }
}

async function pullChanges(
  deps: SyncDeps,
  state: SyncState,
  localByKey: Map<string, { hash: string }>,
  report: SyncReport,
): Promise<void> {
  for (let page = 0; page < 100; page += 1) {
    const batch = await deps.client.listChanges(state.cursor);
    for (const entry of batch.entries) {
      if (!classifyDocumentKey(entry.key)) continue;
      deps.checkActive?.();
      const known = state.documents[entry.key];
      if (!entry.deleted && known?.version === entry.version && known.hash === entry.hash) continue;
      if (entry.deleted) {
        if (known && localByKey.has(entry.key)) {
          const local = localByKey.get(entry.key)!;
          // 本机改过还没推上去：保留本机版本，下一轮 push 会把它救回来。
          if (local.hash !== known.hash) {
            report.skipped += 1;
            continue;
          }
          removeDocument(deps.home, entry.key);
          report.deleted += 1;
        }
        delete state.documents[entry.key];
        continue;
      }
      const local = localByKey.get(entry.key);
      if (local && known && local.hash !== known.hash) {
        // 本机有未上传的修改：这一轮先不碰，留给下一轮 push 做冲突判定。
        report.skipped += 1;
        continue;
      }
      const record = await deps.client.getDocument(entry.key);
      if (!record || record.deleted) continue;
      if (record.key !== entry.key) throw new Error('同步服务返回的文件与请求不符');
      const applied = await applyRemote(deps, state, record, report);
      if (applied) localByKey.set(entry.key, { hash: record.hash });
    }
    state.cursor = batch.nextCursor;
    if (!batch.hasMore) break;
  }
}

/** 把服务端的一份文档落到本机；返回是否真的写了。 */
async function applyRemote(
  deps: SyncDeps,
  state: SyncState,
  record: SyncDocumentRecord,
  report: SyncReport,
): Promise<boolean> {
  deps.checkActive?.();
  if (!record.sealed) {
    report.skipped += 1;
    return false;
  }
  // 服务端给的路径同样要过白名单：它是外部输入，不能因为「是服务端说的」就相信。
  if (classifyDocumentKey(record.key) === null) {
    report.skipped += 1;
    return false;
  }
  const maxBytes = deps.maxDocumentBytes ?? DEFAULT_MAX_DOCUMENT_BYTES;
  if (record.size > maxBytes) {
    report.skipped++;
    return false;
  }
  let plaintext = openDocument(record.sealed, deps.encryptionKey, record.key);
  // Stored data can contain the original bytes or a gzip member. A gzip attachment
  // whose digest already matches is the original file and must stay compressed.
  if (sha256Hex(plaintext) !== record.hash) {
    if (plaintext[0] !== 0x1f || plaintext[1] !== 0x8b) throw new Error(`校验和不一致：${record.key}`);
    plaintext = gunzipSync(plaintext, { maxOutputLength: maxBytes });
    if (sha256Hex(plaintext) !== record.hash) throw new Error(`校验和不一致：${record.key}`);
  }
  if (plaintext.length !== record.size) throw new Error(`文档长度不一致：${record.key}`);
  // 别把远端的「已完成」盖到本机正在跑的会话上：那一轮的现场会被换掉。
  if (sessionIsRunning(deps.home, record.key)) {
    report.skipped += 1;
    return false;
  }
  writeDocument(deps.home, record.key, plaintext);
  // 记下真实的 mtime：否则下一轮扫描会认为这个文件「没缓存」，把刚写下的
  // 几十 MB 会话重新哈希一遍。
  const stat = statSync(resolveDocumentPath(deps.home, record.key));
  state.documents[record.key] = {
    hash: record.hash,
    version: record.version,
    updatedAt: record.updatedAt,
    size: record.size,
    mtimeMs: stat.mtimeMs,
  };
  report.downloaded += 1;
  return true;
}
