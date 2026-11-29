import type { SyncChange, SyncDocumentRecord } from './types.js';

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
