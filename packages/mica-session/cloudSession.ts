import {
  ensureSessionServiceRegistered,
  sessionServiceAuthHeaders,
  sessionServiceBaseUrl,
  sessionServiceConnection,
  sessionServiceEnabled,
} from '@packages/mica-config/sessionServiceConfig.js';
import { createHash, randomUUID } from 'node:crypto';
import type { PersistedSession, SessionStoreLike, SessionSummary } from './sessionStore.js';
import { decodeCloudSession, encodeCloudSession } from './cloud-codec.js';
import { fetchSessionService, readSessionServiceBytes, readSessionServiceJson } from '@packages/mica-common/wireObfuscation.js';

const LEASE_MS = 30_000;
const READ_RETRY_DELAYS_MS = [200, 600] as const;
const CHECKPOINT_RETRY_DELAYS_MS = [200, 600, 1500] as const;
const CHECKPOINT_TIMEOUT_MS = 12_000;
type Json = Record<string, unknown>;

export { sessionServiceEnabled as cloudSessionEnabled };

export class CloudSessionError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

export class CloudSessionClient {
  private readonly base: URL;
  private readonly config: ReturnType<typeof sessionServiceConnection>;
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
      retryDelaysMs?: readonly number[];
      timeoutMs?: number;
    } = {},
  ): Promise<T> {
    const safeToRetry = method === 'GET' || options.retryWrites === true;
    const operation = `${method} ${new URL(path, this.base).pathname}`;
    const retries = safeToRetry
      ? (options.retryDelaysMs ??
        (options.retryWrites ? CHECKPOINT_RETRY_DELAYS_MS : READ_RETRY_DELAYS_MS))
      : [];
    let response: Response | undefined;
    let lastSignal: AbortSignal | undefined;
    for (let attempt = 0; attempt <= retries.length; attempt += 1) {
      const headers = new Headers(sessionServiceAuthHeaders(this.config));
      if (body !== undefined)
        headers.set(
          'content-type',
          body instanceof Uint8Array ? 'application/octet-stream' : 'application/json',
        );
      const signal = AbortSignal.timeout(options.timeoutMs ?? 30_000);
      lastSignal = signal;
      try {
        await ensureSessionServiceRegistered(this.config, this.transport);
        response = await fetchSessionService(this.transport, new URL(path, this.base), {
          method,
          headers,
          redirect: 'error',
          // 30 秒：列表分页、大对象读取走同一条通道，10 秒在慢链路上会把「能成功」
          // 误判成失败（2500+ 会话时实测单页就要 5–10 秒）。
          signal,
          body:
            body === undefined
              ? undefined
              : body instanceof Uint8Array
                ? Buffer.from(body)
                : JSON.stringify(body),
        });
      } catch (error) {
        if (attempt < retries.length) {
          await retryDelay(retries[attempt]!);
          continue;
        }
        const detail =
          error instanceof Error && error.message && error.message !== 'fetch failed'
            ? `: ${error.message}`
            : '';
        throw new CloudSessionError(
          signal.aborted
            ? `Cloud session service ${operation} timed out before response headers ` +
              `(attempt ${attempt + 1}/${retries.length + 1})`
            : `Cloud session service ${operation} failed${detail} ` +
              `(attempt ${attempt + 1}/${retries.length + 1})`,
          0,
          signal.aborted ? 'timeout' : 'network_error',
        );
      }
      // Reads are safe to replay. A transient gateway failure should not surface as
      // an empty session list or a broken history page when the next hop recovers.
      if (safeToRetry && [502, 503, 504].includes(response.status) && attempt < retries.length) {
        await response.body?.cancel();
        await retryDelay(retries[attempt]!);
        response = undefined;
        continue;
      }
      break;
    }
    if (!response)
      throw new CloudSessionError(
        `Cloud session service ${operation} failed`,
        0,
        'network_error',
      );
    let value: {
      ok?: boolean;
      data?: T;
      error?: { message?: string; code?: string };
    } | null;
    try {
      if (response.ok && binary) return new Uint8Array(await readSessionServiceBytes(response)) as T;
      value = await readSessionServiceJson(response);
    } catch (error) {
      const reason = lastSignal?.aborted ? 'timed out' : 'could not be read or decoded';
      throw new Error(`Cloud session service response body ${reason} (HTTP ${response.status})`, { cause: error });
    }
    if (!response.ok || value?.ok !== true || value.data === undefined)
      throw new CloudSessionError(
        value?.error?.message ?? `Cloud session service did not acknowledge the request (HTTP ${response.status})`,
        response.status,
        value?.error?.code,
      );
    return value.data;
  }

  private session(id: string): string {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(id)) throw new Error('Invalid cloud session id');
    return `v1/sessions/${encodeURIComponent(id)}`;
  }
  detail(id: string): Promise<unknown> {
    return this.request(this.session(id));
  }
  list(limit: number, cursor?: string): Promise<{ sessions: unknown[]; nextCursor?: string | null }> {
    const query = new URLSearchParams({ limit: String(limit) });
    if (cursor !== undefined) query.set('cursor', cursor);
    return this.request(`v1/sessions?${query}`);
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
    return this.request('v1/usage', body);
  }
  async create(session: PersistedSession): Promise<number> {
    const { id, title, cwd } = session;
    const result = await this.request<{ id: string; revision?: number; contentRevision?: number }>('v1/sessions', {
      id,
      title,
      cwd,
    });
    if (result.id !== id) throw new Error('Cloud session create ACK did not match the requested id');
    return checkedRevision(result.revision ?? result.contentRevision);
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
  async lease(id: string, ownerId: string, ttlMs: number): Promise<{ id: string; revision?: number; usageCount?: number }> {
    const result = await this.request<{ id?: string; leaseId?: string; revision?: number; usageCount?: number }>(`${this.session(id)}/lease`, {
      ownerId,
      ttlMs,
    });
    const leaseId = result.id ?? result.leaseId;
    if (typeof leaseId !== 'string' || !leaseId) throw new Error('Cloud session lease returned no token');
    return { id: leaseId, ...(result.revision === undefined ? {} : { revision: checkedRevision(result.revision) }), ...(result.usageCount === undefined ? {} : { usageCount: checkedRevision(result.usageCount) }) };
  }
  async release(id: string, leaseId: string): Promise<void> {
    const { released } = await this.request<{ released: boolean }>(`${this.session(id)}/lease`, {
      action: 'release',
      leaseId,
    });
    if (!released) throw new Error('Cloud session lease was not released');
  }
  async checkpoint(id: string, body: Json): Promise<number> {
    const { revision } = await this.request<{ revision: number }>(
      `${this.session(id)}/checkpoint?ack=revision`,
      body,
      false,
      'POST',
      { retryWrites: true, timeoutMs: CHECKPOINT_TIMEOUT_MS },
    );
    return checkedRevision(revision);
  }
  async delete(id: string, expectedRevision: number, leaseId: string): Promise<void> {
    const { deleted } = await this.request<{ deleted: boolean }>(
      this.session(id),
      { expectedRevision, leaseId },
      false,
      'DELETE',
    );
    if (!deleted) throw new Error('Cloud session service did not delete the session');
  }
}

function retryDelay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function digest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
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
  wireDigests: string[];
  // Null means the local write projection is not equivalent to a cloud read.
  usageCount: number | null;
};
type Staged = {
  session: PersistedSession;
  notify?: (session: PersistedSession) => void;
  idempotencyKey: string;
};

export class CloudTurnLease {
  readonly publishLive = () => {}; // Cloud clients see acknowledged checkpoints, not a local .live file.
  turnId: string | undefined;
  private renewing: Promise<void> | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  failure: unknown;
  revision: number | undefined;
  usageCount: number | undefined;
  constructor(
    readonly sessionId: string,
    readonly leaseId: string,
    private readonly client: CloudSessionClient,
    private readonly owner: string,
    private readonly ttlMs: number,
    readonly created: boolean,
    revision?: number,
    usageCount?: number,
  ) {
    this.revision = revision;
    this.usageCount = usageCount;
    this.schedule();
  }
  isHeld(): boolean {
    return !this.closed && !this.failure;
  }
  assertHeld(): void {
    if (this.failure) throw this.failure;
    if (this.closed) throw new Error('Cloud session lease is closed');
  }
  private schedule(): void {
    this.timer = setTimeout(
      () => {
        this.renewing = this.client
          .lease(this.sessionId, this.owner, this.ttlMs)
          .then(async (renewed) => {
            if (renewed.id !== this.leaseId) {
              // Never resume a write under a new token without a new leased refresh.
              await this.client.release(this.sessionId, renewed.id);
              throw new Error('Cloud session lease expired');
            }
            this.revision = renewed.revision;
            this.usageCount = renewed.usageCount;
          })
          .catch((error: unknown) => {
            this.failure ??= error;
          })
          .finally(() => {
            this.renewing = undefined;
            if (this.isHeld()) this.schedule();
          });
      },
      Math.floor(this.ttlMs / 3),
    );
    this.timer.unref?.();
  }
  async release(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    await this.renewing;
    await this.client.release(this.sessionId, this.leaseId);
  }
}

/** In-memory projection for synchronous consumers. save/stage never starts I/O. A runtime must
 * own a lease, refresh the baseline and explicitly await flush before advertising persistence. */
export class CloudSessionStore implements SessionStoreLike {
  private readonly entries = new Map<string, Entry>();
  private readonly summaries = new Map<string, SessionSummary>();
  private readonly pending = new Map<string, Staged>();
  private readonly flushing = new Map<string, Promise<void>>();
  private readonly leases = new Map<string, CloudTurnLease>();
  private readonly acquiring = new Set<string>();
  private readonly discarded = new Set<string>();
  constructor(
    readonly client = new CloudSessionClient(),
    private readonly ttlMs = LEASE_MS,
  ) {}

  async read(id: string): Promise<PersistedSession | null> {
    let detail: unknown;
    try {
      detail = await this.client.detail(id);
    } catch (error) {
      if (!(error instanceof CloudSessionError) || error.status !== 404 || error.code !== 'not_found') throw error;
      this.entries.delete(id);
      this.summaries.delete(id);
      return null;
    }
    const record = detail as {
      session?: { id: string; revision?: number; contentRevision?: number };
      messages?: unknown[];
      usageEvents?: unknown[];
    };
    if (record.session?.id !== id || !Array.isArray(record.messages)) throw new Error('Invalid cloud session detail');
    const revision = checkedRevision(record.session.revision ?? record.session.contentRevision);
    const session = await decodeCloudSession(detail, (hash) => this.client.get(hash));
    if (session.id !== id) throw new Error('Cloud session codec returned the wrong id');
    session.revision = revision;
    this.entries.set(id, {
      session,
      revision,
      objects: hashes(detail),
      usageKeys: usageKeys(record.usageEvents ?? []),
      wireDigests: wireDigests(record.messages),
      usageCount: Array.isArray(record.usageEvents) ? record.usageEvents.length : 0,
    });
    this.summaries.set(id, summary(session));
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
        originMachineId?: string;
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
              ...(value.originMachineId ? { originMachineId: value.originMachineId } : {}),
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

  async acquire(id: string, draft?: PersistedSession): Promise<CloudTurnLease | null> {
    if (this.leases.has(id) || this.acquiring.has(id)) return null;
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
        });
        created = true;
      }
      const owner = randomUUID();
      try {
        const leased = await this.client.lease(id, owner, this.ttlMs);
        const token = typeof leased === 'string' ? leased : leased.id;
        const revision = typeof leased === 'string' ? undefined : leased.revision;
        const usageCount = typeof leased === 'string' ? undefined : leased.usageCount;
        const lease = new CloudTurnLease(id, token, this.client, owner, this.ttlMs, created, revision, usageCount);
        this.leases.set(id, lease);
        return lease;
      } catch (error) {
        if (
          error instanceof CloudSessionError &&
          error.status === 409 &&
          (error.code === 'lease_conflict' || error.code === 'conflict')
        )
          return null;
        throw error;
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
    lease.assertHeld();
    if (!session) throw new Error(`Cloud session no longer exists: ${id}`);
    lease.revision = session.revision;
    lease.usageCount = this.entries.get(id)?.usageCount ?? undefined;
    return session;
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
  async flush(id: string): Promise<void> {
    const earlier = this.flushing.get(id);
    if (earlier) await earlier;
    if (!this.pending.has(id)) return;
    const active = this.flushing.get(id);
    if (active) return this.flushAfter(active, id);
    const next = this.flushPending(id);
    this.flushing.set(id, next);
    try {
      await next;
    } finally {
      if (this.flushing.get(id) === next) this.flushing.delete(id);
    }
  }
  private async flushAfter(previous: Promise<void>, id: string): Promise<void> {
    await previous;
    await this.flush(id);
  }
  private async flushPending(id: string): Promise<void> {
    const lease = this.leases.get(id);
    if (!lease) throw new Error('Cloud checkpoint requires an awaited lease');
    try {
      // A synchronous callback (e.g. a retry notice) can stage while a checkpoint is in flight.
      // Drain it here, never start another HTTP write from the synchronous callback.
      while (this.pending.has(id)) {
        lease.assertHeld();
        const staged = this.pending.get(id)!;
        const { session, notify } = staged;
        const baseline = this.entries.get(id);
        if (!baseline) throw new Error('Cloud checkpoint has no refreshed revision');
        const uploads = new Map<string, Promise<string>>();
        const encoded = await encodeCloudSession(session, (bytes) => {
          const hash = digest(bytes);
          if (baseline.objects.has(hash)) return Promise.resolve(hash);
          let upload = uploads.get(hash);
          if (!upload) {
            upload = this.client.put(bytes, hash);
            uploads.set(hash, upload);
          }
          return upload;
        }).finally(async () => {
          await Promise.allSettled(uploads.values());
        });
        lease.assertHeld();
        const nextDigests = wireDigests(encoded.messages);
        const keepMessages = matchingPrefix(baseline.wireDigests, nextDigests);
        const usage = encoded.usage.filter((record) => !baseline.usageKeys.has(record.idempotencyKey));
        const turn = lease.turnId ? { id: lease.turnId, status: session.turnState } : undefined;
        const revision = await this.client.checkpoint(id, {
          idempotencyKey: staged.idempotencyKey,
          leaseId: lease.leaseId,
          expectedRevision: baseline.revision,
          keepMessages,
          messages: encoded.messages.slice(keepMessages),
          metadata: encoded.metadata,
          usage,
          plugins: encoded.plugins,
          turn,
        });
        if (revision !== baseline.revision + 1)
          throw new Error('Cloud checkpoint did not acknowledge the next revision');
        const saved = { ...session, revision };
        this.entries.set(id, {
          session: saved,
          revision,
          objects: hashes(encoded),
          usageKeys: new Set([...baseline.usageKeys, ...usageKeys(usage)]),
          wireDigests: nextDigests,
          // Image bytes no longer round-trip through the service, so refresh the
          // receipt count from the next lease instead of reusing a stale projection.
          usageCount: null,
        });
        if (this.pending.get(id) === staged) this.pending.delete(id);
        this.summaries.set(id, summary(saved));
        notify?.(saved);
      }
    } catch (error) {
      // ACK may have been lost after commit. Do not retry or save stale state under this lease.
      lease.failure ??= error;
      this.pending.delete(id);
      throw error;
    }
  }
}

function matchingPrefix(previous: string[], next: string[]): number {
  // The service row count includes notices, diagnostics and active-turn rows,
  // while the provider history does not. Compare the normalized wire rows
  // instead of trying to translate one count into the other. This also makes a
  // shorter (for example compacted) suffix safe: every row that is still
  // present may be retained, and the service replaces the rest with the new
  // suffix. A mismatch must stop at the first row; using a provider index here
  // can retain an auxiliary row at the wrong position and discard new input.
  const common = Math.min(previous.length, next.length);
  let keep = 0;
  while (keep < common && previous[keep] === next[keep]) keep++;
  return keep;
}

/**
 * The service adds IDs, sequence numbers, timestamps and nullable SQL columns
 * to every row. Those values are deliberately absent from this comparison:
 * the client only needs to know whether a logical row is still the same row
 * before asking the service to retain it.
 */
function wireDigests(rows: unknown[]): string[] {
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
    return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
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
  const { id, title, cwd, createdAt, updatedAt, parentSessionId, originMachineId, turnState } = session;
  const { providerId, model, effort, role, conversationMessages, messages, usageHistory, subagentUsageHistory } =
    session.snapshot;
  return {
    id,
    title,
    cwd,
    createdAt,
    updatedAt,
    parentSessionId,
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
