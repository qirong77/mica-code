import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { accountIdFromToken } from '@packages/mica-sync/crypto.js';
import { createSyncStore, type PutInput } from './store.js';
import { createStoreClient, type StoreConfig } from './store-client.js';
import { createObjectSyncStore } from './object-store.js';
import { createUploadManager, type BeginUploadInput } from './uploads.js';
import { createRemoteRelay, parseRemoteFrameInput } from './remote.js';
import type { SyncDocumentKind } from '@packages/mica-sync/types.js';

/**
 * 同步服务的 HTTP 层。
 *
 * 它唯一的职责是把「令牌 → 账号目录」和「路径 → store 动作」接起来。内容对它是
 * 不透明的：会话正文与配置都是密文，所以这个进程被拿下也不等于会话泄露——能拿
 * 到的只有文件名、大小和时间。
 */
export type SyncServerOptions = {
  dataDirectory: string;
  service?: SyncService;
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
  const store = objects
    ? createObjectSyncStore(objects, options.maxDocumentBytes)
    : createSyncStore({ dataDirectory: options.dataDirectory, maxDocumentBytes: options.maxDocumentBytes });
  const uploads = createUploadManager({
    directory: join(options.dataDirectory, 'uploads'),
    ...(options.uploadTtlMs ? { ttlMs: options.uploadTtlMs } : {}),
  });
  const remote = createRemoteRelay();
  const maxBody = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const log = options.logger ?? (() => {});
  // 中断的上传会留下半截分片；清理放在定时器里，不占请求路径。
  const sweepTimer = setInterval(() => {
    try {
      if (service !== 'workspace') {
        const removed = uploads.sweep();
        if (removed > 0) log(`cleaned ${removed} stale upload(s)`);
      }
      if (service !== 'sync') remote.sweep();
    } catch {
      /* 清理失败不影响正在进行的上传 */
    }
  }, 30 * 60 * 1000);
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
      const status = typeof (error as { status?: unknown })?.status === 'number' ? (error as { status: number }).status : 500;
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
      sendJson(response, 200, { ok: true, auth: 'password', service });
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

    if (url.pathname === '/v1/handshake' && request.method === 'POST') {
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

    if (statusProbe) {
      const status = service === 'workspace' ? {} : await serialize(accountId, () => store.status(accountId));
      sendJson(response, 200, { ok: true, ...status });
      return;
    }

    if (url.pathname === '/v1/changes' && request.method === 'GET') {
      const since = Math.max(0, Number(url.searchParams.get('since') ?? 0) || 0);
      const limit = Math.min(500, Math.max(1, Math.floor(Number(url.searchParams.get('limit') ?? 200)) || 200));
      sendJson(response, 200, await serialize(accountId, () => store.listChanges(accountId, since, limit)));
      return;
    }

    if (url.pathname === '/v1/documents') {
      const key = url.searchParams.get('key') ?? '';
      if (request.method === 'GET') {
        if (!key) {
          sendJson(response, 400, { error: 'missing key' });
          return;
        }
        sendJson(response, 200, { document: await serialize(accountId, () => store.getDocument(accountId, key)) });
        return;
      }
      if (request.method === 'PUT' || request.method === 'DELETE') {
        const input = parsePut(await readJson(request, maxBody));
        if (!input) {
          sendJson(response, 400, { error: 'invalid document' });
          return;
        }
        if (request.method === 'DELETE') input.deleted = true;
        const outcome = await serialize(accountId, () => store.putDocument(accountId, input));
        sendJson(response, outcome.ok ? 200 : 409, outcome);
        return;
      }
    }

    /*
     * 分片读取：与分片上传对称。
     *
     * 单次 GET 一个 3–5MB 的会话，跨隧道时响应体会被截断——写有分片、读没有，
     * 是之前那条 45MB 实测暴露过的同一个限制。这里按 offset/length 切片，由
     * 调用方自己拼接。切出来的仍是密文，服务端依旧看不到明文。
     */
    if (url.pathname === '/v1/documents/chunk' && request.method === 'GET') {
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
        sendJson(response, 404, { error: 'not found' });
        return;
      }
      if (!record.sealed) {
        sendJson(response, 200, {
          key,
          kind: record.kind,
          hash: record.hash,
          size: record.size,
          updatedAt: record.updatedAt,
          version: record.version,
          machineId: record.machineId,
          total: 0,
          offset: 0,
          data: '',
        });
        return;
      }
      const ciphertext = record.sealed.ciphertext;
      const total = Buffer.byteLength(ciphertext, 'base64');
      const start = Math.floor(offset / 3) * 4;
      const end = Math.ceil(Math.min(total, offset + length) / 3) * 4;
      const bytes = Buffer.from(ciphertext.slice(start, end), 'base64');
      sendJson(response, 200, {
        key,
        kind: record.kind,
        updatedAt: record.updatedAt,
        machineId: record.machineId,
        version: record.version,
        hash: record.hash,
        size: record.size,
        algorithm: record.sealed.algorithm,
        iv: record.sealed.iv,
        tag: record.sealed.tag,
        total,
        offset,
        data: bytes.subarray(offset % 3, offset % 3 + length).toString('base64'),
      });
      return;
    }

    /*
     * 分片上传：大文档先登记、再逐片送、最后提交。
     *
     * 它存在的唯一理由是隧道——一次传 10MB 会断，256KB 一片则稳定。语义上它和
     * `PUT /v1/documents` 完全等价：提交时才真正入库，中途放弃不会留下半份文档。
     */
    const uploadMatch = /^\/v1\/uploads(?:\/([0-9a-f]+)(\/parts|\/commit)?)?$/.exec(url.pathname);
    if (uploadMatch) {
      const uploadId = uploadMatch[1];
      const action = uploadMatch[2];
      if (!uploadId && request.method === 'POST') {
        const body = (await readJson(request, maxBody)) as Record<string, unknown>;
        const meta = parseBegin(body);
        if (!meta) {
          sendJson(response, 400, { error: 'invalid upload' });
          return;
        }
        const started = uploads.begin(accountId, meta);
        sendJson(response, 200, { uploadId: started.uploadId, parts: started.parts });
        return;
      }
      if (uploadId && action === '/parts' && request.method === 'PUT') {
        const index = Number(url.searchParams.get('index') ?? '-1');
        const body = (await readJson(request, maxBody)) as { data?: unknown };
        if (typeof body.data !== 'string') {
          sendJson(response, 400, { error: 'invalid part' });
          return;
        }
        sendJson(response, 200, uploads.appendPart(accountId, uploadId, index, body.data));
        return;
      }
      // 同一片也允许用 GET 送：查询参数里带 data，形状与普通带参读取一致。
      if (uploadId && action === '/parts' && request.method === 'GET') {
        const index = Number(url.searchParams.get('index') ?? '-1');
        const data = fromBase64Url(url.searchParams.get('data') ?? '');
        if (!data) {
          sendJson(response, 400, { error: 'invalid part' });
          return;
        }
        sendJson(response, 200, uploads.appendPart(accountId, uploadId, index, data));
        return;
      }
      if (uploadId && action === '/commit' && request.method === 'POST') {
        const result = await serialize(accountId, async () => {
          // Receipt lookup, collection, publication, and finish are one
          // account transaction. A lost response can therefore be retried
          // without collecting the same ciphertext concurrently or publishing
          // the upload twice.
          const receipt = uploads.committed(accountId, uploadId);
          if (receipt) return { status: 200, body: receipt };
          const collected = uploads.collect(accountId, uploadId);
          if (!collected) return { status: 404, body: { error: '上传会话不存在或已过期' } };
          if (!collected.ok) {
            return { status: 409, body: { error: 'missing parts', missing: collected.missing } };
          }
          const meta = collected.meta;
          const input: PutInput = {
            key: meta.key,
            kind: meta.kind,
            hash: meta.hash,
            size: meta.size,
            updatedAt: meta.updatedAt,
            machineId: meta.machineId,
            baseVersion: meta.baseVersion,
            sealed: collected.sealed,
            force: meta.force,
          };
          const outcome = await store.putDocument(accountId, input);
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
      remote.unregisterDevice(accountId, decodeURIComponent(deviceMatch[1]!), url.searchParams.get('registrationId') ?? undefined);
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
        sendJson(
          response,
          200,
          await remote.pollFrames(accountId, { channelId, since, role, waitMs: 0 }),
        );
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

/** base64url → base64：查询串里 `+` 会被解成空格，所以统一走 url-safe 字母表。 */
function fromBase64Url(value: string): string {
  if (!value) return '';
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padding = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
  const candidate = normalized + padding;
  return /^[A-Za-z0-9+/]+={0,2}$/.test(candidate) ? candidate : '';
}

function headerOf(request: IncomingMessage, name: string): string | null {
  const value = request.headers[name];
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (Array.isArray(value) && value[0]) return value[0].trim();
  return null;
}

function readJson(request: IncomingMessage, limit: number): Promise<unknown> {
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
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch (error) {
        reject(error);
      }
    });
    request.on('error', reject);
  });
}

function parseMachine(value: unknown): { id: string; name: string; platform: string } | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(raw.id)) return null;
  return {
    id: raw.id,
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 120) : 'Mica machine',
    platform: typeof raw.platform === 'string' ? raw.platform.slice(0, 60) : 'unknown',
  };
}

function parsePut(value: unknown): PutInput | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.key !== 'string' || !raw.key.trim()) return null;
  // 路径安全由客户端与服务端各自校验一遍：服务端不能假设「另一方是守规矩的」。
  if (raw.key.startsWith('/') || raw.key.includes('..') || raw.key.includes('\\') || raw.key.length > 400) return null;
  if (typeof raw.kind !== 'string' || !KINDS.has(raw.kind as SyncDocumentKind)) return null;
  if (typeof raw.updatedAt !== 'string' || Number.isNaN(Date.parse(raw.updatedAt))) return null;
  if (typeof raw.machineId !== 'string' || !/^[0-9a-f-]{36}$/i.test(raw.machineId)) return null;
  if (raw.size !== undefined && (typeof raw.size !== 'number' || !Number.isSafeInteger(raw.size) || raw.size < 0)) return null;
  const deleted = raw.deleted === true;
  if (!deleted && typeof raw.hash !== 'string') return null;
  const sealed = raw.sealed;
  if (!deleted) {
    if (!sealed || typeof sealed !== 'object') return null;
    const envelope = sealed as Record<string, unknown>;
    if (envelope.algorithm !== 'aes-256-gcm') return null;
    if (typeof envelope.iv !== 'string' || typeof envelope.tag !== 'string' || typeof envelope.ciphertext !== 'string') {
      return null;
    }
  }
  return {
    key: raw.key,
    kind: raw.kind as SyncDocumentKind,
    hash: typeof raw.hash === 'string' ? raw.hash : '',
    size: typeof raw.size === 'number' && Number.isFinite(raw.size) ? raw.size : 0,
    updatedAt: raw.updatedAt,
    machineId: raw.machineId,
    baseVersion: typeof raw.baseVersion === 'number' ? raw.baseVersion : 0,
    force: raw.force === true,
    deleted,
    ...(!deleted && sealed ? { sealed: sealed as PutInput['sealed'] } : {}),
  };
}

/**
 * 分片上传的登记体：和 `parsePut` 用同一套 key / kind / machineId 校验，只是把
 * 密文换成了「分几片 + iv + tag」。分片是传输层的拆解，不能因此放宽任何一条
 * 路径规则——否则它就是绕过 `PUT /v1/documents` 校验的后门。
 */
function parseBegin(value: unknown): BeginUploadInput | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  if (raw.algorithm !== undefined && raw.algorithm !== 'aes-256-gcm') return null;
  if (typeof raw.iv !== 'string' || typeof raw.tag !== 'string') return null;
  const base = parsePut({
    ...raw,
    sealed: { algorithm: 'aes-256-gcm', iv: raw.iv, tag: raw.tag, ciphertext: '' },
  });
  if (!base) return null;
  const parts = typeof raw.parts === 'number' ? Math.floor(raw.parts) : 0;
  if (!Number.isInteger(parts) || parts <= 0 || parts > 100_000) return null;
  return {
    key: base.key,
    kind: base.kind,
    hash: base.hash,
    size: base.size,
    updatedAt: base.updatedAt,
    machineId: base.machineId,
    baseVersion: base.baseVersion,
    parts,
    algorithm: 'aes-256-gcm',
    iv: raw.iv,
    tag: raw.tag,
    force: base.force === true,
  };
}
