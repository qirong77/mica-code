import {
  ensureSessionServiceRegistered,
  sessionServiceAuthHeaders,
  sessionServiceBaseUrl,
  sessionServiceConnection,
  sessionServiceEnabled,
} from '@packages/mica-config/sessionServiceConfig.js';
import { createHash, randomUUID } from 'node:crypto';
import type { PersistedSession, SessionStoreLike, SessionSummary } from './sessionStore.js';
import { decodeCloudSession, encodeCloudSession, type CloudSessionMessage } from './cloud-codec.js';
import { timeCloudRequest } from './cloudRequestTiming.js';
import { createCloudDirectory } from './cloudDirectory.js';
import { createCloudLivePublisher } from './cloudLiveTurn.js';
import type { LiveTurnDisplay } from './liveTurn.js';
import {
  fetchSessionService,
  isCertificateVerificationError,
  readSessionServiceBytes,
  readSessionServiceJson,
  SessionServiceBodyTimeoutError,
} from '@packages/mica-common/wireObfuscation.js';
import { logger } from '@packages/mica-diagnostics/index.js';

/**
 * 租约 TTL。它同时是「进程被杀/强退后，下一实例要被挡多久」的上限：被杀进程
 * 没法释放租约，只能等它自然过期。60s 意味着一次强退最多能卡住下一轮一分钟
 * （线上实测 2026-12-22 01:23 重启后续聊，连点几次都在 409）。30s + 7.5s 续租
 * 在正常网络下留了 4 次续租余量，丢租约后同一 owner 还有 60s 的恢复宽限期
 * （见 LEASE_RECOVERY_GRACE_MS），所以把 TTL 砍半不会更容易掉锁。
 */
const LEASE_MS = 30_000;
/** 预热租约的 TTL：只用来盖住「用户已经在输入框里、马上要发」的窗口，不续租、到期自灭。 */
const PREWARM_LEASE_MS = 20_000;
/**
 * Lease renewal policy. Renewing early with a short per-attempt timeout leaves
 * room for several attempts inside one TTL. When the renewal budget runs out,
 * the same owner can still re-acquire the lease (the service grants it again
 * after expiry unless another writer took it), so a lost response must not end
 * the turn immediately: keep trying for a bounded grace window.
 */
const LEASE_RENEW_DELAY_DIVISOR = 4;
const LEASE_ATTEMPT_TIMEOUT_MS = 5_000;
const LEASE_RENEW_CYCLE_MS = 15_000;
const LEASE_RECOVERY_GRACE_MS = 60_000;
const READ_RETRY_DELAYS_MS = [200, 600] as const;
/** Running leases are a UI hint; do not let a broken proxy hold the poll for 30s. */
const RUNNING_TIMEOUT_MS = 8_000;
const CHECKPOINT_RETRY_DELAYS_MS = [200, 600, 1500] as const;
/**
 * Idempotent writes get their own budget. A dropped socket is far more common
 * than a real conflict (mobile/proxy hops close idle connections), and a lease
 * or release that never reached the server must not end the user's turn.
 */
const IDEMPOTENT_WRITE_RETRY_DELAYS_MS = [250, 750, 2000] as const;
const CHECKPOINT_TIMEOUT_MS = 45_000;
/**
 * A checkpoint that loses its response is replayed exactly once with the same
 * idempotency key. When the first attempt committed, the service answers the
 * replay from its receipt table, so this is a confirmation rather than a second
 * write; when it did not, the replay performs the write the client never saw
 * acknowledged.
 */
const CHECKPOINT_REPLAY_DELAY_MS = 500;
const cloudLog = logger('session-cloud');
type Json = Record<string, unknown>;

function shortLeaseId(value: string): string {
  return value.length <= 10 ? value : `…${value.slice(-8)}`;
}

function sessionIdFromPath(path: string): string | undefined {
  const match = /^v1\/sessions\/([^/?]+)/.exec(path);
  if (!match) return undefined;
  try { return decodeURIComponent(match[1]!); } catch { return undefined; }
}

function isLeaseLost(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const value = error as CloudSessionError & { details?: unknown };
  const kind = value.details && typeof value.details === 'object'
    ? (value.details as { kind?: unknown }).kind
    : undefined;
  return (value.status === 409 && (
    value.code === 'lease_required' ||
    kind === 'lease_required' ||
    (value.code === 'conflict' && /active writer lease/i.test(value.message))
  )) ||
    error.message === 'Cloud session lease expired';
}

/** Transport-level failure: there is no HTTP answer to interpret. */
function isNetworkFailure(error: unknown): boolean {
  return error instanceof CloudSessionError &&
    error.status === 0 &&
    (error.code === 'network_error' || error.code === 'timeout');
}

/** A keyed checkpoint may have committed before its successful HTTP body was lost. */
function isCheckpointAckUnknown(error: unknown): boolean {
  return isNetworkFailure(error) || (
    error instanceof CloudSessionError &&
    error.code === 'response_body' &&
    error.status >= 200 &&
    error.status < 300
  );
}

function isRevisionConflict(error: unknown): boolean {
  return error instanceof CloudSessionError &&
    error.status === 409 &&
    (error.code === 'revision_conflict' || /content revision is \d+; expected \d+/.test(error.message));
}

/** Another writer holds the session: retrying the same owner cannot succeed. */
function isLeaseConflict(error: unknown): boolean {
  return error instanceof CloudSessionError &&
    error.status === 409 &&
    (error.code === 'lease_conflict' || error.code === 'conflict');
}

/**
 * 死进程（被杀/崩溃的 app-server、上一次运行、强退的桌面端）留下的租约要等 TTL 过期
 * 才消失。服务端 409 的 details 带上当前持有者的类型与 expiresAt，客户端据此分辨：
 *
 * - 租约在等一会儿就会过期：先等它，过期后立刻重取，别把用户的发送直接打回
 *   「该会话正在另一个窗口或终端运行」（2026-12-22 强退重开后续聊的报错就是它）。
 * - 持有者还活着：它会续租，expiresAt 会在我们下一次探测时往后移 → 立刻放弃等待，
 *   按「另一个窗口在跑」返回，不把用户晾在「同步会话」上。
 *
 * 每 2s 重试一次 acquire（幂等、几十字节）：既能在过期瞬间拿到锁，也能在持有者续租
 * 后的一步内发现对方还活着。总等待有上限（一份 TTL + 余量）。
 */
const LEASE_CONFLICT_POLL_MS = 2_000;
const LEASE_CONFLICT_WAIT_CEILING_MS = 35_000;
/** 被别处挡住时，预热的退避上限：避免用户每敲一下字就换来一次 409。 */
const PREWARM_CONFLICT_BACKOFF_MS = 15_000;

type LeaseHolder = { expiresAt: number; kind?: string };

function leaseConflictHolder(error: unknown): LeaseHolder | undefined {
  if (!isLeaseConflict(error)) return undefined;
  const details = (error as CloudSessionError).details;
  const lease = details && typeof details === 'object'
    ? (details as { lease?: { kind?: unknown; expiresAt?: unknown } }).lease
    : undefined;
  if (!lease || typeof lease.expiresAt !== 'number' || !Number.isFinite(lease.expiresAt)) return undefined;
  return {
    expiresAt: lease.expiresAt,
    ...(typeof lease.kind === 'string' ? { kind: lease.kind } : {}),
  };
}

export { sessionServiceEnabled as cloudSessionEnabled };

export class CloudSessionError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly details?: unknown,
    readonly trace?: string,
    readonly attemptTraces: readonly string[] = [],
  ) {
    super(message);
  }
}

export class CloudSessionClient {
  private readonly base: URL;
  private readonly config: ReturnType<typeof sessionServiceConnection>;
  private runningInFlight: Promise<{
    sessionIds: string[];
    sessions?: Array<{
      id?: string;
      title?: string | null;
      cwd?: string | null;
      updatedAt?: number;
      originMachineId?: string;
    }>;
  }> | undefined;
  constructor(
    raw?: string,
    token?: string,
    private readonly transport: typeof fetch = fetch,
  ) {
    this.config = sessionServiceConnection(raw, token);
    this.base = sessionServiceBaseUrl(this.config);
  }

  private async request<T>(
    path: string,
    body?: Json | Uint8Array,
    binary = false,
    method: 'GET' | 'POST' | 'DELETE' = body === undefined ? 'GET' : 'POST',
    options: {
      retryWrites?: boolean;
      replayAck?: boolean;
      retryDelaysMs?: readonly number[];
      timeoutMs?: number;
      /** Maximum wall-clock budget for all attempts, excluding registration. */
      deadlineMs?: number;
    } = {},
  ): Promise<T> {
    const safeToRetry = method === 'GET' || options.retryWrites === true;
    const operation = `${method} ${new URL(path, this.base).pathname}`;
    const retries = safeToRetry
      ? (options.retryDelaysMs ??
        (options.retryWrites ? CHECKPOINT_RETRY_DELAYS_MS : READ_RETRY_DELAYS_MS))
      : [];
    let response: Response | undefined;
    let value: {
      ok?: boolean;
      data?: T;
      error?: { message?: string; code?: string; details?: unknown; trace?: string };
    } | null = null;
    const deadlineAt = options.deadlineMs === undefined
      ? undefined
      : performance.now() + Math.max(1, options.deadlineMs);
    const attemptTraces: string[] = [];
    let lastTrace: string | undefined;
    let deadlineExceeded = false;
    for (let attempt = 0; attempt <= retries.length; attempt += 1) {
      const headers = new Headers(sessionServiceAuthHeaders(this.config));
      if (body !== undefined)
        headers.set(
          'content-type',
          body instanceof Uint8Array ? 'application/octet-stream' : 'application/json',
        );
      // Registration is its own retried metadata call. Starting the operation
      // clock before it charges a slow registration to the request budget and
      // turns a healthy write into a timeout.
      let timing: ReturnType<typeof timeCloudRequest> | undefined;
      let controller: AbortController | undefined;
      let headerTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await ensureSessionServiceRegistered(this.config, this.transport);
        timing = timeCloudRequest(method, path);
        lastTrace = timing.trace;
        attemptTraces.push(timing.trace);
        headers.set('x-mica-trace', timing.trace);
        const remainingMs = deadlineAt === undefined
          ? undefined
          : Math.floor(deadlineAt - performance.now());
        if (remainingMs !== undefined && remainingMs <= 0) {
          deadlineExceeded = true;
          timing.finish();
          break;
        }
        const requestTimeoutMs = Math.max(1, Math.min(options.timeoutMs ?? 30_000, remainingMs ?? 30_000));
        controller = new AbortController();
        headerTimer = setTimeout(
          () => controller?.abort(new DOMException('response headers timed out', 'TimeoutError')),
          requestTimeoutMs,
        );
        response = await fetchSessionService(this.transport, new URL(path, this.base), {
          method,
          headers,
          redirect: 'error',
          // 30 秒：列表分页、大对象读取走同一条通道，10 秒在慢链路上会把「能成功」
          // 误判成失败（2500+ 会话时实测单页就要 5–10 秒）。
          signal: controller.signal,
          body:
            body === undefined
              ? undefined
              : body instanceof Uint8Array
                ? Buffer.from(body)
                : JSON.stringify(body),
        }, timing.sending);
        if (headerTimer) {
          clearTimeout(headerTimer);
          headerTimer = undefined;
        }
        timing.headers(response);
      } catch (error) {
        if (headerTimer) {
          clearTimeout(headerTimer);
          headerTimer = undefined;
        }
        timing?.finish();
        if (isCertificateVerificationError(error)) {
          cloudLog.error('tls-certificate-failed', {
            operation,
            trace: timing?.trace,
            error: error instanceof Error ? error.message : String(error),
          });
          throw new CloudSessionError(
            `Cloud session service ${operation} failed TLS certificate verification. ` +
              'Check the system clock, VPN/proxy certificate, and trusted root certificates. ' +
              `trace=${timing?.trace ?? 'unknown'}`,
            0,
            'tls_certificate',
            undefined,
            timing?.trace,
            attemptTraces,
          );
        }
        if (attempt < retries.length) {
          const remainingMs = deadlineAt === undefined ? undefined : deadlineAt - performance.now();
          const delayMs = retries[attempt]!;
          if (remainingMs !== undefined && remainingMs <= delayMs) {
            deadlineExceeded = true;
            break;
          }
          cloudLog.warn('request-retry', {
            operation,
            trace: timing?.trace,
            attempt: attempt + 1,
            of: retries.length + 1,
            error: error instanceof Error ? error.message : String(error),
          });
          await retryDelay(delayMs);
          continue;
        }
        const detail =
          error instanceof Error && error.message && error.message !== 'fetch failed'
            ? `: ${error.message}`
            : '';
        throw new CloudSessionError(
          controller?.signal.aborted
            ? `Cloud session service ${operation} timed out before response headers ` +
              `(attempt ${attempt + 1}/${retries.length + 1}; trace=${lastTrace ?? 'unknown'})`
            : `Cloud session service ${operation} failed${detail} ` +
              `(attempt ${attempt + 1}/${retries.length + 1}; trace=${lastTrace ?? 'unknown'})`,
          0,
          controller?.signal.aborted ? 'timeout' : 'network_error',
          undefined,
          lastTrace,
          attemptTraces,
        );
      }
      // Reads are safe to replay. A transient gateway failure should not surface as
      // an empty session list or a broken history page when the next hop recovers.
      if (safeToRetry && [502, 503, 504].includes(response.status) && attempt < retries.length) {
        timing.finish();
        await response.body?.cancel();
        const remainingMs = deadlineAt === undefined ? undefined : deadlineAt - performance.now();
        const delayMs = retries[attempt]!;
        if (remainingMs !== undefined && remainingMs <= delayMs) {
          deadlineExceeded = true;
          response = undefined;
          break;
        }
        cloudLog.warn('request-retry', {
          operation,
          trace: timing.trace,
          status: response.status,
          attempt: attempt + 1,
          of: retries.length + 1,
        });
        await retryDelay(delayMs);
        response = undefined;
        continue;
      }
      try {
        const bodyDeadlineMs = deadlineAt === undefined
          ? undefined
          : Math.max(1, Math.floor(deadlineAt - performance.now()));
        const bodyReadOptions = {
          inactivityTimeoutMs: options.timeoutMs ?? 30_000,
          ...(bodyDeadlineMs === undefined ? {} : { timeoutMs: bodyDeadlineMs }),
          onProgress: (bytes: number) => timing?.progress(bytes),
        };
        if (response.ok && binary) return new Uint8Array(await readSessionServiceBytes(response, bodyReadOptions)) as T;
        value = await readSessionServiceJson(response, bodyReadOptions);
      } catch (error) {
        const bodyTimedOut = error instanceof SessionServiceBodyTimeoutError
          || controller?.signal.aborted === true;
        if (bodyTimedOut) controller?.abort();
        const retryableReadError = bodyTimedOut || !(error instanceof SyntaxError);
        // Reads are safe to replay, and a keyed checkpoint with a lost ACK is
        // authorized to replay by the same receipt path as before headers.
        const shouldReplayBody =
          (retryableReadError && safeToRetry) ||
          (response.ok && options.replayAck === true);
        if (
          shouldReplayBody &&
          attempt < retries.length
        ) {
          const remainingMs = deadlineAt === undefined ? undefined : deadlineAt - performance.now();
          const delayMs = retries[attempt]!;
          if (remainingMs === undefined || remainingMs > delayMs) {
            timing.finish(true);
            cloudLog.warn('request-retry', {
              operation,
              trace: timing.trace,
              status: response.status,
              attempt: attempt + 1,
              of: retries.length + 1,
              error: error instanceof Error ? error.message : String(error),
            });
            await retryDelay(delayMs);
            response = undefined;
            continue;
          }
        }
        timing.finish(true);
        const reason = bodyTimedOut ? 'timed out' : 'could not be read or decoded';
        throw new CloudSessionError(
          `Cloud session service response body ${reason} (HTTP ${response.status}; trace=${timing.trace})`,
          response.status,
          'response_body',
          undefined,
          timing.trace,
          attemptTraces,
        );
      } finally {
        timing.finish();
      }
      break;
    }
    if (!response)
      throw new CloudSessionError(
        deadlineExceeded
          ? `Cloud session service ${operation} timed out before response headers ` +
            `(deadline; trace=${lastTrace ?? 'unknown'})`
          : `Cloud session service ${operation} failed (trace=${lastTrace ?? 'unknown'})`,
        0,
        deadlineExceeded ? 'timeout' : 'network_error',
        undefined,
        lastTrace,
        attemptTraces,
      );
    if (!response.ok || value?.ok !== true || value.data === undefined) {
      const responseTrace = response.headers.get('x-mica-trace') ?? value?.error?.trace ?? lastTrace;
      if (response.status === 404 || response.status === 409) {
        cloudLog.warn('request-failed', {
          operation,
          trace: responseTrace,
          status: response.status,
          code: value?.error?.code,
          sessionId: sessionIdFromPath(path),
          details: value?.error?.details,
        });
      }
      throw new CloudSessionError(
        `${value?.error?.message ?? `Cloud session service did not acknowledge the request (HTTP ${response.status})`} ` +
          `(trace=${responseTrace ?? 'unknown'})`,
        response.status,
        value?.error?.code,
        value?.error?.details,
        responseTrace,
        attemptTraces,
      );
    }
    return value.data;
  }

  private session(id: string): string {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(id)) throw new Error('Invalid cloud session id');
    return `v1/sessions/${encodeURIComponent(id)}`;
  }
  detail(id: string): Promise<unknown> {
    return this.request(this.session(id));
  }
  /** Light UI history projection (`?meta=1`); far smaller than `detail` for long sessions. */
  history(id: string): Promise<unknown> {
    return this.request(`${this.session(id)}/history?meta=1`);
  }
  async meta(
    id: string,
    {
      includeTurnTimings = false,
      includeSystemPrompt = false,
    }: { includeTurnTimings?: boolean; includeSystemPrompt?: boolean } = {},
  ): Promise<Record<string, unknown> & { revision: number }> {
    const params = new URLSearchParams();
    if (includeTurnTimings) params.set('timings', '1');
    if (includeSystemPrompt) params.set('prompt', '1');
    const query = params.size ? `?${params}` : '';
    const value = await this.request<Record<string, unknown>>(`${this.session(id)}/meta${query}`);
    if (value?.id !== id) throw new Error('Invalid cloud session metadata');
    return { ...value, revision: checkedRevision(value.revision) };
  }
  private readonly directory = createCloudDirectory((since) => {
    const query = new URLSearchParams({ limit: '5000', sync: '1' });
    if (since) query.set('since', since);
    return this.request(`v1/sessions?${query}`);
  });

  list(limit: number, cursor?: string): Promise<{ sessions: unknown[]; nextCursor?: string | null }> {
    if (limit === 5000 && cursor === undefined) return this.directory();
    const query = new URLSearchParams({ limit: String(limit) });
    if (cursor !== undefined) query.set('cursor', cursor);
    return this.request(`v1/sessions?${query}`);
  }
  machines(): Promise<{
    machines: Array<{
      machineId: string;
      machineName: string;
      previousIds: string[];
      online?: boolean;
    }>;
  }> {
    return this.request('v1/machines');
  }
  running(): Promise<{
    sessionIds: string[];
    sessions?: Array<{
      id?: string;
      title?: string | null;
      cwd?: string | null;
      updatedAt?: number;
      originMachineId?: string;
    }>;
  }> {
    // The desktop and background autonomy prompt can ask for the same lease
    // index at the same time. Sharing one request prevents a stalled public
    // proxy from multiplying into a queue of 30s timeouts and retries.
    if (this.runningInFlight) return this.runningInFlight;
    const request = this.request<{
      sessionIds: string[];
      sessions?: Array<{
        id?: string;
        title?: string | null;
        cwd?: string | null;
        updatedAt?: number;
        originMachineId?: string;
      }>;
    }>('v1/sessions/running', undefined, false, 'GET', {
      timeoutMs: RUNNING_TIMEOUT_MS,
      retryDelaysMs: READ_RETRY_DELAYS_MS,
    }).finally(() => {
      if (this.runningInFlight === request) this.runningInFlight = undefined;
    });
    this.runningInFlight = request;
    return request;
  }
  /** 服务端全库搜索：只回命中片段，避免把整份会话拉下来再在本地筛。 */
  search(
    query: string,
    limit = 50,
  ): Promise<{
    results: { id: string; title: string | null; updatedAt: number; snippet: string }[];
    truncated: boolean;
  }> {
    const params = new URLSearchParams({ q: query, limit: String(limit) });
    return this.request(`v1/sessions/search?${params}`);
  }
  recordAccountReceipt(body: Record<string, unknown>): Promise<unknown> {
    // /v1/usage dedupes on idempotencyKey, so a lost ACK may be replayed. Without
    // a key the insert is not idempotent and must stay a single attempt.
    const idempotent = typeof body.idempotencyKey === 'string' && body.idempotencyKey !== '';
    return this.request(
      'v1/usage',
      body,
      false,
      'POST',
      idempotent
        ? { retryWrites: true, retryDelaysMs: IDEMPOTENT_WRITE_RETRY_DELAYS_MS }
        : {},
    );
  }
  async create(session: PersistedSession): Promise<number> {
    const { id, title, cwd } = session;
    try {
      const result = await this.request<{ id: string; revision?: number; contentRevision?: number }>('v1/sessions', {
        id,
        title,
        cwd,
      });
      if (result.id !== id) throw new Error('Cloud session create ACK did not match the requested id');
      return checkedRevision(result.revision ?? result.contentRevision);
    } catch (error) {
      // create is a plain INSERT, so replaying it would be a duplicate key. But a
      // connection dropped after COMMIT is indistinguishable from "never arrived":
      // probe the id before failing. Otherwise the session exists on the server
      // while this process believes it does not, and every later lease answers
      // "session ... was not found".
      const lostAck = isNetworkFailure(error) ||
        (error instanceof CloudSessionError && error.status === 409);
      if (!lostAck) throw error;
      const revision = await this.existingRevision(id).catch(() => null);
      if (revision !== null) return revision;
      throw error;
    }
  }

  private async existingRevision(id: string): Promise<number | null> {
    try {
      const detail = await this.request<{
        session?: { id?: string; revision?: number; contentRevision?: number };
      }>(this.session(id));
      if (detail?.session?.id !== id) return null;
      return checkedRevision(detail.session.revision ?? detail.session.contentRevision);
    } catch (error) {
      if (error instanceof CloudSessionError && error.status === 404) return null;
      throw error;
    }
  }
  async put(bytes: Uint8Array, expectedHash: string): Promise<string> {
    const { hash } = await this.request<{ hash: string }>(
      'v1/objects',
      bytes,
      false,
      'POST',
      { retryWrites: true, retryDelaysMs: [250, 750], timeoutMs: 15_000 },
    );
    if (hash !== expectedHash) throw new Error('Cloud object upload returned the wrong SHA-256');
    return hash;
  }
  async get(hash: string): Promise<Uint8Array> {
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error('Invalid cloud object hash');
    const bytes = await this.request<Uint8Array>(`v1/objects/${hash}`, undefined, true);
    if (digest(bytes) !== hash) throw new Error('Cloud object download returned the wrong SHA-256');
    return bytes;
  }
  async lease(
    id: string,
    ownerId: string,
    ttlMs: number,
    options: { timeoutMs?: number; deadlineMs?: number; warm?: boolean; idle?: boolean } = {},
  ): Promise<{ id: string; revision?: number; usageCount?: number; sparseCheckpoint?: boolean }> {
    const result = await this.request<{ id?: string; leaseId?: string; revision?: number; usageCount?: number; sparseCheckpoint?: boolean }>(`${this.session(id)}/lease`, {
      ownerId,
      ttlMs,
      ...(options.warm ? { warm: true } : {}),
      ...(options.idle ? { idle: true } : {}),
    }, false, 'POST', {
      // The request is idempotent for one owner: replaying it either renews the
      // same lease or returns the new lease created after an expiry. A single
      // lost renewal must not turn a 30s lease into a hard failure.
      retryWrites: true,
      retryDelaysMs: [200, 600, 1500],
      timeoutMs: options.timeoutMs,
      deadlineMs: options.deadlineMs ?? Math.max(1_000, ttlMs - 1_000),
    });
    const leaseId = result.id ?? result.leaseId;
    if (typeof leaseId !== 'string' || !leaseId) throw new Error('Cloud session lease returned no token');
    return {
      id: leaseId,
      ...(result.sparseCheckpoint === true ? { sparseCheckpoint: true } : {}),
      ...(result.revision === undefined ? {} : { revision: checkedRevision(result.revision) }),
      ...(result.usageCount === undefined ? {} : { usageCount: checkedRevision(result.usageCount) }),
    };
  }
  async release(id: string, leaseId: string): Promise<void> {
    try {
      // Replaying a release is harmless: the second attempt finds nothing to
      // delete, which is already the desired end state.
      await this.request<{ released: boolean }>(
        `${this.session(id)}/lease`,
        { action: 'release', leaseId },
        false,
        'POST',
        { retryWrites: true, retryDelaysMs: IDEMPOTENT_WRITE_RETRY_DELAYS_MS },
      );
    } catch (error) {
      // Leases expire on their own (default 30s). Turning an unconfirmed release
      // into a failed turn would be strictly worse than logging it and moving on.
      if (!isNetworkFailure(error)) throw error;
      cloudLog.warn('lease-release-unconfirmed', {
        sessionId: id,
        leaseId: shortLeaseId(leaseId),
        trace: error instanceof CloudSessionError ? error.trace : undefined,
        attemptTraces: error instanceof CloudSessionError ? error.attemptTraces : undefined,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  async checkpoint(id: string, body: Json): Promise<number> {
    const path = `${this.session(id)}/checkpoint?ack=revision`;
    const idempotent = typeof body.idempotencyKey === 'string' && !!body.idempotencyKey.trim();
    try {
      const { revision } = await this.request<{ revision: number }>(
        path,
        body,
        false,
        'POST',
        {
          retryWrites: idempotent,
          replayAck: idempotent,
          retryDelaysMs: [CHECKPOINT_REPLAY_DELAY_MS],
          timeoutMs: CHECKPOINT_TIMEOUT_MS,
        },
      );
      return checkedRevision(revision);
    } catch (error) {
      // The request path already performs one idempotent replay. If both ACKs
      // are lost, ask the service for the durable receipt before declaring the
      // checkpoint unknown. This is read-only and cannot duplicate the write.
      const key = typeof body.idempotencyKey === 'string' ? body.idempotencyKey.trim() : '';
      if (idempotent && key && isCheckpointAckUnknown(error)) {
        const receipt = await this.checkpointReceipt(id, key).catch(() => null);
        if (receipt) {
          cloudLog.warn('checkpoint-ack-reconciled', {
            sessionId: id,
            idempotencyKey: shortLeaseId(key),
            revision: receipt.revision,
            trace: error instanceof CloudSessionError ? error.trace : undefined,
          });
          return checkedRevision(receipt.revision);
        }
      }
      throw error;
    }
  }
  async checkpointReceipt(id: string, idempotencyKey: string): Promise<{ revision: number; createdAt: number } | null> {
    return this.request<{ revision: number; createdAt: number } | null>(
      `${this.session(id)}/checkpoint-receipt?idempotencyKey=${encodeURIComponent(idempotencyKey)}`,
      undefined,
      false,
      'GET',
      { retryDelaysMs: READ_RETRY_DELAYS_MS, timeoutMs: 5_000 },
    );
  }
  async diagnostics(id: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(`${this.session(id)}/diagnostics`);
  }
  async compactToolResults(
    id: string,
    leaseId: string,
    expectedRevision: number,
  ): Promise<number> {
    const { revision } = await this.request<{ revision: number }>(
      `${this.session(id)}/compact`,
      { leaseId, expectedRevision, toolResultsOnly: true },
      false,
      'POST',
      { timeoutMs: CHECKPOINT_TIMEOUT_MS },
    );
    return checkedRevision(revision);
  }
  async delete(id: string, expectedRevision: number, leaseId: string): Promise<void> {
    try {
      const { deleted } = await this.request<{ deleted: boolean }>(
        this.session(id),
        { expectedRevision, leaseId },
        false,
        'DELETE',
        { retryWrites: true, retryDelaysMs: IDEMPOTENT_WRITE_RETRY_DELAYS_MS },
      );
      if (!deleted) throw new Error('Cloud session service did not delete the session');
    } catch (error) {
      // A replay of a committed DELETE finds the row already gone; that is success.
      if (error instanceof CloudSessionError && error.status === 404) return;
      throw error;
    }
  }
}

function retryDelay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function digest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function metadataDigests(metadata: unknown): { rest: string; turnTimings: string } {
  const value = metadata && typeof metadata === 'object' && !Array.isArray(metadata)
    ? (metadata as Record<string, unknown>)
    : {};
  const { turnTimings, ...rest } = value;
  return {
    rest: digest(Buffer.from(JSON.stringify(rest) ?? 'null')),
    turnTimings: digest(Buffer.from(JSON.stringify(turnTimings ?? null) ?? 'null')),
  };
}
function checkedRevision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new Error('Cloud session service returned an invalid revision');
  return value;
}
function hashes(value: unknown, found = new Set<string>()): Set<string> {
  if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (key === 'objectHash' && typeof item === 'string') found.add(item);
      else hashes(item, found);
    }
  }
  return found;
}

type Entry = {
  session: PersistedSession | null;
  revision: number;
  objects: Set<string>;
  usageKeys: Set<string>;
  /** Stable digests of the rows returned by the service, in service order. */
  wireDigests: WireDigest[];
  // Null means the local write projection is not equivalent to a cloud read.
  usageCount: number | null;
  /**
   * 最近一次（发送或从服务端读回）的 metadata 摘要，拆成两部分：
   * - metadataDigest：除 turnTimings 外的全部字段。相同就不再重传 metadata（服务端会保留旧值）。
   * - turnTimingsDigest：只盯 turnTimings（单独就 118KB JSON / 25KB brotli，是每次 checkpoint
   *   最大的一笔浪费；一轮里通常只在结束时变一次）。没变时 metadata 里不带它 + keepTurnTimings。
   * null 表示未知，必须完整发送一次。
   */
  metadataDigest: string | null;
  turnTimingsDigest: string | null;
};
type Staged = {
  compaction?: 'clear' | 'strong' | 'model';
  session: PersistedSession;
  notify?: (session: PersistedSession) => void;
  idempotencyKey: string;
};

export class CloudTurnLease {
  private live?: ReturnType<typeof createCloudLivePublisher>;
  publishLive(display: LiveTurnDisplay): void {
    if (!this.turnId || !this.isHeld()) return;
    this.live ??= createCloudLivePublisher(this.sessionId, this.turnId, () =>
      this.isHeld() && Date.now() < this.leaseExpiresAt,
    );
    this.live.publish(display);
  }
  turnId: string | undefined;
  leaseId: string;
  private renewing: Promise<void> | undefined;
  private recovering: Promise<void> | undefined;
  private releasing: Promise<void> | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  private releasedLeaseId: string | undefined;
  private leaseExpiresAt: number;
  private graceUntil: number | undefined;
  failure: unknown;
  revision: number | undefined;
  usageCount: number | undefined;
  constructor(
    readonly sessionId: string,
    leaseId: string,
    private readonly client: CloudSessionClient,
    private readonly owner: string,
    private ttlMs: number,
    readonly created: boolean,
    revision?: number,
    usageCount?: number,
    readonly sparseCheckpoint = false,
    private dormant = false,
    /** 安静租约（非轮次维护写入）：续租时继续带 `idle: true`，不能把服务端 owner 的前缀摘掉。 */
    readonly quiet = false,
  ) {
    this.leaseId = leaseId;
    this.leaseExpiresAt = Date.now() + ttlMs;
    this.revision = revision;
    this.usageCount = usageCount;
    if (!dormant) this.schedule();
  }
  isHeld(): boolean {
    return !this.closed && !this.failure && (!this.dormant || Date.now() < this.leaseExpiresAt);
  }
  isDormant(): boolean {
    return this.dormant && !this.closed;
  }
  /**
   * 把预热来的休眠租约转正：开始续租，并把之后续约用的 TTL 换回正式值
   * （预热 TTL 很短，直接沿用它会让整轮都按 20s 频繁续租）。过期/已关闭则返回 false。
   */
  claim(ttlMs = this.ttlMs): boolean {
    if (this.closed || this.failure) return false;
    if (!this.dormant) return Date.now() < this.leaseExpiresAt;
    const remaining = this.leaseExpiresAt - Date.now();
    if (remaining <= 0) return false;
    this.dormant = false;
    this.ttlMs = ttlMs;
    // 预热租约的剩余寿命可能只有几秒：最早也要在过半时就续租，给 5s 超时/重试留出余量。
    this.schedule(Math.max(250, Math.min(this.renewDelayMs(), remaining / 2)));
    return true;
  }
  /** 服务端已经在 checkpoint 事务里把这个租约删了：本地收尾但不再发 release 请求。 */
  markReleasedOnServer(): void {
    if (this.closed) return;
    this.closed = true;
    this.live?.close();
    this.live = undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.releasedLeaseId = this.leaseId;
  }
  assertHeld(): void {
    if (this.failure) throw this.failure;
    if (this.closed) throw new Error('Cloud session lease is closed');
  }
  /** Re-acquire after a transient renewal/lease race, keeping the same owner. */
  async recover(): Promise<void> {
    if (this.closed) throw new Error('Cloud session lease is closed');
    if (this.recovering) return this.recovering;
    clearTimeout(this.timer);
    const recovery = (async () => {
      await this.renewing?.catch(() => undefined);
      if (this.closed) throw new Error('Cloud session lease is closed');
      const now = Date.now();
      if (this.leaseExpiresAt - now <= 1_000) this.graceUntil ??= now + LEASE_RECOVERY_GRACE_MS;
      try {
        const renewed = await this.renewLease();
        // release() may have started while the request was in flight. Adopt the
        // returned token so the single release path below can revoke exactly the
        // lease that the service granted, rather than leaving a fresh lease alive.
        this.adoptRenewedLease(renewed);
        this.failure = undefined;
        if (!this.closed) this.schedule();
      } catch (error) {
        this.failure ??= error;
        throw error;
      }
    })();
    const tracked = recovery.finally(() => {
      if (this.recovering === tracked) this.recovering = undefined;
    });
    this.recovering = tracked;
    return tracked;
  }
  private renewDelayMs(): number {
    return Math.max(1_000, Math.floor(this.ttlMs / LEASE_RENEW_DELAY_DIVISOR));
  }
  private renewAttemptTimeoutMs(): number {
    return Math.max(1_000, Math.min(LEASE_ATTEMPT_TIMEOUT_MS, Math.floor(this.ttlMs / 6)));
  }
  /** Budget for one renewal cycle: time left in this TTL (minus a 1s safety margin) or the post-expiry grace window. */
  private renewBudgetMs(now = Date.now()): number {
    const leaseLeftMs = this.leaseExpiresAt - now - 1_000;
    const graceLeftMs = this.graceUntil === undefined ? 0 : this.graceUntil - now;
    return Math.max(1_000, leaseLeftMs, graceLeftMs);
  }
  private renewLease(): Promise<{ id: string; revision?: number; usageCount?: number }> {
    // Cap one cycle so an in-flight renewal cannot keep release() waiting for the whole grace window.
    const budgetMs = Math.min(this.renewBudgetMs(), LEASE_RENEW_CYCLE_MS);
    return this.client.lease(this.sessionId, this.owner, this.ttlMs, {
      timeoutMs: Math.min(this.renewAttemptTimeoutMs(), budgetMs),
      deadlineMs: budgetMs,
      ...(this.quiet ? { idle: true } : {}),
    });
  }
  private adoptRenewedLease(renewed: { id: string; revision?: number; usageCount?: number }): void {
    this.leaseId = renewed.id;
    this.leaseExpiresAt = Date.now() + this.ttlMs;
    this.revision = renewed.revision;
    this.usageCount = renewed.usageCount;
    this.graceUntil = undefined;
  }
  private schedule(delayMs = this.renewDelayMs()): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        this.renewing = this.renewLease()
          .then((renewed) => {
            // If the old token expired before this retry reached the service,
            // the same owner receives a new token. It is still an authoritative
            // lease (another owner would have received lease_conflict), so adopt
            // it instead of discarding it and killing the turn.
            if (this.graceUntil !== undefined) {
              cloudLog.warn('lease-recovered', {
                sessionId: this.sessionId,
                leaseId: shortLeaseId(this.leaseId),
                newLeaseId: shortLeaseId(renewed.id),
              });
            }
            this.adoptRenewedLease(renewed);
          })
          .catch((error: unknown) => {
            const now = Date.now();
            const remaining = this.leaseExpiresAt - now;
            cloudLog.warn('lease-renew-failed', {
              sessionId: this.sessionId,
              leaseId: shortLeaseId(this.leaseId),
              remainingMs: Math.max(0, remaining),
              graceLeftMs: this.graceUntil === undefined ? undefined : Math.max(0, this.graceUntil - now),
              trace: error instanceof CloudSessionError ? error.trace : undefined,
              attemptTraces: error instanceof CloudSessionError ? error.attemptTraces : undefined,
              error: error instanceof Error ? error.message : String(error),
            });
            if (isLeaseConflict(error)) {
              // Another writer owns the session now; retrying cannot succeed.
              this.failure ??= error;
              return;
            }
            if (remaining > 1_000) {
              delayMs = Math.min(5_000, Math.max(500, Math.floor(remaining / 3)));
              return;
            }
            // Expired locally. The service may already have renewed this owner's
            // lease with only the response lost in transit, and it re-grants an
            // expired lease to the same owner. Keep recovering for a bounded
            // grace window instead of failing the turn on a single lost reply.
            this.graceUntil ??= now + LEASE_RECOVERY_GRACE_MS;
            const graceLeftMs = this.graceUntil - now;
            if (graceLeftMs <= 0) {
              this.failure ??= error;
              return;
            }
            delayMs = Math.min(2_000, Math.max(500, Math.floor(graceLeftMs / 4)));
          })
          .finally(() => {
            this.renewing = undefined;
            if (this.isHeld()) this.schedule(delayMs);
          });
      },
      delayMs,
    );
    this.timer.unref?.();
  }
  async release(): Promise<void> {
    if (this.releasing) return this.releasing;
    const expiredDormant = this.dormant && Date.now() >= this.leaseExpiresAt;
    this.closed = true;
    this.live?.close();
    this.live = undefined;
    clearTimeout(this.timer);
    this.releasing = (async () => {
      // A recovery may be obtaining a replacement token at the same time as
      // release. Wait for it, but do not let its rejection prevent revoking the
      // final token or leave an unhandled rejection behind.
      await Promise.allSettled([this.renewing, this.recovering]);
      // 过期自灭的休眠租约服务端早已放开：不用再补一发 release 往返。
      if (expiredDormant) return;
      // 服务端已随 checkpoint 释放过（且中途没有 renewal 换出新 token）时，不再多发一次 release 往返。
      if (this.releasedLeaseId === undefined || this.releasedLeaseId !== this.leaseId)
        await this.client.release(this.sessionId, this.leaseId);
    })();
    return this.releasing;
  }
}

/** In-memory projection for synchronous consumers. save/stage never starts I/O. A runtime must
 * own a lease, refresh the baseline and explicitly await flush before advertising persistence. */
export class CloudSessionStore implements SessionStoreLike {
  private readonly entries = new Map<string, Entry>();
  private readonly summaries = new Map<string, SessionSummary>();
  private readonly pending = new Map<string, Staged>();
  private readonly flushing = new Map<string, Promise<void>>();
  private readonly reads = new Map<string, Promise<PersistedSession | null>>();
  /**
   * A detail read is a snapshot taken at an earlier point in time.  A
   * checkpoint can advance `entries` while that read is still decoding a large
   * response.  Keep a per-session generation so a late response can never
   * move the in-memory baseline backwards (the old code only had single-flight
   * dedupe, which does not protect against a read that started before a write).
   */
  private readonly readGenerations = new Map<string, number>();
  private readonly leases = new Map<string, CloudTurnLease>();
  private readonly acquiring = new Set<string>();
  private readonly discarded = new Set<string>();
  /**
   * `flush(id, { release: true })` 的释放请求可能在另一个 flush 还在飞的时候到达：
   * 记下来，让正在跑的那次 flush 在下一笔 checkpoint 里直接带上 `release`（同一个事务
   * 删租约），而不是等它结束后才发现「没有待写内容」而把释放丢掉（结果又多发一次
   * release 往返）。
   */
  private readonly releaseRequested = new Set<string>();
  /** 在飞的 prewarm 请求（按 sessionId）：发送时先等它落定再拿租约，退出时等它落定再清理。 */
  private readonly prewarming = new Map<string, Promise<CloudTurnLease | null>>();
  /**
   * 被别处租约挡住时的预热退避截止时刻（按 sessionId）：输入框每次 focus/敲字都会
   * 触发一次 prewarm，不记下来的话被挡住的那几十秒里每次输入事件都会换来一次 409。
   */
  private readonly prewarmBlockedUntil = new Map<string, number>();
  constructor(
    readonly client = new CloudSessionClient(),
    private readonly ttlMs = LEASE_MS,
  ) {}

  async read(id: string): Promise<PersistedSession | null> {
    const existing = this.reads.get(id);
    if (existing) return existing;
    const request = this.readUncached(id);
    this.reads.set(id, request);
    try {
      return await request;
    } finally {
      if (this.reads.get(id) === request) this.reads.delete(id);
    }
  }

  private async readUncached(id: string): Promise<PersistedSession | null> {
    const readGeneration = (this.readGenerations.get(id) ?? 0) + 1;
    this.readGenerations.set(id, readGeneration);
    let detail: unknown;
    try {
      detail = await this.client.detail(id);
    } catch (error) {
      if (!(error instanceof CloudSessionError) || error.status !== 404 || error.code !== 'not_found') throw error;
      // A 404 can also be a stale response from a request that started before
      // a create/fork became visible.  Never erase a newer local baseline or a
      // staged write just because an older read lost the race.
      if (this.readGenerations.get(id) === readGeneration && !this.pending.has(id) && !this.leases.has(id)) {
        this.entries.delete(id);
        this.summaries.delete(id);
      }
      return null;
    }
    const record = detail as {
      session?: { id: string; revision?: number; contentRevision?: number };
      messages?: unknown[];
      usageEvents?: unknown[];
      metadata?: unknown;
    };
    if (record.session?.id !== id || !Array.isArray(record.messages)) throw new Error('Invalid cloud session detail');
    const revision = checkedRevision(record.session.revision ?? record.session.contentRevision);
    const session = await decodeCloudSession(detail, (hash) => this.client.get(hash));
    if (session.id !== id) throw new Error('Cloud session codec returned the wrong id');
    session.revision = revision;
    const digests = record.metadata === undefined ? null : metadataDigests(record.metadata);
    const current = this.entries.get(id);
    if (current && current.revision > revision) {
      cloudLog.warn('stale-read-discarded', {
        sessionId: id,
        fetchedRevision: revision,
        currentRevision: current.revision,
        readGeneration,
        currentGeneration: this.readGenerations.get(id),
      });
      // The caller must observe the same monotonic baseline as the store, not
      // the stale decoded response it happened to await.
      return current.session;
    }
    if (this.readGenerations.get(id) !== readGeneration) {
      const latest = this.entries.get(id);
      if (latest && latest.revision >= revision) return latest.session;
    }
    this.entries.set(id, {
      session,
      revision,
      objects: hashes(detail),
      usageKeys: usageKeys(record.usageEvents ?? []),
      wireDigests: wireDigests(record.messages),
      usageCount: Array.isArray(record.usageEvents) ? record.usageEvents.length : 0,
      metadataDigest: digests ? digests.rest : null,
      turnTimingsDigest: digests ? digests.turnTimings : null,
    });
    this.summaries.set(id, summary(session));
    return session;
  }

  /**
   * Read a session for listings: only the UI history projection (tens of KB) is needed,
   * not the full model detail (megabytes). Falls back to `read` when an older service
   * has no history route.
   */
  async readForList(id: string): Promise<PersistedSession | null> {
    let row: unknown;
    try {
      row = await this.client.history(id);
    } catch (error) {
      if (!(error instanceof CloudSessionError) || error.status !== 404) throw error;
      if (error.code === 'not_found' && error.message === '云会话服务未实现该接口') return this.read(id);
      return null;
    }
    const session = await decodeCloudSession(row, (hash) => this.client.get(hash), {
      historyOnly: true,
    });
    if (session.id !== id) throw new Error('Cloud session codec returned the wrong id');
    return session;
  }

  async readList(limit = 100): Promise<void> {
    const { sessions } = await this.client.list(limit);
    if (!Array.isArray(sessions)) throw new Error('Invalid cloud session list');
    this.summaries.clear();
    for (const row of sessions) {
      const value = row as {
        id: string;
        title?: string;
        cwd?: string;
        parentSessionId?: string;
        forkedFromSessionId?: string;
        originMachineId?: string;
        originMachineName?: string;
        turnState?: SessionSummary['turnState'];
        updatedAt: number;
        createdAt: number;
      };
      const session = this.entries.get(value.id)?.session;
      this.summaries.set(
        value.id,
        session
          ? summary(session)
          : {
              id: value.id,
              title: value.title ?? 'Untitled session',
              cwd: value.cwd ?? '',
              ...(value.parentSessionId ? { parentSessionId: value.parentSessionId } : {}),
              ...(value.forkedFromSessionId
                ? { forkedFromSessionId: value.forkedFromSessionId }
                : {}),
              ...(value.originMachineId ? { originMachineId: value.originMachineId } : {}),
              ...(value.originMachineName ? { originMachineName: value.originMachineName } : {}),
              updatedAt: new Date(value.updatedAt).toISOString(),
              createdAt: new Date(value.createdAt).toISOString(),
              ...(value.turnState ? { turnState: value.turnState } : {}),
              providerId: '',
              model: '',
              uncompleted: false,
              hasConversation: false,
              hasUsage: false,
            },
      );
    }
  }

  /**
   * 拿一条写入租约。`quiet` 用于轮次之外的维护写入（迟到的 notice 落盘、记账、UI 动作
   * 之后的保存、改名……）：它仍是排他的写锁，但请求带 `idle: true`，服务端把 owner 记成
   * `idle:` 前缀并把它排除在 running 投影之外——回答结束之后这些写入不能重新点亮侧栏的
   * 呼吸灯。
   *
   * 预热好的休眠租约（`warm:`）只给真正的轮次转正：它一旦开始写（checkpoint 或续租）就会
   * 变成正式租约、被投影成 running。维护写入借它会在回答结束后的几秒里把灯点回来，所以
   * `quiet` 时不要 claim 它，另签一条安静租约（服务端会把休眠的预热行直接接管掉）。
   */
  async acquire(id: string, draft?: PersistedSession, options: { quiet?: boolean } = {}): Promise<CloudTurnLease | null> {
    const quiet = options.quiet === true;
    // 输入框聚焦/上一轮收尾触发的预热可能还在路上：等它回来再判断，别把「马上要发」误报成被占用。
    const pendingPrewarm = this.prewarming.get(id);
    if (pendingPrewarm) await pendingPrewarm.catch(() => null);
    const existing = this.leases.get(id);
    if (existing) {
      if (existing.isDormant()) {
        if (quiet) {
          // 维护写入不借休眠的预热租约（见上）；本地摘掉即可，服务端那行会被下面的新租约
          // 接管，不必为它多发一次 release 往返，它的到期定时器也不会再动这张表。
          this.leases.delete(id);
        } else {
          // 预热好的休眠租约：直接转正，省掉一次 lease 往返（典型场景：输入框聚焦 / 上一轮刚结束）。
          if ((!draft || this.entries.has(id)) && existing.claim(LEASE_MS)) return existing;
          this.leases.delete(id);
          void existing.release().catch(() => undefined);
        }
      } else if (existing.isHeld()) {
        return null;
      } else {
        this.leases.delete(id);
      }
    }
    if (this.acquiring.has(id)) return null;
    this.acquiring.add(id);
    try {
      let created = false;
      if (draft && !this.entries.has(id)) {
        const revision = await this.client.create(draft);
        this.entries.set(id, {
          session: null,
          revision,
          objects: new Set(),
          usageKeys: new Set(),
          wireDigests: [],
          usageCount: 0,
          metadataDigest: null,
          turnTimingsDigest: null,
        });
        created = true;
      }
      const owner = randomUUID();
      let leased: Awaited<ReturnType<CloudSessionClient['lease']>> | undefined;
      let expectedExpiresAt: number | undefined;
      let waitStartedAt: number | undefined;
      let loggedWait = false;
      while (leased === undefined) {
        try {
          leased = await this.client.lease(id, owner, this.ttlMs, quiet ? { idle: true } : {});
        } catch (error) {
          if (!isLeaseConflict(error)) throw error;
          const holder = leaseConflictHolder(error);
          // 旧服务端 409 不带租约详情：没法判断能不能等，按被占用返回。
          if (!holder) return null;
          const now = Date.now();
          // 持有者续租了（expiresAt 比上一次探测到的晚）：对面是活着的窗口，等不到。
          if (expectedExpiresAt !== undefined && holder.expiresAt > expectedExpiresAt) {
            cloudLog.warn('lease-conflict-live', {
              sessionId: id,
              ...(holder.kind === undefined ? {} : { holderKind: holder.kind }),
              expiresAt: holder.expiresAt,
            });
            this.noteLeaseBlocked(id, holder.expiresAt);
            return null;
          }
          expectedExpiresAt = holder.expiresAt;
          waitStartedAt ??= now;
          const waited = now - waitStartedAt;
          const remaining = holder.expiresAt - now;
          if (waited > LEASE_CONFLICT_WAIT_CEILING_MS || remaining > LEASE_CONFLICT_WAIT_CEILING_MS - waited) {
            this.noteLeaseBlocked(id, holder.expiresAt);
            return null;
          }
          if (!loggedWait) {
            loggedWait = true;
            cloudLog.warn('lease-conflict-wait', {
              sessionId: id,
              ...(holder.kind === undefined ? {} : { holderKind: holder.kind }),
              remainingMs: Math.max(0, Math.round(remaining)),
              expiresAt: holder.expiresAt,
            });
          }
          const delayMs = Math.min(LEASE_CONFLICT_POLL_MS, Math.max(60, remaining + 80));
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, delayMs);
            timer.unref?.();
          });
        }
      }
      this.prewarmBlockedUntil.delete(id);
      {
        const token = typeof leased === 'string' ? leased : leased.id;
        const revision = typeof leased === 'string' ? undefined : leased.revision;
        const usageCount = typeof leased === 'string' ? undefined : leased.usageCount;
        const lease = new CloudTurnLease(
          id, token, this.client, owner, this.ttlMs, created, revision, usageCount,
          typeof leased !== 'string' && leased.sparseCheckpoint === true, false, quiet,
        );
        this.releaseRequested.delete(id);
        this.leases.set(id, lease);
        return lease;
      }
    } finally {
      this.acquiring.delete(id);
    }
  }

  async refresh(id: string, lease: CloudTurnLease): Promise<PersistedSession | null> {
    if (this.leases.get(id) !== lease) throw new Error('Cloud refresh requires the current session lease');
    lease.assertHeld();
    // Revision zero after our create has no runtime metadata until its first checkpoint.
    const entry = this.entries.get(id);
    if (lease.created && entry && !entry.session && (lease.revision === undefined || lease.revision === entry.revision)) return null;
    if (entry?.session && entry.revision === lease.revision && entry.usageCount === lease.usageCount)
      return entry.session;
    const session = await this.read(id);
    if (this.leases.get(id) !== lease) throw new Error('Cloud refresh lease was replaced while reading');
    lease.assertHeld();
    if (!session) throw new Error(`Cloud session no longer exists: ${id}`);
    const sessionRevision = checkedRevision(session.revision);
    if (sessionRevision < (lease.revision ?? 0)) {
      cloudLog.warn('stale-refresh-discarded', {
        sessionId: id,
        leaseRevision: lease.revision,
        sessionRevision,
      });
      const current = this.entries.get(id)?.session;
      if (current) return current;
      throw new Error(`Cloud session read moved backwards: ${session.revision} < ${lease.revision}`);
    }
    lease.revision = sessionRevision;
    lease.usageCount = this.entries.get(id)?.usageCount ?? undefined;
    return session;
  }

  /**
   * 预热一份休眠租约：先把写锁拿到手（用户下一次发送省一轮 lease 往返），但**不续租**、
   * 到期后不做任何网络请求、本地自动摘掉（服务端租约自然过期）。
   * 已有正式租约/正在获取/拿不到（被别人占着、会话不存在）都静默返回 null，不影响主流程。
   */
  async prewarm(id: string, ttlMs = PREWARM_LEASE_MS): Promise<CloudTurnLease | null> {
    const blockedUntil = this.prewarmBlockedUntil.get(id);
    if (blockedUntil !== undefined) {
      if (blockedUntil > Date.now()) return null;
      this.prewarmBlockedUntil.delete(id);
    }
    const inflight = this.prewarming.get(id);
    if (inflight) return inflight;
    const task = this.prewarmLease(id, ttlMs).finally(() => {
      if (this.prewarming.get(id) === task) this.prewarming.delete(id);
    });
    this.prewarming.set(id, task);
    return task;
  }

  /** 被别人的租约挡住：退避到它过期（或一个上限窗口）之前，不再重复预热。 */
  private noteLeaseBlocked(id: string, expiresAt: number): void {
    const until = Math.min(expiresAt, Date.now() + PREWARM_CONFLICT_BACKOFF_MS);
    if (until > Date.now()) this.prewarmBlockedUntil.set(id, until);
  }

  private async prewarmLease(id: string, ttlMs: number): Promise<CloudTurnLease | null> {
    if (this.acquiring.has(id)) return null;
    const existing = this.leases.get(id);
    if (existing) {
      if (existing.isDormant() && existing.isHeld()) return existing;
      if (existing.isHeld()) return null;
      this.leases.delete(id);
    }
    this.acquiring.add(id);
    try {
      const owner = randomUUID();
      const leased = await this.client.lease(id, owner, ttlMs, { warm: true });
      const token = typeof leased === 'string' ? leased : leased.id;
      const lease = new CloudTurnLease(
        id,
        token,
        this.client,
        owner,
        ttlMs,
        false,
        typeof leased === 'string' ? undefined : leased.revision,
        typeof leased === 'string' ? undefined : leased.usageCount,
        typeof leased !== 'string' && leased.sparseCheckpoint === true,
        true,
      );
      this.leases.set(id, lease);
      const timer = setTimeout(() => {
        if (this.leases.get(id) === lease && lease.isDormant()) this.leases.delete(id);
      }, ttlMs + 50);
      timer.unref?.();
      return lease;
    } catch (error) {
      // 预热是锦上添花：被别人持有（409）、会话不存在、网络抖动都不影响正常发送。
      const holder = leaseConflictHolder(error);
      if (holder) this.noteLeaseBlocked(id, holder.expiresAt);
      return null;
    } finally {
      this.acquiring.delete(id);
    }
  }

  /** 宿主退出时把还挂着的休眠预热租约交还（正式租约由 SessionController 自己释放）。 */
  async releaseDormantLeases(): Promise<void> {
    await Promise.allSettled([...this.prewarming.values()]);
    const dormant = [...this.leases.values()].filter((lease) => lease.isDormant());
    await Promise.all(
      dormant.map(async (lease) => {
        try {
          await lease.release();
        } catch {
          /* best effort */
        }
        if (this.leases.get(lease.sessionId) === lease) this.leases.delete(lease.sessionId);
      }),
    );
  }

  async release(lease: CloudTurnLease): Promise<void> {
    const id = lease.sessionId;
    let discardCompleted = !this.discarded.has(id);
    try {
      await this.flushing.get(id);
      if (this.discarded.has(id)) {
        const baseline = this.entries.get(id);
        if (!baseline) throw new Error('Cloud session discard has no refreshed revision');
        await this.client.delete(id, baseline.revision, lease.leaseId);
        this.entries.delete(id);
        this.pending.delete(id);
        discardCompleted = true;
      }
    } finally {
      try {
        await lease.release();
      } finally {
        this.pending.delete(id);
        this.releaseRequested.delete(id);
        // Keep the tombstone request pending in memory if DELETE failed, so the next
        // lease for this id retries instead of silently leaving an empty cloud draft.
        if (discardCompleted) this.discarded.delete(id);
        if (this.leases.get(id) === lease) this.leases.delete(id);
      }
    }
  }

  list(limit = 20): SessionSummary[] {
    return [...this.summaries.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, limit);
  }
  listRecent(limit = 20): SessionSummary[] {
    return this.list(limit);
  }
  listChildren(parentSessionId: string, limit = 20): SessionSummary[] {
    const parent = parentSessionId.trim();
    if (!parent) return [];
    return this.list(5000)
      .filter((session) => session.parentSessionId === parent)
      .slice(0, limit);
  }
  listAllForUsage(): PersistedSession[] {
    return [...this.entries.values()].flatMap((entry) => (entry.session ? [entry.session] : []));
  }
  replaceValidated(id: string, _content: string): PersistedSession {
    throw new Error(`Cloud session ${id} must be changed through the service`);
  }
  load(id: string): PersistedSession | null {
    return this.pending.get(id)?.session ?? this.entries.get(id)?.session ?? null;
  }
  save(session: PersistedSession): void {
    this.stage(session);
  }
  stage(session: PersistedSession, notify?: Staged['notify']): void {
    const lease = this.leases.get(session.id);
    if (lease) lease.assertHeld();
    else if (this.entries.has(session.id)) throw new Error('Cloud session writes require an awaited lease');
    if (this.discarded.has(session.id)) throw new Error('Cloud session is scheduled for deletion');
    const previous = this.pending.get(session.id)?.notify;
    this.pending.set(session.id, {
      session: structuredClone(session),
      notify: notify ?? previous,
      idempotencyKey: randomUUID(),
    });
  }
  delete(id: string): boolean {
    if (!this.leases.has(id) || !this.entries.has(id)) return false;
    this.pending.delete(id);
    this.discarded.add(id);
    this.summaries.delete(id);
    return true;
  }

  patchAwaitingInput(id: string, text: string | null): boolean {
    const session = this.load(id);
    if (!session) return false;
    this.stage({ ...session, awaitingInput: text ?? undefined });
    return true;
  }
  async flush(id: string, options: { release?: boolean } = {}): Promise<void> {
    // 必须在第一个 await 之前置位：并发的另一次 flush 可能正拿着 checkpoint 在飞，
    // 它下一轮循环要能看到这次释放请求。
    if (options.release) this.releaseRequested.add(id);
    const earlier = this.flushing.get(id);
    if (earlier) await earlier;
    if (!this.pending.has(id)) return;
    const active = this.flushing.get(id);
    if (active) return this.flushAfter(active, id, options);
    const next = this.flushPending(id, options);
    this.flushing.set(id, next);
    try {
      await next;
    } finally {
      if (this.flushing.get(id) === next) this.flushing.delete(id);
    }
  }

  discardPending(id: string): void {
    this.pending.delete(id);
  }

  async flushCompaction(id: string, mode: NonNullable<Staged['compaction']>): Promise<void> {
    const staged = this.pending.get(id);
    if (!staged || !this.entries.has(id)) throw new Error('Cloud compaction has no staged baseline');
    staged.compaction = mode;
    await this.flush(id);
  }

  private async flushAfter(previous: Promise<void>, id: string, options: { release?: boolean }): Promise<void> {
    await previous;
    await this.flush(id, options);
  }
  private async encodeForCheckpoint(session: PersistedSession, baseline: Entry, lease: CloudTurnLease) {
    // Hashing gives the codec a deterministic reference immediately. Keep only
    // three payloads in flight and wait for all ACKs before publishing the refs.
    const known = new Set(baseline.objects);
    const active = new Set<Promise<void>>();
    let failed: { error: unknown } | undefined;
    const check = () => {
      if (failed) throw failed.error;
      lease.assertHeld();
    };
    try {
      const encoded = await encodeCloudSession(session, async (bytes) => {
        const hash = digest(bytes);
        if (known.has(hash)) return hash;
        if (active.size >= 3) await Promise.race(active);
        check();
        known.add(hash);
        const upload = this.client.put(bytes, hash).then(() => {}, (error) => { failed ??= { error }; })
          .finally(() => active.delete(upload));
        active.add(upload);
        return hash;
      });
      await Promise.all(active);
      check();
      return encoded;
    } finally {
      if (active.size) await Promise.allSettled(active);
    }
  }

  private async flushPending(id: string, options: { release?: boolean } = {}): Promise<void> {
    const lease = this.leases.get(id);
    if (!lease) throw new Error('Cloud checkpoint requires an awaited lease');
    // 服务端已在某笔 checkpoint 的事务里删掉了租约：本地这次 flush 到此为止，
    // 之后才 stage 进来的写入属于下一个租约（不能再拿这把已经删掉的锁去写）。
    let released = false;
    try {
      // A synchronous callback (e.g. a retry notice) can stage while a checkpoint is in flight.
      // Drain it here, never start another HTTP write from the synchronous callback.
      while (this.pending.has(id) && !released) {
        lease.assertHeld();
        const staged = this.pending.get(id)!;
        const { session, notify } = staged;
        const initialBaseline = this.entries.get(id);
        if (!initialBaseline) throw new Error('Cloud checkpoint has no refreshed revision');
        let baseline: Entry = initialBaseline;
        const encoded = await this.encodeForCheckpoint(session, baseline, lease);
        lease.assertHeld();
        const nextDigests = wireDigests(encoded.messages);
        const nextMetadata = metadataDigests(encoded.metadata);
        const metadataChanged = baseline.metadataDigest !== nextMetadata.rest;
        const turnTimingsChanged = baseline.turnTimingsDigest !== nextMetadata.turnTimings;
        let checkpointMetadata: Record<string, unknown> | undefined;
        let keepTurnTimings = false;
        if (metadataChanged || turnTimingsChanged) {
          if (turnTimingsChanged) {
            checkpointMetadata = encoded.metadata as Record<string, unknown>;
          } else {
            // 大头的 turnTimings 没变：只发其余字段，服务端在 SQL 里把旧 turnTimings 并回去。
            const { turnTimings: _turnTimings, ...rest } = encoded.metadata as Record<string, unknown>;
            checkpointMetadata = rest;
            keepTurnTimings = true;
          }
        }
        let usage = encoded.usage.filter((record) => !baseline.usageKeys.has(record.idempotencyKey));
        const turn = lease.turnId ? { id: lease.turnId, status: session.turnState } : undefined;
        const release = options.release === true || this.releaseRequested.has(id);
        let revision: number;
        let revisionRebases = 0;
        let recoveredLease = false;
        for (;;) {
          try {
            revision = await this.client.checkpoint(id, {
              idempotencyKey: staged.idempotencyKey,
              leaseId: lease.leaseId,
              expectedRevision: baseline.revision,
              ...checkpointDelta(baseline.wireDigests, nextDigests, encoded.messages, lease.sparseCheckpoint),
              ...(lease.sparseCheckpoint && staged.compaction ? { compaction: staged.compaction } : {}),
              // metadata 没变就不带：服务端收到 undefined 只 bump revision，保留原 metadata_json。
              ...(checkpointMetadata ? { metadata: checkpointMetadata } : {}),
              ...(keepTurnTimings ? { keepTurnTimings: true } : {}),
              ...(release ? { release: true } : {}),
              usage,
              plugins: encoded.plugins,
              turn,
            });
            break;
          } catch (error) {
            // A renewal can lose a race with the checkpoint at the service. The
            // service checks the lease before the transaction, so LEASE_REQUIRED
            // is safe to replay after recovering the same owner's lease; timeouts
            // remain non-replayed because the ACK may already have committed.
            if (isLeaseLost(error) && !recoveredLease) {
              recoveredLease = true;
              cloudLog.warn('checkpoint-lease-lost', {
                sessionId: id,
                leaseId: shortLeaseId(lease.leaseId),
                revision: baseline.revision,
                error: error instanceof Error ? error.message : String(error),
              });
              await lease.recover();
              // A failed refresh must not mask the lease failure we are recovering
              // from: retry only when the revision is provably unchanged.
              const refreshed = await this.read(id).catch(() => null);
              const retryBaseline = this.entries.get(id);
              if (!refreshed || !retryBaseline || retryBaseline.revision !== baseline.revision) throw error;
              baseline = retryBaseline;
              usage = encoded.usage.filter((record) => !baseline.usageKeys.has(record.idempotencyKey));
              continue;
            }
            // Two flush owners can race after both observed the same baseline.
            // Once one commits, rebase this full desired snapshot on the newer
            // server revision instead of surfacing a raw 409 to the turn.
            if (!staged.compaction && isRevisionConflict(error) && revisionRebases < 2) {
              revisionRebases += 1;
              cloudLog.warn('checkpoint-rebase', {
                sessionId: id,
                leaseId: shortLeaseId(lease.leaseId),
                revision: baseline.revision,
                attempt: revisionRebases,
                error: error instanceof Error ? error.message : String(error),
              });
              const refreshed = await this.read(id);
              const retryBaseline = this.entries.get(id);
              if (!refreshed || !retryBaseline || retryBaseline.revision <= baseline.revision) throw error;
              baseline = retryBaseline;
              lease.revision = baseline.revision;
              usage = encoded.usage.filter((record) => !baseline.usageKeys.has(record.idempotencyKey));
              continue;
            }
            throw error;
          }
        }
        if (revision !== baseline.revision + 1)
          throw new Error('Cloud checkpoint did not acknowledge the next revision');
        // 服务端在同一个事务里已经把租约删了：本地标记一下，收尾时不再发 release 请求。
        if (release) {
          this.releaseRequested.delete(id);
          lease.markReleasedOnServer();
          released = true;
        }
        const saved = { ...session, revision };
        const currentKeys = usageKeys(encoded.usage);
        const keys = new Set([...baseline.usageKeys, ...currentKeys]);
        // 只复用完整且已确认的投影：账本不完整（重复 usage key）或经历过 rebase 才需要
        // 下一次 lease 时重读整份会话。带本机图片占位（localOnly）的会话照常复用：
        // wireDigests 本来就是按占位形态算的，复用不会改写服务端的占位；下一轮 lease
        // 也就不会为了一张图片整会话 GET + 解码（还要顺带拉对象）。本机图片留在当前
        // 宿主的上下文里，直到进程重启/重新 resume 时才按服务端占位形态回读。
        const reusable = revisionRebases === 0 && !recoveredLease && keys.size === currentKeys.size &&
          currentKeys.size === encoded.usage.length;
        this.entries.set(id, {
          session: saved,
          revision,
          objects: hashes(encoded),
          usageKeys: keys,
          wireDigests: nextDigests,
          usageCount: reusable ? keys.size : null,
          metadataDigest: nextMetadata.rest,
          turnTimingsDigest: nextMetadata.turnTimings,
        });
        if (this.pending.get(id) === staged) this.pending.delete(id);
        this.summaries.set(id, summary(saved));
        notify?.(saved);
      }
    } catch (error) {
      // ACK may have been lost after commit. Do not retry or save stale state under this lease.
      cloudLog.error('checkpoint-failed', {
        sessionId: id,
        leaseId: shortLeaseId(lease.leaseId),
        error,
      });
      lease.failure ??= error;
      this.pending.delete(id);
      throw error;
    }
  }
}

type WireDigest = { hash: string; toolIdentity?: string };

// Preserve the actual wire prefix (including notices). A result with the same
// identity can change in place when a historical output is shortened or cleared.
// Any other difference, including a shifted tool call, starts a normal suffix.
function checkpointDelta(previous: WireDigest[], next: WireDigest[], messages: CloudSessionMessage[], sparse: boolean) {
  const updates: { index: number; toolCallId: string; parts: CloudSessionMessage['parts'] }[] = [];
  let keepMessages = 0;
  for (; keepMessages < Math.min(previous.length, next.length); keepMessages++) {
    const before = previous[keepMessages]!;
    const after = next[keepMessages]!;
    if (before.hash === after.hash) continue;
    const row = messages[keepMessages]!;
    const toolCallId = row.metadata?.toolCallId;
    if (!sparse || !before.toolIdentity || before.toolIdentity !== after.toolIdentity ||
        typeof toolCallId !== 'string' || !toolCallId.trim() || row.parts.length === 0) break;
    updates.push({ index: keepMessages, toolCallId, parts: row.parts });
  }
  return { keepMessages, messages: messages.slice(keepMessages), ...(updates.length ? { toolResultUpdates: updates } : {}) };
}

/**
 * The service adds IDs, sequence numbers, timestamps and nullable SQL columns
 * to every row. Those values are deliberately absent from this comparison:
 * the client only needs to know whether a logical row is still the same row
 * before asking the service to retain it.
 */
function wireDigests(rows: unknown[]): WireDigest[] {
  return inWireOrder(rows, 'seq').map((row) => {
    const normalized = [
      row.role,
      row.kind ?? 'message',
      normalizeMetadata(row.metadata),
      inWireOrder(Array.isArray(row.parts) ? row.parts : [], 'ordinal').map((part) => [
        part.partType,
        part.inlinePayload ?? null,
        part.objectHash ?? null,
        part.mimeType ?? null,
        normalizeMetadata(part.metadata),
      ]),
    ];
    const hash = createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
    return row.role === 'toolResult' ? { hash, toolIdentity: JSON.stringify(normalized.slice(0, 3)) } : { hash };
  });
}

function inWireOrder(values: unknown[], key: 'seq' | 'ordinal'): Json[] {
  const rows = values.map((value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid cloud wire row');
    return value as Json;
  });
  const order = (row: Json) => (typeof row[key] === 'number' ? row[key] : 0);
  return rows.sort((a, b) => order(a) - order(b));
}

function normalizeMetadata(value: unknown): unknown {
  return normalizeJson(value ?? {});
}

function normalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.filter((item) => item != null).map(normalizeJson);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, item]) => item != null)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => [key, normalizeJson(item)]),
  );
}
function usageKey(record: unknown): string | undefined {
  const key = (record as { idempotencyKey?: string })?.idempotencyKey;
  return typeof key === 'string' ? key : undefined;
}
function usageKeys(records: unknown[]): Set<string> {
  return new Set(records.flatMap((record) => usageKey(record) ?? []));
}
function summary(session: PersistedSession): SessionSummary {
  const {
    id,
    title,
    cwd,
    createdAt,
    updatedAt,
    parentSessionId,
    forkedFromSessionId,
    originMachineId,
    turnState
  } = session;
  const { providerId, model, effort, role, conversationMessages, messages, usageHistory, subagentUsageHistory } =
    session.snapshot;
  return {
    id,
    title,
    cwd,
    createdAt,
    updatedAt,
    parentSessionId,
    forkedFromSessionId,
    originMachineId,
    turnState,
    providerId,
    model,
    effort,
    role,
    uncompleted: turnState !== 'completed',
    hasConversation: conversationMessages.length > 0 || messages.length > 0,
    hasUsage: usageHistory.length > 0 || Boolean(subagentUsageHistory?.length),
  };
}
export function isCloudSessionStore(store: SessionStoreLike): store is CloudSessionStore {
  return store instanceof CloudSessionStore;
}
export function createCloudSessionStore(): CloudSessionStore {
  return new CloudSessionStore();
}
