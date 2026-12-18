import {
  ensureSessionServiceRegistered,
  sessionServiceAuthHeaders,
  sessionServiceBaseUrl,
  sessionServiceConfig,
} from '@packages/mica-config/sessionServiceConfig.js';
import {
  fetchSessionService,
  isCertificateVerificationError,
  readSessionServiceJson,
} from '@packages/mica-common/wireObfuscation.js';

/**
 * Session Service 的 thread 文档接口（`/v1/threads`）。
 *
 * 云端模式（配置了 Session Service）下 thread 是服务端的一份文档：`{ version: 1, files }`，
 * files 是与本地目录同形的文本文件（thread.md / meta.json / records/*.md）。写入带
 * `expectedRevision` 做 CAS，冲突时 409（`revision_conflict`，details.revision 是当前版本）。
 * 没有服务地址时插件走本地目录，不会调用这里。
 */
const REQUEST_TIMEOUT_MS = 15_000;

export type CloudThreadDocument = { version: 1; files: Record<string, string> };

export type CloudThreadRecord = {
  id: string;
  revision: number;
  document: CloudThreadDocument;
  updatedAt: number;
};

export class ThreadServiceError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly revision?: number,
  ) {
    super(message);
    this.name = 'ThreadServiceError';
  }
}

type ThreadsTransport = (url: URL, init: RequestInit) => Promise<Response>;
let transport: ThreadsTransport | undefined;
/** 测试注入 fetch 替身用；生产交给真实 fetch。 */
export function setThreadsTransport(next: ThreadsTransport): void {
  transport = next;
}
export function resetThreadsTransport(): void {
  transport = undefined;
}

type Envelope<T> = {
  ok?: boolean;
  data?: T;
  error?: { code?: string; message?: string; details?: { revision?: number } };
};

async function request<T>(method: 'GET' | 'PUT' | 'DELETE', path: string, data?: object): Promise<T> {
  const config = sessionServiceConfig();
  if (!config.url) throw new ThreadServiceError('没有配置 Session Service', 0, 'not_configured');
  const base = sessionServiceBaseUrl(config);
  const fetchImpl = transport ?? fetch;
  await ensureSessionServiceRegistered(config, fetchImpl);
  const url = new URL(`v1/threads${path}`, base);
  const headers = new Headers(sessionServiceAuthHeaders(config));
  if (data !== undefined) headers.set('content-type', 'application/json');
  let response: Response;
  try {
    response = await fetchSessionService(fetchImpl, url, {
      method,
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      body: data === undefined ? undefined : JSON.stringify(data),
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ThreadServiceError(
      `Thread 服务请求失败：${reason}`,
      0,
      isCertificateVerificationError(error)
        ? 'tls_certificate'
        : error instanceof Error && error.name === 'TimeoutError'
          ? 'timeout'
          : 'network_error',
    );
  }
  const body = await readSessionServiceJson<Envelope<T>>(response).catch(() => null);
  if (!response.ok || body?.ok !== true) {
    const detail = body?.error?.message ? `：${body.error.message}` : '';
    throw new ThreadServiceError(
      `Thread 服务返回 HTTP ${response.status}${detail}`,
      response.status,
      body?.error?.code,
      body?.error?.details?.revision,
    );
  }
  return body.data as T;
}

export async function listCloudThreads(): Promise<CloudThreadRecord[]> {
  const data = await request<{ threads?: CloudThreadRecord[] }>('GET', '');
  return Array.isArray(data?.threads) ? data.threads : [];
}

/** 404 视为「这份 thread 在云端不存在」（未创建或被删）；其它失败照常抛出。 */
export async function getCloudThread(id: string): Promise<CloudThreadRecord | undefined> {
  try {
    const data = await request<{ thread?: CloudThreadRecord }>('GET', `/${encodeURIComponent(id)}`);
    return data?.thread;
  } catch (error) {
    if (error instanceof ThreadServiceError && error.status === 404) return undefined;
    throw error;
  }
}

export async function putCloudThread(
  id: string,
  files: Record<string, string>,
  expectedRevision?: number,
): Promise<CloudThreadRecord> {
  return await request<CloudThreadRecord>('PUT', `/${encodeURIComponent(id)}`, {
    document: { version: 1, files },
    ...(expectedRevision === undefined ? {} : { expectedRevision }),
  });
}
