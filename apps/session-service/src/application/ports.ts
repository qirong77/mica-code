/** Public boundary between the HTTP/application layer and persistence.
 *
 * The HTTP service deliberately knows nothing about SQLite (or any other
 * database).  The storage implementation can therefore be replaced by a
 * a different storage implementation later without changing the wire API.
 */

export interface SessionRecord {
  id: string;
  userId?: string;
  title?: string | null;
  cwd?: string | null;
  parentSessionId?: string | null;
  status?: string;
  revision: number;
  contentRevision?: number;
  createdAt?: number;
  updatedAt?: number;
  [key: string]: unknown;
}

export interface SessionListQuery {
  cursor?: string;
  limit?: number;
  sync?: boolean;
  since?: string;
}

export interface SessionListResult {
  sessions: SessionRecord[];
  nextCursor?: string | null;
}

export interface MutationContext {
  operationId?: string;
  expectedRevision?: number;
}

export interface LifecycleRepository {
  forkSession(sessionId: string, body: Record<string, unknown>): Promise<unknown>;
  patchSession(sessionId: string, body: Record<string, unknown>): Promise<unknown>;
  deleteSession(sessionId: string, body: Record<string, unknown>): Promise<unknown>;
  recordAccountUsage(body: Record<string, unknown>): Promise<unknown>;
  listAccountUsage(query: {
    cursor?: string;
    limit?: number;
    sessionId?: string | null;
    source?: 'session' | 'plugin' | 'helper' | 'delegation';
  }): Promise<unknown>;
}

/**
 * Application-facing repository contract.  Lifecycle v4 is part of the
 * service, not an optional add-on: requiring it here prevents the HTTP router
 * and a concrete adapter from drifting apart again.
 */
export interface SessionRepository extends LifecycleRepository {
  createSession(input: Record<string, unknown> & MutationContext): Promise<SessionRecord>;
  listSessions(input: SessionListQuery): Promise<SessionListResult | SessionRecord[]>;
  /** Compact account-wide stats projection; raw usage rows stay inside the service. */
  statsOverview?(range?: { from?: string; to?: string }): Promise<unknown>;
  /** Lightweight session header for the desktop composer/context strip. */
  sessionMeta?(
    sessionId: string,
    includeTurnTimings?: boolean,
    includeSystemPrompt?: boolean,
  ): Promise<Record<string, unknown>>;
  getCheckpointReceipt?(sessionId: string, idempotencyKey: string): Promise<{ revision: number; createdAt: number } | null>;
  getSessionDiagnostics?(sessionId: string): Promise<Record<string, unknown>>;
  /** First-paint conversation rows; excludes provider context and usage ledgers. */
  sessionHistory?(sessionId: string, revisionHint?: number): Promise<Record<string, unknown>>;
  /** Usage and cost projection without transcript rows. */
  sessionUsage?(sessionId: string): Promise<Record<string, unknown>>;
  /** 全库文本搜索：只回命中片段，具体实现由存储层决定。 */
  searchSessions?(input: { q?: string; limit?: number }): Promise<unknown>;
  /** Lightweight running-session projection; joins only currently leased rows. */
  liveSessions?(): Promise<{
    sessionIds: string[];
    sessions: Array<{
      id: string;
      title: string | null;
      cwd: string | null;
      updatedAt: number;
      originMachineId?: string;
      awaiting?: boolean;
    }>;
  }>;
  getSession(sessionId: string): Promise<SessionRecord | null>;
  acquireLease(input: Record<string, unknown> & MutationContext & { sessionId: string }): Promise<unknown>;
  releaseLease?(input: Record<string, unknown> & MutationContext & { sessionId: string }): Promise<unknown>;
  appendTurn(input: Record<string, unknown> & MutationContext & { sessionId: string }): Promise<unknown>;
  append(input: Record<string, unknown> & MutationContext & { sessionId: string }): Promise<unknown>;
  recordUsage(input: Record<string, unknown> & MutationContext & { sessionId: string }): Promise<unknown>;
  compact(input: Record<string, unknown> & MutationContext & { sessionId: string }): Promise<unknown>;
  checkpoint(input: Record<string, unknown> & MutationContext & { sessionId: string }, ack?: 'revision'): Promise<unknown>;
  listChanges(input: { cursor?: string; limit?: number }): Promise<unknown>;
}

export const JSON_LIMIT = 2 * 1024 * 1024;

export interface SettingRecord {
  key: string;
  revision: number;
  value: unknown;
  updatedAt: number;
}

type MaybePromise<T> = T | Promise<T>;

export interface SettingsRepository {
  getSetting(key: string): MaybePromise<SettingRecord>;
  putSetting(key: string, value: unknown, expectedRevision?: number): MaybePromise<SettingRecord>;
}

/** App-level thread document: a named set of text files (`thread.md`, `meta.json`, `records/*.md`, ...). */
export type ThreadDocument = {
  version: 1;
  files: Record<string, string>;
};

export interface ThreadRecord {
  id: string;
  revision: number;
  document: ThreadDocument;
  updatedAt: number;
}

export interface ThreadsRepository {
  listThreads(): MaybePromise<ThreadRecord[]>;
  getThread(id: string): MaybePromise<ThreadRecord | null>;
  putThread(id: string, document: ThreadDocument, expectedRevision?: number): MaybePromise<ThreadRecord>;
  deleteThread(id: string, expectedRevision?: number): MaybePromise<{ id: string; deleted: true }>;
}

export type MachineRegistration = {
  machineId: string;
  machineName: string;
  previousIds: string[];
};

export interface MachineRepository {
  /** Registers or renames atomically. Null means another machine already owns the normalized name. */
  register(machine: MachineRegistration, nameKey: string): MaybePromise<MachineRegistration | null>;
  /** 该账号下已登记的机器，设置页用它画下拉列表。 */
  list(): MaybePromise<MachineRegistration[]>;
}

export interface StoredObject {
  hash: string;
  size: number;
  mimeType?: string;
  key?: string;
  [key: string]: unknown;
}

export interface ObjectStore {
  put(data: Uint8Array, metadata?: { mimeType?: string; operationId?: string }): Promise<StoredObject>;
  get(hash: string): Promise<{ data: Uint8Array; mimeType?: string } | Uint8Array | null>;
}

export class ServiceError extends Error {
  readonly status: 404 | 409 | 422 | 500;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: 404 | 409 | 422 | 500, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'ServiceError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function notFound(message: string, details?: unknown): ServiceError {
  return new ServiceError(404, 'not_found', message, details);
}

export function conflict(message: string, details?: unknown): ServiceError {
  return new ServiceError(409, 'conflict', message, details);
}

export function invalid(message: string, details?: unknown): ServiceError {
  return new ServiceError(422, 'invalid_request', message, details);
}
