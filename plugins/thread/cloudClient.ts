import { createHash } from 'node:crypto';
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
type ListState = {
  snapshot?: { etag: string; threads: CloudThreadRecord[] };
  pending?: Promise<CloudThreadRecord[]>;
};
const lists = new Map<string, ListState>();
let transport: ThreadsTransport | undefined;
/** 测试注入 fetch 替身用；生产交给真实 fetch。 */
export function setThreadsTransport(next: ThreadsTransport): void {
  lists.clear();
  transport = next;
}
export function resetThreadsTransport(): void {
  lists.clear();
  transport = undefined;
}

type Envelope<T> = {
  ok?: boolean;
  data?: T;
  error?: { code?: string; message?: string; details?: { revision?: number } };
};

function threadTarget() {
  const config = sessionServiceConfig();
  if (!config.url) throw new ThreadServiceError('没有配置 Session Service', 0, 'not_configured');
  const base = sessionServiceBaseUrl(config);
  // 请求与缓存使用同一份配置；键只保留服务地址和身份的摘要，不保存令牌。
  const key = createHash('sha256').update(JSON.stringify([base.href, config.machineName, config.token])).digest('hex');
  return { config, base, key, fetchImpl: transport ?? fetch };
}

type ThreadTarget = ReturnType<typeof threadTarget>;

async function request(
  { config, base, fetchImpl }: ThreadTarget,
  method: 'GET' | 'PUT',
  path: string,
  options: { data?: object; ifNoneMatch?: string } = {},
): Promise<Response> {
  await ensureSessionServiceRegistered(config, fetchImpl);
  const url = new URL(`v1/threads${path}`, base);
  const headers = new Headers(sessionServiceAuthHeaders(config));
  const { data, ifNoneMatch } = options;
  if (ifNoneMatch) headers.set('if-none-match', ifNoneMatch);
  if (data !== undefined) headers.set('content-type', 'application/json');
  try {
    return await fetchSessionService(fetchImpl, url, {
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
}

async function readData<T>(response: Response): Promise<T> {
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

async function readList(target: ThreadTarget, state: ListState): Promise<CloudThreadRecord[]> {
  const previous = state.snapshot;
  const response = await request(target, 'GET', '', { ifNoneMatch: previous?.etag });
  const etag = response.headers.get('etag');
  if (response.status === 304) {
    if (!previous || (etag && etag !== previous.etag)) {
      state.snapshot = undefined;
      throw new ThreadServiceError('Thread 服务返回的 304 与列表快照不匹配', 304, 'invalid_response');
    }
    return previous.threads;
  }
  const data = await readData<{ threads: CloudThreadRecord[] }>(response);
  if (!Array.isArray(data?.threads) || data.threads.some((record) => typeof record?.id !== 'string')) {
    throw new ThreadServiceError('Thread 服务返回的列表无效', response.status, 'invalid_response');
  }
  state.snapshot = etag ? { etag, threads: data.threads } : undefined;
  return data.threads;
}

export async function listCloudThreads(): Promise<CloudThreadRecord[]> {
  const target = threadTarget();
  const state: ListState = lists.get(target.key) ?? {};
  if (!state.pending) {
    lists.set(target.key, state);
    state.pending = readList(target, state).finally(() => {
      state.pending = undefined;
    });
  }
  return state.pending;
}

/** 404 视为「这份 thread 在云端不存在」（未创建或被删）；其它失败照常抛出。 */
export async function getCloudThread(id: string): Promise<CloudThreadRecord | undefined> {
  try {
    const response = await request(threadTarget(), 'GET', `/${encodeURIComponent(id)}`);
    const data = await readData<{ thread?: CloudThreadRecord }>(response);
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
  const target = threadTarget();
  const response = await request(target, 'PUT', `/${encodeURIComponent(id)}`, {
    data: { document: { version: 1, files }, expectedRevision },
  });
  const record = await readData<CloudThreadRecord>(response);
  // 整体失效：写入前发出的 GET 只能更新旧对象，不能覆盖或清掉写后的新读取。
  lists.delete(target.key);
  return record;
}
