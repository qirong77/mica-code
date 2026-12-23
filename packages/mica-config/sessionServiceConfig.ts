import { readDisabledPluginIds } from '@packages/mica-plugin/PluginState.js';
import { resolvePluginSettingsPath } from '@packages/mica-plugin/PluginSettings.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fetchSessionService, MICA_WIRE_HEADER, readSessionServiceJson } from '@packages/mica-common/wireObfuscation.js';
import { resolveMicaHome } from './brand.js';
import {
  micaClientVersion,
  MICA_CLIENT_VERSION_HEADER,
  MICA_MACHINE_ID_HEADER,
} from './runtimeVersion.js';
import {
  ensureMachineIdentity,
  normalizeMachineIdentityId,
  readMachineIdentity,
  writeMachineIdentity,
} from './machineIdentity.js';

export const SESSION_SERVICE_PLUGIN_ID = 'mica-server';
export const SESSION_SERVICE_RECOVERY = 'Run mica --config-web-worker to change or clear the Session Service URL and restart Mica.';

export type SessionServiceLocalFallback = Readonly<{
  remoteUrl: string;
  reason: string;
}>;

type SessionServiceConfig = Readonly<
  (
    | { url: string; token: string; machineName?: never }
    | { url: string; machineName: string; token?: '' }
  )
>;
const LOCAL: SessionServiceConfig = Object.freeze({ url: '', token: '' });
let startupConfig: SessionServiceConfig | undefined;
// Keep the target selected at process startup separate from `startupConfig`.
// A failed remote startup may intentionally replace the effective config with
// LOCAL for this process, but an unchanged mica-server file must not look like
// a settings edit just because of that fallback.
let startupRequestedTarget: string | undefined;
let localFallback: SessionServiceLocalFallback | undefined;

/** Resolve bootstrap settings without loading the plugin or the settings database. */
export function resolveSessionServiceConfig(): SessionServiceConfig {
  const envUrl = process.env.MICA_SESSION_SERVICE_URL;
  if (envUrl !== undefined) {
    const url = envUrl.trim();
    // Environment-managed services retain explicit bearer authentication.
    return url ? { url, token: process.env.MICA_SESSION_SERVICE_TOKEN ?? '' } : LOCAL;
  }

  const home = resolveMicaHome();
  if (readDisabledPluginIds({ path: join(home, 'plugins-state.json') }).has(SESSION_SERVICE_PLUGIN_ID)) return LOCAL;
  const path = resolvePluginSettingsPath(SESSION_SERVICE_PLUGIN_ID, home);
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return LOCAL;
    throw new Error('Unable to read Session Service plugin settings');
  }
  // Unexpected corruption must not silently send the user to a different store.
  try {
    const stored = JSON.parse(raw) as { serverUrl?: unknown; machineName?: unknown } | null;
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) throw new Error();
    if (stored.serverUrl !== undefined && typeof stored.serverUrl !== 'string') throw new Error();
    const url = stored.serverUrl?.trim() ?? '';
    if (!url) return LOCAL;
    if (stored.machineName !== undefined && typeof stored.machineName !== 'string') throw new Error();
    // The plugin uses the registration protocol, not bearer authentication.
    return {
      url,
      machineName: stored.machineName?.trim() ?? '',
    };
  } catch {
    // Parsing errors can quote the source document, including the token.
    throw new Error('Invalid Session Service plugin settings: set a URL and machine name, or clear the URL');
  }
}

/** Pin the backend before a host loads settings or opens sessions. Changes take effect after restart. */
export function initializeSessionServiceConfig(): void {
  if (startupConfig) return;
  const config = resolveSessionServiceConfig();
  const expected = process.env.MICA_SESSION_SERVICE_EXPECTED_TARGET;
  if (expected !== undefined && expected !== serviceTarget(config))
    throw new Error('Session Service settings changed; restart the parent Mica process before opening sessions');
  startupConfig = Object.freeze(config);
  startupRequestedTarget = serviceTarget(config);
}

export function sessionServiceConfig(): SessionServiceConfig {
  return startupConfig ?? resolveSessionServiceConfig();
}

/**
 * Whether the persisted mica-server target drifted after this process pinned
 * its storage backend. The desktop runtime uses this as a restart signal; it
 * never hot-switches a live process between local and cloud storage.
 */
export function sessionServiceSettingsChanged(): boolean {
  // An explicit URL is owned by the caller (CI / scripts / operations) and is
  // deliberately not controlled by the mica-server plugin file.
  if (process.env.MICA_SESSION_SERVICE_URL !== undefined) return false;
  const pinned = startupRequestedTarget ?? serviceTarget(sessionServiceConfig());
  try {
    return serviceTarget(resolveSessionServiceConfig()) !== pinned;
  } catch {
    // A manually edited or partially-written settings file is also a change.
    // Restarting lets the normal startup validation expose the actionable
    // error instead of leaving an old chat host around with an opaque exit.
    return true;
  }
}

export function sessionServiceEnabled(): boolean {
  return Boolean(sessionServiceConfig().url);
}

/**
 * 启动阶段远程服务不可用时，只把当前进程切到本地。
 *
 * 不修改 mica-server 配置：下次启动仍会重试远程；也不会在会话运行中途切换后端。
 */
export function fallbackSessionServiceToLocalForThisRun(error: unknown): SessionServiceLocalFallback | undefined {
  // 显式地址是调用方（脚本、CI、运维）指定的目标：失败就报错，不能悄悄换成另一份数据。
  if (process.env.MICA_SESSION_SERVICE_URL !== undefined) return undefined;
  const config = sessionServiceConfig();
  if (!config.url) return undefined;
  const fallback = Object.freeze({
    remoteUrl: config.url,
    reason: error instanceof Error ? error.message : String(error),
  });
  startupConfig = LOCAL;
  registration = undefined;
  localFallback = fallback;
  return fallback;
}

/** 本次进程是否因为远程不可用改选了本地（用于日志与子进程环境）。 */
export function sessionServiceLocalFallback(): SessionServiceLocalFallback | undefined {
  return localFallback;
}

export function sessionServiceFallbackMessage(fallback: SessionServiceLocalFallback): string {
  return [
    `Session Service unavailable at ${fallback.remoteUrl}: ${fallback.reason}`,
    'Using local session storage and local settings for this run; cloud sessions are not shown, and the sessions and config you change now stay on this machine.',
    SESSION_SERVICE_RECOVERY,
  ].join('\n');
}

/** Explicit client overrides must not borrow credentials from disk, either. */
export function sessionServiceConnection(url?: string, token?: string): SessionServiceConfig {
  if (url !== undefined) return { url, token: token ?? '' };
  const config = sessionServiceConfig();
  return config.url && config.machineName === undefined && token !== undefined ? { ...config, token } : config;
}

/**
 * Environment-managed URLs may retain the old explicit bearer token. The
 * mica-server plugin is deliberately a plain direct connection, so its
 * machineName marker is also the boundary that prevents credentials from
 * reaching the request clients.
 */
export function sessionServiceAuthHeaders(config: SessionServiceConfig): Record<string, string> {
  const machineId = readMachineIdentity()?.id;
  const version = { [MICA_CLIENT_VERSION_HEADER]: micaClientVersion() };
  const headers = {
    ...(machineId ? { [MICA_MACHINE_ID_HEADER]: machineId } : {}),
    ...version,
  };
  if (config.machineName !== undefined || !config.token) return headers;
  return { authorization: `Bearer ${config.token}`, ...headers };
}

function serviceTarget(config: SessionServiceConfig): string {
  return JSON.stringify([config.url, config.machineName]);
}

/** Preserve host selection across env merges and abort child startup on changed plugin settings. */
export function sessionServiceChildEnv(): NodeJS.ProcessEnv {
  // 已经降级到本地的进程，子进程也必须明确落在本地：只给 EXPECTED_TARGET，子进程会从插件
  // 设置里再读回远程地址，目标校验立刻失败，连一个 agent 都起不来。
  if (localFallback)
    return {
      MICA_HOME: resolveMicaHome(),
      MICA_SESSION_SERVICE_URL: '',
      MICA_SESSION_SERVICE_TOKEN: undefined,
      MICA_SESSION_SERVICE_EXPECTED_TARGET: serviceTarget(LOCAL),
    };
  const config = sessionServiceConfig();
  return {
    MICA_HOME: resolveMicaHome(),
    MICA_SESSION_SERVICE_URL: config.machineName === undefined ? config.url : undefined,
    MICA_SESSION_SERVICE_TOKEN: config.machineName === undefined ? config.token : undefined,
    MICA_SESSION_SERVICE_EXPECTED_TARGET: serviceTarget(config),
  };
}

export function sessionServiceBaseUrl(config: SessionServiceConfig | string): URL {
  const raw = typeof config === 'string' ? config : config.url;
  const pluginConfigured = typeof config !== 'string' && config.machineName !== undefined;
  let base: URL;
  try {
    base = new URL(raw);
  } catch {
    throw new Error('Session Service URL must be a valid URL');
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname);
  if (base.protocol !== 'https:' && base.protocol !== 'http:')
    throw new Error('Session Service URL requires HTTPS or HTTP');
  if (base.protocol === 'http:' && !pluginConfigured && !loopback)
    throw new Error('Explicit Session Service URL requires HTTPS or loopback HTTP');
  if (base.username || base.password || /[?#]/.test(base.href))
    throw new Error('Session Service URL cannot contain credentials, a query, or a fragment');
  if (!base.pathname.endsWith('/')) base.pathname += '/';
  return base;
}

let registration: { key: string; result: Promise<void> } | undefined;
const REGISTER_RETRY_DELAYS_MS = [250] as const;

function registerRetryDelay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Complete the plugin handshake before any session/settings request. */
/**
 * 列出该账号已经登记过的机器名。
 *
 * 只读、不需要租约；设置页把「本机名称」画成下拉列表时用它。地址来自页面上的草稿
 * （用户可能刚改完还没保存），所以显式传入，不读全局配置。
 */
export async function listSessionServiceMachines(
  url: string,
  fetchImpl: (url: URL, init: RequestInit) => Promise<Response> = fetch,
): Promise<{ value: string; label: string; machineId: string; online?: boolean }[]> {
  const base = url.trim();
  if (!base) return [];
  const config = { url: base, machineName: '' } as const;
  let response: Response;
  try {
    response = await fetchSessionService(fetchImpl, new URL('v1/machines', sessionServiceBaseUrl(config)), {
      method: 'GET',
      headers: sessionServiceAuthHeaders(config),
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new Error('连不上会话服务，无法读取机器列表');
  }
  const body = (await readSessionServiceJson(response).catch(() => null)) as
    | {
        ok?: boolean;
        data?: { machines?: { machineId?: unknown; machineName?: unknown; online?: unknown }[] };
      }
    | null;
  if (!response.ok || body?.ok !== true) throw new Error('读取机器列表失败');
  const machines = Array.isArray(body.data?.machines) ? body.data.machines : [];
  return machines
    .map((machine) => ({
      value: typeof machine.machineName === 'string' ? machine.machineName : '',
      label: typeof machine.machineName === 'string' ? machine.machineName : '',
      machineId: typeof machine.machineId === 'string' ? machine.machineId : '',
      ...(typeof machine.online === 'boolean' ? { online: machine.online } : {}),
    }))
    .filter((machine) => machine.value !== '');
}

/** 用指定名称登记一台机器（「新建」用：id 由调用方生成，不占用本机身份）。 */
export async function registerSessionServiceMachine(
  url: string,
  machine: { machineId: string; machineName: string },
  fetchImpl: (url: URL, init: RequestInit) => Promise<Response> = fetch,
): Promise<void> {
  const base = sessionServiceBaseUrl({ url: url.trim(), machineName: machine.machineName });
  const config = { url: url.trim(), machineName: machine.machineName } as const;
  let response: Response;
  try {
    response = await fetchSessionService(fetchImpl, new URL('v1/machines/register', base), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...sessionServiceAuthHeaders(config),
      },
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({
        machineId: machine.machineId,
        machineName: machine.machineName,
      }),
    });
  } catch {
    throw new Error('连不上会话服务，无法登记机器');
  }
  if (response.status === 409) throw new Error('这个名称已经被另一台机器占用');
  if (!response.ok) throw new Error('登记机器失败');
}

async function readSettingResponse(response: Response) {
  type Reply = { ok?: boolean; error?: { code?: string }; data?: { value?: unknown; valueJson?: unknown; revision?: unknown } };
  // Unknown wire versions are rejected *before* negotiation, so that particular
  // error can be plain JSON. Never accept a successful setting without wire.
  const plainError = response.status === 422 && !response.headers.has(MICA_WIRE_HEADER);
  const body: Reply | null = await (plainError ? response.json() : readSessionServiceJson<Reply>(response)).catch(() => null);
  if (response.status === 422 && body?.error?.code === 'unsupported_wire_version') {
    throw Object.assign(new Error('会话服务协议版本不匹配，请更新客户端和服务端'), { code: body.error.code });
  }
  return body;
}

/**
 * 读写会话服务上的设置文档（`app_settings` 表）：配置、项目分组这类「账号级、跨机器」的东西。
 * 写入带 `expectedRevision`，冲突时服务端回 409，由调用方决定重拉还是覆盖。
 */
export async function readSessionServiceSetting(
  url: string,
  key: string,
  fetchImpl: (url: URL, init: RequestInit) => Promise<Response> = fetch,
): Promise<{ value: unknown; revision: number } | null> {
  const base = sessionServiceBaseUrl({ url: url.trim(), machineName: '' });
  const config = { url: url.trim(), machineName: '' } as const;
  let response: Response;
  try {
    response = await fetchSessionService(fetchImpl, new URL(`v1/settings/${encodeURIComponent(key)}`, base), {
      method: 'GET',
      headers: sessionServiceAuthHeaders(config),
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new Error('连不上会话服务，读不到设置');
  }
  if (response.status === 404) return null;
  const body = await readSettingResponse(response);
  if (!response.ok || body?.ok !== true) throw new Error('读取设置失败');
  const data = body.data ?? {};
  const revision = typeof data.revision === 'number' ? data.revision : 0;
  const value = data.value ?? data.valueJson ?? null;
  return value === null ? null : { value, revision };
}

export async function writeSessionServiceSetting(
  url: string,
  key: string,
  value: unknown,
  expectedRevision: number,
  fetchImpl: (url: URL, init: RequestInit) => Promise<Response> = fetch,
): Promise<number> {
  const base = sessionServiceBaseUrl({ url: url.trim(), machineName: '' });
  const config = { url: url.trim(), machineName: '' } as const;
  let response: Response;
  try {
    response = await fetchSessionService(fetchImpl, new URL(`v1/settings/${encodeURIComponent(key)}`, base), {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        ...sessionServiceAuthHeaders(config),
      },
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
      body: JSON.stringify({ value, expectedRevision }),
    });
  } catch {
    throw new Error('连不上会话服务，写不进设置');
  }
  const body = await readSettingResponse(response);
  if (response.status === 409) throw new Error('conflict');
  if (!response.ok || body?.ok !== true) throw new Error('写入设置失败');
  const revision = body.data?.revision;
  return typeof revision === 'number' ? revision : expectedRevision + 1;
}

export async function ensureSessionServiceRegistered(
  config = sessionServiceConfig(),
  fetchImpl: (url: URL, init: RequestInit) => Promise<Response> = fetch,
): Promise<void> {
  if (config.machineName === undefined) return;
  const key = JSON.stringify([resolveMicaHome(), serviceTarget(config)]);
  if (registration?.key === key) return registration.result;
  const machineName = config.machineName;
  const result = (async () => {
    const base = sessionServiceBaseUrl(config);
    if (!machineName) throw new Error('Set a machine name in the Session Service plugin settings');
    const identity = ensureMachineIdentity();
    const machineId = normalizeMachineIdentityId(identity.id)!;
    let response: Response | undefined;
    for (let attempt = 0; attempt <= REGISTER_RETRY_DELAYS_MS.length; attempt += 1) {
      try {
        response = await fetchSessionService(fetchImpl, new URL('v1/machines/register', base), {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...sessionServiceAuthHeaders(config),
          },
          redirect: 'error',
          signal: AbortSignal.timeout(10_000),
          body: JSON.stringify({
            machineId,
            machineName,
            previousIds: identity.previousIds ?? [],
          }),
        });
      } catch {
        if (attempt < REGISTER_RETRY_DELAYS_MS.length) {
          await registerRetryDelay(REGISTER_RETRY_DELAYS_MS[attempt]!);
          continue;
        }
        // Registration is machine metadata, not the storage data plane. A
        // flaky metadata call must not hide the user's cloud sessions by
        // selecting local SQLite; the following settings/session request is
        // the authoritative availability check.
        return;
      }
      if ([502, 503, 504].includes(response.status) && attempt < REGISTER_RETRY_DELAYS_MS.length) {
        await response.body?.cancel();
        await registerRetryDelay(REGISTER_RETRY_DELAYS_MS[attempt]!);
        response = undefined;
        continue;
      }
      break;
    }
    if (!response) return;
    const body = (await readSessionServiceJson(response).catch(() => null)) as {
      ok?: boolean;
      data?: { machineId?: unknown; machineName?: unknown };
      error?: { code?: unknown };
    } | null;
    if (response.status === 409 && body?.error?.code === 'machine_name_conflict')
      throw new Error('Session Service machine name is already in use; choose another name');
    if (!response.ok || body?.ok !== true || body.data?.machineId !== machineId || body.data.machineName !== machineName)
      throw new Error(`Session Service machine registration failed (HTTP ${response.status})`);
    // The display name is account-level metadata, but keeping the local identity in sync
    // lets the sidebar label this machine's old sessions correctly instead of showing the
    // hostname forever. Preserve the stable id and all prior ids.
    if (identity.name !== machineName) {
      writeMachineIdentity(
        {
          id: identity.id,
          name: machineName,
          createdAt: identity.createdAt,
          previousIds: identity.previousIds,
        },
      );
    }
  })().catch((error) => {
    if (registration?.result === result) registration = undefined;
    throw error;
  });
  registration = { key, result };
  return result;
}
