import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { accountIdFromToken } from '@packages/mica-sync/crypto.js';
import { createFileObjects, DEFAULT_MAX_DOCUMENT_BYTES, documentId, type PutInput } from './store.js';
import { createStoreClient, type StoreConfig } from './store-client.js';
import { createObjectSyncStore } from './object-store.js';
import { createUploadManager, MAX_PART_BYTES, type BeginUploadInput } from './uploads.js';
import { createRemoteRelay, parseRemoteFrameInput } from './remote.js';
import type { SyncDocumentKind } from '@packages/mica-sync/types.js';

export type SyncServerOptions = {
  dataDirectory: string;
  service?: SyncService;
  /** Offline legacy fixtures/tools only; the service entrypoint always serves sealed-v3. */
  legacyV2?: boolean;
  storeConfig?: StoreConfig;
  authFile?: string;
  maxBodyBytes?: number;
  maxDocumentBytes?: number;
  /** 分片上传超过这个时间没 commit 就清掉，默认 6 小时。 */
  uploadTtlMs?: number;
  logger?: (line: string) => void;
};

const TOKEN_HEADER = 'x-mica-sync-token';
const DEFAULT_MAX_BODY_BYTES = 96 * 1024 * 1024;
const KINDS = new Set<SyncDocumentKind>(['session', 'config', 'asset']);

export type SyncService = 'sync' | 'workspace' | 'combined';

export function parseSyncService(value: string = 'combined'): SyncService {
  if (value === 'sync' || value === 'workspace' || value === 'combined') return value;
  throw new Error('MICA_SYNC_SERVICE must be sync, workspace or combined');
}

export function createSyncServer(options: SyncServerOptions) {
  const service = parseSyncService(options.service);
  const authorizationFile = options.authFile ?? join(options.dataDirectory, 'authorized-accounts');
  const accountIds = readFileSync(authorizationFile, 'utf8').trim().split(/\r?\n/);
  if (accountIds.some((id) => !/^[0-9a-f]{32}$/.test(id))) {
    throw new Error(`Invalid account ID in ${authorizationFile}. Expected one 32-character lowercase hex ID per line.`);
  }
  const authorizedAccounts = new Set(accountIds);
  const objects = options.storeConfig && createStoreClient(options.storeConfig);
  const maxDocumentBytes = options.maxDocumentBytes ?? DEFAULT_MAX_DOCUMENT_BYTES;
  const sealed = !options.legacyV2;
  const prefix = sealed ? '/v3' : '/v2';
  const store = createObjectSyncStore(objects ?? createFileObjects(options.dataDirectory), maxDocumentBytes, sealed ? 4 : 3);
  const uploadScope = options.storeConfig
    ? documentId(`${new URL(options.storeConfig.url).origin}/${options.storeConfig.namespace}`)
    : 'file';
  const uploads = createUploadManager({
    directory: join(options.dataDirectory, sealed ? 'uploads-v3' : 'uploads-v2', uploadScope),
    ...(options.uploadTtlMs ? { ttlMs: options.uploadTtlMs } : {}),
  });
  const remote = createRemoteRelay();
  const maxBody = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const log = options.logger ?? (() => {});
  // 中断的上传会留下半截分片；清理放在定时器里，不占请求路径。
  const sweepTimer = setInterval(
    () => {
      try {
        if (service !== 'workspace') {
          const removed = uploads.sweep();
          if (removed > 0) log(`cleaned ${removed} stale upload(s)`);
        }
        if (service !== 'sync') remote.sweep();
      } catch {
        /* 清理失败不影响正在进行的上传 */
      }
    },
    30 * 60 * 1000,
  );
  sweepTimer.unref?.();
  // Serialize publication and recovery within an account. Unrelated accounts
  // and the workspace long polls can make progress during a tunnel retry.
  const queues = new Map<string, Promise<unknown>>();
  const serialize = async <T>(id: string, task: () => T | Promise<T>): Promise<T> => {
    const before = queues.get(id) ?? Promise.resolve();
    const run = before.then(task, task);
    queues.set(id, run);
    try {
      return await run;
    } finally {
      if (queues.get(id) === run) queues.delete(id);
    }
  };

  const server = createServer((request, response) => {
    void handle(request, response).catch((error) => {
      const status =
        typeof (error as { status?: unknown })?.status === 'number' ? (error as { status: number }).status : 500;
      if (status >= 500) log(`sync server error: ${error instanceof Error ? error.message : String(error)}`);
      const message = status === 413 ? '请求体过大' : error instanceof Error ? error.message : 'internal error';
      if (!response.headersSent) sendJson(response, status, { error: message });
      else response.end();
    });
  });

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (url.pathname === '/health' && request.method === 'GET') {
      if (objects) await objects.checkNamespace();
      sendJson(response, 200, { ok: true, auth: 'password', service, ...(sealed && service !== 'workspace' ? { fileSync: 'sealed-v3' } : {}) });
      return;
    }
    const remoteRoute = url.pathname.startsWith('/v1/remote/');
    const statusProbe = url.pathname === '/v1/status' && request.method === 'GET';
    if ((service === 'sync' && remoteRoute) || (service === 'workspace' && !remoteRoute && !statusProbe)) {
      sendJson(response, 404, { error: 'not found' });
      return;
    }
    const token = headerOf(request, TOKEN_HEADER);
    if (!token) {
      sendJson(response, 401, { error: 'missing sync token' });
      return;
    }
    const accountId = accountIdFromToken(token);
    if (!authorizedAccounts.has(accountId)) {
      sendJson(response, 401, { error: 'invalid sync token' });
      return;
    }

    if ((url.pathname.startsWith('/v1/') && !remoteRoute && !statusProbe) ||
        (sealed && url.pathname.startsWith('/v2/'))) {
      sendJson(response, 426, { error: '文件同步需要匹配服务端的加密协议，请更新客户端' });
      return;
    }

    if (url.pathname === `${prefix}/handshake` && request.method === 'POST') {
      const body = await readJson(request, maxBody);
      const machine = parseMachine(body);
      if (!machine) {
        sendJson(response, 400, { error: 'invalid machine' });
        return;
      }
      await serialize(accountId, () => store.handshake(machine, accountId));
      sendJson(response, 200, { ok: true });
      return;
    }

    if (statusProbe || (url.pathname === `${prefix}/status` && request.method === 'GET')) {
      const status = service === 'workspace' || (statusProbe && sealed) ? {} : await serialize(accountId, () => store.status(accountId));
      sendJson(response, 200, { ok: true, ...status, ...(sealed && !statusProbe ? { fileSync: 'sealed-v3' } : {}) });
      return;
    }

    if (url.pathname === `${prefix}/changes` && request.method === 'GET') {
      const since = Math.max(0, Number(url.searchParams.get('since') ?? 0) || 0);
      const limit = Math.min(500, Math.max(1, Math.floor(Number(url.searchParams.get('limit') ?? 200)) || 200));
      sendJson(response, 200, await serialize(accountId, () => store.listChanges(accountId, since, limit)));
      return;
    }

    if (url.pathname === `${prefix}/documents`) {
      const key = url.searchParams.get('key') ?? '';
      if (request.method === 'GET') {
        if (!key) {
          sendJson(response, 400, { error: 'missing key' });
          return;
        }
        const record = await serialize(accountId, () => store.getDocument(accountId, key));
        sendJson(response, 200, {
          document: record && {
            ...record.header,
            ...(record.header.deleted ? {} : { content: record.bytes.toString('base64') }),
          },
        });
        return;
      }
      if (request.method === 'PUT' || request.method === 'DELETE') {
        const input = parsePut(await readJson(request, maxBody), request.method === 'DELETE', sealed);
        if (!input) {
          sendJson(response, 400, { error: 'invalid document' });
          return;
        }
        const outcome = await serialize(accountId, () => store.putDocument(accountId, input));
        sendJson(response, outcome.ok ? 200 : 409, outcome);
        return;
      }
    }

    if (url.pathname === `${prefix}/documents/chunk` && request.method === 'GET') {
      const key = url.searchParams.get('key') ?? '';
      if (!key) {
        sendJson(response, 400, { error: 'missing key' });
        return;
      }
      const offset = Math.max(0, Number(url.searchParams.get('offset') ?? 0) || 0);
      const length = Math.min(
        512 * 1024,
        Math.max(1, Number(url.searchParams.get('length') ?? 256 * 1024) || 256 * 1024),
      );
      const record = await serialize(accountId, () => store.getDocument(accountId, key));
      if (!record) {
        sendJson(response, 404, { error: 'not found', code: 'document_not_found' });
        return;
      }
      sendJson(response, 200, {
        ...record.header,
        offset,
        data: record.bytes.subarray(offset, offset + length).toString('base64'),
      });
      return;
    }

    /*
     * 分片上传：大文档先登记、再逐片送、最后提交。
     *
     * 它存在的唯一理由是隧道——一次传 10MB 会断，256KB 一片则稳定。语义上它和
     * `PUT /v2/documents` 完全等价：提交时才真正入库，中途放弃不会留下半份文档。
     */
    const uploadMatch = url.pathname.startsWith(`${prefix}/`) && /^\/uploads(?:\/([0-9a-f]{32})(\/parts|\/commit)?)?$/.exec(url.pathname.slice(prefix.length));
    if (uploadMatch) {
      const uploadId = uploadMatch[1];
      const action = uploadMatch[2];
      if (!uploadId && request.method === 'POST') {
        const body = (await readJson(request, maxBody)) as Record<string, unknown>;
        const meta = parseBegin(body, sealed);
        if (!meta) {
          sendJson(response, 400, { error: 'invalid upload' });
          return;
        }
        if (meta.size > maxDocumentBytes) throw Object.assign(new Error('文档超过服务端上限'), { status: 413 });
        // Do not even stage a new upload against a legacy account manifest.
        if (sealed) await serialize(accountId, () => store.status(accountId));
        sendJson(response, 200, uploads.begin(accountId, meta));
        return;
      }
      if (uploadId && action === '/parts' && request.method === 'PUT') {
        const index = Number(url.searchParams.get('index') ?? '-1');
        if (request.headers['content-type'] !== 'application/octet-stream') {
          sendJson(response, 415, { error: '上传分片需要 application/octet-stream' });
          return;
        }
        const bytes = await readBytes(request, Math.min(maxBody, MAX_PART_BYTES));
        sendJson(response, 200, uploads.appendPart(accountId, uploadId, index, bytes));
        return;
      }
      if (uploadId && action === '/commit' && request.method === 'POST') {
        const result = await serialize(accountId, async () => {
          // Receipt lookup, collection, publication, and finish are one
          // account transaction. A lost response can therefore be retried
          // without collecting the same document concurrently or publishing
          // the upload twice.
          const receipt = uploads.committed(accountId, uploadId);
          if (receipt) return { status: 200, body: receipt };
          const collected = uploads.collect(accountId, uploadId);
          if (!collected) return { status: 404, body: { error: '上传会话不存在或已过期' } };
          if (!collected.ok) {
            return { status: 409, body: { error: 'missing parts', missing: collected.missing } };
          }
          const outcome = await store
            .putDocument(accountId, { ...collected.meta, bytes: collected.bytes })
            .catch((error) => {
              if (error.status === 400) uploads.discard(accountId, uploadId);
              throw error;
            });
          // Keep the parts until the durable Store publication succeeds. A
          // failed publication can then be retried with the same upload ID.
          if (outcome.ok) uploads.finish(accountId, uploadId, outcome);
          return { status: outcome.ok ? 200 : 409, body: outcome };
        });
        sendJson(response, result.status, result.body);
        return;
      }
    }

    /*
     * 远程会话中转。
     *
     * 和文件同步共用同一份令牌与账号隔离，但语义完全不同：这里没有「文件」，
     * 只有两个方向上的帧，正文是客户端加密后的字符串。服务端只做三件事——
     * 记设备在线、给帧编号、把帧挂到读请求上（长轮询）。
     *
     * 这些路由**不进 `serialize` 队列**：长轮询会挂住十几秒，排进那个「一次
     * 一个」的队列会把同步也一起堵死。
     */
    if (url.pathname === '/v1/remote/devices') {
      if (request.method === 'POST') {
        const body = (await readJson(request, maxBody)) as Record<string, unknown>;
        if (!body || (body.registrationId !== undefined && typeof body.registrationId !== 'string')) {
          sendJson(response, 400, { error: 'invalid device registration' });
          return;
        }
        sendJson(response, 200, {
          device: remote.registerDevice(accountId, {
            machineId: typeof body.machineId === 'string' ? body.machineId : '',
            name: typeof body.name === 'string' ? body.name : '',
            platform: typeof body.platform === 'string' ? body.platform : '',
            registrationId: body.registrationId,
          }),
        });
        return;
      }
      if (request.method === 'GET') {
        sendJson(response, 200, { devices: remote.listDevices(accountId) });
        return;
      }
    }

    const deviceMatch = /^\/v1\/remote\/devices\/([^/]+)$/.exec(url.pathname);
    if (deviceMatch && request.method === 'DELETE') {
      remote.unregisterDevice(
        accountId,
        decodeURIComponent(deviceMatch[1]!),
        url.searchParams.get('registrationId') ?? undefined,
      );
      sendJson(response, 200, { ok: true });
      return;
    }

    const heartbeatMatch = /^\/v1\/remote\/devices\/([^/]+)\/heartbeat$/.exec(url.pathname);
    if (heartbeatMatch && request.method === 'POST') {
      const found = remote.touchDevice(accountId, decodeURIComponent(heartbeatMatch[1]!));
      sendJson(response, found ? 200 : 404, found ? { ok: true } : { error: 'device not registered' });
      return;
    }

    if (url.pathname === '/v1/remote/channels') {
      if (request.method === 'POST') {
        const body = (await readJson(request, maxBody)) as Record<string, unknown>;
        const role = body.role === 'device' ? 'device' : body.role === 'controller' ? 'controller' : null;
        if (!role) {
          sendJson(response, 400, { error: 'invalid role' });
          return;
        }
        sendJson(
          response,
          200,
          remote.openChannel(accountId, {
            deviceId: typeof body.deviceId === 'string' ? body.deviceId : '',
            role,
            machineId: typeof body.machineId === 'string' ? body.machineId : '',
            ...(typeof body.controllerId === 'string' ? { controllerId: body.controllerId } : {}),
          }),
        );
        return;
      }
      if (request.method === 'GET') {
        // 执行端枚举同账号内连向它的控制端。
        sendJson(response, 200, {
          channels: remote.listChannels(accountId, url.searchParams.get('deviceId') ?? ''),
        });
        return;
      }
    }

    const channelMatch = /^\/v1\/remote\/channels\/([0-9a-f]+)(\/frames|\/close)?$/.exec(url.pathname);
    if (channelMatch) {
      const channelId = channelMatch[1]!;
      const action = channelMatch[2];
      if (!action && request.method === 'GET') {
        // 通道元信息：控制端打开页面时先读一次，不必先发一帧。
        const since = Math.max(0, Number(url.searchParams.get('since') ?? 0) || 0);
        const role = url.searchParams.get('role') === 'device' ? 'device' : 'controller';
        sendJson(response, 200, await remote.pollFrames(accountId, { channelId, since, role, waitMs: 0 }));
        return;
      }
      if (action === '/frames' && request.method === 'POST') {
        const body = (await readJson(request, maxBody)) as { frame?: unknown };
        const frame = parseRemoteFrameInput(body.frame);
        if (!frame) {
          sendJson(response, 400, { error: 'invalid frame' });
          return;
        }
        sendJson(response, 200, remote.appendFrame(accountId, channelId, frame));
        return;
      }
      if (action === '/frames' && request.method === 'GET') {
        const since = Math.max(0, Number(url.searchParams.get('since') ?? 0) || 0);
        const waitMs = Math.min(25_000, Math.max(0, Number(url.searchParams.get('wait') ?? 0) || 0));
        const role = url.searchParams.get('role') === 'device' ? 'device' : 'controller';
        // 客户端断开（关页面、切网络）时立刻放掉挂着的读请求，别把通道钉在死连接上。
        const aborter = new AbortController();
        response.on('close', () => aborter.abort());
        const result = await remote.pollFrames(accountId, {
          channelId,
          since,
          role,
          waitMs,
          signal: aborter.signal,
        });
        // 长轮询期间连接可能已经断了，此时写响应会抛 ERR_STREAM_DESTROYED。
        if (!response.writableEnded && !response.destroyed) sendJson(response, 200, result);
        return;
      }
      if (action === '/close' && request.method === 'POST') {
        await readJson(request, maxBody);
        remote.closeChannel(accountId, channelId);
        sendJson(response, 200, { ok: true });
        return;
      }
    }

    sendJson(response, 404, { error: 'not found' });
  }

  server.on('close', () => clearInterval(sweepTimer));
  return { server, store };
}

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  response.end(body);
}

function headerOf(request: IncomingMessage, name: string): string | null {
  const value = request.headers[name];
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (Array.isArray(value) && value[0]) return value[0].trim();
  return null;
}

function readBytes(request: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(request.headers['content-length'] ?? 0);
    if (declared > limit) {
      // 声明了长度就先判：不必把几十 MB 收完才知道要拒绝。
      request.resume();
      reject(Object.assign(new Error('请求体过大'), { status: 413 }));
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let rejected = false;
    request.on('data', (chunk: Buffer) => {
      if (rejected) return;
      size += chunk.length;
      if (size > limit) {
        rejected = true;
        chunks.length = 0;
        // 不能 destroy：连接一断客户端就收不到 413，只会看到「连接被重置」。
        // 继续把剩余数据读掉（丢弃），让响应还能写出去。
        request.resume();
        reject(Object.assign(new Error('请求体过大'), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      if (rejected) return;
      resolve(Buffer.concat(chunks, size));
    });
    request.on('error', reject);
  });
}

async function readJson(request: IncomingMessage, limit: number): Promise<unknown> {
  const bytes = await readBytes(request, limit);
  try {
    return JSON.parse(bytes.toString('utf8') || '{}');
  } catch {
    throw Object.assign(new Error('invalid JSON'), { status: 400 });
  }
}

function parseMachine(value: unknown): { id: string; name: string; platform: string; previousIds: string[] } | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const id = raw.id;
  if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) return null;
  return {
    id,
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 120) : 'Mica machine',
    platform: typeof raw.platform === 'string' ? raw.platform.slice(0, 60) : 'unknown',
    // 旧身份是这台电脑自己的历史，服务端只在登记表里把它们并进当前记录。
    previousIds: Array.isArray(raw.previousIds)
      ? raw.previousIds
          .filter((id): id is string => typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id))
          .map((id) => id.toLowerCase())
          .filter((previous) => previous !== id.toLowerCase())
          .slice(0, 32)
      : [],
  };
}

function parseHeader(value: unknown, deleted: boolean, sealed: boolean): PutInput | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.key !== 'string' || !raw.key.trim()) return null;
  // 路径安全由客户端与服务端各自校验一遍：服务端不能假设「另一方是守规矩的」。
  if (raw.key.startsWith('/') || raw.key.includes('..') || raw.key.includes('\\') || raw.key.length > 400) return null;
  if (typeof raw.kind !== 'string' || !KINDS.has(raw.kind as SyncDocumentKind)) return null;
  if (typeof raw.updatedAt !== 'string' || Number.isNaN(Date.parse(raw.updatedAt))) return null;
  if (typeof raw.machineId !== 'string' || !/^[0-9a-f-]{36}$/i.test(raw.machineId)) return null;
  if (
    (sealed
      ? deleted
        ? 'proof' in raw
        : typeof raw.proof !== 'string' || raw.proof.length !== 80 || !/^[A-Za-z0-9+/]+$/.test(raw.proof)
      : 'proof' in raw) ||
    'force' in raw ||
    'sealed' in raw ||
    'algorithm' in raw ||
    'iv' in raw ||
    'tag' in raw ||
    (raw.deleted !== undefined && raw.deleted !== deleted)
  )
    return null;
  if (
    typeof raw.size !== 'number' ||
    !Number.isSafeInteger(raw.size) ||
    raw.size < 0 ||
    typeof raw.baseVersion !== 'number' ||
    !Number.isSafeInteger(raw.baseVersion) ||
    raw.baseVersion < 0
  )
    return null;
  if (sealed && !deleted && raw.size < 28) return null;
  if (typeof raw.hash !== 'string' || (deleted ? raw.hash !== '' || raw.size !== 0 : !/^[a-f0-9]{64}$/.test(raw.hash)))
    return null;
  return {
    ...(sealed && !deleted ? { proof: raw.proof as string } : {}),
    key: raw.key,
    kind: raw.kind as SyncDocumentKind,
    hash: raw.hash,
    size: raw.size,
    updatedAt: raw.updatedAt,
    machineId: raw.machineId,
    baseVersion: raw.baseVersion,
    ...(deleted ? { deleted: true } : {}),
  };
}

function parsePut(value: unknown, deleted: boolean, sealed: boolean): PutInput | null {
  const header = parseHeader(value, deleted, sealed);
  if (!header) return null;
  const { content } = value as Record<string, unknown>;
  if (deleted) return content === undefined ? header : null;
  if (typeof content !== 'string' || content.length !== Math.ceil(header.size / 3) * 4) return null;
  const bytes = Buffer.from(content, 'base64');
  if (bytes.toString('base64') !== content) return null;
  return { ...header, bytes };
}

function parseBegin(value: unknown, sealed: boolean): BeginUploadInput | null {
  const header = parseHeader(value, false, sealed);
  if (!header) return null;
  const { parts, partBytes, content } = value as Record<string, unknown>;
  if (
    content !== undefined ||
    typeof partBytes !== 'number' ||
    !Number.isSafeInteger(partBytes) ||
    partBytes < 1 ||
    partBytes > MAX_PART_BYTES ||
    typeof parts !== 'number' ||
    parts !== Math.max(1, Math.ceil(header.size / partBytes)) ||
    parts > 100_000
  )
    return null;
  return { ...header, parts, partBytes };
}
