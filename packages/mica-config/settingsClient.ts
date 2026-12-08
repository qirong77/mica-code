import { ensureSessionServiceRegistered, sessionServiceAuthHeaders, sessionServiceBaseUrl, sessionServiceConfig, sessionServiceEnabled } from './sessionServiceConfig.js';
import { LocalSettingsError, cacheLocalSetting, readLocalSetting, writeLocalSetting } from './localSettings.js';
import {
  fetchSessionService,
  isCertificateVerificationError,
  readSessionServiceJson,
} from '@packages/mica-common/wireObfuscation.js';

const KEY_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const REQUEST_TIMEOUT_MS = 10_000;
/** GETs are safe to replay; startup already runs config and prompt-controls in parallel. */
const READ_RETRY_DELAYS_MS = [250] as const;

type Setting = { revision: number; value: unknown };
type SettingsResponse = {
  ok?: boolean;
  data?: Setting & { key: string };
  error?: { message?: string; code?: string; details?: { revision?: number } };
};
type SettingsTransport = (url: URL, init: RequestInit) => Promise<Response>;

export class SettingsServiceError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly revision?: number,
  ) {
    super(message);
    this.name = 'SettingsServiceError';
  }
}

let transport: SettingsTransport | undefined;
/** Inject a fetch-compatible transport, e.g. a fake service in tests. */
export function setSettingsTransport(next: SettingsTransport): void { transport = next; }
export function resetSettingsTransport(): void { transport = undefined; }

export { sessionServiceEnabled as settingsServiceEnabled };

function isTransientFailure(error: unknown): boolean {
  return (
    error instanceof SettingsServiceError &&
    error.code !== 'tls_certificate' &&
    (error.status === 0 || [502, 503, 504].includes(error.status))
  );
}

function retryDelay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function requestOnce(key: string, method: 'GET' | 'PUT', data?: object): Promise<Setting> {
  // 没有服务地址就是本机模式：同一份 key/revision 语义，落在本机 SQLite 里，不是 JSON。
  const config = sessionServiceConfig();
  if (!config.url) return localRequest(key, method, data);
  const base = sessionServiceBaseUrl(config);
  if (!KEY_PATTERN.test(key)) throw new Error(`Invalid settings key: ${key}`);
  const fetchImpl = transport ?? fetch;
  await ensureSessionServiceRegistered(config, fetchImpl);
  const url = new URL(`v1/settings/${encodeURIComponent(key)}`, base);
  const headers = new Headers(sessionServiceAuthHeaders(config));
  if (data !== undefined) headers.set('content-type', 'application/json');
  const serialized = data === undefined ? undefined : JSON.stringify(data);
  let response: Response;
  try {
    response = await fetchSessionService(fetchImpl, url, {
      method,
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      body: serialized,
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new SettingsServiceError(
      `Settings service request failed (${url}): ${reason}`,
      0,
      isCertificateVerificationError(error)
        ? 'tls_certificate'
        : error instanceof Error && error.name === 'TimeoutError'
          ? 'timeout'
          : 'network_error',
    );
  }
  const body = await readSessionServiceJson<SettingsResponse>(response).catch(() => null);
  if (!response.ok || body?.ok !== true) {
    const error = body?.error;
    throw new SettingsServiceError(
      `Settings service request failed (${url}, HTTP ${response.status})${error?.message ? `: ${error.message}` : ''}`,
      response.status,
      error?.code,
      error?.details?.revision,
    );
  }
  const row = body.data;
  if (!row || row.key !== key || !Number.isSafeInteger(row.revision) || row.revision < 0 || !Object.hasOwn(row, 'value') ||
    (row.revision === 0 && (method === 'PUT' || row.value !== null))) {
    throw new SettingsServiceError(`Invalid settings response (${url})`, response.status);
  }
  try {
    cacheLocalSetting(key, row.value, row.revision);
  } catch {
    // A read-only cache miss must not turn a valid remote response into a failure.
  }
  return { revision: row.revision, value: row.value };
}

async function request(key: string, method: 'GET' | 'PUT', data?: object): Promise<Setting> {
  const retries = method === 'GET' ? READ_RETRY_DELAYS_MS : [];
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await requestOnce(key, method, data);
    } catch (error) {
      if (!isTransientFailure(error)) throw error;
      if (attempt >= retries.length) {
        if (method !== 'GET') throw error;
        try {
          const cached = readLocalSetting(key);
          if (cached) return { revision: cached.revision, value: cached.value };
        } catch {
          // Ignore a damaged/read-only cache and keep cloud sessions with defaults.
        }
        return { revision: 0, value: null };
      }
      await retryDelay(retries[attempt]!);
    }
  }
}

export async function getSetting(key: string): Promise<Setting | null> {
  const row = await request(key, 'GET');
  return row.revision === 0 ? null : row;
}

export function putSetting(key: string, value: unknown, expectedRevision?: number): Promise<Setting> {
  return request(key, 'PUT', { value, expectedRevision });
}

function localRequest(key: string, method: 'GET' | 'PUT', data?: object): Setting {
  try {
    if (method === 'GET') {
      const row = readLocalSetting(key);
      return { revision: row?.revision ?? 0, value: row?.value ?? null };
    }
    const input = (data ?? {}) as { value?: unknown; expectedRevision?: number };
    const row = writeLocalSetting(key, input.value, input.expectedRevision);
    return { revision: row.revision, value: row.value };
  } catch (error) {
    if (error instanceof LocalSettingsError) {
      const status = error.code === 'revision_conflict' ? 409 : error.code === 'payload_too_large' ? 422 : 400;
      throw new SettingsServiceError(error.message, status, error.code, error.revision);
    }
    throw error;
  }
}
