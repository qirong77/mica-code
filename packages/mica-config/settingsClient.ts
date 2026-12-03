import { LocalSettingsError, readLocalSetting, writeLocalSetting } from './localSettings.js';

const KEY_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const REQUEST_TIMEOUT_MS = 10_000;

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

export function settingsServiceEnabled(): boolean {
  return process.env.MICA_SESSION_SERVICE_URL !== undefined;
}

function baseUrl(): URL {
  const raw = process.env.MICA_SESSION_SERVICE_URL;
  if (!raw) throw new Error('MICA_SESSION_SERVICE_URL is required to use the settings service');
  let base: URL;
  try { base = new URL(raw); } catch { throw new Error('MICA_SESSION_SERVICE_URL must be a valid URL'); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname);
  if (base.protocol !== 'https:' && !(base.protocol === 'http:' && local)) {
    throw new Error('MICA_SESSION_SERVICE_URL requires HTTPS or loopback HTTP');
  }
  if (base.username || base.password || base.search || base.hash) {
    throw new Error('MICA_SESSION_SERVICE_URL cannot contain credentials, a query, or a fragment');
  }
  base.pathname = base.pathname.replace(/\/?$/, '/');
  return base;
}

async function request(key: string, method: 'GET' | 'PUT', data?: object): Promise<Setting> {
  // 没有服务地址就是本机模式：同一份 key/revision 语义，落在本机 SQLite 里，不是 JSON。
  if (!process.env.MICA_SESSION_SERVICE_URL) return localRequest(key, method, data);
  const base = baseUrl();
  if (!KEY_PATTERN.test(key)) throw new Error(`Invalid settings key: ${key}`);
  const url = new URL(`v1/settings/${encodeURIComponent(key)}`, base);
  const headers = new Headers();
  const token = process.env.MICA_SESSION_SERVICE_TOKEN;
  if (token) headers.set('authorization', `Bearer ${token}`);
  if (data !== undefined) headers.set('content-type', 'application/json');
  const serialized = data === undefined ? undefined : JSON.stringify(data);
  let response: Response;
  try {
    response = await (transport ?? fetch)(url, {
      method,
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      body: serialized,
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Settings service request failed (${url}): ${reason}`, { cause: error });
  }
  const body = await response.json().catch(() => null) as SettingsResponse | null;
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
  return { revision: row.revision, value: row.value };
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
