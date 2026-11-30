import type { SyncChange, SyncDocumentRecord } from './types.js';

/**
 * 单片密文字符数。256KB 的 base64 约 350KB 请求体，落在隧道稳定区间内；再大
 * 就会踩到「单次 >1MB 断开」的坑，再小则请求数暴涨、每次握手的开销占主导。
 */
const DEFAULT_PART_BYTES = 256 * 1024;

/** `GET /v1/documents/chunk` 的一份切片。 */
type ChunkPayload = {
  key: string;
  kind: SyncDocumentRecord['kind'];
  hash: string;
  size: number;
  updatedAt: string;
  version: number;
  machineId: string;
  algorithm?: 'aes-256-gcm';
  iv?: string;
  tag?: string;
  total: number;
  data: string;
};

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const step = 0x8000;
  for (let index = 0; index < bytes.length; index += step) {
    binary += String.fromCharCode(...bytes.subarray(index, index + step));
  }
  return btoa(binary);
}

/**
 * 服务端的 HTTP 契约。
 *
 * 只有六个动作：注册、拉变更列表、取一份正文、推一份正文、删一份、看状态。没有
 * 「按条件搜索」之类的接口——同步只需要回答「我这台机器还没见过的有哪些」，
 * 多一个查询能力就多一份要让服务端理解内容的压力。
 */
export type SyncClientOptions = {
  serverUrl: string;
  token: string;
  fetchImpl?: typeof fetch;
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
  if (url.username || url.password || url.search || url.hash) throw new Error('服务器地址不能包含账号、密码、查询参数或片段');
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
  sealed?: SyncDocumentRecord['sealed'];
  force?: boolean;
};

export type PushResult =
  | { ok: true; version: number; hash: string }
  | { ok: false; conflict: true; current: SyncDocumentRecord | null };

export type SyncClient = ReturnType<typeof createSyncClient>;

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

export function createSyncClient(options: SyncClientOptions) {
  const base = normalizeSyncServerUrl(options.serverUrl);
  const doFetch = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 30_000;

  async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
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
        throw new SyncHttpError(response.status, '服务器拒绝了密码，请检查插件设置');
      }
      const text = await response.text();
      const payload = text ? (JSON.parse(text) as unknown) : {};
      if (!response.ok) {
        const message =
          typeof (payload as { error?: unknown }).error === 'string'
            ? (payload as { error: string }).error
            : `HTTP ${response.status}`;
        throw new SyncHttpError(response.status, message, payload);
      }
      return payload as T;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 分片读回一份大文档。
   *
   * 单次 GET 一个 3–5MB 的会话，响应体会在隧道里被截断——写有分片、读没有，
   * 就会出现「上传成功、另一台拉不回来」。这里按 offset 取到 total 再拼回。
   */
  async function readChunked(key: string): Promise<SyncDocumentRecord | null> {
    const parts: Uint8Array[] = [];
    let head: ChunkPayload | null = null;
    let offset = 0;
    for (;;) {
      const query = `key=${encodeURIComponent(key)}&offset=${offset}&length=${DEFAULT_PART_BYTES}`;
      const payload = await call<ChunkPayload>(`/v1/documents/chunk?${query}`);
      head = payload;
      if (!payload.total) {
        return {
          key: payload.key,
          kind: payload.kind,
          hash: payload.hash,
          size: payload.size,
          updatedAt: payload.updatedAt,
          version: payload.version,
          machineId: payload.machineId,
          deleted: true,
        };
      }
      const piece = base64ToBytes(payload.data);
      parts.push(piece);
      offset += piece.length;
      if (piece.length === 0 || offset >= payload.total) break;
    }
    const merged = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let at = 0;
    for (const part of parts) {
      merged.set(part, at);
      at += part.length;
    }
    return {
      key: head.key,
      kind: head.kind,
      hash: head.hash,
      size: head.size,
      updatedAt: head.updatedAt,
      version: head.version,
      machineId: head.machineId,
      sealed: {
        algorithm: head.algorithm ?? 'aes-256-gcm',
        iv: head.iv ?? '',
        tag: head.tag ?? '',
        ciphertext: bytesToBase64(merged),
      },
    };
  }

  return {
    async verifyPassword(service?: 'sync' | 'workspace'): Promise<void> {
      const health = await call<{ ok?: boolean; auth?: string; service?: string }>('/health');
      if (health.ok !== true || health.auth !== 'password') {
        throw new Error('服务端尚未启用密码验证，请按插件配置文档更新服务');
      }
      if (service && health.service !== 'combined' && health.service !== service) {
        throw new Error(`请填写${service === 'sync' ? '云同步' : '电脑工作区'}服务的地址`);
      }
      const status = await call<{ ok?: boolean }>('/v1/status');
      if (status.ok !== true) throw new Error('服务器未确认连接');
    },
    async handshake(machine: { id: string; name: string; platform: string }): Promise<void> {
      await call('/v1/handshake', { method: 'POST', body: JSON.stringify(machine) });
    },
    async status(): Promise<{ ok: boolean; documents: number; machines: number }> {
      return call('/v1/status');
    },
    async listChanges(since: number, limit = 200): Promise<{ entries: SyncChange[]; nextCursor: number; hasMore: boolean }> {
      return call(`/v1/changes?since=${since}&limit=${limit}`);
    },
    async getDocument(key: string): Promise<SyncDocumentRecord | null> {
      try {
        const payload = await call<{ document: SyncDocumentRecord | null }>(
          `/v1/documents?key=${encodeURIComponent(key)}`,
        );
        if (payload.document) return payload.document;
      } catch (error) {
        // 404 是真的没有这份；其余（正文被截断、JSON 解析失败）退回分片读。
        if (error instanceof SyncHttpError && error.status === 404) return null;
      }
      try {
        return await readChunked(key);
      } catch (error) {
        if (error instanceof SyncHttpError && error.status === 404) return null;
        throw error;
      }
    },
    async pushDocument(body: PushDocumentBody): Promise<PushResult> {
      if (!body.deleted && (body.sealed?.ciphertext.length ?? 0) > DEFAULT_PART_BYTES) {
        return this.pushDocumentChunked(body);
      }
      return pushOrConflict('/v1/documents', { method: 'PUT', body: JSON.stringify(body) });
    },
    /**
     * 大文档走分片。
     *
     * 反向隧道对「一次传一个大对象」很不友好（实测 1MB 稳定、10MB 必断），所以
     * 密文按 `partBytes` 切开逐片送，提交时才入库。断掉重跑会复用同一个密文，
     * 已送达的分片不必重传——这也是它比「整个 20MB 再试一次」更可靠的原因。
     */
    async pushDocumentChunked(body: PushDocumentBody, partBytes = DEFAULT_PART_BYTES): Promise<PushResult> {
      const sealed = body.sealed;
      if (!sealed || body.deleted) return this.pushDocument(body);
      const total = Math.max(1, Math.ceil(sealed.ciphertext.length / partBytes));
      const started = await call<{ uploadId: string }>('/v1/uploads', {
        method: 'POST',
        body: JSON.stringify({
          key: body.key,
          kind: body.kind,
          hash: body.hash,
          size: body.size,
          updatedAt: body.updatedAt,
          machineId: body.machineId,
          baseVersion: body.baseVersion,
          force: body.force === true,
          parts: total,
          algorithm: sealed.algorithm,
          iv: sealed.iv,
          tag: sealed.tag,
        }),
      });
      for (let index = 0; index < total; index += 1) {
        const chunk = sealed.ciphertext.slice(index * partBytes, (index + 1) * partBytes);
        await call(`/v1/uploads/${started.uploadId}/parts?index=${index}`, {
          method: 'PUT',
          body: JSON.stringify({ data: chunk }),
        });
      }
      return pushOrConflict(`/v1/uploads/${started.uploadId}/commit`, { method: 'POST', body: '{}' });
    },
    async deleteDocument(body: PushDocumentBody): Promise<PushResult> {
      return pushOrConflict('/v1/documents', { method: 'DELETE', body: JSON.stringify(body) });
    },
  };

  /**
   * 409 是协议的一部分（「你基于的版本已经变了」），不是失败：把它当成普通返回
   * 值交给调用方裁决。当成异常抛出会让「两台机器同时改一份配置」这条最正常的
   * 路径直接走进错误分支。
   */
  async function pushOrConflict(path: string, init: RequestInit): Promise<PushResult> {
    try {
      return await call<PushResult>(path, init);
    } catch (error) {
      if (error instanceof SyncHttpError && error.status === 409) return error.payload as PushResult;
      throw error;
    }
  }
}
