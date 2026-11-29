import type { SyncChange, SyncDocumentRecord } from './types.js';

/**
 * 单片密文字符数。256KB 的 base64 约 350KB 请求体，落在隧道稳定区间内；再大
 * 就会踩到「单次 >1MB 断开」的坑，再小则请求数暴涨、每次握手的开销占主导。
 */
const DEFAULT_PART_BYTES = 256 * 1024;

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
};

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
  const base = options.serverUrl.replace(/\/+$/, '');
  const doFetch = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 30_000;

  async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await doFetch(`${base}${path}`, {
        ...init,
        signal: controller.signal,
        headers: {
          accept: 'application/json',
          'x-mica-sync-token': options.token,
          ...(init.body ? { 'content-type': 'application/json' } : {}),
          ...init.headers,
        },
      });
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

  return {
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
      const payload = await call<{ document: SyncDocumentRecord | null }>(`/v1/documents?key=${encodeURIComponent(key)}`);
      return payload.document ?? null;
    },
    async pushDocument(body: PushDocumentBody): Promise<PushResult> {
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
