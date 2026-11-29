import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { accountIdFromToken } from '@packages/mica-sync/crypto.js';
import { createSyncStore, type PutInput, type SyncStore } from './store.js';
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
  maxBodyBytes?: number;
  maxDocumentBytes?: number;
  logger?: (line: string) => void;
};

const TOKEN_HEADER = 'x-mica-sync-token';
const DEFAULT_MAX_BODY_BYTES = 96 * 1024 * 1024;
const KINDS = new Set<SyncDocumentKind>(['session', 'config', 'asset']);

export function createSyncServer(options: SyncServerOptions): { server: Server; store: SyncStore } {
  const store = createSyncStore({
    dataDirectory: options.dataDirectory,
    ...(options.maxDocumentBytes ? { maxDocumentBytes: options.maxDocumentBytes } : {}),
  });
  const maxBody = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const log = options.logger ?? (() => {});
  // store 是「读-改-写」：并发 PUT 同一份文档会让两个请求都基于同一个 current 版本，
  // 后写的那个覆盖掉前一个的版本号。请求级串行最简单，代价是同步天然是低频操作。
  let queue: Promise<unknown> = Promise.resolve();
  const serialize = <T>(task: () => T): Promise<T> => {
    const run = queue.then(task, task);
    queue = run.catch(() => {});
    return run;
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
    if (url.pathname === '/health') {
      sendJson(response, 200, { ok: true });
      return;
    }
    const token = headerOf(request, TOKEN_HEADER);
    if (!token) {
      sendJson(response, 401, { error: 'missing sync token' });
      return;
    }
    const accountId = accountIdFromToken(token);

    if (url.pathname === '/v1/handshake' && request.method === 'POST') {
      const body = await readJson(request, maxBody);
      const machine = parseMachine(body);
      if (!machine) {
        sendJson(response, 400, { error: 'invalid machine' });
        return;
      }
      await serialize(() => store.handshake(machine, accountId));
      sendJson(response, 200, { ok: true });
      return;
    }

    if (url.pathname === '/v1/status' && request.method === 'GET') {
      sendJson(response, 200, { ok: true, ...(await serialize(() => store.status(accountId))) });
      return;
    }

    if (url.pathname === '/v1/changes' && request.method === 'GET') {
      const since = Math.max(0, Number(url.searchParams.get('since') ?? 0) || 0);
      const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit') ?? 200) || 200));
      sendJson(response, 200, await serialize(() => store.listChanges(accountId, since, limit)));
      return;
    }

    if (url.pathname === '/v1/documents') {
      const key = url.searchParams.get('key') ?? '';
      if (request.method === 'GET') {
        if (!key) {
          sendJson(response, 400, { error: 'missing key' });
          return;
        }
        sendJson(response, 200, { document: await serialize(() => store.getDocument(accountId, key)) });
        return;
      }
      if (request.method === 'PUT' || request.method === 'DELETE') {
        const input = parsePut(await readJson(request, maxBody));
        if (!input) {
          sendJson(response, 400, { error: 'invalid document' });
          return;
        }
        if (request.method === 'DELETE') input.deleted = true;
        const outcome = await serialize(() => store.putDocument(accountId, input));
        sendJson(response, outcome.ok ? 200 : 409, outcome);
        return;
      }
    }

    sendJson(response, 404, { error: 'not found' });
  }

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
