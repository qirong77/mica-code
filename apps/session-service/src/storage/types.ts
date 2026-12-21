export type SessionStatus = 'active' | 'archived' | 'deleted';
export type TurnKind = 'normal' | 'compaction';
export type TurnStatus = 'running' | 'completed' | 'error' | 'aborted';

export interface Session {
  id: string;
  userId: string;
  title: string | null;
  cwd: string | null;
  parentSessionId: string | null;
  status: SessionStatus;
  createdAt: number;
  updatedAt: number;
  contentRevision: number;
  metadata: Record<string, unknown>;
}

export interface Turn {
  id: string;
  sessionId: string;
  seq: number;
  kind: TurnKind;
  status: TurnStatus;
  clientRequestId: string | null;
  startedAt: number | null;
  finishedAt: number | null;
  provider: string | null;
  model: string | null;
  errorCode: string | null;
  metadata: Record<string, unknown>;
  createdAt: number;
}

export interface Message {
  id: string;
  sessionId: string;
  turnId: string | null;
  seq: number;
  role: string;
  kind: string;
  metadata: Record<string, unknown>;
  createdAt: number;
}

export interface Part {
  id: string;
  messageId: string;
  ordinal: number;
  partType: string;
  inlinePayload: string | null;
  objectHash: string | null;
  mimeType: string | null;
  byteSize: number;
  sha256: string | null;
  metadata: Record<string, unknown>;
}

export interface SessionContents {
  session: Session;
  turns: Turn[];
  messages: Array<Message & { parts: Part[] }>;
  usageEvents: UsageEvent[];
  compactionRuns: CompactionRun[];
  plugins: PluginSnapshot;
}

/** The rows needed to paint a conversation, without provider-only context or billing ledgers. */
export interface SessionHistoryContents {
  session: Session;
  messages: Array<Message & { parts: Part[] }>;
  plugins: PluginSnapshot;
}

/** Usage-only projection for statistics and cost inspection; excludes transcript messages. */
export interface SessionUsageContents {
  session: Session;
  usageEvents: UsageEvent[];
}

export interface PluginSnapshot {
  state: Record<string, unknown>;
  overrides: Record<string, unknown>;
}

export interface CreateSessionInput {
  id?: string;
  title?: string | null;
  cwd?: string | null;
  parentSessionId?: string | null;
  status?: SessionStatus;
  createdAt?: number;
  /** 会话自己的更新时间（毫秒）。迁移历史会话时要如实落库，否则列表里全变成「刚刚」。 */
  updatedAt?: number;
  metadata?: Record<string, unknown>;
}

export interface AppendTurnInput {
  id?: string;
  seq?: number;
  kind?: TurnKind;
  status?: TurnStatus;
  clientRequestId?: string | null;
  startedAt?: number | null;
  finishedAt?: number | null;
  provider?: string | null;
  model?: string | null;
  errorCode?: string | null;
  metadata?: Record<string, unknown>;
  createdAt?: number;
}

export interface AppendMessageInput {
  id?: string;
  turnId?: string | null;
  seq?: number;
  role: string;
  kind?: string;
  compressible?: boolean;
  metadata?: Record<string, unknown>;
  createdAt?: number;
}

export interface AppendPartInput {
  id?: string;
  ordinal?: number;
  partType: string;
  inlinePayload?: string | null;
  objectHash?: string | null;
  /** Internal bounded preview for an object-backed part; never returned as body content. */
  searchText?: string | null;
  mimeType?: string | null;
  byteSize?: number;
  sha256?: string | null;
  compressible?: boolean;
  metadata?: Record<string, unknown>;
}

export type UsageSource = 'session' | 'plugin' | 'helper' | 'delegation';

export interface UsageInput {
  id?: string;
  idempotencyKey: string;
  turnId?: string | null;
  provider?: string | null;
  model?: string | null;
  inputTokens?: number | null;
  cachedInputTokens?: number | null;
  outputTokens?: number | null;
  reasoningTokens?: number | null;
  totalTokens?: number | null;
  durationMs?: number | null;
  source?: UsageSource;
  providerId?: string | null;
  pluginId?: string | null;
  helperId?: string | null;
  taskId?: string | null;
  initiatedByCallId?: string | null;
  purpose?: string | null;
  cwd?: string | null;
  firstTokenMs?: number | null;
  responseWaitMs?: number | null;
  generationDurationMs?: number | null;
  generationOutputTokens?: number | null;
  metadata?: Record<string, unknown>;
  createdAt?: number;
}

export interface UsageEvent {
  id: string;
  userId: string;
  sessionId: string | null;
  turnId: string | null;
  idempotencyKey: string;
  provider: string | null;
  model: string | null;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
  durationMs: number | null;
  source: UsageSource;
  providerId: string | null;
  pluginId: string | null;
  helperId: string | null;
  taskId: string | null;
  initiatedByCallId: string | null;
  purpose: string | null;
  cwd: string | null;
  firstTokenMs: number | null;
  responseWaitMs: number | null;
  generationDurationMs: number | null;
  generationOutputTokens: number | null;
  metadata: Record<string, unknown>;
  createdAt: number;
}

export interface CheckpointMessageInput {
  role: string;
  kind?: string;
  metadata?: Record<string, unknown>;
  parts: AppendPartInput[];
}

export interface CheckpointInput {
  leaseId: string;
  expectedRevision: number;
  idempotencyKey?: string;
  keepMessages: number;
  /** Zero-based positions in the retained wire prefix, never provider indices. */
  toolResultUpdates?: { index: number; toolCallId: string; parts: AppendPartInput[] }[];
  compaction?: 'clear' | 'strong' | 'model';
  messages: CheckpointMessageInput[];
  metadata?: Record<string, unknown>;
  /**
   * `metadata` 里刻意没带 `turnTimings` 时，保留库里原来的 `turnTimings` 再合并：
   * 客户端只在它真的变化（通常是一轮结束时）才愿意重传这 100KB+ 的时序记录。
   */
  keepTurnTimings?: boolean;
  /** 同一个事务里顺手释放 `leaseId`（回合最后一次 checkpoint 用，省一次 release 往返）。 */
  release?: boolean;
  usage?: UsageInput[];
  plugins?: Partial<PluginSnapshot>;
  turn?: { id: string; status: TurnStatus };
}

export interface CompactInput {
  expectedContentRevision: number;
  id?: string;
  messageIds?: string[];
  /** Replace every stored tool result with one placeholder part, preserving messages and tool identity. */
  toolResultsOnly?: boolean;
  metadata?: Record<string, unknown>;
  createdAt?: number;
}

export interface CompactionRun {
  id: string;
  sessionId: string;
  expectedRevision: number;
  resultingRevision: number;
  deletedMessages: number;
  deletedParts: number;
  deletedBytes: number;
  metadata: Record<string, unknown>;
  createdAt: number;
}

export interface Lease {
  id: string;
  sessionId: string;
  ownerId: string;
  expiresAt: number;
  createdAt: number;
  updatedAt: number;
}

/** 休眠预热租约在 owner_id 里的前缀：可被真正的 writer 直接接管，第一次 checkpoint 后摘掉。 */
export const WARM_LEASE_PREFIX = 'warm:';
/**
 * 安静租约在 owner_id 里的前缀：轮次之外仍要独占写入的一次性维护（迟到的 notice 落盘、
 * 记账、UI 动作后的保存、改名……）。它和正式租约一样是排他的写锁（不能被别人抢），但
 * 不代表「这一轮正在跑」：所有 running 投影都不算它，checkpoint 也不摘这个前缀，直到
 * 持有者显式 release 或过期。
 */
export const IDLE_LEASE_PREFIX = 'idle:';

/** 冲突里对外暴露的持有者类型：不暴露完整 ownerId，只给类型与到期时刻。 */
export type LeaseHolderKind = 'warm' | 'idle' | 'turn';

export function leaseHolderKind(ownerId: string): LeaseHolderKind {
  if (ownerId.startsWith(WARM_LEASE_PREFIX)) return 'warm';
  if (ownerId.startsWith(IDLE_LEASE_PREFIX)) return 'idle';
  return 'turn';
}

export interface Change {
  cursor: number;
  userId: string;
  entityType: string;
  entityId: string;
  action: string;
  revision: number | null;
  payload: Record<string, unknown>;
  createdAt: number;
}

export interface ObjectRef {
  id: string;
  userId: string;
  sessionId: string | null;
  objectHash: string;
  objectKey: string;
  byteSize: number;
  mimeType: string | null;
  createdAt: number;
  deletedAt: number | null;
}

export interface ObjectRefInput {
  id?: string;
  sessionId?: string | null;
  objectHash: string;
  objectKey: string;
  byteSize: number;
  mimeType?: string | null;
  createdAt?: number;
}

export interface ObjectCandidate {
  objectHash: string;
  objectKey: string;
  byteSize: number;
  lastReferencedAt: number;
}

export interface ChangeListOptions {
  after?: number;
  limit?: number;
}

export class RevisionConflictError extends Error {
  readonly code = 'REVISION_CONFLICT';
  constructor(
    readonly sessionId: string,
    readonly expected: number,
    readonly actual: number,
  ) {
    super(`session ${sessionId} content revision is ${actual}; expected ${expected}`);
    this.name = 'RevisionConflictError';
  }
}

export class LeaseConflictError extends Error {
  readonly code = 'LEASE_CONFLICT';
  readonly details: {
    sessionId: string;
    lease: { kind: LeaseHolderKind; expiresAt: number };
  };
  constructor(
    readonly sessionId: string,
    readonly lease: Lease,
  ) {
    super(`session ${sessionId} is leased by ${lease.ownerId}`);
    this.name = 'LeaseConflictError';
    // 409 的 details 只给「谁占着（类型）」和「什么时候过期」：客户端据此决定是短暂
    // 等待旧租约过期后重试，还是直接提示另一个窗口在跑；排障时也够分辨死进程留下的
    // 租约和活着的窗口。
    this.details = {
      sessionId,
      lease: { kind: leaseHolderKind(lease.ownerId), expiresAt: lease.expiresAt },
    };
  }
}

export class LeaseRequiredError extends Error {
  readonly code = 'LEASE_REQUIRED';
  constructor(readonly sessionId: string) {
    super(`session ${sessionId} requires an active writer lease`);
    this.name = 'LeaseRequiredError';
  }
}

export class NotFoundError extends Error {
  readonly code = 'NOT_FOUND';
  constructor(
    readonly entity: string,
    readonly id: string,
  ) {
    super(`${entity} ${id} was not found`);
    this.name = 'NotFoundError';
  }
}

export class InvalidCheckpointError extends Error {
  readonly status = 422;
  readonly code = 'INVALID_CHECKPOINT';

  constructor(message: string) {
    super(message);
    this.name = 'InvalidCheckpointError';
  }
}

export class CheckpointConflictError extends Error {
  readonly status = 409;
  readonly code = 'CHECKPOINT_CONFLICT';

  constructor(message: string) {
    super(message);
    this.name = 'CheckpointConflictError';
  }
}
