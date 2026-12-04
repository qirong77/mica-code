import { createHash } from 'node:crypto';
import type { SessionRepository as Store } from '../storage/repository.js';
import { AccountObjects } from './account-objects.js';
import type { AppendPartInput, CheckpointInput, Session, SessionContents } from '../storage/types.js';
import { metadataInput, parentId, revision, sessionId, usageInput, writerInput } from './lifecycle-input.js';
import type { UsagePageInput } from '../storage/usage.js';
import { invalid, notFound, type SessionRepository, type MutationContext } from './ports.js';

type Body = Record<string, unknown>;
type Mutation = Body & MutationContext & { sessionId: string };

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
const summary = (session: Session) => {
  const { metadata: _metadata, ...rest } = session;
  return {
    ...rest,
    // Keep this one ownership field in the light list projection. Dropping the full
    // metadata fixed payload size, but also made the desktop treat every migrated
    // session as local and lost the per-machine row tint.
    ...(typeof session.metadata.originMachineId === 'string'
      ? { originMachineId: session.metadata.originMachineId }
      : {}),
    revision: session.contentRevision
  };
};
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
  'originMachineId',
  'awaitingInput',
] as const;

function historyMetadata(metadata: Record<string, unknown>) {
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

function detail(contents: SessionContents) {
  const record = summary(contents.session);
  return { ...record, ...contents, session: { ...record, metadata: contents.session.metadata }, metadata: contents.session.metadata };
}
function keys(body: Body, allowed: string[]): void {
  for (const key of Object.keys(body)) if (!allowed.includes(key)) throw invalid(`Unexpected checkpoint field: ${key}`);
}
function checkpointPart(value: unknown): AppendPartInput {
  const part = object(value, 'part');
  const inlinePayload = part.inlinePayload;
  const objectHash = part.objectHash;
  if ((inlinePayload === undefined) === (objectHash === undefined) || (objectHash !== undefined && (typeof objectHash !== 'string' || !hashPattern.test(objectHash)))) throw invalid('Supply either inlinePayload or a SHA-256 objectHash');
  if (inlinePayload !== undefined && typeof inlinePayload !== 'string') throw invalid('inlinePayload must be a string');
  return { partType: text(part.partType, 'partType'), inlinePayload: inlinePayload as string | undefined, objectHash: objectHash as string | undefined, mimeType: optionalText(part, 'mimeType'), metadata: part.metadata === undefined ? undefined : object(part.metadata, 'part.metadata'), compressible: compressible(part) };
}
function checkpointInput(body: Mutation): CheckpointInput {
  keys(body, ['sessionId','leaseId','expectedRevision','idempotencyKey','keepMessages','messages','metadata','usage','plugins','turn']);
  if (body.expectedRevision === undefined || body.keepMessages === undefined || !Array.isArray(body.messages)) throw invalid('checkpoint requires expectedRevision, keepMessages and messages');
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
    keepMessages: revision(body.keepMessages),
    messages,
    metadata: body.metadata === undefined ? undefined : object(body.metadata, 'metadata'),
    usage: body.usage?.map((event) => usageInput(object(event, 'usage event'), body.sessionId)),
    plugins: plugins ? {
      state: plugins.state === undefined ? undefined : object(plugins.state, 'plugins.state'),
      overrides: plugins.overrides === undefined ? undefined : object(plugins.overrides, 'plugins.overrides'),
    } : undefined,
    turn: turn && status !== undefined ? { id: text(turn.id, 'turn.id'), status } : undefined,
  };
}
function checkpointHash(input: CheckpointInput): string { return createHash('sha256').update(JSON.stringify(input, (_key, value) => value && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]])) : value)).digest('hex'); }

function withRevision<T extends object>(repo: Store, sessionId: string, value: T): T & { revision: number } {
  return { ...value, revision: repo.getSession(sessionId).contentRevision };
}

export class StorageRepositoryAdapter implements SessionRepository {
  private statsCache: { at: number; value: ReturnType<Store['accountStats']> } | null = null;
  constructor(
    private readonly repo: Store,
    private readonly files: AccountObjects,
  ) {}

  private appendPart(messageId: string, p: Body, expectedRevision: number | undefined) {
    const inlinePayload = optionalText(p, 'inlinePayload');
    const objectHash = optionalText(p, 'objectHash');
    if (
      (inlinePayload === undefined) === (objectHash === undefined) ||
      (objectHash !== undefined && !hashPattern.test(objectHash))
    )
      throw invalid('Supply either inlinePayload or a SHA-256 objectHash');
    return this.repo.appendPart(
      messageId,
      {
        ...common(p),
        partType: text(p.partType, 'partType'),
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
    return summary(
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
  }
  async listSessions({ cursor, limit = 100 }: { cursor?: string; limit?: number }) {
    const offset = Number(cursor ?? 0);
    // 「有人正持租约」跟列表一起给出：侧栏据此给那条会话点亮呼吸灯。放在列表里而不是
    // 让客户端逐条探租约，是因为一页 5000 条就变成 5000 次往返；也只给 true，没过期的
    // 租约就是「这一轮还在跑」，崩溃残留的租约过期后自然消失。
    const live = new Set(this.repo.liveLeaseSessionIds());
    const sessions = this.repo
      .listSessions({ offset, limit })
      .map((session) => (live.has(session.id) ? { ...summary(session), running: true } : summary(session)));
    return { sessions, nextCursor: sessions.length === limit ? String(offset + limit) : null };
  }
  async statsOverview() {
    const now = Date.now();
    if (this.statsCache && now - this.statsCache.at < 10_000) return this.statsCache.value;
    const value = this.repo.accountStats();
    this.statsCache = { at: now, value };
    return value;
  }
  async sessionMeta(id: string) {
    return this.repo.getSessionMeta(id);
  }
  async sessionHistory(id: string) {
    const contents = this.repo.getSessionHistoryContents(id);
    const record = summary(contents.session);
    return {
      ...record,
      session: record,
      metadata: historyMetadata(contents.session.metadata),
      messages: contents.messages,
      plugins: contents.plugins,
    };
  }
  async getSession(id: string) {
    return detail(this.repo.getSessionContents(id));
  }
  /**
   * 搜索：一个会话只回第一条命中，按更新时间倒序；`truncated` 表示还有更多命中没回。
   */
  async searchSessions({ q, limit }: { q?: string; limit?: number }) {
    const query = typeof q === 'string' ? q.trim() : '';
    if (!query) return { results: [], truncated: false };
    const max = Math.max(1, Math.min(200, Math.floor(limit ?? 50)));
    const hits = this.repo.searchContents(query, max * 5 + 1);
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
    return { results, truncated: hits.length > results.length };
  }
  async acquireLease(body: Mutation) {
    if (body.action === 'release')
      return { released: this.repo.releaseLease(body.sessionId, text(body.leaseId, 'leaseId')) };
    if (body.action !== undefined && body.action !== 'acquire') throw invalid('Invalid lease action');
    const ttl = integer(body, 'ttlMs') ?? 30_000;
    if (ttl < 1 || ttl > 86_400_000) throw invalid('ttlMs must be between 1 and 86400000');
    return this.repo.acquireLease(body.sessionId, text(body.ownerId, 'ownerId'), ttl);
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
    return withRevision(this.repo, body.sessionId, turn);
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
      return withRevision(this.repo, body.sessionId, message);
    }
    const p = object(body.part, 'part');
    const messageId = text(body.messageId, 'messageId');
    if (!this.repo.ownsMessage(body.sessionId, messageId)) throw notFound('Message not found in session');
    return this.files.exclusive(async () => {
      const kind = text(p.partType, 'partType');
      let normalized = p;
      if (p.inlinePayload !== undefined && (kind === 'image' || kind === 'attachment'))
        throw invalid('Upload media bytes first, then reference objectHash');
      if (
        typeof p.inlinePayload === 'string' &&
        p.objectHash === undefined &&
        Buffer.byteLength(p.inlinePayload) > 65536
      ) {
        const stored = await this.files.stage(Buffer.from(p.inlinePayload));
        normalized = { ...p, inlinePayload: undefined, objectHash: stored.hash };
      }
      if (normalized.objectHash !== undefined) {
        const hash = text(normalized.objectHash, 'objectHash');
        if (!hashPattern.test(hash)) throw invalid('Invalid objectHash');
        const stored = await this.files.available(hash);
        if (!stored) throw notFound('Object not available; upload before attaching');
        normalized = { ...normalized, byteSize: stored.size };
      }
      this.requireWriter(body);
      return withRevision(this.repo, body.sessionId, this.appendPart(messageId, normalized, body.expectedRevision));
    });
  }
  async recordUsage(body: Mutation) {
    return this.repo.recordUsage(body.sessionId, usageInput(body, body.sessionId));
  }
  async recordAccountUsage(body: Body) {
    const scope = body.sessionId == null ? null : sessionId(body.sessionId);
    return this.repo.recordAccountUsage(scope, usageInput(body, scope));
  }
  async listAccountUsage({ cursor, ...options }: Omit<UsagePageInput, 'after'> & { cursor?: string }) {
    return this.repo.listAccountUsage({ ...options, after: Number(cursor ?? 0) });
  }
  async forkSession(id: string, body: Body) {
    const input = {
      id: body.id === undefined ? undefined : sessionId(body.id, 'id'),
      ...metadataInput(body),
      expectedRevision: body.expectedRevision === undefined ? undefined : revision(body.expectedRevision),
    };
    return this.files.exclusive(async () => summary(this.repo.forkSession(id, input)));
  }
  async patchSession(id: string, body: Body) {
    return summary(this.repo.patchSession(id, {
      ...writerInput(body), ...metadataInput(body), parentSessionId: parentId(body.parentSessionId),
    }));
  }
  async deleteSession(id: string, body: Body) {
    const input = writerInput(body);
    return this.files.exclusive(async () => {
      const result = this.repo.deleteSession(id, input);
      await this.files.drain().catch(() => console.warn('session-service: deferred object cleanup'));
      return result;
    });
  }
  async checkpoint(body: Mutation, ack: 'detail' | 'revision' = 'detail') {
    const input = checkpointInput(body);
    const requestHash = input.idempotencyKey === undefined ? '' : checkpointHash(input);
    return this.files.exclusive(async () => {
      const replay = ack === 'revision'
        ? this.repo.checkpointPreflight(body.sessionId, input, requestHash, true)
        : this.repo.checkpointPreflight(body.sessionId, input, requestHash);
      if (replay !== undefined) return typeof replay === 'number' ? { revision: replay } : detail(replay);
      for (const message of input.messages) for (const part of message.parts) {
        if (typeof part.inlinePayload === 'string' && Buffer.byteLength(part.inlinePayload) > 65536) {
          const stored = await this.files.stage(Buffer.from(part.inlinePayload));
          part.inlinePayload = undefined; part.objectHash = stored.hash; part.byteSize = stored.size;
        }
        if (part.objectHash) {
          const stored = await this.files.available(part.objectHash);
          if (!stored) throw notFound('Object not available; upload before attaching');
          part.byteSize = stored.size;
        }
      }
      return ack === 'revision'
        ? { revision: this.repo.checkpointSession(body.sessionId, input, requestHash, true) }
        : detail(this.repo.checkpointSession(body.sessionId, input, requestHash));
    });
  }
  async compact(body: Mutation) {
    if (body.expectedRevision === undefined) throw invalid('compact requires expectedRevision');

    const ids = body.messageIds;
    if (ids !== undefined && (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string')))
      throw invalid('messageIds must be an array of strings');
    return this.files.exclusive(async () => {
      this.repo.requireLease(body.sessionId, text(body.leaseId, 'leaseId'));
      const result = this.repo.compactSession(body.sessionId, {
        expectedContentRevision: body.expectedRevision!,
        messageIds: ids,
      });
      // SQLite has committed. Don't report a failed compact if file cleanup must be retried.
      await this.files.drain().catch(() => console.warn('session-service: deferred object cleanup'));
      return { ...result, revision: result.resultingRevision };
    });
  }
  async listChanges({ cursor, limit = 100 }: { cursor?: string; limit?: number }) {
    const changes = this.repo.listChanges({ after: Number(cursor ?? 0), limit });
    return { changes, nextCursor: String(changes.at(-1)?.cursor ?? cursor ?? 0) };
  }
}
