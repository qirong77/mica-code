import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { fromMicaCookie, normalizeHost, SAME_SITE_NAMES, toMicaPayload, type SyncCookie } from './cookies.js';

const MAX_BODY = 128 * 1024;
const MAX_EVENT = 256 * 1024;
const MAX_SNAPSHOT = 16 * 1024 * 1024;
/** 单个来源的 localStorage + sessionStorage 上限；超过就不搬，宁可少搬也不拖垮服务。 */
const MAX_STORAGE_BYTES = 256 * 1024;
const MAX_STORAGE_ORIGINS = 32;
const MAX_STORAGE_KEYS = 4000;

/** 站点本地存储快照。登录态常常只在这里（token），cookie 同步带不过来。 */
type StorageSnapshot = {
  local: Record<string, string>;
  session: Record<string, string>;
  at: number;
};

type CookieEvent = { cookie: SyncCookie; removed: boolean };
export type CookieSyncObservation = {
  direction: 'upstream' | 'incremental' | 'snapshot' | 'to-browser' | 'reconcile' | 'storage';
  outcome: 'success' | 'error' | 'recovered';
  code: 'ok' | 'invalid-json' | 'stream-ended' | 'timeout' | 'unavailable' | 'request-failed' | 'http-error' | 'invalid-response' | 'write-rejected' | 'reconcile-incomplete';
  httpStatus?: number;
  reason: 'none' | 'http' | 'timeout' | 'connection-refused' | 'connection-reset' | 'dns' | 'invalid-response' | 'transport' | 'incomplete';
  deliveries: number;
  repairRequested: number;
  repairCompleted: number;
  repairPending: number;
  /** 浏览器逐条拒收的 cookie 数（属性冲突这类），不计成需要补偿的失败。 */
  skipped: number;
  failures: number;
  reconnects: number;
  durationMs: number;
};

class SyncFailure extends Error {
  constructor(readonly code: CookieSyncObservation['code'], readonly httpStatus?: number) { super(code); }
}

function normalizeCookie(value: unknown): SyncCookie | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if ('partitionKey' in raw || (raw.storeId != null && raw.storeId !== '0')) return null;
  if (typeof raw.name !== 'string' || !raw.name || typeof raw.value !== 'string') return null;
  if (typeof raw.hostOnly !== 'boolean' || typeof raw.secure !== 'boolean' || typeof raw.httpOnly !== 'boolean')
    return null;
  if (typeof raw.path !== 'string' || !raw.path.startsWith('/')) return null;
  if (typeof raw.sameSite !== 'string' || !SAME_SITE_NAMES.includes(raw.sameSite as SyncCookie['sameSite']))
    return null;
  if (raw.expiresAt !== null && (typeof raw.expiresAt !== 'number' || !Number.isFinite(raw.expiresAt))) return null;
  const host = normalizeHost(raw.host ?? raw.domain);
  if (!host || /[\s/:\\]/.test(host) || host.length > 253) return null;
  return {
    host,
    hostOnly: raw.hostOnly,
    name: raw.name,
    path: raw.path,
    value: raw.value,
    expiresAt: raw.expiresAt as number | null,
    secure: raw.secure,
    httpOnly: raw.httpOnly,
    sameSite: raw.sameSite as SyncCookie['sameSite'],
  };
}

/** `http(s)://host[:port]` 的裸来源；带路径、查询、凭据的一律不认（存储按来源隔离）。 */
function normalizeOrigin(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 512) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password || url.search || url.hash) return null;
  if (url.pathname !== '/' && url.pathname !== '') return null;
  return url.origin;
}

function readStorageMap(value: unknown, budget: { bytes: number; keys: number }): Record<string, string> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!key || key.length > 512 || typeof raw !== 'string') return null;
    budget.keys += 1;
    budget.bytes += Buffer.byteLength(key) + Buffer.byteLength(raw);
    if (budget.keys > MAX_STORAGE_KEYS || budget.bytes > MAX_STORAGE_BYTES) return null;
    out[key] = raw;
  }
  return out;
}

/** 标签页地址 → 它的来源；只看协议与 host，路径随便（页面本来就该有路径）。 */
function originOfUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null;
  } catch {
    return null;
  }
}

function readStorageSnapshot(
  value: unknown,
): { origin: string; local: Record<string, string>; session: Record<string, string> } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const origin = normalizeOrigin(input.origin);
  if (!origin) return null;
  const budget = { bytes: 0, keys: 0 };
  const local = readStorageMap(input.local, budget);
  const session = readStorageMap(input.session, budget);
  if (!local || !session) return null;
  return { origin, local, session };
}

/**
 * 把快照写进目标标签页的脚本。
 *
 * 只覆盖值不同的键，并把「改了几个」带回来：页面已经加载完了，写完还得重载一次才能让
 * 应用带着新 token 启动；没有改动就不重载，避免每开一次页面都多刷一遍。
 */
function storageExpression(snapshot: StorageSnapshot): string {
  return `(() => {
  const local = ${JSON.stringify(snapshot.local)};
  const session = ${JSON.stringify(snapshot.session)};
  let changed = 0;
  for (const key of Object.keys(local)) {
    try { if (localStorage.getItem(key) !== local[key]) { localStorage.setItem(key, local[key]); changed += 1; } } catch {}
  }
  for (const key of Object.keys(session)) {
    try { if (sessionStorage.getItem(key) !== session[key]) { sessionStorage.setItem(key, session[key]); changed += 1; } } catch {}
  }
  return { changed };
})()`;
}

function chromeCookie(value: unknown): SyncCookie | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if ('partitionKey' in raw || (raw.storeId != null && raw.storeId !== '0')) return null;
  return normalizeCookie({
    ...raw,
    host: raw.host ?? raw.domain,
    expiresAt: raw.expiresAt !== undefined ? raw.expiresAt : raw.session ? null : (raw.expirationDate ?? null),
  });
}

function eventFromUpstream(value: unknown): CookieEvent | null {
  if (!value || typeof value !== 'object') return null;
  const input = value as Record<string, unknown>;
  if (typeof input.removed !== 'boolean' || !input.cookie || typeof input.cookie !== 'object') return null;
  const raw = input.cookie as Record<string, unknown>;
  if ('partitionKey' in raw || (raw.storeId != null && raw.storeId !== '0')) return null;
  if (typeof raw.value !== 'string') return null;
  const cookie = raw.host !== undefined ? normalizeCookie(raw) : fromMicaCookie(raw);
  return cookie ? { cookie, removed: input.removed } : null;
}

async function resolveUpstreamEvent(value: unknown, base: string): Promise<CookieEvent | null> {
  if (!value || typeof value !== 'object') return null;
  const input = value as Record<string, unknown>;
  if (typeof input.removed !== 'boolean' || !input.cookie || typeof input.cookie !== 'object') return null;
  const identity = input.cookie as Record<string, unknown>;
  const host = normalizeHost(identity.domain);
  if (!host || typeof identity.name !== 'string' || typeof identity.path !== 'string') return null;
  const response = await fetch(`${base}/browser/cookies/all?domain=${encodeURIComponent(host)}&limit=20000`, {
    signal: AbortSignal.timeout(20000),
  });
  const result = await readJson(response, MAX_SNAPSHOT);
  if (result.truncated === true || !Array.isArray(result.cookies)) throw new Error('cookie scope incomplete');
  const match = result.cookies
    .map((entry) => {
      const raw = entry as Record<string, unknown>;
      return raw.host !== undefined ? normalizeCookie(raw) : fromMicaCookie(raw);
    })
    .find(
      (cookie) =>
        cookie?.host === host &&
        cookie.name === identity.name &&
        cookie.path === identity.path &&
        cookie.hostOnly === !String(identity.domain).startsWith('.'),
    );
  if (match) return { cookie: match, removed: false };
  return input.removed
    ? {
        removed: true,
        cookie: {
          host,
          hostOnly: !String(identity.domain).startsWith('.'),
          name: identity.name,
          path: identity.path,
          value: '',
          expiresAt: null,
          secure: false,
          httpOnly: false,
          sameSite: 'unspecified',
        },
      }
    : null;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  if (res.destroyed) return;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage, max = MAX_BODY): Promise<unknown> {
  let bytes = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > max) throw new Error('body too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

async function readJson(response: Response, max: number): Promise<Record<string, unknown>> {
  if (!response.ok) throw new SyncFailure('http-error', response.status);
  if (!response.body) throw new SyncFailure('invalid-response');
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > max) throw new SyncFailure('invalid-response');
    chunks.push(chunk);
  }
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
  if (!body || typeof body !== 'object' || body.ok === false) throw new SyncFailure('write-rejected');
  return body;
}

export async function startCookieService({
  micaBrowserUrl,
  port = 19387,
  onClientCount = () => {},
  onObservation = () => {},
  onWriteRejected = () => {},
  onInvalidCookie = () => {},
  extensionInfo,
}: {
  micaBrowserUrl: string;
  port?: number;
  onClientCount?: (count: number) => void;
  /** Metadata only; never includes cookie identity/value, URL or error text. */
  onObservation?: (event: CookieSyncObservation) => void;
  /** 浏览器逐条拒收的原因（只有键与固定 reason，没有 cookie 值）。 */
  onWriteRejected?: (entries: Array<{ name: string; domain: string; reason: string }>) => void;
  /** 扩展推来的单条事件在服务这一层就被挡掉时的原因（同样只有键与固定 reason）。 */
  onInvalidCookie?: (entry: { name: string; domain: string; reason: string }) => void;
  /** 磁盘上那份扩展的版本与最近更新时间，扩展据此判断自己要不要重载。 */
  extensionInfo?: () => { version: string; fingerprint: string; updatedAt: number };
}): Promise<{ port: number; close(): Promise<void> }> {
  if (!micaBrowserUrl) throw new Error('cookie service requires the browser URL');
  const upstream = new URL(micaBrowserUrl);
  if (upstream.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(upstream.hostname)) {
    throw new Error('browser URL must be local HTTP');
  }
  const base = upstream.href.replace(/\/+$/, '');
  const clients = new Set<ServerResponse>();
  const controller = new AbortController();
  let stopped = false;
  let writes = Promise.resolve();
  let revision = 0;
  let reconnects = 0;
  let deliveries = 0;
  let repairEpoch = 0;
  let repairRequested = 0;
  let repairCompleted = 0;
  let repairPending = 0;
  let writesSkipped = 0;
  const snapshots = new Map<string, { revision: number; repairEpoch: number }>();
  /** 来自 Chrome 的站点存储快照。只在内存里：token 不该再多一份落盘副本。 */
  const storage = new Map<string, StorageSnapshot>();
  /** 每个标签页最近一次写入的来源、快照时间与地址，用来避免重复写与重复重载。 */
  const appliedStorage = new Map<string, { origin: string; at: number; url: string }>();
  let storageApplyTimer: ReturnType<typeof setTimeout> | null = null;
  let storageApplyTask: Promise<void> = Promise.resolve();
  /** 扩展报上来的分区 cookie（CHIPS）身份，只有 domain|name：用于解释「为什么同步完还是没登录」。 */
  let partitioned: string[] = [];
  const failures = new Map<CookieSyncObservation['direction'], { count: number; since: number; degraded: boolean }>();
  function note(direction: CookieSyncObservation['direction'], error?: unknown, reconciled = false): void {
    // A stream gap invalidates older in-flight snapshot acknowledgments too.
    if (direction === 'upstream' && error !== undefined) {
      repairEpoch++; repairRequested++; repairPending++;
    }
    const state = failures.get(direction) ?? { count: 0, since: Date.now(), degraded: false };
    const recovering = state.degraded && error === undefined && (reconciled || repairPending === 0 || !['incremental', 'to-browser'].includes(direction));
    if (error !== undefined) {
      if (!state.degraded) state.since = Date.now();
      state.degraded = true;
      state.count++;
    } else if (reconciled || repairPending === 0 || !['incremental', 'to-browser'].includes(direction)) state.degraded = false;
    failures.set(direction, state);
    const name = error instanceof Error ? error.name : '';
    const code = error instanceof SyncFailure ? error.code : error === undefined ? 'ok' : name === 'SyntaxError' ? 'invalid-json' : name === 'TimeoutError' ? 'timeout'
      : error === 'stream-ended' ? 'stream-ended' : direction === 'upstream' ? 'unavailable' : 'request-failed';
    const transportCode = error && typeof error === 'object' ? (error as { cause?: { code?: unknown }; code?: unknown }).cause?.code ?? (error as { code?: unknown }).code : undefined;
    const reason: CookieSyncObservation['reason'] = error === undefined ? 'none' : code === 'http-error' ? 'http'
      : code === 'timeout' ? 'timeout' : ['invalid-json', 'invalid-response'].includes(code) ? 'invalid-response'
      : code === 'reconcile-incomplete' ? 'incomplete' : transportCode === 'ECONNREFUSED' ? 'connection-refused'
      : ['ECONNRESET', 'EPIPE'].includes(String(transportCode)) ? 'connection-reset' : ['ENOTFOUND', 'EAI_AGAIN'].includes(String(transportCode)) ? 'dns' : 'transport';
    try { onObservation({ direction, outcome: error === undefined ? (recovering ? 'recovered' : 'success') : 'error', code, reason,
      ...(error instanceof SyncFailure && error.httpStatus ? { httpStatus: error.httpStatus } : {}),
      failures: state.count, reconnects, deliveries, repairRequested, repairCompleted, repairPending, skipped: writesSkipped, durationMs: Math.max(0, Date.now() - state.since) }); }
    catch { /* diagnostics cannot stop cookie synchronization */ }
  }

  function enqueue<T>(job: () => Promise<T>): Promise<T> {
    const result = writes.then(job);
    writes = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  async function listOpenTabs(): Promise<Array<{ id: string; url: string }>> {
    const response = await fetch(`${base}/browser/tabs`, { signal: AbortSignal.timeout(15000) });
    const body = await readJson(response, MAX_SNAPSHOT);
    if (!Array.isArray(body.tabs)) throw new SyncFailure('invalid-response');
    return body.tabs
      .map((item) => item as Record<string, unknown>)
      .map((item) => ({
        id: typeof item.id === 'string' ? item.id : '',
        url: typeof item.url === 'string' ? item.url : '',
      }))
      .filter((tab) => tab.id && tab.url);
  }

  /**
   * 把缓存的存储写进同名来源的标签页。
   *
   * 页面是「先加载、后被写入」的，所以写回 changed>0 时要重载一次，应用才会带着新 token
   * 重新启动；已经一致的标签页既不再写也不重载。标签页在写入途中被关掉或跳走是正常竞态，
   * 4xx 只跳过，不计成同步故障。
   */
  async function applyStorage(): Promise<void> {
    if (stopped || storage.size === 0) return;
    let tabs: Array<{ id: string; url: string }>;
    try {
      tabs = await listOpenTabs();
    } catch (error) {
      note('storage', error);
      return;
    }
    for (const tab of tabs) {
      if (stopped) return;
      const origin = originOfUrl(tab.url);
      const snapshot = origin ? storage.get(origin) : undefined;
      if (!origin || !snapshot) continue;
      const applied = appliedStorage.get(tab.id);
      if (applied?.origin === origin && applied.at === snapshot.at && applied.url === tab.url) continue;
      const expression = storageExpression(snapshot);
      if (Buffer.byteLength(expression) > MAX_BODY) continue;
      try {
        const response = await fetch(`${base}/browser/tabs/${encodeURIComponent(tab.id)}/evaluate`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ expression }),
          signal: AbortSignal.timeout(20000),
        });
        const result = await readJson(response, MAX_BODY);
        appliedStorage.set(tab.id, { origin, at: snapshot.at, url: tab.url });
        deliveries++;
        note('storage');
        const changed = Number((result.value as Record<string, unknown> | undefined)?.changed ?? 0);
        if (!(changed > 0)) continue;
        const reload = await fetch(`${base}/browser/tabs/${encodeURIComponent(tab.id)}/navigate`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'reload' }),
          signal: AbortSignal.timeout(20000),
        });
        if (!reload.ok) throw new SyncFailure('http-error', reload.status);
      } catch (error) {
        if (!(error instanceof SyncFailure && (error.httpStatus === 404 || error.httpStatus === 400))) {
          note('storage', error);
        }
      }
    }
  }

  function scheduleStorageApply(): void {
    if (stopped || storageApplyTimer) return;
    storageApplyTimer = setTimeout(() => {
      storageApplyTimer = null;
      storageApplyTask = storageApplyTask.then(applyStorage, applyStorage);
      // 只做一次很短的合并：站点常常在首屏 API 返回后立刻跳登录页，晚几百毫秒就永远追不上那个来源了。
    }, 80);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const origin = req.headers.origin;
    if (typeof origin === 'string' && !/^chrome-extension:\/\/[a-p]{32}$/.test(origin)) {
      send(res, 403, { ok: false });
      return;
    }
    const host = req.headers.host;
    if (!host || !/^(?:127\.0\.0\.1|localhost):\d+$/.test(host)) {
      send(res, 403, { ok: false });
      return;
    }
    const path = new URL(req.url || '/', `http://${host}`).pathname;
    if (req.method === 'GET' && path === '/health') {
      const info = extensionInfo?.();
      send(res, 200, {
        ok: true,
        connected: clients.size > 0,
        ...(info ? { extension: { version: info.version, fingerprint: info.fingerprint, updatedAt: info.updatedAt } } : {}),
      });
      return;
    }
    if (req.method === 'GET' && path === '/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      clients.add(res);
      onClientCount(clients.size);
      res.on('close', () => {
        clients.delete(res);
        onClientCount(clients.size);
      });
      return;
    }
    if (req.method === 'GET' && path === '/snapshot') {
      try {
        const snapshot = await enqueue(async () => {
          const response = await fetch(`${base}/browser/cookies/all?limit=20000`, {
            signal: AbortSignal.timeout(20000),
          });
          const body = await readJson(response, MAX_SNAPSHOT);
          if (
            body.truncated === true ||
            !Array.isArray(body.cookies) ||
            body.cookies.length > 20000 ||
            (typeof body.total === 'number' && body.total > 20000)
          )
            throw new Error('snapshot incomplete');
          const cookies = body.cookies.map((item) => {
            const raw = item as Record<string, unknown>;
            return raw.host !== undefined ? normalizeCookie(raw) : fromMicaCookie(raw);
          });
          if (cookies.some((item) => item === null)) throw new Error('invalid snapshot cookie');
          const deliveryId = randomUUID();
          if (snapshots.size >= 16) snapshots.delete(snapshots.keys().next().value!);
          snapshots.set(deliveryId, { revision, repairEpoch });
          return { cookies, revision, repairEpoch, deliveryId };
        });
        note('snapshot');
        send(res, 200, snapshot);
      } catch (error) {
        note('snapshot', error);
        send(res, 502, { ok: false, error: 'snapshot unavailable or incomplete' });
      }
      return;
    }
    if (req.method === 'POST' && path === '/ack') {
      try {
        const value = await readBody(req) as Record<string, unknown>;
        if (!value || value.kind !== 'snapshot' || typeof value.deliveryId !== 'string' || !Number.isSafeInteger(value.repairEpoch) || !Number.isSafeInteger(value.revision) ||
          Number(value.revision) < 0 || Number(value.revision) > revision || !Number.isSafeInteger(value.failed) || Number(value.failed) < 0 ||
          !Number.isSafeInteger(value.skipped) || Number(value.skipped) < 0) { send(res, 400, { ok: false }); return; }
        const delivered = snapshots.get(value.deliveryId);
        if (!delivered || delivered.revision !== value.revision || delivered.repairEpoch !== value.repairEpoch) {
          send(res, 409, { ok: false }); return;
        }
        snapshots.delete(value.deliveryId);
        if (Number(value.failed) > 0 || Number(value.skipped) > 0) note('reconcile', new SyncFailure('reconcile-incomplete'));
        else if (value.repairEpoch === repairEpoch) {
          repairCompleted += repairPending;
          repairPending = 0;
          note('reconcile', undefined, true);
          for (const direction of ['incremental', 'to-browser'] as const) {
            if (failures.get(direction)?.degraded) note(direction, undefined, true);
          }
        }
        send(res, 200, { ok: true });
      } catch { send(res, 400, { ok: false }); }
      return;
    }
    if (req.method === 'GET' && path === '/storage') {
      // 只报「搬了哪些来源、有哪些键」，值一律不出去——排查同步时够用，又不会把 token 扩散。
      send(res, 200, {
        ok: true,
        partitioned,
        origins: [...storage.entries()].map(([origin, snapshot]) => ({
          origin,
          at: snapshot.at,
          local: Object.keys(snapshot.local),
          session: Object.keys(snapshot.session),
        })),
      });
      return;
    }
    if (req.method === 'POST' && path === '/diagnostics') {
      let input: unknown;
      try {
        input = await readBody(req);
      } catch {
        send(res, 400, { ok: false });
        return;
      }
      const list = (input as { partitioned?: unknown })?.partitioned;
      partitioned = Array.isArray(list)
        ? list.filter((item): item is string => typeof item === 'string' && item.length > 0 && item.length <= 300).slice(0, 200)
        : [];
      send(res, 200, { ok: true, partitioned: partitioned.length });
      return;
    }
    if (req.method === 'POST' && path === '/storage') {
      let input: unknown;
      try {
        input = await readBody(req, MAX_STORAGE_BYTES + 32 * 1024);
      } catch {
        send(res, 400, { ok: false });
        return;
      }
      const parsed = readStorageSnapshot(input);
      if (!parsed) {
        send(res, 400, { ok: false });
        return;
      }
      storage.set(parsed.origin, { local: parsed.local, session: parsed.session, at: Date.now() });
      while (storage.size > MAX_STORAGE_ORIGINS) {
        const oldest = [...storage.entries()].sort((a, b) => a[1].at - b[1].at)[0];
        if (!oldest) break;
        storage.delete(oldest[0]);
      }
      scheduleStorageApply();
      send(res, 200, { ok: true, origin: parsed.origin, origins: storage.size });
      return;
    }
    if (req.method === 'POST' && path === '/events') {
      // 服务自己挡掉一条事件时说清挡的理由：只记名字 / 域 / 固定原因，不记 cookie 值。
      const reject = (reason: string, raw?: unknown) => {
        const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
        try {
          onInvalidCookie({
            name: typeof record.name === 'string' ? record.name.slice(0, 200) : '',
            domain: typeof record.domain === 'string' ? record.domain.slice(0, 200) : '',
            reason,
          });
        } catch {
          /* diagnostics cannot stop cookie synchronization */
        }
        send(res, 400, { ok: false });
      };
      if (!/^application\/json\b/.test(String(req.headers['content-type'] || ''))) {
        send(res, 415, { ok: false });
        return;
      }
      let input: unknown;
      try {
        input = await readBody(req);
      } catch {
        reject('invalid-json');
        return;
      }
      if (
        !input ||
        typeof input !== 'object' ||
        typeof (input as CookieEvent).removed !== 'boolean' ||
        'partitionKey' in input ||
        ('storeId' in input && (input as Record<string, unknown>).storeId !== '0')
      ) {
        reject('event-shape', (input as CookieEvent | undefined)?.cookie);
        return;
      }
      const rawCookie = (input as CookieEvent).cookie;
      if (
        !rawCookie ||
        typeof rawCookie !== 'object' ||
        ('storeId' in rawCookie && (rawCookie as Record<string, unknown>).storeId !== '0') ||
        'partitionKey' in rawCookie
      ) {
        reject('cookie-shape', rawCookie);
        return;
      }
      const cookie = chromeCookie(rawCookie);
      if (!cookie) {
        reject('cookie-shape', rawCookie);
        return;
      }
      const event = { cookie, removed: (input as CookieEvent).removed };
      const write = enqueue(async () => {
        const response = await fetch(`${base}/browser/cookies/${event.removed ? 'remove' : 'set'}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ cookies: [toMicaPayload(cookie)] }),
          signal: AbortSignal.timeout(20000),
        });
        const result = await readJson(response, MAX_BODY);
        // 浏览器逐条拒收（属性冲突这类）不是传输故障：这条 cookie 就是写不进去，
        // 记下来跳过即可。把它当成失败会让补偿永远收不了口——每轮重试同样一条，失败数只增不减。
        const rejected = Array.isArray(result.failed) ? (result.failed as Array<Record<string, unknown>>) : [];
        if (rejected.length) {
          writesSkipped += rejected.length;
          try {
            onWriteRejected(
              rejected.slice(0, 20).map((entry) => ({
                name: typeof entry.name === 'string' ? entry.name : '',
                domain: typeof entry.domain === 'string' ? entry.domain : '',
                reason: typeof entry.reason === 'string' ? entry.reason.slice(0, 200) : '',
              })),
            );
          } catch {
            /* diagnostics cannot stop cookie synchronization */
          }
        }
        return { revision: ++revision, skipped: rejected.length };
      });
      try {
        const written = await write;
        send(res, 200, { ok: true, revision: written.revision, skipped: written.skipped });
        deliveries++;
        note('to-browser');
      } catch (error) {
        repairEpoch++; repairRequested++; repairPending++;
        note('to-browser', error);
        send(res, 502, { ok: false, error: 'browser write failed' });
      }
      return;
    }
    send(res, 404, { ok: false });
  }

  const server = createServer((req, res) => {
    void handle(req, res).catch(() => send(res, 500, { ok: false }));
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
  } catch (error) {
    controller.abort();
    throw error;
  }

  async function relay(): Promise<void> {
    let delay = 500;
    let reconnecting = false;
    while (!stopped) {
      try {
        const response = await fetch(`${base}/browser/cookies/events`, {
          headers: { accept: 'text/event-stream' },
          signal: controller.signal,
        });
        if (!response.ok) throw new SyncFailure('http-error', response.status);
        if (!response.body) throw new SyncFailure('invalid-response');
        note('upstream');
        if (reconnecting) for (const client of clients) client.end();
        let buffer = '';
        let data: string[] = [];
        let dataSize = 0;
        const decoder = new TextDecoder();
        for await (const bytes of response.body) {
          buffer += decoder.decode(bytes, { stream: true });
          if (buffer.length > MAX_EVENT) throw new Error('event too large');
          let newline: number;
          while ((newline = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, newline).replace(/\r$/, '');
            buffer = buffer.slice(newline + 1);
            if (!line) {
              if (data.length) {
                try {
                  const raw = JSON.parse(data.join('\n')) as unknown;
                  const relayed = await enqueue(async () => {
                    const event =
                      clients.size > 0 ? (eventFromUpstream(raw) ?? (await resolveUpstreamEvent(raw, base))) : null;
                    if (event) {
                      delay = 500;
                      const frame = `data: ${JSON.stringify({ ...event, revision: ++revision })}\n\n`;
                      let sent = false;
                      for (const client of clients) {
                        if (client.writableLength > MAX_EVENT * 4) {
                          clients.delete(client);
                          client.end();
                        } else { client.write(frame); sent = true; }
                      }
                      return sent;
                    }
                    return false;
                  });
                  if (relayed) { deliveries++; note('incremental'); }
                } catch (error) {
                  repairEpoch++; repairRequested++; repairPending++;
                  note('incremental', error);
                  // Reconnect clients so their snapshot repairs a failed incremental read.
                  for (const client of clients) client.end();
                }
              }
              data = [];
              dataSize = 0;
            } else if (line.startsWith('data:')) {
              const part = line.slice(5).trimStart();
              dataSize += part.length;
              if (dataSize > MAX_EVENT) throw new Error('event too large');
              data.push(part);
            }
          }
        }
        if (!stopped) note('upstream', 'stream-ended');
      } catch (error) {
        if (!stopped && !controller.signal.aborted) note('upstream', error);
      }
      if (stopped) break;
      reconnecting = true;
      reconnects++;
      for (const client of clients) client.end();
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          controller.signal.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, delay);
        controller.signal.addEventListener('abort', done, { once: true });
      });
      delay = Math.min(delay * 2, 15000);
    }
  }
  /**
   * 盯着受控浏览器的窗口事件：页面新开、跳到别的地址、被关闭都会推一条 `browser:changed`，
   * 收到就重试一次「把存储写进同名来源的标签页」——用户打开页面的那一刻正好是应用读 token
   * 的时候，晚一点写就得靠重载补。
   */
  async function watchTabs(): Promise<void> {
    let delay = 1000;
    while (!stopped) {
      try {
        const response = await fetch(`${base}/browser/events`, {
          headers: { accept: 'text/event-stream' },
          signal: controller.signal,
        });
        if (!response.ok) throw new SyncFailure('http-error', response.status);
        if (!response.body) throw new SyncFailure('invalid-response');
        delay = 1000;
        scheduleStorageApply();
        let buffer = '';
        const decoder = new TextDecoder();
        for await (const bytes of response.body) {
          buffer += decoder.decode(bytes, { stream: true });
          if (buffer.length > MAX_EVENT) buffer = '';
          let newline: number;
          while ((newline = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, newline).replace(/\r$/, '');
            buffer = buffer.slice(newline + 1);
            if (line.startsWith('data:')) scheduleStorageApply();
          }
        }
      } catch (error) {
        if (!stopped && !controller.signal.aborted) note('storage', error);
      }
      if (stopped) break;
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          controller.signal.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, delay);
        controller.signal.addEventListener('abort', done, { once: true });
      });
      delay = Math.min(delay * 2, 15000);
    }
  }

  const relayTask = relay();
  const tabsTask = watchTabs();
  scheduleStorageApply();
  const heartbeat = setInterval(() => {
    for (const client of clients) {
      if (client.writableLength < MAX_EVENT) client.write(': ping\n\n');
      else client.end();
    }
  }, 20_000);
  heartbeat.unref?.();
  return {
    port: (server.address() as { port: number }).port,
    async close() {
      if (stopped) return;
      stopped = true;
      if (storageApplyTimer) {
        clearTimeout(storageApplyTimer);
        storageApplyTimer = null;
      }
      clearInterval(heartbeat);
      controller.abort();
      for (const client of clients) client.end();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await relayTask;
      await tabsTask;
      await storageApplyTask;
      await writes;
    },
  };
}
