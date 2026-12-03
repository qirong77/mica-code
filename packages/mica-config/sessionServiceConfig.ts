import { readDisabledPluginIds } from '@packages/mica-plugin/PluginState.js';
import { resolvePluginSettingsPath } from '@packages/mica-plugin/PluginSettings.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveMicaHome } from './brand.js';
import { ensureMachineIdentity, normalizeMachineIdentityId } from './machineIdentity.js';

export const SESSION_SERVICE_PLUGIN_ID = 'mica-server';
export const SESSION_SERVICE_RECOVERY = 'Run mica --config-web-worker to change or clear the Session Service URL and restart Mica.';

type SessionServiceConfig = Readonly<
  | { url: string; token: string; machineName?: never }
  | { url: string; machineName: string; token?: '' }
>;
const LOCAL: SessionServiceConfig = Object.freeze({ url: '', token: '' });
let startupConfig: SessionServiceConfig | undefined;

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
    return { url, machineName: stored.machineName?.trim() ?? '' };
  } catch {
    // Parsing errors can quote the source document, including the token.
    throw new Error('Invalid Session Service plugin settings: set a URL and machine name, or clear the URL');
  }
}

/** Pin the backend before a host loads settings or opens sessions. Changes take effect on restart. */
export function initializeSessionServiceConfig(): void {
  if (startupConfig) return;
  const config = resolveSessionServiceConfig();
  const expected = process.env.MICA_SESSION_SERVICE_EXPECTED_TARGET;
  if (expected !== undefined && expected !== serviceTarget(config))
    throw new Error('Session Service settings changed; restart the parent Mica process before opening sessions');
  startupConfig = Object.freeze(config);
}

export function sessionServiceConfig(): SessionServiceConfig {
  return startupConfig ?? resolveSessionServiceConfig();
}

export function sessionServiceEnabled(): boolean {
  return Boolean(sessionServiceConfig().url);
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
  if (config.machineName !== undefined || !config.token) return {};
  return { authorization: `Bearer ${config.token}` };
}

function serviceTarget(config: SessionServiceConfig): string {
  return JSON.stringify([config.url, config.machineName]);
}

/** Preserve host selection across env merges and abort child startup on changed plugin settings. */
export function sessionServiceChildEnv(): NodeJS.ProcessEnv {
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

/** Complete the plugin handshake before any session/settings request. */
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
    let response: Response;
    try {
      response = await fetchImpl(new URL('v1/machines/register', base), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
        body: JSON.stringify({ machineId, machineName }),
      });
    } catch {
      throw new Error('Unable to connect to Session Service to register this machine');
    }
    const body = (await response.json().catch(() => null)) as {
      ok?: boolean;
      data?: { machineId?: unknown; machineName?: unknown };
      error?: { code?: unknown };
    } | null;
    if (response.status === 409 && body?.error?.code === 'machine_name_conflict')
      throw new Error('Session Service machine name is already in use; choose another name');
    if (!response.ok || body?.ok !== true || body.data?.machineId !== machineId || body.data.machineName !== machineName)
      throw new Error(`Session Service machine registration failed (HTTP ${response.status})`);
  })().catch((error) => {
    if (registration?.result === result) registration = undefined;
    throw error;
  });
  registration = { key, result };
  return result;
}
