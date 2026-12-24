import { createHash } from 'node:crypto';
import { timings } from '../request-timing.js';
import { searchIndexText } from '../search-index-text.js';
import type { SessionRepository as Store } from '../storage/repository.js';
import { AccountObjects } from './account-objects.js';
import type {
  AppendPartInput,
  CheckpointInput,
  Session,
  SessionContents,
  SessionUsageContents,
} from '../storage/types.js';
import { forkMessageId, forkSeq, metadataInput, parentId, revision, sessionId, usageInput, writerInput } from './lifecycle-input.js';
import type { UsagePageInput } from '../storage/usage.js';
import { invalid, notFound, type SessionRepository, type SessionListQuery, type MutationContext } from './ports.js';
import { localSessionReads, type SessionReadRepository } from './read-repository.js';

type Body = Record<string, unknown>;
type Mutation = Body & MutationContext & { sessionId: string };
type SessionListPromise = ReturnType<SessionRepository['listSessions']>;
type SessionSearchResult = Awaited<ReturnType<NonNullable<SessionRepository['searchSessions']>>>;

function object(value: unknown, field: string): Body {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid(`${field} must be an object`);
  return value as Body;
}
function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw invalid(`${field} must be a non-empty string`);
  return value;
}
function optionalText(body: Body, key: string) {
  if (body[key] === undefined || body[key] === null) return undefined;
  if (typeof body[key] !== 'string') throw invalid(`${key} must be a string`);
  return body[key];
}
function integer(body: Body, key: string) {
  const n = body[key];
  if (n === undefined) return undefined;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0)
    throw invalid(`${key} must be a non-negative integer`);
  return n;
}
function common(body: Body) {
  return {
    id: optionalText(body, 'id'),
    metadata: body.metadata === undefined ? undefined : object(body.metadata, 'metadata'),
  };
}
function choice<T extends string>(value: unknown, values: readonly T[]): T | undefined {
  if (value === undefined) return undefined;
  const match = values.find((v) => v === value);
  if (!match) throw invalid(`Expected one of ${values.join(', ')}`);
  return match;
}
function compressible(body: Body) {
  if (body.compressible !== undefined && typeof body.compressible !== 'boolean')
    throw invalid('compressible must be boolean');
  return body.compressible;
}
// 列表只用得到标题/目录/时间这些轻字段：metadata 是整份快照的元信息（每个会话几百字节），
// 2500+ 会话时它让一页 500 条变成 5MB 级响应，客户端会直接超时。
export const projectSessionSummary = (session: Session) => {
  const { metadata: _metadata, ...rest } = session;
  return {
    ...rest,
    // Keep this one ownership field in the light list projection. Dropping the full
    // metadata fixed payload size, but also made the desktop treat every migrated
    // session as local and lost the per-machine row tint.
    ...(typeof session.metadata.originMachineId === 'string'
      ? { originMachineId: session.metadata.originMachineId }
      : {}),
    ...(typeof session.metadata.originMachineName === 'string'
      ? { originMachineName: session.metadata.originMachineName }
      : {}),
    ...(typeof session.metadata.forkedFromSessionId === 'string'
      ? { forkedFromSessionId: session.metadata.forkedFromSessionId }
      : {}),
    revision: session.contentRevision
  };
};
/**
 * 目录行：`running` 与 `awaiting` 都来自同一份活租约投影（休眠预热租约不算）。
 * `awaiting` 只在「有人持着正式租约、这一轮还在跑、元数据里标着在等用户选」时给出，
 * 侧栏据此把那一行换成「在等你选」的形态。
 */
export function projectDirectorySession(
  session: Session,
  live: ReadonlySet<string>,
  awaiting: ReadonlySet<string>,
) {
  const summary = projectSessionSummary(session);
  if (!live.has(session.id)) return summary;
  return { ...summary, running: true, ...(awaiting.has(session.id) ? { awaiting: true } : {}) };
}
export async function syncSessionList(reads: SessionReadRepository, since?: string) {
  const { sessions, runningIds, awaitingIds, removed, version, delta } = await reads.syncSessionList(since);
  const live = new Set(runningIds);
  const awaiting = new Set(awaitingIds);
  return {
    sessions: sessions.map((row) => projectDirectorySession(row, live, awaiting)),
    nextCursor: sessions.length === 5000 ? '5000' : null,
    version,
    ...(delta ? { delta, baseVersion: since, removed, runningIds, awaitingIds: [...awaiting] } : {}),
  };
}
const summary = projectSessionSummary;
const hashPattern = /^[a-f0-9]{64}$/;
const historyMetadataKeys = [
  'codecVersion',
  'messageFormat',
  'providerId',
  'protocol',
  'model',
  'effort',
  'role',
  'turnState',
  'capabilitySelection',
  'capabilitiesCustomized',
  'contextWindowSize',
  'displayUsage',
  'title',
  'cwd',
  'createdAt',
  'updatedAt',
  'titleSource',
  'parentSessionId',
  'forkedFromSessionId',
  'originMachineId',
  'awaitingInput',
] as const;

export function projectHistoryMetadata(metadata: Record<string, unknown>) {
  const result = Object.fromEntries(
    historyMetadataKeys
      .filter((key) => metadata[key] !== undefined)
      .map((key) => [key, metadata[key]]),
  );
  // The transcript only labels its final reply with a turn duration. Segment
  // telemetry can be hundreds of kilobytes and is not part of that projection.
  if (Array.isArray(metadata.turnTimings)) {
    result.turnTimings = metadata.turnTimings.flatMap((record) => {
      if (!record || typeof record !== 'object' || Array.isArray(record)) return [];
      const value = record as Body;
      return [{
        ...(value.startedAt === undefined ? {} : { startedAt: value.startedAt }),
        ...(value.endedAt === undefined ? {} : { endedAt: value.endedAt }),
        ...(value.outcome === undefined ? {} : { outcome: value.outcome }),
      }];
    });
  }
  return result;
}

export function projectSessionDetail(contents: SessionContents) {
  const record = summary(contents.session);
  return { ...record, ...contents, session: { ...record, metadata: contents.session.metadata }, metadata: contents.session.metadata };
}
export function projectSessionUsage(contents: SessionUsageContents) {
  const metadata = contents.session.metadata;
  const usageHistory = contents.usageEvents
    .filter((event) => !event.taskId)
    .map((event) => {
      const requestIndex = Number((event.metadata as Body).requestIndex);
      const totalTokens = event.totalTokens ?? 0;
      const cachedInputTokens = event.cachedInputTokens ?? 0;
      return {
        usageId: event.idempotencyKey,
        occurredAt: new Date(event.createdAt).toISOString(),
        turnId: event.turnId,
        requestIndex: Number.isSafeInteger(requestIndex) ? requestIndex : null,
        model: event.model,
        provider: event.provider,
        providerId: event.providerId,
        inputTokens: event.inputTokens ?? 0,
        cachedInputTokens,
        outputTokens: event.outputTokens ?? 0,
        totalTokens,
        paidTokenRate: totalTokens > 0 ? Math.max(0, totalTokens - cachedInputTokens) / totalTokens : 0,
      };
    });
  const lastUsageKey = typeof metadata.lastUsageKey === 'string' ? metadata.lastUsageKey : null;
  const inheritedUsage =
    metadata.inheritedUsage && typeof metadata.inheritedUsage === 'object' && !Array.isArray(metadata.inheritedUsage)
      ? metadata.inheritedUsage
      : null;
  const lastUsage =
    (lastUsageKey ? usageHistory.find((event) => event.usageId === lastUsageKey) : undefined) ??
    inheritedUsage ??
    usageHistory.at(-1) ??
    null;
  const turnState = (['running', 'completed', 'aborted', 'error'] as const).find(
    (state) => state === metadata.turnState,
  ) ?? 'completed';
  return {
    id: contents.session.id,
    title: contents.session.title,
    cwd: contents.session.cwd,
    revision: contents.session.contentRevision,
    createdAt: contents.session.createdAt,
    updatedAt: contents.session.updatedAt,
    turnState,
    providerId: metadata.providerId ?? null,
    model: metadata.model ?? null,
    effort: metadata.effort ?? null,
    role: metadata.role ?? null,
    contextWindowSize: metadata.contextWindowSize ?? null,
    displayUsage: metadata.displayUsage ?? null,
    usageHistory,
    lastUsage,
    subagentUsageHistory: Array.isArray(metadata.subagentUsageHistory)
      ? metadata.subagentUsageHistory
      : [],
  };
}
const detail = projectSessionDetail;
function keys(body: Body, allowed: string[]): void {
  for (const key of Object.keys(body)) if (!allowed.includes(key)) throw invalid(`Unexpected checkpoint field: ${key}`);
}
function checkpointPart(value: unknown): AppendPartInput {
  const part = object(value, 'part');
  const inlinePayload = part.inlinePayload;
  const objectHash = part.objectHash;
  if ((inlinePayload === undefined) === (objectHash === undefined) || (objectHash !== undefined && (typeof objectHash !== 'string' || !hashPattern.test(objectHash)))) throw invalid('Supply either inlinePayload or a SHA-256 objectHash');
  if (inlinePayload !== undefined && typeof inlinePayload !== 'string') throw invalid('inlinePayload must be a string');
  const partType = text(part.partType, 'partType');
  assertLocalMedia(partType, inlinePayload as string | undefined, objectHash as string | undefined);
  return { partType, inlinePayload: inlinePayload as string | undefined, objectHash: objectHash as string | undefined, mimeType: optionalText(part, 'mimeType'), metadata: part.metadata === undefined ? undefined : object(part.metadata, 'part.metadata'), compressible: compressible(part) };
}
function assertLocalMedia(partType: string, inlinePayload?: string, objectHash?: string): void {
  if ((partType === 'image' || partType === 'attachment') && (objectHash !== undefined || inlinePayload !== ''))
    throw invalid('Image and attachment bytes must stay local; use an empty localOnly part');
}
function checkpointInput(body: Mutation): CheckpointInput {
  keys(body, ['sessionId','leaseId','expectedRevision','idempotencyKey','keepMessages','toolResultUpdates','compaction','messages','metadata','keepTurnTimings','release','usage','plugins','turn']);
  if (body.expectedRevision === undefined || body.keepMessages === undefined || !Array.isArray(body.messages)) throw invalid('checkpoint requires expectedRevision, keepMessages and messages');
  if (body.keepTurnTimings !== undefined && typeof body.keepTurnTimings !== 'boolean')
    throw invalid('keepTurnTimings must be a boolean');
  if (body.keepTurnTimings === true && body.metadata === undefined)
    throw invalid('keepTurnTimings requires metadata');
  if (body.release !== undefined && typeof body.release !== 'boolean') throw invalid('release must be a boolean');
  const keepMessages = revision(body.keepMessages);
  if (body.toolResultUpdates !== undefined && !Array.isArray(body.toolResultUpdates))
    throw invalid('toolResultUpdates must be an array');
  let previous = -1;
  const toolResultUpdates = body.toolResultUpdates?.map((raw) => {
    const value = object(raw, 'tool update');
    keys(value, ['index', 'toolCallId', 'parts']);
    const index = integer(value, 'index');
    if (index === undefined || index <= previous || index >= keepMessages)
      throw invalid('Tool updates must be ordered unique indices in the retained prefix');
    if (!Array.isArray(value.parts) || !value.parts.length) throw invalid('Tool update requires parts');
    previous = index;
    return { index, toolCallId: text(value.toolCallId, 'toolCallId'), parts: value.parts.map(checkpointPart) };
  });
  const messages = body.messages.map((raw) => { const value = object(raw, 'message'); if (!Array.isArray(value.parts)) throw invalid('message.parts must be an array'); return { role: text(value.role, 'role'), kind: optionalText(value, 'kind'), metadata: value.metadata === undefined ? undefined : object(value.metadata, 'message.metadata'), parts: value.parts.map(checkpointPart) }; });
  const plugins = body.plugins === undefined ? undefined : object(body.plugins, 'plugins');
  const turn = body.turn === undefined ? undefined : object(body.turn, 'turn');
  const status = choice(turn?.status, ['running', 'completed', 'aborted', 'error'] as const);
  if (turn && status === undefined) throw invalid('turn.status is required');
  if (body.usage !== undefined && !Array.isArray(body.usage)) throw invalid('usage must be an array');
  return {
    leaseId: text(body.leaseId, 'leaseId'),
    expectedRevision: revision(body.expectedRevision),
    idempotencyKey: body.idempotencyKey === undefined ? undefined : text(body.idempotencyKey, 'idempotencyKey'),
    keepMessages,
    toolResultUpdates,
    compaction: choice(body.compaction, ['clear', 'strong', 'model'] as const),
    messages,
    metadata: body.metadata === undefined ? undefined : object(body.metadata, 'metadata'),
    keepTurnTimings: body.keepTurnTimings === true ? true : undefined,
    release: body.release === true ? true : undefined,
    usage: body.usage?.map((event) => usageInput(object(event, 'usage event'), body.sessionId)),
    plugins: plugins ? {
      state: plugins.state === undefined ? undefined : object(plugins.state, 'plugins.state'),
      overrides: plugins.overrides === undefined ? undefined : object(plugins.overrides, 'plugins.overrides'),
    } : undefined,
    turn: turn && status !== undefined ? { id: text(turn.id, 'turn.id'), status } : undefined,
  };
}
// 幂等回执只需要区分「同一个 idempotencyKey 的同一次请求」：重试发的是内存里同一份
// 请求体，字段顺序一致，所以对 JSON.stringify 的结果取 SHA-256 就够。旧实现对每个
// 嵌套对象做「键排序再重建对象」的 replacer，900KB metadata 上每次 checkpoint 多花
// ~10–20ms，对重试语义没有额外收益。
function checkpointHash(input: CheckpointInput): string {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}

function withRevision<T extends object>(repo: Store, sessionId: string, value: T): T & { revision: number } {
  return { ...value, revision: repo.getSession(sessionId).contentRevision };
}

export class StorageRepositoryAdapter implements SessionRepository {
  private readonly statsCache = new Map<string, { at: number; value: ReturnType<Store['accountStats']> }>();
  private readonly statsInflight = new Map<string, Promise<ReturnType<Store['accountStats']>>>();
  private readonly listInflight = new Map<string, SessionListPromise>();
  private readonly searchInflight = new Map<string, Promise<SessionSearchResult>>();
  private readonly reads: SessionReadRepository;
  private readGeneration = 0;
  constructor(
    private readonly repo: Store,
    private readonly files: AccountObjects,
    reads?: SessionReadRepository,
  ) {
    this.reads = reads ?? localSessionReads(repo);
  }

  private changed(): void {
    this.readGeneration += 1;
    this.statsCache.clear();
    this.statsInflight.clear();
    this.listInflight.clear();
    this.searchInflight.clear();
    this.reads.invalidateReadCaches?.();
  }

  private appendPart(messageId: string, p: Body, expectedRevision: number | undefined) {
    const inlinePayload = optionalText(p, 'inlinePayload');
    const objectHash = optionalText(p, 'objectHash');
    if (
      (inlinePayload === undefined) === (objectHash === undefined) ||
      (objectHash !== undefined && !hashPattern.test(objectHash))
    )
      throw invalid('Supply either inlinePayload or a SHA-256 objectHash');
    const partType = text(p.partType, 'partType');
    assertLocalMedia(partType, inlinePayload, objectHash);
    return this.repo.appendPart(
      messageId,
      {
        ...common(p),
        partType,
        inlinePayload,
        objectHash,
        byteSize: integer(p, 'byteSize'),
        mimeType: optionalText(p, 'mimeType'),
        compressible: compressible(p),
      },
      expectedRevision,
    );
  }
  async createSession(body: Body & MutationContext) {
    const id = optionalText(body, 'id');
    if (id !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(id)) throw invalid('Invalid session id');
    const value = summary(
      this.repo.createSession({
        id,
        title: optionalText(body, 'title'),
        cwd: optionalText(body, 'cwd'),
        parentSessionId: parentId(body.parentSessionId),
        status: choice(body.status, ['active', 'archived'] as const),
        // 历史会话导入要带真实时间：列表按 updated_at 排序、按它算「几天前」。
        createdAt: integer(body, 'createdAt'),
        updatedAt: integer(body, 'updatedAt'),
        metadata: body.metadata === undefined ? undefined : object(body.metadata, 'metadata'),
      }),
    );
    this.changed();
    return value;
  }
  async listSessions({ cursor, limit = 100, sync, since }: SessionListQuery) {
    if (sync && !cursor && limit === 5000) return syncSessionList(this.reads, since);
    const offset = Number(cursor ?? 0);
    const key = `${offset}:${limit}`;
    const inflight = this.listInflight.get(key);
    if (inflight) return inflight;
    const request = this.listSessionsUncached(offset, limit).finally(() => {
      if (this.listInflight.get(key) === request) this.listInflight.delete(key);
    });
    if (this.listInflight.size >= 8) {
      const oldest = this.listInflight.keys().next();
      if (!oldest.done) this.listInflight.delete(oldest.value);
    }
    this.listInflight.set(key, request);
    return request;
  }
  private async listSessionsUncached(offset: number, limit: number) {
    // 「有人正持租约」跟列表一起给出：侧栏据此给那条会话点亮呼吸灯。放在列表里而不是
    // 让客户端逐条探租约，是因为一页 5000 条就变成 5000 次往返；也只给 true，没过期的
    // 租约就是「这一轮还在跑」，崩溃残留的租约过期后自然消失。
    const [liveSessions, listed] = await Promise.all([
      this.reads.liveLeaseSessions(),
      this.reads.listSessions({ offset, limit })
    ]);
    const live = new Set(liveSessions.map((session) => session.id));
    const awaiting = new Set(liveSessions.filter((session) => session.awaiting === true).map((session) => session.id));
    const sessions = listed.map((session) => projectDirectorySession(session, live, awaiting));
    return { sessions, nextCursor: sessions.length === limit ? String(offset + limit) : null };
  }
  async statsOverview(
    range: Parameters<NonNullable<SessionRepository['statsOverview']>>[0] = {},
  ) {
    const key = JSON.stringify([range?.from ?? '', range?.to ?? '']);
    const now = Date.now();
    const cached = this.statsCache.get(key);
    if (cached && now - cached.at < 10_000) return cached.value;
    const inflight = this.statsInflight.get(key);
    if (inflight) return inflight;
    const generation = this.readGeneration;
    const request = this.reads.accountStats(range)
      .then((value) => {
        if (generation === this.readGeneration) {
          this.statsCache.set(key, { at: Date.now(), value });
          while (this.statsCache.size > 12) this.statsCache.delete(this.statsCache.keys().next().value!);
        }
        return value;
      })
      .finally(() => {
        if (this.statsInflight.get(key) === request) this.statsInflight.delete(key);
      });
    this.statsInflight.set(key, request);
    return request;
  }
  async sessionMeta(id: string, includeTurnTimings = false, includeSystemPrompt = false) {
    return this.reads.getSessionMeta(id, includeTurnTimings, includeSystemPrompt);
  }
  async getCheckpointReceipt(id: string, idempotencyKey: string) {
    if (this.reads.getCheckpointReceipt) return this.reads.getCheckpointReceipt(id, idempotencyKey);
    return this.repo.getCheckpointReceipt(id, idempotencyKey);
  }
  async getSessionDiagnostics(id: string) {
    if (this.reads.getSessionDiagnostics) return this.reads.getSessionDiagnostics(id);
    return this.repo.getSessionDiagnostics(id);
  }
  async sessionHistory(id: string) {
    const contents = await this.reads.getSessionHistoryContents(id);
    const record = summary(contents.session);
    return {
      ...record,
      session: record,
      metadata: projectHistoryMetadata(contents.session.metadata),
      messages: contents.messages,
      plugins: contents.plugins,
    };
  }
  async getSession(id: string) {
    return detail(await this.reads.getSessionContents(id));
  }
  async sessionUsage(id: string) {
    return projectSessionUsage(await this.reads.getSessionUsageContents(id));
  }
  /**
   * 搜索：一个会话只回第一条命中，按更新时间倒序；`truncated` 表示还有更多命中没回。
   * `partial` 表示 1–2 个字符的查询因为预算用完没扫完整个库，结果可能不全。
   */
  async searchSessions({ q, limit }: { q?: string; limit?: number }) {
    const query = typeof q === 'string' ? q.trim() : '';
    if (!query) return { results: [], truncated: false, partial: false };
    const max = Math.max(1, Math.min(200, Math.floor(limit ?? 50)));
    const key = `${max}\u0000${query}`;
    const inflight = this.searchInflight.get(key);
    if (inflight) return inflight;
    const request = this.searchSessionsUncached(query, max).finally(() => {
      if (this.searchInflight.get(key) === request) this.searchInflight.delete(key);
    });
    if (this.searchInflight.size >= 8) {
      const oldest = this.searchInflight.keys().next();
      if (!oldest.done) this.searchInflight.delete(oldest.value);
    }
    this.searchInflight.set(key, request);
    return request;
  }

  async liveSessions() {
    const sessions = await this.reads.liveLeaseSessions();
    return { sessionIds: sessions.map((session) => session.id), sessions };
  }

  private async searchSessionsUncached(query: string, max: number) {
    const { hits, truncated, partial } = await this.reads.searchContents(query, max * 5 + 1);
    const seen = new Set<string>();
    const results: { id: string; title: string | null; updatedAt: number; snippet: string }[] = [];
    for (const hit of hits) {
      if (seen.has(hit.sessionId)) continue;
      seen.add(hit.sessionId);
      // 只回命中附近的一小段：工具结果动辄几十 KB，整段回传没意义。
      const at = hit.text.toLowerCase().indexOf(query.toLowerCase());
      const from = Math.max(0, at - 600);
      results.push({
        id: hit.sessionId,
        title: hit.title,
        updatedAt: hit.updatedAt,
        snippet: hit.text.slice(from, Math.min(hit.text.length, (at < 0 ? 0 : at) + 600)),
      });
      if (results.length >= max) break;
    }
    return { results, truncated: truncated || hits.length > results.length, partial };
  }
  async acquireLease(body: Mutation) {
    if (body.action === 'release')
      return { released: this.repo.releaseLease(body.sessionId, text(body.leaseId, 'leaseId')) };
    if (body.action !== undefined && body.action !== 'acquire') throw invalid('Invalid lease action');
    if (body.warm !== undefined && typeof body.warm !== 'boolean') throw invalid('warm must be a boolean');
    if (body.idle !== undefined && typeof body.idle !== 'boolean') throw invalid('idle must be a boolean');
    if (body.warm === true && body.idle === true) throw invalid('warm and idle cannot both be true');
    const ttl = integer(body, 'ttlMs') ?? 30_000;
    if (ttl < 1 || ttl > 86_400_000) throw invalid('ttlMs must be between 1 and 86400000');
    return {
      ...this.repo.acquireLease(body.sessionId, text(body.ownerId, 'ownerId'), ttl, undefined, body.warm === true, body.idle === true),
      sparseCheckpoint: true,
    };
  }
  private requireWriter(body: Mutation) {
    if (body.expectedRevision === undefined) throw invalid('Content writes require expectedRevision');
    this.repo.requireLease(body.sessionId, text(body.leaseId, 'leaseId'));
  }
  async appendTurn(body: Mutation) {
    this.requireWriter(body);
    const turn = this.repo.appendTurn(
      body.sessionId,
      {
        ...common(body),
        clientRequestId: body.operationId,
        provider: optionalText(body, 'provider'),
        model: optionalText(body, 'model'),
        status: choice(body.status, ['running', 'completed', 'aborted', 'error'] as const),
        kind: choice(body.kind, ['normal', 'compaction'] as const),
        startedAt: integer(body, 'startedAt'),
        finishedAt: integer(body, 'finishedAt'),
      },
      body.expectedRevision,
    );
    const value = withRevision(this.repo, body.sessionId, turn);
    this.changed();
    return value;
  }
  async append(body: Mutation) {
    // One HTTP command = one repository transaction; never partially commit a batch.
    if ((body.message === undefined) === (body.part === undefined) || body.messages !== undefined)
      throw invalid('Supply either message, or messageId and part');
    if (body.message !== undefined) {
      this.requireWriter(body);
      const m = object(body.message, 'message');
      if (m.parts !== undefined || m.text !== undefined) throw invalid('Append content using a separate part');
      const turnId = optionalText(m, 'turnId');
      if (turnId && !this.repo.ownsTurn(body.sessionId, turnId)) throw notFound('Turn not found in session');
      const message = this.repo.appendMessage(
        body.sessionId,
        {
          ...common(m),
          role: text(m.role, 'role'),
          kind: optionalText(m, 'kind'),
          turnId,
          compressible: compressible(m),
        },
        body.expectedRevision,
      );
      const value = withRevision(this.repo, body.sessionId, message);
      this.changed();
      return value;
    }
    const p = object(body.part, 'part');
    const messageId = text(body.messageId, 'messageId');
    const kind = text(p.partType, 'partType');
    // Media bytes never reach the server. Reject remote references before any
    // object lookup/staging, and require a live lease before creating objects.
    assertLocalMedia(kind, optionalText(p, 'inlinePayload'), optionalText(p, 'objectHash'));
    this.requireWriter(body);
    if (!this.repo.ownsMessage(body.sessionId, messageId)) throw notFound('Message not found in session');
    return this.files.exclusive(async () => {
      let normalized = p;
      if (
        typeof p.inlinePayload === 'string' &&
        p.objectHash === undefined &&
        Buffer.byteLength(p.inlinePayload) > 65536
      ) {
        const stored = await this.files.stage(Buffer.from(p.inlinePayload));
        normalized = {
          ...p,
          inlinePayload: undefined,
          objectHash: stored.hash,
          searchText: searchIndexText(p.inlinePayload),
        };
      }
      if (normalized.objectHash !== undefined) {
        const hash = text(normalized.objectHash, 'objectHash');
        if (!hashPattern.test(hash)) throw invalid('Invalid objectHash');
        const stored = await this.files.available(hash);
        if (!stored) throw notFound('Object not available; upload before attaching');
        normalized = { ...normalized, byteSize: stored.size };
      }
      const value = withRevision(this.repo, body.sessionId, this.appendPart(messageId, normalized, body.expectedRevision));
      this.changed();
      return value;
    });
  }
  async recordUsage(body: Mutation) {
    const value = this.repo.recordUsage(body.sessionId, usageInput(body, body.sessionId));
    this.changed();
    return value;
  }
  async recordAccountUsage(body: Body) {
    const scope = body.sessionId == null ? null : sessionId(body.sessionId);
    const value = this.repo.recordAccountUsage(scope, usageInput(body, scope));
    this.changed();
    return value;
  }
  async listAccountUsage({ cursor, ...options }: Omit<UsagePageInput, 'after'> & { cursor?: string }) {
    return this.reads.listAccountUsage({ ...options, after: Number(cursor ?? 0) });
  }
  async forkSession(id: string, body: Body) {
    const input = {
      id: body.id === undefined ? undefined : sessionId(body.id, 'id'),
      ...metadataInput(body),
      expectedRevision: body.expectedRevision === undefined ? undefined : revision(body.expectedRevision),
      ...(body.fromMessageId === undefined ? {} : { fromMessageId: forkMessageId(body.fromMessageId) }),
      ...(body.fromSeq === undefined ? {} : { fromSeq: forkSeq(body.fromSeq) }),
    };
    return this.files.exclusive(async () => {
      const value = summary(this.repo.forkSession(id, input));
      this.changed();
      return value;
    });
  }
  async patchSession(id: string, body: Body) {
    const value = summary(this.repo.patchSession(id, {
      ...writerInput(body), ...metadataInput(body), parentSessionId: parentId(body.parentSessionId),
    }));
    this.changed();
    return value;
  }
  async deleteSession(id: string, body: Body) {
    const input = writerInput(body);
    const result = await this.files.exclusive(async () => {
      const result = this.repo.deleteSession(id, input);
      this.changed();
      return result;
    });
    await this.files.drain(16).catch(() => console.warn('session-service: deferred object cleanup'));
    return result;
  }
  async checkpoint(body: Mutation, ack: 'detail' | 'revision' = 'detail') {
    const receivedAt = performance.now();
    const input = checkpointInput(body);
    const requestHash = input.idempotencyKey === undefined ? '' : checkpointHash(input);
    const startedAt = performance.now();
    let enteredAt = 0;
    let preflightAt = 0;
    let stagedAt = 0;
    let committedAt = 0;
    const value = await this.files.exclusive(async () => {
      enteredAt = performance.now();
      const replay = ack === 'revision'
        ? this.repo.checkpointPreflight(body.sessionId, input, requestHash, true)
        : this.repo.checkpointPreflight(body.sessionId, input, requestHash);
      if (replay !== undefined) return typeof replay === 'number' ? { revision: replay } : detail(replay);
      preflightAt = performance.now();
      const changed = input.toolResultUpdates?.length ? [...input.toolResultUpdates, ...input.messages] : input.messages;
      for (const message of changed) for (const part of message.parts) {
        // UTF-8 byte length is never smaller than the UTF-16 length, so a long string
        // can skip the full byteLength scan and go straight to staging.
        if (typeof part.inlinePayload === 'string' && (part.inlinePayload.length > 65536 || Buffer.byteLength(part.inlinePayload) > 65536)) {
          const preview = searchIndexText(part.inlinePayload);
          const stored = await this.files.stage(Buffer.from(part.inlinePayload));
          part.inlinePayload = undefined;
          part.objectHash = stored.hash;
          part.byteSize = stored.size;
          part.searchText = preview;
        }
        if (part.objectHash) {
          const stored = await this.files.available(part.objectHash);
          if (!stored) throw notFound('Object not available; upload before attaching');
          part.byteSize = stored.size;
        }
      }
      stagedAt = performance.now();
      const value = ack === 'revision'
        ? { revision: this.repo.checkpointSession(body.sessionId, input, requestHash, true) }
        : detail(this.repo.checkpointSession(body.sessionId, input, requestHash));
      this.changed();
      committedAt = performance.now();
      return value;
    });
    const total = performance.now() - receivedAt;
    if (total >= 300) {
      console.warn(
        `session-service: slow checkpoint ${total.toFixed(0)}ms ` +
          `(wait=${(enteredAt ? enteredAt - startedAt : -1).toFixed(0)} ` +
          `preflight=${(preflightAt && enteredAt ? preflightAt - enteredAt : -1).toFixed(0)} ` +
          `staged=${(stagedAt && preflightAt ? stagedAt - preflightAt : -1).toFixed(0)} ` +
          `db=${(committedAt && stagedAt ? committedAt - stagedAt : -1).toFixed(0)}) ` +
          `parseHashMs=${(startedAt - receivedAt).toFixed(0)} trace=${timings.getStore()?.trace ?? '-'} ` +
          `suffix=${input.messages.length} toolUpdates=${input.toolResultUpdates?.length ?? 0} mode=${input.compaction ?? 'save'}`,
      );
    }
    if (input.compaction) {
      // 稀疏 toolResultUpdates / compaction 会把大对象引用置为 retired：和 compact()
      // 一样立刻清一轮（有上限），否则被清掉的几 MB 大输出要等 15 分钟的维护定时器才释放磁盘。
      await this.files.drain(16).catch(() => console.warn('session-service: deferred object cleanup'));
    }
    return value;
  }
  async compact(body: Mutation) {
    if (body.expectedRevision === undefined) throw invalid('compact requires expectedRevision');

    const ids = body.messageIds;
    if (ids !== undefined && (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string')))
      throw invalid('messageIds must be an array of strings');
    if (body.toolResultsOnly !== undefined && typeof body.toolResultsOnly !== 'boolean')
      throw invalid('toolResultsOnly must be boolean');
    const value = await this.files.exclusive(async () => {
      this.repo.requireLease(body.sessionId, text(body.leaseId, 'leaseId'));
      const result = this.repo.compactSession(body.sessionId, {
        expectedContentRevision: body.expectedRevision!,
        messageIds: ids,
        toolResultsOnly: body.toolResultsOnly === true,
      });
      this.changed();
      // Retired objects are drained by the maintenance loop in bounded batches.
      // Unlinking hundreds of files here held the only writer (and every
      // checkpoint queued behind it) for seconds.
      return { ...result, revision: result.resultingRevision };
    });
    // Still remove the common "last reference just disappeared" case promptly,
    // but cap it: a big compaction can retire hundreds of objects, and the
    // maintenance loop will drain the rest without holding the writer.
    await this.files.drain(16).catch(() => console.warn('session-service: deferred object cleanup'));
    return value;
  }
  async listChanges({ cursor, limit = 100 }: { cursor?: string; limit?: number }) {
    const changes = await this.reads.listChanges({ after: Number(cursor ?? 0), limit });
    return { changes, nextCursor: String(changes.at(-1)?.cursor ?? cursor ?? 0) };
  }
}
