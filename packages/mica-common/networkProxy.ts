import { execFileSync } from 'node:child_process';

/**
 * 本机网络代理（模型请求、会话服务、网页抓取统一入口）。
 *
 * 三种模式，语义互斥：
 * - `off`（默认）：不做任何代理，行为和没加这个设置之前完全一样——直连，不碰环境变量；
 * - `manual`：所有非本地目标都经手动指定的 HTTP 代理（Bun 的 fetch(`proxy`) 与 undici 的
 *   ProxyAgent 都只支持 HTTP 代理地址，socks5 会被拒绝）；
 * - `system`：自动发现当前系统代理（macOS 读 `scutil --proxy`，其余平台读环境变量）。
 *
 * 只影响 Mica 自己发起的 fetch：不改 `process.env`，不改子进程环境，本地与私有网段始终直连。
 */

export type NetworkProxyMode = 'off' | 'system' | 'manual';

export type NetworkProxySettings = {
  mode: NetworkProxyMode;
  /** 仅 `manual` 使用：规范化后的 HTTP 代理地址（`http://host:port`）。 */
  url?: string;
};

export const DEFAULT_NETWORK_PROXY: NetworkProxySettings = Object.freeze({ mode: 'off' });

const MANUAL_URL_HINT = '手动代理需要一个 HTTP 代理地址，例如 http://127.0.0.1:17890';

/** 校验并规范化设置；`manual` 缺地址或地址无效时抛错（写盘前就该被拦下）。 */
export function normalizeNetworkProxySettings(value: unknown): NetworkProxySettings {
  const record = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const mode: NetworkProxyMode = record.mode === 'manual' || record.mode === 'system' ? record.mode : 'off';
  if (mode === 'manual') return { mode, url: normalizeNetworkProxyUrl(record.url) };
  return { mode };
}

export function normalizeNetworkProxyUrl(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) throw new Error(MANUAL_URL_HINT);
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error(`代理地址无效：${text}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`只支持 HTTP 代理地址（http:// 或 https://）：${text}`);
  }
  if (!parsed.hostname) throw new Error(`代理地址无效：${text}`);
  return `${parsed.protocol}//${parsed.host}`;
}

/** 本地地址（回环、`.local`、私有网段、链路本地）不走代理。 */
export function bypassProxyHost(hostname: string): boolean {
  const host = hostname.replace(/^\[/, '').replace(/\]$/, '').trim().toLowerCase();
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  if (host === '::1' || host === '0.0.0.0') return true;
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
  if (/^169\.254\./.test(host) || /^fe80:/.test(host)) return true;
  return false;
}

let current: NetworkProxySettings = DEFAULT_NETWORK_PROXY;

let settingsProvider: (() => NetworkProxySettings) | undefined;

export function setNetworkProxySettings(next: NetworkProxySettings): void {
  current = normalizeNetworkProxySettings(next);
}

export function networkProxySettings(): NetworkProxySettings {
  return current;
}

/**
 * 由宿主（mica-config）注册的实时来源：每次解析前刷新一次当前设置，
 * 这样在设置页改了代理模式后，其他正在运行的进程（8787 运行时、app-server）下一次请求即可生效。
 */
export function setNetworkProxySettingsProvider(provider: (() => NetworkProxySettings) | undefined): void {
  settingsProvider = provider;
}

function liveSettings(): NetworkProxySettings {
  if (settingsProvider) {
    try {
      setNetworkProxySettings(settingsProvider());
    } catch {
      /* 读不到时沿用内存中已有的设置 */
    }
  }
  return current;
}

const SYSTEM_CACHE_MS = 5_000;
let systemCache: { at: number; url: string | null } | undefined;
let systemDetector: () => string | null = detectSystemProxyUrl;

/** 测试用：替换系统代理探测函数（传 undefined 恢复默认）。 */
export function setSystemProxyDetector(detector: (() => string | null) | undefined): void {
  systemDetector = detector ?? detectSystemProxyUrl;
  systemCache = undefined;
}

/** 读当前系统代理（带 5 秒缓存）；没有可用的 HTTP 代理时返回 null。 */
export function systemProxyUrl(): string | null {
  const now = Date.now();
  if (systemCache && now - systemCache.at < SYSTEM_CACHE_MS) return systemCache.url;
  let url: string | null = null;
  try {
    url = systemDetector();
  } catch {
    url = null;
  }
  systemCache = { at: now, url };
  return url;
}

export function detectSystemProxyUrl(): string | null {
  try {
    if (process.platform === 'darwin') return readDarwinSystemProxyUrl();
    return readEnvironmentProxyUrl(process.env);
  } catch {
    return null;
  }
}

export function readDarwinSystemProxyUrl(): string | null {
  const output = execFileSync('scutil', ['--proxy'], { encoding: 'utf8', timeout: 3000 });
  return parseScutilProxyOutput(output);
}

/** 解析 `scutil --proxy` 的输出：优先 HTTPS/HTTP 代理，只有 SOCKS 时视为不可用。 */
export function parseScutilProxyOutput(output: string): string | null {
  const fields = new Map<string, string>();
  for (const line of output.split('\n')) {
    const match = /^\s*([A-Za-z]+)\s*:\s*(.*?)\s*$/.exec(line);
    if (match?.[1]) fields.set(match[1], match[2] ?? '');
  }
  const hostPort = (prefix: 'HTTP' | 'HTTPS'): string | null => {
    if (fields.get(`${prefix}Enable`) !== '1') return null;
    const host = fields.get(`${prefix}Proxy`)?.trim();
    const port = fields.get(`${prefix}Port`)?.trim();
    if (!host || !port || !/^\d+$/.test(port)) return null;
    return `${host.includes(':') ? `[${host}]` : host}:${port}`;
  };
  const target = hostPort('HTTPS') ?? hostPort('HTTP');
  return target ? `http://${target}` : null;
}

export function readEnvironmentProxyUrl(env: Record<string, string | undefined>): string | null {
  const raw = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy;
  if (!raw) return null;
  try {
    return normalizeNetworkProxyUrl(raw);
  } catch {
    return null;
  }
}

/** 该目标应当使用的代理地址；直连时返回 null。 */
export function resolveNetworkProxyForUrl(target: string | URL): string | null {
  let url: URL;
  try {
    url = typeof target === 'string' ? new URL(target) : target;
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (bypassProxyHost(url.hostname)) return null;
  const settings = liveSettings();
  if (settings.mode === 'off') return null;
  if (settings.mode === 'manual') return settings.url ?? null;
  return systemProxyUrl();
}

export type NodeNetworkProxyFetch = (
  input: Parameters<typeof fetch>[0],
  init: Parameters<typeof fetch>[1],
  proxyUrl: string,
) => Promise<Response>;

let nodeProxyFetch: NodeNetworkProxyFetch | undefined;

/**
 * Node 的（Electron-as-Node）内置 fetch 不支持 per-request 代理参数，
 * 由宿主（desktop 的 8787 运行时）用 undici 的 ProxyAgent 注册实现；Bun 不需要。
 */
export function setNodeNetworkProxyFetch(impl: NodeNetworkProxyFetch | undefined): void {
  nodeProxyFetch = impl;
}

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  const url = (input as { url?: unknown }).url;
  return typeof url === 'string' ? url : String(input);
}

/** 走当前代理设置的 fetch；关闭代理时就是原生的 `globalThis.fetch`。 */
export async function micaFetch(
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
): Promise<Response> {
  const proxy = resolveNetworkProxyForUrl(requestUrl(input));
  if (!proxy) return globalThis.fetch(input, init);
  if ((globalThis as { Bun?: unknown }).Bun) {
    // Bun 支持 per-request 的 proxy 选项，只认 HTTP(S) 代理地址。
    const bunFetch = globalThis.fetch as unknown as (a: unknown, b: unknown) => Promise<Response>;
    return bunFetch(input, { ...(init ?? {}), proxy });
  }
  if (nodeProxyFetch) return nodeProxyFetch(input, init, proxy);
  return globalThis.fetch(input, init);
}
