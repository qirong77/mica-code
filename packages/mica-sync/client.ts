import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { SyncChange, SyncDocumentRecord } from './types.js';

// Divisible by three so the base64 read slices can be joined without re-encoding.
const DEFAULT_PART_BYTES = 255 * 1024;
const DEFAULT_COMMIT_TIMEOUT_MS = 120_000;
type ChunkPayload = Omit<SyncDocumentRecord, 'content'> & { offset: number; data: string };

export type SyncClientOptions = {
  serverUrl: string;
  token: string;
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  timeoutMs?: number;
  signal?: AbortSignal;
};

/** Keep a proxy path prefix and refuse URLs that would expose the derived credential. */
export function normalizeSyncServerUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error('请填写完整的服务器地址');
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) {
    throw new Error('服务器地址请使用 HTTPS，本机测试可以使用回环 HTTP 地址');
  }
  if (url.username || url.password || url.search || url.hash)
    throw new Error('服务器地址不能包含账号、密码、查询参数或片段');
  return url.href.replace(/\/+$/, '');
}

export type PushDocumentBody = {
  key: string;
  kind: SyncDocumentRecord['kind'];
  hash: string;
  size: number;
  updatedAt: string;
  machineId: string;
  baseVersion: number;
  deleted?: boolean;
  content?: string;
};

export type PushResult =
  | { ok: true; version: number; hash: string }
  | { ok: false; conflict: true; current: Omit<SyncDocumentRecord, 'content'> | null };

export type SyncClient = ReturnType<typeof import('./sealed-client.js').createSealedSyncClient>;

/** 给人看的等待预算：`30 秒` / `800 毫秒`。 */
export function budgetLabel(ms: number): string {
  return ms >= 1000 ? `${Math.round(ms / 1000)} 秒` : `${ms} 毫秒`;
}

export class SyncHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** 服务端返回的 JSON 正文：409 冲突时就是那条 `PushResult`。 */
    readonly payload?: unknown,
  ) {
    super(message);
    this.name = 'SyncHttpError';
  }
}

/**
 * 服务器在整个等待预算内一个字都没回。
 *
 * 与「被调用方取消」是两件事：取消是本地决定（停用、换凭据），不该报成故障；
 * 超时是服务端/链路的问题，要报出来，而且要说人话——`fetch` 只会给一句
 * `This operation was aborted`，谁也看不出发生了什么。
 */
export class SyncTimeoutError extends SyncHttpError {
  constructor(method: string, path: string, budget: number) {
    super(504, `服务器 ${budgetLabel(budget)}未响应（${method} ${path.split('?')[0]}）`);
    this.name = 'TimeoutError';
  }
}

/** Only the credential probe is exposed to the workspace launcher. */
export function createSyncClient(options: SyncClientOptions) {
  return { verifyPassword: createFileTransport(options, 'v3').verifyPassword };
}

/** Explicit migration/compatibility client. The desktop plugin does not import this symbol. */
export function createLegacySyncClient(options: SyncClientOptions) {
  return createFileTransport(options, 'v2');
}

/** Internal byte transport. Application callers use the sealed document facade. */
export function createFileTransport(options: SyncClientOptions, protocol: 'v2' | 'v3') {
  const base = normalizeSyncServerUrl(options.serverUrl);
  const doFetch = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 30_000;

  async function call<T>(path: string, init: RequestInit = {}, budget = timeoutMs): Promise<T> {
    const controller = new AbortController();
    // 只认自己这个计时器掐断的请求；调用方取消（`options.signal`）原样抛回去。
    let expired = false;
    const timer = setTimeout(() => {
      expired = true;
      controller.abort();
    }, budget);
    try {
      const response = await doFetch(`${base}${path}`, {
        ...init,
        redirect: 'error',
        signal: options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal,
        headers: {
          accept: 'application/json',
          ...(path === '/health' ? {} : { 'x-mica-sync-token': options.token }),
          ...(init.body ? { 'content-type': 'application/json' } : {}),
          ...init.headers,
        },
      });
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel();
        throw new SyncHttpError(response.status, '服务器拒绝了密码，请检查插件设置');
      }
      if (!response.ok) {
        const payload = (await response.json().catch(() => null)) as { error?: string } | null;
        const message = typeof payload?.error === 'string' ? payload.error : `HTTP ${response.status}`;
        throw new SyncHttpError(response.status, message, payload);
      }
      const text = await response.text();
      return (text ? JSON.parse(text) : {}) as T;
    } catch (error) {
      if (expired && !options.signal?.aborted) throw new SyncTimeoutError(init.method ?? 'GET', path, budget);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  // Transfer retries use a fixed read offset, upload identity or CAS baseline.
  async function retryTransfer<T>(request: () => Promise<T>, retryTimeout = false): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      options.signal?.throwIfAborted();
      try {
        return await request();
      } catch (error) {
        options.signal?.throwIfAborted();
        // 整轮预算内没有回音：控制类请求重试只是再等一个预算，留给下一轮；
        // 幂等的读（分片下载）例外——链路卡一下换个连接往往就过去了。
        if (error instanceof SyncTimeoutError && !retryTimeout) throw error;
        if (error instanceof SyncHttpError && error.status < 500 && ![408, 429].includes(error.status)) throw error;
        if (attempt >= 3) throw error;
        await delay(250 * 2 ** attempt, undefined, { signal: options.signal });
      }
    }
  }

  async function readChunked(key: string): Promise<SyncDocumentRecord | null> {
    const parts: string[] = [];
    const digest = createHash('sha256');
    let head: Omit<SyncDocumentRecord, 'content'> | undefined;
    let offset = 0;
    do {
      const query = new URLSearchParams({ key, offset: String(offset), length: String(DEFAULT_PART_BYTES) });
      let chunk: ChunkPayload;
      try {
        chunk = await retryTransfer(() => call<ChunkPayload>(`/${protocol}/documents/chunk?${query}`), true);
      } catch (error) {
        if (
          !offset &&
          error instanceof SyncHttpError &&
          error.status === 404 &&
          (error.payload as { code?: string } | null)?.code === 'document_not_found'
        )
          return null;
        throw error;
      }
      const { data, offset: receivedOffset, ...record } = chunk;
      if (
        receivedOffset !== offset ||
        record.key !== key ||
        !Number.isSafeInteger(record.size) ||
        record.size < 0 ||
        !Number.isSafeInteger(record.version) ||
        record.version < 1 ||
        (head && (head.version !== record.version || head.hash !== record.hash || head.size !== record.size))
      )
        throw new Error('分片与原文档版本或位置不一致，请重新读取');
      head ??= record;
      if (record.deleted) {
        if (offset || record.size || record.hash !== '' || data !== '') throw new Error('无效的文档墓碑');
        return head;
      }
      const piece = Buffer.from(data, 'base64');
      if (piece.length !== Math.min(DEFAULT_PART_BYTES, record.size - offset) || piece.toString('base64') !== data)
        throw new Error('文档分片长度不符');
      digest.update(piece);
      parts.push(data);
      offset += piece.length;
    } while (offset < head.size);
    if (digest.digest('hex') !== head.hash) throw new Error('文档哈希不符');
    return { ...head, content: parts.join('') };
  }

  return {
    async verifyPassword(service?: 'sync' | 'workspace' | 'combined', requireSealed = false): Promise<void> {
      const health = await call<{ ok?: boolean; auth?: string; service?: string; fileSync?: string }>('/health');
      if (health.ok !== true || health.auth !== 'password') {
        throw new Error('服务端尚未启用密码验证，请按插件配置文档更新服务');
      }
      if (service && health.service !== 'combined' && health.service !== service) {
        if (service === 'combined') throw new Error('请填写同时提供同步和工作区的服务器地址（combined）');
        throw new Error(`请填写${service === 'sync' ? '云同步' : '电脑工作区'}服务的地址`);
      }
      if (requireSealed && health.fileSync !== 'sealed-v3')
        throw new Error('服务器不支持 sealed-v3 加密文档同步，不会回退明文协议');
      try {
        const status = await call<{ ok?: boolean; fileSync?: string }>(requireSealed ? '/v3/status' : '/v1/status');
        if (requireSealed && status.fileSync !== 'sealed-v3') throw new Error('服务端未确认加密文档库');
        if (status.ok !== true) throw new Error('服务器未确认连接');
      } catch (error) {
        // `/health` 已经证明服务在线、密码也是这一套；`/v1/status` 要读存储，
        // 存储慢的时候不该把整台机器判成「连不上」（设备列表、切换设备都靠这一步）。
        // 密码真错了会在后面的业务请求上 401，不会漏过去。
        if (requireSealed || !(error instanceof SyncTimeoutError)) throw error;
      }
    },
    async handshake(machine: {
      id: string;
      name: string;
      platform: string;
      /** 这台电脑用过的旧身份：服务端据此把它们并进同一条机器记录。 */
      previousIds?: string[];
    }): Promise<void> {
      await call(`/${protocol}/handshake`, { method: 'POST', body: JSON.stringify(machine) });
    },
    async status(): Promise<{ ok: boolean; documents: number; machines: number; cursor: number; fileSync?: string }> {
      return call(`/${protocol}/status`);
    },
    async listChanges(
      since: number,
      limit = 200,
    ): Promise<{ entries: SyncChange[]; nextCursor: number; hasMore: boolean }> {
      return call(`/${protocol}/changes?since=${since}&limit=${limit}`);
    },
    getDocument: readChunked,
    async pushDocument(body: PushDocumentBody & { proof?: string }): Promise<PushResult> {
      if (body.deleted) return this.deleteDocument(body);
      if (body.size > DEFAULT_PART_BYTES) return this.pushDocumentChunked(body);
      return retryTransfer(() => pushOrConflict(`/${protocol}/documents`, { method: 'PUT', body: JSON.stringify(body) }));
    },
    async pushDocumentChunked(body: PushDocumentBody, partBytes = DEFAULT_PART_BYTES): Promise<PushResult> {
      if (body.deleted) return this.deleteDocument(body);
      if (!Number.isSafeInteger(partBytes) || partBytes <= 0 || partBytes > 4 * 1024 * 1024)
        throw new Error('无效的分片长度');
      const { content, ...meta } = body;
      if (typeof content !== 'string') throw new Error('缺少文档正文');
      if (content.length !== Math.ceil(meta.size / 3) * 4 || Buffer.byteLength(content, 'base64') !== meta.size)
        throw new Error('文档长度不符');
      const parts = Math.max(1, Math.ceil(meta.size / partBytes));
      const started = await retryTransfer(() =>
        call<{ uploadId: string; parts: number; missing: number[] }>(`/${protocol}/uploads`, {
          method: 'POST',
          body: JSON.stringify({ ...meta, parts, partBytes }),
        }),
      );
      if (
        !/^[a-f0-9]{32}$/.test(started.uploadId) ||
        started.parts !== parts ||
        !Array.isArray(started.missing) ||
        started.missing.some((index) => !Number.isSafeInteger(index) || index < 0 || index >= parts)
      )
        throw new Error('服务器未确认分片上传');
      for (const index of started.missing) {
        const start = index * partBytes;
        const end = Math.min(start + partBytes, meta.size);
        // Decode only a missing part. An arbitrary byte offset may start inside a base64 quartet.
        const encoded = content.slice(Math.floor(start / 3) * 4, Math.ceil(end / 3) * 4);
        const decoded = Buffer.from(encoded, 'base64');
        const chunk = decoded.subarray(start % 3, (start % 3) + end - start);
        if (chunk.length !== end - start || decoded.toString('base64') !== encoded) throw new Error('文档分片编码有误');
        await retryTransfer(async () => {
          const ack = await call<{ ok: boolean; received: number }>(
            `/${protocol}/uploads/${started.uploadId}/parts?index=${index}`,
            {
              method: 'PUT',
              headers: { 'content-type': 'application/octet-stream' },
              body: chunk,
            },
          );
          if (ack.ok !== true || ack.received !== index) throw new Error('服务器未确认收到该分片');
        });
      }
      return retryTransfer(() =>
        pushOrConflict(
          `/${protocol}/uploads/${started.uploadId}/commit`,
          { method: 'POST' },
          options.timeoutMs ?? DEFAULT_COMMIT_TIMEOUT_MS,
        ),
      );
    },
    async deleteDocument(body: PushDocumentBody): Promise<PushResult> {
      return retryTransfer(() => pushOrConflict(`/${protocol}/documents`, { method: 'DELETE', body: JSON.stringify(body) }));
    },
  };

  /**
   * 409 是协议的一部分（「你基于的版本已经变了」），不是失败：把它当成普通返回
   * 值交给调用方裁决。当成异常抛出会让「两台机器同时改一份配置」这条最正常的
   * 路径直接走进错误分支。
   */
  async function pushOrConflict(path: string, init: RequestInit, budget?: number): Promise<PushResult> {
    try {
      return await call<PushResult>(path, init, budget);
    } catch (error) {
      if (
        error instanceof SyncHttpError &&
        error.status === 409 &&
        (error.payload as { conflict?: boolean } | null)?.conflict === true
      ) {
        return error.payload as PushResult;
      }
      throw error;
    }
  }
}
