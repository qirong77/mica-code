import { ServiceError, conflict, invalid, notFound, type ObjectStore, type SessionListQuery, type SessionRepository } from './ports.js';

export interface ApplicationService {
  createSession(body: Record<string, unknown>): Promise<unknown>;
  listSessions(query: SessionListQuery): Promise<unknown>;
  statsOverview(range?: { from?: string; to?: string }): Promise<unknown>;
  sessionMeta(
    id: string,
    includeTurnTimings?: boolean,
    includeSystemPrompt?: boolean,
  ): Promise<Record<string, unknown>>;
  checkpointReceipt(id: string, idempotencyKey: string): Promise<{ revision: number; createdAt: number } | null>;
  sessionDiagnostics(id: string): Promise<Record<string, unknown>>;
  sessionHistory(id: string, revisionHint?: number): Promise<Record<string, unknown>>;
  sessionUsage(id: string): Promise<Record<string, unknown>>;
  searchSessions(query: { q?: string; limit?: number }): Promise<unknown>;
  liveSessions(): Promise<{ sessionIds: string[]; sessions: Array<Record<string, unknown>> }>;
  getSession(id: string): Promise<unknown>;
  lease(id: string, body: Record<string, unknown>): Promise<unknown>;
  appendTurn(id: string, body: Record<string, unknown>): Promise<unknown>;
  append(id: string, body: Record<string, unknown>): Promise<unknown>;
  usage(id: string, body: Record<string, unknown>): Promise<unknown>;
  compact(id: string, body: Record<string, unknown>): Promise<unknown>;
  checkpoint(id: string, body: Record<string, unknown>, ack?: 'revision'): Promise<unknown>;
  changes(query: { cursor?: string; limit?: number }): Promise<unknown>;
  putObject(data: Uint8Array, metadata: { mimeType?: string; operationId?: string }): Promise<unknown>;
  getObject(hash: string): Promise<{ data: Uint8Array; mimeType?: string }>;
}

function context(body: Record<string, unknown>): { operationId?: string; expectedRevision?: number } {
  const operationId = body.operationId;
  const expectedRevision = body.expectedRevision;
  if (
    operationId !== undefined &&
    (typeof operationId !== 'string' || operationId.length === 0 || operationId.length > 200)
  ) {
    throw invalid('operationId must be a non-empty string of at most 200 characters');
  }
  if (
    expectedRevision !== undefined &&
    (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0)
  ) {
    throw invalid('expectedRevision must be a non-negative integer');
  }
  return {
    ...(operationId === undefined ? {} : { operationId }),
    ...(expectedRevision === undefined ? {} : { expectedRevision }),
  };
}

function requireId(id: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(id)) throw invalid('Invalid session id');
  return id;
}

function normalizeList(value: unknown): unknown {
  return Array.isArray(value) ? { sessions: value } : value;
}

export function createApplicationService(repository: SessionRepository, objects: ObjectStore): ApplicationService {
  const command = (id: string, body: Record<string, unknown>) => ({
    ...body,
    ...context(body),
    sessionId: requireId(id),
  });
  return {
    async createSession(body) {
      return repository.createSession({ ...body, ...context(body) });
    },
    async listSessions(query) {
      return normalizeList(await repository.listSessions(query));
    },
    async statsOverview(range) {
      if (typeof repository.statsOverview !== 'function') throw invalid('Stats are unavailable on this storage backend');
      return repository.statsOverview(range);
    },
    async sessionMeta(id, includeTurnTimings = false, includeSystemPrompt = false) {
      if (typeof repository.sessionMeta !== 'function') throw invalid('Session metadata is unavailable');
      return repository.sessionMeta(requireId(id), includeTurnTimings, includeSystemPrompt);
    },
    async checkpointReceipt(id, idempotencyKey) {
      if (typeof repository.getCheckpointReceipt !== 'function') throw invalid('Checkpoint receipts are unavailable');
      if (!idempotencyKey || idempotencyKey.length > 200) throw invalid('Invalid idempotency key');
      return repository.getCheckpointReceipt(requireId(id), idempotencyKey);
    },
    async sessionDiagnostics(id) {
      if (typeof repository.getSessionDiagnostics !== 'function') throw invalid('Session diagnostics are unavailable');
      return repository.getSessionDiagnostics(requireId(id));
    },
    async sessionHistory(id, revisionHint) {
      if (typeof repository.sessionHistory !== 'function') throw invalid('Session history is unavailable');
      return repository.sessionHistory(requireId(id), revisionHint);
    },
    async sessionUsage(id) {
      if (typeof repository.sessionUsage !== 'function') throw invalid('Session usage is unavailable');
      return repository.sessionUsage(requireId(id));
    },
    async searchSessions(query) {
      // 搜索要落到底层存储的全文能力上；换后端时如果没实现，宁可明确报错也不要静默返回空。
      if (typeof repository.searchSessions !== 'function') throw invalid('搜索在当前存储后端不可用');
      return repository.searchSessions(query);
    },
    async liveSessions() {
      return typeof repository.liveSessions === 'function'
        ? await repository.liveSessions()
        : { sessionIds: [], sessions: [] };
    },
    async getSession(id) {
      const result = await repository.getSession(requireId(id));
      if (result === null || result === undefined) throw notFound('Session not found');
      return result;
    },
    lease: (id, body) => repository.acquireLease(command(id, body)),
    appendTurn: (id, body) => repository.appendTurn(command(id, body)),
    append: (id, body) => repository.append(command(id, body)),
    usage: (id, body) => repository.recordUsage(command(id, body)),
    compact: (id, body) => repository.compact(command(id, body)),
    checkpoint: (id, body, ack) => repository.checkpoint(command(id, body), ack),
    async changes(query) {
      return repository.listChanges(query);
    },
    async putObject(data, metadata) {
      if (data.byteLength === 0) throw invalid('Object body must not be empty');
      context(metadata);
      return objects.put(data, metadata);
    },
    async getObject(hash) {
      if (!/^[a-f0-9]{64}$/.test(hash)) throw invalid('Object hash must be a lowercase SHA-256 hash');
      const result = await objects.get(hash);
      if (result === null) throw notFound('Object not found');
      return result instanceof Uint8Array ? { data: result } : result;
    },
  };
}

export function translateStorageError(error: unknown): ServiceError {
  if (error instanceof ServiceError) return error;
  if (error instanceof Error) {
    const candidate = error as Error & {
      status?: number;
      code?: string;
      expectedRevision?: number;
      actualRevision?: number;
      details?: unknown;
      expected?: number;
      actual?: number;
      sessionId?: string;
      entity?: string;
      id?: string;
    };
    if (
      candidate.status === 404 ||
      candidate.code === 'not_found' ||
      candidate.code === 'NOT_FOUND' ||
      candidate.code === 'SESSION_NOT_FOUND'
    ) {
      return notFound(candidate.message, {
        ...(candidate.entity === undefined ? {} : { entity: candidate.entity }),
        ...(candidate.id === undefined ? {} : { id: candidate.id }),
        ...(candidate.sessionId === undefined ? {} : { sessionId: candidate.sessionId }),
      });
    }
    if (candidate.code === 'revision_conflict')
      return new ServiceError(409, candidate.code, candidate.message, candidate.details);
    if (candidate.code === 'payload_too_large') return new ServiceError(422, candidate.code, candidate.message);
    if (candidate.code === 'LEASE_REQUIRED') {
      return new ServiceError(409, 'lease_required', candidate.message, {
        ...(candidate.sessionId === undefined ? {} : { sessionId: candidate.sessionId }),
      });
    }
    if (candidate.code === 'LEASE_CONFLICT') {
      const details =
        candidate.details && typeof candidate.details === 'object'
          ? candidate.details
          : { ...(candidate.sessionId === undefined ? {} : { sessionId: candidate.sessionId }) };
      return new ServiceError(409, 'lease_conflict', candidate.message, details);
    }
    if (
      candidate.status === 409 ||
      candidate.code === 'conflict' ||
      candidate.code === 'REVISION_CONFLICT'
    ) {
      return conflict(candidate.message, {
        ...(candidate.sessionId === undefined ? {} : { sessionId: candidate.sessionId }),
        ...(candidate.expectedRevision === undefined && candidate.expected === undefined
          ? {}
          : { expectedRevision: candidate.expectedRevision ?? candidate.expected }),
        ...(candidate.actualRevision === undefined && candidate.actual === undefined
          ? {}
          : { actualRevision: candidate.actualRevision ?? candidate.actual }),
      });
    }
    if (candidate.code === 'SQLITE_CONSTRAINT_PRIMARYKEY' || candidate.code === 'SQLITE_CONSTRAINT_UNIQUE')
      return conflict('Record already exists');
    if (candidate.status === 422 || candidate.code === 'invalid_request') return invalid(candidate.message);
  }
  return new ServiceError(500, 'internal_error', 'Internal server error');
}
