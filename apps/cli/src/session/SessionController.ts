import { micaUi } from '@packages/mica-ui/index.js';
import {
  DEFAULT_ROLE_NAME,
  calculateUsageCachedTokenRate,
  type AgentUsageRecord,
  type SubagentUsageRecord,
} from '@packages/mica-agent/index.js';
import type { MicaUiCommandStatus, MicaUiConversationMessage, MicaUiTextBlock } from '@packages/mica-ui/index.js';
import { AgentRuntime, type AgentRuntimeSnapshot } from '../agent/AgentRuntime.js';
import {
  ensureMachineIdentity,
  isProviderEnabled,
  micaConfig,
  providerSupportsModel,
} from '@packages/mica-config/index.js';
import {
  micaSession,
  isCloudSessionStore,
  CloudTurnLease,
  registerLocalSessionPresence,
  type CloudSessionStore,
  takeLastSerializedSession,
  type PersistedRuntimeSnapshot,
  type PersistedSession,
  type PersistedSnapshotDisplayUsage,
  type PersistedSessionTurnState,
  type SessionStoreLike,
  type SessionSummary,
  type SessionTurnLease,
} from '@packages/mica-session/index.js';
import { getActiveContext } from '../app/activeContext.js';
import { micaContext } from '@packages/mica-context/index.js';
import { activeDisplayUsage, currentContextUsage } from '@packages/mica-context/contextUsage.js';
import { stripMediaPlaceholders } from '@packages/mica-common/promptText.js';
import { bindTodoSessionOwner } from '@packages/mica-common/todoState.js';
import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import type { ApplicationContext } from '../app/ApplicationContext.js';
import { logger } from '@packages/mica-diagnostics/index.js';

const sessionLog = logger('session-controller');
/** 退出清理时单个租约交还的等待上限：超了也要记一条，不能静默吞掉。 */
const RELEASE_ON_SHUTDOWN_TIMEOUT_MS = 3_000;
/** 发送前等待本进程在飞的安静写入（UI 动作落盘）收尾的上限。 */
const QUIET_WRITE_DRAIN_TIMEOUT_MS = 3_000;

export type ResumeSessionResult =
  | { ok: true; session: PersistedSession; roleFallback?: { missing: string; fallback: string } }
  | { ok: false; message: string };

/**
 * 后台 iteration checkpoint 的最小间隔：模型+工具连续跑时，没必要每个 iteration 都占一次
 * 公网往返（而且前一个还在飞时，后一个排在 flush 链上拖住回合末尾的 awaited flush）。
 * 回合结束/显式 saveCurrentAsync 不受这个间隔限制，立刻落盘。
 */
const BACKGROUND_CHECKPOINT_INTERVAL_MS = 4_000;

export type SessionAgentAdapter = {
  getSnapshot(): AgentRuntimeSnapshot;
  setDisplayUsage?(usage: PersistedSnapshotDisplayUsage): void;
  loadSnapshot(snapshot: AgentRuntimeSnapshot, options?: { recoverActiveThinking?: boolean }): void;
  readonly events?: Pick<AgentRuntime['events'], 'on'>;
  reloadConfig(resetSession?: boolean): void;
  /** 可选：用户显式改能力（`/capabilities`）。标记为会话定制，之后不再跟随默认值。 */
  setCapabilities?(selection: NonNullable<AgentRuntimeSnapshot['capabilitySelection']>): unknown;
  /** 可选：`/clear`、`/new` 之后回到「跟随 config 默认值」的新会话状态。 */
  resetCapabilitiesToDefaults?(): unknown;
  clearLoadedSkills?(): void;
  resetRoleToDefault?(): unknown;
  /** 可选：`/clear`、`/new` 之后清空插件在会话里的状态（含插件会话状态）。 */
  clearSession?(): void;
  recordSubagentUsage?(record: SubagentUsageRecord): void;
  /** 可选：把当前会话 id 提供给模型请求（OpenAI Responses 的 session-id 请求头）。 */
  bindSessionId?(resolve: () => string | undefined): void;
  readonly isRunning?: boolean;
  toConversationMessages(): MicaUiConversationMessage[];
};

export type SessionConfigAdapter = {
  apply(snapshot: PersistedRuntimeSnapshot): PersistedRuntimeSnapshot | void;
};

export type SessionUiAdapter = {
  contextSaved?(agent: SessionAgentAdapter, session: PersistedSession): void;
  restore(
    agent: SessionAgentAdapter,
    lastUsage: AgentUsageRecord | undefined,
    conversationMessages: MicaUiConversationMessage[],
  ): void;
};

export type RuntimeTurnLease = SessionTurnLease | CloudTurnLease;

export type SessionControllerOptions = {
  agent: SessionAgentAdapter;
  store?: SessionStoreLike;
  config?: SessionConfigAdapter;
  ui?: SessionUiAdapter;
  boundWorkspace?: { cwd: string; machineId: string };
};

export class SessionController {
  private currentSessionId = micaSession.createId();
  private currentTitleOverride: string | null = null;
  private currentTitleSource: 'derived' | 'auto' | 'manual' = 'derived';
  private currentTurnState: PersistedSessionTurnState = 'completed';
  /** 这条会话正在等用户做一个选择（插件的 `ctx.ask`）；答案回来即清。 */
  private currentAwaitingInput: string | null = null;
  /** 这条会话派生自哪条会话；resume 时从文件读回来，新会话由调用方给。 */
  private currentParentSessionId: string | null = null;
  /**
   * 这个进程刚刚给当前会话指定了父会话、还没写进盘。
   *
   * 会话树在桌面端是直接改盘的（拖拽写 `parentSessionId`），而常驻宿主内存里那份
   * 是加载时的旧值：一直用它回写，用户刚拖出来的层级会被下一次保存悄悄撤销。
   * 所以只有「本进程新建、还没落盘」的那一次以内存为准，之后一律跟随盘上的值。
   */
  private parentSessionOwned = false;
  private currentPersistedSignature: string | null = null;
  private currentFileSignature: string | null = null;
  private currentPersistedCwd: string | null = null;
  private currentSessionHasBeenPersisted = false;
  private recoveredActiveThinkingSignature: string | null = null;
  /** Only handles acquired by this controller confer ownership, even within one process. */
  private readonly turnLeases = new Map<string, SessionTurnLease>();
  private readonly cloudLeases = new Map<string, CloudTurnLease>();
  /**
   * 本进程在飞的「安静写入」（writeCurrentAsync：UI 动作/插件状态落盘，持 `idle:` 租约）。
   * 发送前要先等它们收尾，否则自己的 idle 租约会把同一进程的 turn 获取挡成
   * 「该会话正在另一个窗口或终端运行」。
   */
  private readonly quietWrites = new Set<Promise<unknown>>();
  /** Serialize idle writes from this controller before they contend for a lease. */
  private readonly quietWriteTails = new Map<string, Promise<void>>();
  /** 本机在场记录的清除函数，按运行租约对象对号（释放时清掉这一轮的登记）。 */
  private readonly presenceCleanups = new Map<RuntimeTurnLease, () => void>();
  private backgroundCheckpointError: unknown = null;
  private backgroundFlushTimer: ReturnType<typeof setTimeout> | undefined;
  private lastBackgroundFlushAt = 0;
  private todoPersistenceEnabled = true;
  private snapshotPersistenceEnabled = true;
  private readonly agent: SessionAgentAdapter;
  private readonly store: SessionStoreLike;
  private readonly config: SessionConfigAdapter;
  private readonly ui: SessionUiAdapter;
  private readonly boundWorkspace?: { cwd: string; machineId: string };

  constructor(agentOrOptions: SessionAgentAdapter | SessionControllerOptions, store?: SessionStoreLike) {
    const options = isSessionControllerOptions(agentOrOptions) ? agentOrOptions : { agent: agentOrOptions, store };
    this.agent = options.agent;
    this.store = options.store ?? micaSession.createStore();
    this.config = options.config ?? defaultSessionConfigAdapter;
    this.ui = options.ui ?? defaultSessionUiAdapter;
    this.boundWorkspace = options.boundWorkspace;
    bindTodoSessionOwner(this.agent, () => ({
      id: this.currentSessionId,
      // Both local and cloud sessions persist plugin state in the session
      // snapshot. Cloud must not be excluded here: Todo recovery is part of
      // the codec envelope, not a local checkpoint file.
      persistent: this.todoPersistenceEnabled,
    }));
    this.agent.bindSessionId?.(() => this.currentSessionId);
    this.agent.events?.on('thinkingCheckpoint', () => this.saveThinkingProgress());
    this.agent.events?.on('textRollback', () => this.saveThinkingProgress());
  }

  /** A no-save executor must not create or change the todo checkpoint either. */
  setTodoPersistenceEnabled(enabled: boolean): void {
    this.todoPersistenceEnabled = enabled;
    this.snapshotPersistenceEnabled = enabled;
  }

  private get cloud(): CloudSessionStore | null {
    return isCloudSessionStore(this.store) ? this.store : null;
  }

  async resumeAsync(id: string): Promise<ResumeSessionResult> {
    if (!this.cloud) return this.resume(id);
    const session = await this.cloud.read(id);
    if (!session) return { ok: false, message: `Cloud session not found: ${id}` };
    // Read-only resume does not recover an active turn owned by another process.
    // The first write re-reads after obtaining the lease and can then recover it.
    return this.restoreLoaded(session, false);
  }

  /**
   * `quiet` 用于轮次之外的维护写入（迟到 notice 落盘、记账、UI 动作后的保存……）：仍是
   * 排他的写锁，但云端把 owner 记成 `idle:` 前缀，running 投影不算它，不会点亮侧栏呼吸灯。
   */
  async acquireRuntimeLease(
    id = this.currentSessionId,
    allowDraft = true,
    options: { quiet?: boolean } = {},
  ): Promise<RuntimeTurnLease | null> {
    if (!this.cloud) {
      const lease = this.acquireTurnLease(id);
      if (lease) this.markLocalPresence(lease, id);
      return lease;
    }
    if (!options.quiet && this.quietWrites.size > 0) {
      // 自己刚做的 UI 动作落盘还在飞（quiet 租约）：先等它收尾再取 turn 租约。
      // 有上限：安静写入真卡住时也不能让发送无限等，拿不到就走正常的冲突处理。
      await Promise.race([
        Promise.allSettled([...this.quietWrites]),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, QUIET_WRITE_DRAIN_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
    }
    const now = new Date().toISOString();
    const draft =
      allowDraft && id === this.currentSessionId && !this.currentSessionHasBeenPersisted && !this.cloud.load(id)
        ? {
            version: 1 as const,
            id,
            title: this.currentTitleOverride ?? 'Untitled session',
            titleSource: this.currentTitleSource,
            cwd: process.cwd(),
            createdAt: now,
            updatedAt: now,
            turnState: 'completed' as const,
            ...this.parentFieldFor(null),
            ...this.originMachineFieldFor(null),
            snapshot: toPersistedSnapshot(this.agent.getSnapshot(), []),
          }
        : undefined;
    const lease = await this.cloud.acquire(id, draft, options);
    if (lease) {
      this.cloudLeases.set(id, lease);
      this.markLocalPresence(lease, id);
    }
    return lease;
  }

  /**
   * 本机在场登记：别处（`mica peers` 命令、`session_peers` 工具、并发提醒）靠它知道
   * 这条会话此刻正在本机哪个目录跑。只写本机 `$MICA_HOME/live/peers/`，不碰云端。
   */
  private markLocalPresence(lease: RuntimeTurnLease, sessionId: string): void {
    const snapshot = this.agent.getSnapshot();
    // 标题取对外展示值（手动/自动覆盖优先，否则用已保存的标题）；只写手动覆盖的话，
    // 自动命名（session-rename 等）的会话在场记录里永远没有标题，session_peers 只能报 id。
    const title =
      sessionId === this.currentSessionId
        ? this.getCurrentDisplayTitle()
        : this.store.load(sessionId)?.title;
    this.presenceCleanups.set(
      lease,
      registerLocalSessionPresence({
        sessionId,
        cwd: process.cwd(),
        ...(title && title !== 'Untitled session' && !isInternalCompactText(title) ? { title } : {}),
        ...(snapshot.role ? { role: snapshot.role } : {}),
        ...(snapshot.model ? { model: snapshot.model } : {}),
      }),
    );
  }

  async releaseRuntimeLease(lease: RuntimeTurnLease | null | undefined): Promise<void> {
    if (!lease) return;
    const clearPresence = this.presenceCleanups.get(lease);
    if (clearPresence) {
      this.presenceCleanups.delete(lease);
      clearPresence();
    }
    if (lease instanceof CloudTurnLease && this.cloud) {
      try {
        await this.cloud.release(lease);
      } finally {
        if (this.cloudLeases.get(lease.sessionId) === lease) this.cloudLeases.delete(lease.sessionId);
      }
    } else await lease.release();
  }

  /**
   * 预热下一轮的写租约：把一份不续租、到期自灭的休眠租约先拿在手里（1 次 lease 往返，
   * 落在用户输入/上一轮收尾的空闲窗口里，不挡任何东西），真正发送时 `acquireRuntimeLease`
   * 直接转正，省掉发送瞬间那 ~0.6–1.5s 的 RTT。
   */
  prewarmRuntimeLease(id = this.currentSessionId): void {
    if (!this.cloud) return;
    // 正在跑/正在写（持有正式租约）时不重复预热；残留的已关闭租约不挡预热。
    if (this.cloudLeases.get(id)?.isHeld()) return;
    if (!this.cloud.load(id) && !this.currentSessionHasBeenPersisted) return; // 还没有云端草稿，首轮发送再建
    void this.cloud.prewarm(id).catch(() => undefined);
  }

  /**
   * 宿主要退出时（SIGTERM / stdin 关闭 / shutdown 通知）把本控制器还握着的租约交回去。
   *
   * 正常收尾由轮次 finalizer 释放租约；但进程被终止时那一轮可能还没跑到 release
   * （卡在模型请求里，或正在做一次慢 checkpoint）。云端租约在服务端按 TTL（30s）过期，
   * 没人显式释放的话，这段时间里下一次发送都会拿到 lease_conflict，被报成「该会话正在
   * 另一个窗口或终端运行」。这里不等在途 checkpoint，直接把租约本身交还（清掉续租定时器
   * 并在服务端删除）。
   */
  async releaseHeldTurnLeases(): Promise<void> {
    if (this.backgroundFlushTimer) {
      clearTimeout(this.backgroundFlushTimer);
      this.backgroundFlushTimer = undefined;
    }
    const cloud = [...this.cloudLeases.values()];
    const local = [...this.turnLeases.values()];
    this.cloudLeases.clear();
    this.turnLeases.clear();
    await Promise.all([
      ...cloud.map(async (lease) => {
        const clearPresence = this.presenceCleanups.get(lease);
        if (clearPresence) {
          this.presenceCleanups.delete(lease);
          clearPresence();
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            this.cloud?.release(lease),
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(
                () => reject(new Error(`lease release did not settle within ${RELEASE_ON_SHUTDOWN_TIMEOUT_MS}ms`)),
                RELEASE_ON_SHUTDOWN_TIMEOUT_MS,
              );
            }),
          ]);
        } catch (error) {
          // 以前这里把失败直接吞掉：被杀进程没交还的租约会让下一个实例续聊时一直
          // 撞「该会话正在另一个窗口或终端运行」（409 lease_conflict）。记下来，至少
          // 事后能从日志分辨是超时、网络错还是服务端拒绝。
          sessionLog.warn('lease-release-failed', {
            sessionId: lease.sessionId,
            timeoutMs: RELEASE_ON_SHUTDOWN_TIMEOUT_MS,
            error: error instanceof Error ? error.message : String(error),
          });
        } finally {
          if (timer) clearTimeout(timer);
        }
      }),
      ...local.map((lease) => {
        try {
          lease.release();
        } catch {
          /* best effort */
        }
      }),
    ]);
    await this.cloud?.releaseDormantLeases().catch(() => undefined);
  }

  async refreshFromStoreAsync(): Promise<ResumeSessionResult | null> {
    if (!this.cloud) return this.refreshFromStore();
    const lease = this.cloudLeases.get(this.currentSessionId);
    if (!lease) throw new Error('Cloud session refresh requires an awaited lease');
    const session = await this.cloud.refresh(this.currentSessionId, lease);
    if (!session || this.agent.isRunning) return null;
    const signature = sessionSignature(session);
    if (
      signature === this.currentPersistedSignature &&
      (session.turnState !== 'running' ||
        (!session.snapshot.activeThinking && !session.snapshot.activeTurn) ||
        signature === this.recoveredActiveThinkingSignature)
    )
      return null;
    const result = this.restoreLoaded(session, true);
    if (!result.ok) throw new Error(result.message);
    return result;
  }

  private beginCloudTurn(): void {
    const lease = this.cloudLeases.get(this.currentSessionId);
    if (lease) {
      lease.assertHeld();
      lease.turnId = randomUUID();
    }
  }

  /** Storage-neutral turn boundary. The local store commits synchronously. */
  beginRuntimeTurn(): void {
    if (this.cloud) this.beginCloudTurn();
  }

  /** Storage-neutral persistence flush. Local SQLite needs no second step. */
  async flush(): Promise<void> {
    if (this.cloud) await this.flushCloud();
  }

  /**
   * Account-level helper receipts are backend-specific only inside the data
   * protocol. Local helper usage already belongs to the session snapshot.
   */
  async recordAccountReceipt(receipt: Record<string, unknown>): Promise<void> {
    if (this.cloud) await this.cloud.client.recordAccountReceipt(receipt);
  }

  private async flushCloud(options: { releaseLease?: boolean } = {}): Promise<void> {
    if (!this.cloud) return;
    if (this.backgroundFlushTimer) {
      clearTimeout(this.backgroundFlushTimer);
      this.backgroundFlushTimer = undefined;
    }
    if (this.backgroundCheckpointError) {
      const error = this.backgroundCheckpointError;
      this.backgroundCheckpointError = null;
      throw error;
    }
    try {
      await this.cloud.flush(this.currentSessionId, options.releaseLease ? { release: true } : {});
    } catch (error) {
      // The next leased refresh must replace any optimistic runtime state.
      this.currentPersistedSignature = null;
      throw error;
    }
  }

  /** Whether a terminal checkpoint can be committed under the current lease. */
  canCommitRuntimeTurn(lease: RuntimeTurnLease | null | undefined): boolean {
    return !this.cloud || Boolean(lease && 'turnId' in lease && lease.turnId);
  }

  async saveCurrentAsync(
    options: Parameters<SessionController['saveCurrent']>[0] = {},
    flushOptions: { releaseLease?: boolean } = {},
  ): Promise<boolean> {
    if (!this.cloud) return this.saveCurrent(options);
    if (!this.snapshotPersistenceEnabled) return false;
    if (this.cloudLeases.has(this.currentSessionId)) {
      const saved = this.saveCurrent(options);
      await this.flushCloud(flushOptions);
      return saved;
    }
    return this.writeCurrentAsync(() => this.saveCurrent(options));
  }

  /**
   * Stage an iteration checkpoint and start its network flush without blocking
   * the next model/tool iteration. A later awaited save joins the in-flight
   * flush, so a failure is still surfaced before the turn is reported saved.
   */
  saveCurrentAfterIteration(
    options: Parameters<SessionController['saveCurrent']>[0] = {},
  ): boolean {
    if (!this.cloud) return this.saveCurrent(options);
    if (!this.snapshotPersistenceEnabled) return false;
    const lease = this.cloudLeases.get(this.currentSessionId);
    if (!lease?.isHeld()) throw new Error('Cloud iteration checkpoint requires an active lease');
    const saved = this.saveCurrent(options);
    if (saved) {
      this.scheduleBackgroundFlush();
    }
    return saved;
  }

  private scheduleBackgroundFlush(): void {
    if (!this.cloud) return;
    const now = Date.now();
    const wait = this.lastBackgroundFlushAt + BACKGROUND_CHECKPOINT_INTERVAL_MS - now;
    if (wait <= 0) {
      this.lastBackgroundFlushAt = now;
      void this.flushCloud().catch((error) => {
        this.backgroundCheckpointError ??= error;
      });
      return;
    }
    if (this.backgroundFlushTimer) return;
    this.backgroundFlushTimer = setTimeout(() => {
      this.backgroundFlushTimer = undefined;
      this.lastBackgroundFlushAt = Date.now();
      void this.flushCloud().catch((error) => {
        this.backgroundCheckpointError ??= error;
      });
    }, wait);
    this.backgroundFlushTimer.unref?.();
  }

  /** Persist the actual compacted snapshot, including its notice, display usage and plugin state. */
  async flushCompaction(mode: 'clear' | 'strong' | 'model'): Promise<void> {
    if (!this.cloud) return;
    await this.cloud.flushCompaction(this.currentSessionId, mode);
  }

  discardStagedCloudRewrite(): void {
    this.cloud?.discardPending(this.currentSessionId);
    this.currentPersistedSignature = null;
    this.currentFileSignature = null;
  }

  /** Acquire/refresh before mutating an idle cloud session. Active-turn writers
   * borrow only this controller's own lease and still await the checkpoint. */
  async writeCurrentAsync<T>(write: () => T | Promise<T>): Promise<T> {
    if (!this.cloud) return await write();
    if (!this.snapshotPersistenceEnabled) return await write();
    const id = this.currentSessionId;
    const owned = this.cloudLeases.get(id);
    if (owned) {
      owned.assertHeld();
      const result = await write();
      await this.flushCloud();
      return result;
    }
    const previous = this.quietWriteTails.get(id) ?? Promise.resolve();
    const task = previous.catch(() => undefined).then(async () => {
      const lease = await this.acquireRuntimeLease(id, true, { quiet: true });
      if (!lease) throw new Error('Cloud session is being written by another client');
      try {
        await this.refreshFromStoreAsync();
        const result = await write();
        await this.flushCloud();
        return result;
      } finally {
        await this.releaseRuntimeLease(lease);
      }
    });
    const tail = task.then(() => undefined, () => undefined);
    this.quietWriteTails.set(id, tail);
    this.quietWrites.add(task);
    try {
      return await task;
    } finally {
      this.quietWrites.delete(task);
      if (this.quietWriteTails.get(id) === tail) this.quietWriteTails.delete(id);
    }
  }

  private storeSnapshot(session: PersistedSession, includesConversation: boolean, contextSaved = false): void {
    const notify = (saved: PersistedSession) => {
      this.noteSaved(saved, includesConversation);
      if (contextSaved) {
        try {
          this.ui.contextSaved?.(this.agent, saved);
        } catch (error) {
          console.warn('Context display update failed after saving the session:', error);
        }
      }
    };
    if (this.cloud) this.cloud.stage(session, notify);
    else {
      this.store.save(session);
      notify(session);
    }
  }

  list(limit = 20): SessionSummary[] {
    return this.store.list(limit).map((summary) => {
      if (!isInternalCompactText(summary.title)) return summary;
      const session = this.store.load(summary.id);
      if (!session) return summary;
      return { ...summary, title: deriveTitle(getPersistedConversationMessages(session.snapshot)) };
    });
  }

  listRecent(limit = 20): SessionSummary[] {
    return this.store.listRecent(limit).map((summary) => {
      if (!isInternalCompactText(summary.title)) return summary;
      const session = this.store.load(summary.id);
      if (!session) return summary;
      return { ...summary, title: deriveTitle(getPersistedConversationMessages(session.snapshot)) };
    });
  }

  load(id: string): PersistedSession | null {
    return this.store.load(id);
  }

  // A display publisher watches only its own active turn, never idle acquisitions or a
  // different session charged by a late-arriving usage recorder.
  private readonly saveObservers = new Map<string, (revision: number, includesConversation: boolean) => void>();

  observeTurnSaves(id: string, observer: (revision: number, includesConversation: boolean) => void): () => void {
    this.saveObservers.set(id, observer);
    return () => {
      if (this.saveObservers.get(id) === observer) this.saveObservers.delete(id);
    };
  }

  private noteSaved(session: PersistedSession, includesConversation = false): void {
    this.saveObservers.get(session.id)?.(session.revision ?? 0, includesConversation);
  }

  /** Acquire before refresh/run; releasing the handle also clears this controller's ownership. */
  acquireTurnLease(sessionId = this.currentSessionId): SessionTurnLease | null {
    if (this.cloud || this.getHeldTurnLease(sessionId)) return null;
    const acquired = micaSession.acquireTurnLease(sessionId);
    if (!acquired) return null;
    const lease: SessionTurnLease = {
      sessionId,
      publishLive: acquired.publishLive,
      isHeld: () => acquired.isHeld(),
      release: () => {
        if (this.turnLeases.get(sessionId) === lease) this.turnLeases.delete(sessionId);
        acquired.release();
      },
    };
    this.turnLeases.set(sessionId, lease);
    return lease;
  }

  private getHeldTurnLease(sessionId: string): SessionTurnLease | null {
    const lease = this.turnLeases.get(sessionId);
    if (!lease) return null;
    if (lease.isHeld()) return lease;
    lease.release();
    return null;
  }

  /** Synchronous metadata writes may borrow the active turn's lease. An idle writer must acquire its own. */
  withCurrentWriteLease(write: (acquired: boolean) => void): boolean {
    if (this.cloud) {
      const cloudLease = this.cloudLeases.get(this.currentSessionId);
      if (!cloudLease?.isHeld()) return false;
      write(false);
      return true;
    }
    if (this.getHeldTurnLease(this.currentSessionId)) {
      write(false);
      return true;
    }
    const lease = this.acquireTurnLease();
    if (!lease) return false;
    try {
      if (this.currentSessionHasBeenPersisted && !this.store.load(this.currentSessionId)) return false;
      write(true);
      return true;
    } finally {
      lease.release();
    }
  }

  /**
   * Charge the captured session, borrowing only our own live turn's lease. A
   * different writer (including another controller in this PID) must finish
   * first. The latest disk snapshot supplies everything except the new usage;
   * the idle agent's conversation or a truncated history is never written back.
   */
  async recordSubagentUsageForSession(sessionId: string, record: SubagentUsageRecord): Promise<boolean> {
    if (this.cloud) return this.recordCloudUsage(sessionId, record);
    let acquired: SessionTurnLease | null = null;
    while (!this.getHeldTurnLease(sessionId)) {
      acquired = micaSession.acquireTurnLease(sessionId);
      if (acquired) break;
      // Deletion also cancels a pending charge; it must not recreate a session.
      if (!(this.store.statSignature ? this.store.statSignature(sessionId) : this.store.load(sessionId))) return false;
      if (sessionId === this.currentSessionId) this.currentSessionHasBeenPersisted = true;
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
    }
    try {
      const session = this.store.load(sessionId);
      if (!session) {
        // A request may be the first activity in a brand-new local draft. Only
        // that draft may be created; a previously persisted/deleted session may
        // not. Keep the normal snapshot path limited to this first save.
        if (
          sessionId !== this.currentSessionId ||
          this.currentSessionHasBeenPersisted ||
          !this.agent.recordSubagentUsage
        ) {
          return false;
        }
        this.agent.recordSubagentUsage(record);
        return this.saveCurrent({ allowEmpty: true });
      }
      const saved: PersistedSession = {
        ...session,
        revision: (session.revision ?? 0) + 1,
        updatedAt: new Date().toISOString(),
        snapshot: {
          ...session.snapshot,
          subagentUsageHistory: [...(session.snapshot.subagentUsageHistory ?? []), record],
        },
      };
      const matchesBaseline =
        sessionId === this.currentSessionId && sessionSignature(session) === this.currentPersistedSignature;
      this.store.save(saved);
      this.noteSaved(saved);
      if (sessionId === this.currentSessionId) {
        this.currentSessionHasBeenPersisted = true;
        // Keep the live turn's next checkpoint in sync without reloading its
        // messages or unioning disk usage into an intentional history rewrite. When
        // another writer changed the baseline, leave its signature outstanding
        // so the next leased refresh loads that writer's complete history.
        this.agent.recordSubagentUsage?.(record);
        if (matchesBaseline) {
          this.currentPersistedSignature = sessionSignature(saved);
          this.currentFileSignature = null;
        }
      }
      return true;
    } finally {
      acquired?.release();
    }
  }

  private async recordCloudUsage(id: string, record: SubagentUsageRecord): Promise<boolean> {
    const cloud = this.cloud!;
    if (!this.snapshotPersistenceEnabled) return false;
    let lease = this.cloudLeases.get(id);
    let acquired: RuntimeTurnLease | null = null;
    if (!lease) {
      const allowDraft = id === this.currentSessionId && !this.currentSessionHasBeenPersisted;
      // 本地已有这份会话的投影（通常是刚跑完的一轮）时不必先整份 GET 只为确认它还在：
      // 接下来 acquire 回来的 revision / usageCount 会让 refresh 自己判断要不要重读。
      if (!allowDraft && !cloud.load(id) && !(await cloud.read(id))) return false;
      acquired = await this.acquireRuntimeLease(id, allowDraft, { quiet: true });
      if (!acquired) throw new Error('Cloud session is being written by another client; usage was not recorded');
      lease = acquired as CloudTurnLease;
    }
    try {
      const latest = acquired ? await cloud.refresh(id, lease) : cloud.load(id);
      if (!latest) {
        if (id !== this.currentSessionId || !this.agent.recordSubagentUsage) return false;
        this.agent.recordSubagentUsage(record);
        return await this.saveCurrentAsync({ allowEmpty: true });
      }
      this.storeSnapshot(
        {
          ...latest,
          updatedAt: new Date().toISOString(),
          snapshot: {
            ...latest.snapshot,
            subagentUsageHistory: [...(latest.snapshot.subagentUsageHistory ?? []), record],
          },
        },
        false,
      );
      await cloud.flush(id);
      if (id === this.currentSessionId) this.agent.recordSubagentUsage?.(record);
      return true;
    } finally {
      await this.releaseRuntimeLease(acquired);
    }
  }

  /**
   * 开一条新会话。
   *
   * `parentSessionId` 指定新子会话在树中的父会话。
   * 只影响侧栏的归档方式，不改变这条会话的任何行为——父会话在不在、跑没跑，
   * 都不影响这里。
   */
  startNewSession(options: { parentSessionId?: string | null } = {}): void {
    this.discardCurrentIfEmpty();
    this.currentSessionId = micaSession.createId();
    this.currentParentSessionId = normalizeParentSessionId(options.parentSessionId);
    this.parentSessionOwned = this.currentParentSessionId !== null;
    // 能力开关属于会话，不属于 agent：新会话重新跟随 config 里的默认值（不继承
    // 上一条会话关掉的工具，也不继承它的「已定制」状态）。
    this.agent.resetCapabilitiesToDefaults?.();
    this.agent.resetRoleToDefault?.();
    // 插件状态同样属于会话：新会话从空白开始，不继承上一轮攒下的结论（插件状态等）。
    this.agent.clearSession?.();
    this.currentTitleOverride = null;
    this.currentTitleSource = 'derived';
    this.currentTurnState = 'completed';
    this.currentAwaitingInput = null;
    this.currentPersistedSignature = null;
    this.recoveredActiveThinkingSignature = null;
    this.currentFileSignature = null;
    this.currentPersistedCwd = null;
    this.currentSessionHasBeenPersisted = false;
  }

  /** 当前会话的父会话 id（没有则为 null）。 */
  getParentSessionId(): string | null {
    return this.currentParentSessionId;
  }

  /**
   * 这条会话该写进盘里的父会话字段。
   *
   * 本进程新建的那一次以内存为准（盘上还没有）；其余情况跟随盘上的值，包括盘上
   * 明确没有父会话——那是用户在侧栏里改过的结果，不能被内存里的旧值顶回去。
   * 父会话被删掉之后仍保留这条线索（指向不存在的 id 只是让侧栏把它当顶层）。
   */
  private parentFieldFor(existing: PersistedSession | null | undefined): { parentSessionId?: string } {
    if (this.parentSessionOwned) return resolveParentField(this.currentParentSessionId);
    return resolveParentField(existing ? existing.parentSessionId : this.currentParentSessionId);
  }

  /**
   * 会话的创建机器：已有值原样保留（包括从别的电脑同步来的），没有才补当前机器。
   *
   * 补在这里而不是同步层：早在配置同步之前写下的会话也该有归属，否则第一次同步
   * 时整批老会话都会被当成「来源不明」。
   */
  private originMachineFieldFor(existing: PersistedSession | null | undefined): { originMachineId?: string } {
    if (existing?.originMachineId) return { originMachineId: existing.originMachineId };
    if (this.boundWorkspace) return { originMachineId: this.boundWorkspace.machineId };
    return { originMachineId: localMachineId() };
  }

  private checkBoundWorkspace(session: PersistedSession | null): void {
    if (this.cloud) return;
    const bound = this.boundWorkspace;
    if (!bound) return;
    if (!session) {
      if (this.currentSessionHasBeenPersisted) throw new Error('执行端的会话已被移除，请重新选择会话。');
      return;
    }
    if (
      session.originMachineId?.toLowerCase() !== bound.machineId.toLowerCase() ||
      realpathSync(session.cwd) !== bound.cwd
    )
      throw new Error('会话所属机器或目录已经改变，请重新选择执行机器。');
  }

  saveCurrent(
    options: {
      allowEmpty?: boolean;
      turnState?: PersistedSessionTurnState;
      /** 「在等你选」那句话；不传就沿用内存里那份（清理由 `setAwaitingInput(null)` 负责）。 */
      awaitingInput?: string | null;
      preserveTitle?: boolean;
      conversationMessages?: MicaUiConversationMessage[];
      displayUsage?: PersistedSnapshotDisplayUsage;
    } = {},
  ): boolean {
    if (this.cloud && !this.snapshotPersistenceEnabled) return false;
    const snapshot = this.agent.getSnapshot();
    const conversationMessages = options.conversationMessages ?? getPersistableConversationMessages(this.agent);
    const existing = this.store.load(this.currentSessionId);
    this.checkBoundWorkspace(existing);
    this.currentTurnState = options.turnState ?? this.currentTurnState;
    if (options.awaitingInput !== undefined) this.currentAwaitingInput = options.awaitingInput;
    // 轮次真的结束了就不该还挂着「等你选」：它是那一轮停在中途的标记，进程也可能
    // 是在别处收尾的（这一轮被中断、下一轮由另一个宿主接上）。
    //
    // 只清「顺手带过去」的那份：显式传 `awaitingInput` 的调用方（`setAwaitingInput`）
    // 自己负责这件事——提问发生在工具执行期，那一刻这一轮还没写出过任何东西，
    // `currentTurnState` 仍是上一次的 completed，照这里清就会把刚做的标记立刻抹掉。
    if (
      options.awaitingInput === undefined &&
      (this.currentTurnState === 'completed' || this.currentTurnState === 'error')
    ) {
      this.currentAwaitingInput = null;
    }
    const hasContent = hasConversation(snapshot.messages, conversationMessages);
    if (!hasContent && !hasUsage(snapshot) && !options.allowEmpty && this.currentTitleSource !== 'manual') {
      this.store.delete(this.currentSessionId);
      // The file is gone, so the recorded signature no longer describes
      // anything on disk. Clearing it keeps the next save (this session is
      // still the live one) from being treated as "another writer owns it".
      this.currentPersistedSignature = null;
      this.currentFileSignature = null;
      return false;
    }

    // `allowEmpty` 是「草稿也存一份」，不是「允许把已有历史写空」：resume 没把历史装进
    // agent 的进程（插件面板动作、能力开关这类不跑 turn 的入口）如果照原样存，
    // 用户几百条对话会被一次点击抹掉。宁可这次不落盘。
    if (existing) this.currentSessionHasBeenPersisted = true;
    if (
      options.allowEmpty &&
      !hasContent &&
      existing &&
      getPersistedConversationMessages(existing.snapshot).length > 0
    ) {
      return false;
    }

    const now = new Date().toISOString();
    if (this.currentPersistedSignature !== null && !existing) {
      // The file was removed underneath us (another process, or our own empty
      // save above) while this session stayed the live one. Returning early
      // would turn every later save of this process into a silent no-op and
      // lose the whole conversation at the next unexpected termination, so
      // forget the stale signature and write again.
      this.currentPersistedSignature = null;
      this.currentFileSignature = null;
    }
    // A signature mismatch against an existing file means another process
    // persisted the session since our last save (a second app-server host or a
    // CLI resume). Prefer keeping the other writer's snapshot authoritative,
    // but never skip the save forever: headless hosts (app-server / exec) do
    // not call refreshFromStore between turns, so a permanent skip would
    // silently drop every later turn of this host. Falling back to writing the
    // current in-memory snapshot (revision bump below) guarantees the host's
    // own turns survive; the next refresh converges the signature.
    const derivedTitle = deriveTitle(getTitleConversationMessages(this.agent, conversationMessages));
    const persistedTitle =
      options.preserveTitle && existing && !isInternalCompactText(existing.title) ? existing.title : undefined;
    const session: PersistedSession = {
      version: 1,
      revision: existing?.revision,
      id: this.currentSessionId,
      title: this.currentTitleOverride ?? persistedTitle ?? derivedTitle,
      titleSource: this.currentTitleOverride ? this.currentTitleSource : (existing?.titleSource ?? 'derived'),
      createdAt: existing?.createdAt ?? now,
      updatedAt: existing?.updatedAt ?? now,
      cwd: process.cwd(),
      ...this.parentFieldFor(existing),
      ...this.originMachineFieldFor(existing),
      turnState: this.currentTurnState,
      ...(this.currentAwaitingInput ? { awaitingInput: this.currentAwaitingInput } : {}),
      snapshot: {
        ...toPersistedSnapshot(snapshot, conversationMessages),
        ...(this.currentTurnState === 'running' ? {} : { activeThinking: undefined, activeTurn: undefined }),
        displayUsage: options.displayUsage ?? retainedDisplayUsage(snapshot, existing?.snapshot),
      },
    };
    const unchangedSignature = existing ? matchingSessionSignature(existing, session) : null;
    if (existing && unchangedSignature !== null) {
      if (session.snapshot.displayUsage && !snapshot.displayUsage)
        this.agent.setDisplayUsage?.(session.snapshot.displayUsage);
      if (!this.cloud) this.noteSaved(existing, true);
      this.currentPersistedSignature = unchangedSignature;
      this.currentPersistedCwd = existing.cwd;
      this.currentFileSignature = null;
      return true;
    }
    session.revision = (existing?.revision ?? 0) + 1;
    session.updatedAt = now;
    this.storeSnapshot(session, true, true);
    if (session.snapshot.displayUsage && session.snapshot.displayUsage !== snapshot.displayUsage)
      this.agent.setDisplayUsage?.(session.snapshot.displayUsage);
    this.currentSessionHasBeenPersisted = true;
    this.parentSessionOwned = false;
    this.currentParentSessionId = session.parentSessionId ?? null;
    this.currentPersistedSignature = sessionSignature(session);
    this.currentPersistedCwd = session.cwd;
    this.currentFileSignature = null;
    return true;
  }

  /**
   * 标记 / 清除「这条会话正在等用户做一个选择」，并立刻落盘。
   *
   * 侧栏读的是会话快照，所以这件事必须落到盘上：「用户正待在别的会话里」正是它要提醒
   * 的场景，进程内经不起一次切换，更经不起重启。轮次收尾时 `saveCurrent` 会按
   * `turnState` 自行清掉，这里只负责在问题出现/消失的那一刻先把文件改对。
   */
  setAwaitingInput(text: string | null): void {
    const next = typeof text === 'string' && text.trim() ? text.trim() : null;
    if (this.currentAwaitingInput === next) return;
    // 直接改盘上那一份的这一个字段，不走完整保存：完整保存要先过「还没有对话内容就
    // 别落盘」的保护，而提问恰好发生在第一个答案之前，标记会被那条保护一起挡掉。
    // 文件被改动之后，之前记下的签名不再描述它，下一次保存据此重新写一份完整快照。
    let staged = false;
    this.withCurrentWriteLease(() => {
      this.currentAwaitingInput = next;
      if (this.store.patchAwaitingInput?.(this.currentSessionId, next)) {
        this.currentSessionHasBeenPersisted = true;
        this.currentPersistedSignature = null;
        this.currentFileSignature = null;
        staged = true;
      }
    });
    // 云端：patchAwaitingInput 只是把新状态 stage 到 pending，不主动推的话要等下一次
    // 迭代的节流窗口（最多 4s）才会到服务端；这期间其他窗口与侧栏完全看不到「在等你选」。
    // 提问出现/结束的这一刻立刻补一次 checkpoint，别等下一轮。
    if (staged && this.cloud && this.snapshotPersistenceEnabled) {
      void this.flushCloud().catch((error) => {
        this.backgroundCheckpointError ??= error;
      });
    }
  }

  /**
   * 改名并立即落盘。
   *
   * `source: 'auto'` 是插件（例如自动重命名会话）用的：用户手动改过标题之后，自动来源
   * 一律被拒——机器生成的标题不能覆盖用户明确写下的东西。返回 false 表示这次没改。
   */
  renameCurrent(title: string, options: { source?: 'manual' | 'auto' } = {}): boolean {
    const source = options.source ?? 'manual';
    const nextTitle = normalizeSessionTitle(title);
    if (!nextTitle) return false;
    if (source === 'auto' && this.currentTitleSource === 'manual') return false;

    const now = new Date().toISOString();
    this.currentTitleOverride = nextTitle;
    this.currentTitleSource = source;

    const existing = this.store.load(this.currentSessionId);
    const snapshot = this.agent.getSnapshot();
    const conversationMessages = getPersistableConversationMessages(this.agent);
    const session: PersistedSession = {
      version: 1,
      revision: (existing?.revision ?? 0) + 1,
      id: this.currentSessionId,
      title: nextTitle,
      titleSource: source,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      cwd: process.cwd(),
      ...this.parentFieldFor(existing),
      ...this.originMachineFieldFor(existing),
      turnState: existing?.turnState ?? this.currentTurnState,
      // 改名不该顺手把「在等你选」抹掉：它描述的那一轮还在跑。
      ...(this.currentAwaitingInput ? { awaitingInput: this.currentAwaitingInput } : {}),
      snapshot: existing?.snapshot ?? toPersistedSnapshot(snapshot, conversationMessages),
    };
    this.storeSnapshot(session, false);
    this.currentSessionHasBeenPersisted = true;
    this.parentSessionOwned = false;
    this.currentParentSessionId = session.parentSessionId ?? null;
    this.currentPersistedSignature = sessionSignature(session);
    this.currentPersistedCwd = session.cwd;
    this.currentFileSignature = null;
    return true;
  }

  getCurrentTitle(): string | null {
    return this.currentTitleOverride;
  }

  /**
   * 切换当前会话的工作目录。
   *
   * 会话快照里的 cwd 取自 `process.cwd()`——每一次保存都会重新写它。所以切目录不能只
   * 改盘上那个字段：宿主进程还站在旧目录里，下一轮保存会把旧值写回去，而那一轮的工具
   * 和 prompt 里的 cwd 也还是旧的。这里真的 chdir，再按新目录把已落盘的那份改过来，
   * 于是「下一轮生效」和「保存一致」是同一件事。
   *
   * `updatedAt` 与 `turnState` 都不动：换项目目录不是会话活动，动 updatedAt 会把会话
   * 顶到 Recent 最前面。返回 false 表示这条会话还没落过盘（新对话），没有文件可改。
   */
  setCurrentCwd(dir: string): boolean {
    const previousCwd = process.cwd();
    this.assertCurrentCwdChangeAllowed(dir);
    const existing = this.store.load(this.currentSessionId);
    process.chdir(dir);
    try {
      if (!existing) return false;
      this.currentSessionHasBeenPersisted = true;
      const cwd = process.cwd();
      if (existing.cwd === cwd) return true;
      const saved: PersistedSession = {
        ...existing,
        cwd,
        revision: (existing.revision ?? 0) + 1,
      };
      this.storeSnapshot(saved, false);
      this.currentPersistedSignature = sessionSignature(saved);
      this.currentPersistedCwd = saved.cwd;
      this.currentFileSignature = null;
      return true;
    } catch (error) {
      process.chdir(previousCwd);
      throw error;
    }
  }

  /** Also used by the cloud fast path, which changes process.cwd without checkpointing. */
  assertCurrentCwdChangeAllowed(dir: string): void {
    const existing = this.store.load(this.currentSessionId);
    const messages = existing?.snapshot?.conversationMessages;
    if (existing && Array.isArray(messages) && messages.length > 0 && realpathSync(existing.cwd) !== realpathSync(dir)) {
      throw new Error('已有对话的执行目录不可修改；请新建会话');
    }
  }

  getCurrentTitleSource(): 'derived' | 'auto' | 'manual' {
    return this.currentTitleSource;
  }

  /** 当前对外展示的标题：覆盖值优先，否则用最近一次保存的标题。 */
  getCurrentDisplayTitle(): string {
    return this.currentTitleOverride ?? this.store.load(this.currentSessionId)?.title ?? 'Untitled session';
  }

  getCurrentSessionId(): string {
    return this.currentSessionId;
  }

  getCurrentTurnState(): PersistedSessionTurnState {
    return this.currentTurnState;
  }

  /**
   * 落盘那份会话里已有多少条对话。
   *
   * 用来发现「内存里是空的、存储里却有历史」这种不一致：宿主在某些路径上会直接
   * 存一次（插件面板动作改会话级状态），如果 resume 没成功把历史装进 agent，
   * 这一次存盘就会把用户的历史整段抹掉。
   */
  persistedConversationCount(): number {
    const session = this.store.load(this.currentSessionId);
    if (!session) return 0;
    return getPersistedConversationMessages(session.snapshot).length;
  }

  resume(id: string): ResumeSessionResult {
    const session = this.store.load(id);
    if (!session) return { ok: false, message: `Session not found: ${id}` };

    return this.resumeLoaded(session);
  }

  /**
   * 会话当前的对话记录（UI 视角）。
   *
   * 读落盘快照里的 `conversationMessages`，而不是 provider history：compact 会把历史改写成
   * 摘要、history normalizer 也会按协议丢掉不认识的消息，而用户眼前仍是原文。刚恢复的会话
   * 在进程里还没跑过轮次时，provider 那份更是空的——插件按它导出会得到一条空对话。
   * 只有还没落盘的新会话（含 `mica exec`）才退回内存里的那一份。
   */
  getConversationMessages(): MicaUiConversationMessage[] {
    const persisted = this.currentSessionId ? this.store.load(this.currentSessionId) : null;
    const fromDisk = persisted ? getPersistedConversationMessages(persisted.snapshot) : [];
    return fromDisk.length ? fromDisk : getPersistableConversationMessages(this.agent);
  }

  resumeLoaded(session: PersistedSession): ResumeSessionResult {
    return this.restoreLoaded(session, Boolean(this.getHeldTurnLease(session.id)));
  }

  private restoreLoaded(session: PersistedSession, leaseHeld: boolean): ResumeSessionResult {
    if (this.agent.isRunning) return { ok: false, message: 'Cannot resume a session while the agent is running' };
    // A running snapshot may belong to a live writer. Take the same lease as
    // turns do, then re-read under the lease before recovering its checkpoint.
    // refreshFromStore is called by a turn that already holds that lease.
    const lease =
      !this.cloud &&
      !leaseHeld &&
      session.turnState === 'running' &&
      (session.snapshot.activeThinking || session.snapshot.activeTurn)
        ? micaSession.acquireTurnLease(session.id)
        : null;
    try {
      if (lease) {
        const current = this.store.load(session.id);
        if (!current) return { ok: false, message: `Session not found: ${session.id}` };
        session = current;
      }
      return this.applyLoadedSession(session, leaseHeld || Boolean(lease));
    } finally {
      lease?.release();
    }
  }

  private applyLoadedSession(session: PersistedSession, leaseHeld: boolean): ResumeSessionResult {
    this.checkBoundWorkspace(session);
    // Follow a cwd changed by another writer when reloading the current
    // session. A first resume may deliberately use an explicit startup cwd.
    const previousCwd = this.currentPersistedCwd ?? undefined;
    if (
      session.id === this.currentSessionId &&
      previousCwd !== undefined &&
      session.cwd !== previousCwd &&
      session.cwd
    ) {
      try {
        process.chdir(session.cwd);
      } catch {
        // The project may have been removed; still restore its conversation.
      }
    }
    if (session.id !== this.currentSessionId) this.discardCurrentIfEmpty();
    const requestedRole = session.snapshot.role ?? DEFAULT_ROLE_NAME;
    const restoredRole = resolveSnapshotRole(requestedRole);
    const resolvedSnapshot = this.config.apply(session.snapshot) ?? session.snapshot;
    this.agent.reloadConfig(false);
    const recoverActiveThinking =
      leaseHeld &&
      session.turnState === 'running' &&
      Boolean(resolvedSnapshot.activeThinking || resolvedSnapshot.activeTurn);
    const runtimeSnapshot = fromPersistedSnapshot(resolvedSnapshot, restoredRole);
    if (recoverActiveThinking) this.agent.loadSnapshot(runtimeSnapshot, { recoverActiveThinking: true });
    else this.agent.loadSnapshot(runtimeSnapshot);
    // 复用 agent 切换会话时，不把上一条会话加载的 skill 工具带进来。同会话刷新保留。
    if (session.id !== this.currentSessionId) this.agent.clearLoadedSkills?.();
    this.currentSessionId = session.id;
    this.currentSessionHasBeenPersisted = true;
    this.currentTurnState = session.turnState ?? 'completed';
    // 恢复时照原样带着：真问题可能还在等（宿主刚刚崩过），下一个 `saveCurrent` 会
    // 按 `turnState` 决定要不要留下它。
    this.currentAwaitingInput = session.awaitingInput ?? null;
    this.currentParentSessionId = session.parentSessionId ?? null;
    this.parentSessionOwned = false;
    this.currentPersistedSignature = sessionSignature(session);
    this.currentPersistedCwd = session.cwd;
    this.currentFileSignature = null;
    this.recoveredActiveThinkingSignature = recoverActiveThinking ? this.currentPersistedSignature : null;
    const conversationMessages = getPersistedConversationMessages(session.snapshot);
    const derivedTitle = deriveTitle(getTitleConversationMessages(this.agent, conversationMessages));
    const restoredTitle = isInternalCompactText(session.title) ? derivedTitle : session.title;
    const restoredSession = restoredTitle === session.title ? session : { ...session, title: restoredTitle };
    this.currentTitleSource = session.titleSource ?? (restoredTitle === derivedTitle ? 'derived' : 'manual');
    this.currentTitleOverride = this.currentTitleSource === 'derived' ? null : restoredTitle;
    this.ui.restore(this.agent, session.snapshot.lastUsage, conversationMessages);
    return {
      ok: true,
      session: restoredSession,
      ...(requestedRole === restoredRole ? {} : { roleFallback: { missing: requestedRole, fallback: restoredRole } }),
    };
  }

  /**
   * Reloads external changes before a turn. A persistent turn must already hold
   * its session lease; read-only executors probe the lease themselves.
   */
  refreshFromStore(): ResumeSessionResult | null {
    if (this.agent.isRunning) return null;
    const heldLease = this.getHeldTurnLease(this.currentSessionId);
    const session = this.store.load(this.currentSessionId);
    this.checkBoundWorkspace(session);
    if (!session) return null;
    const signature = sessionSignature(session);
    if (
      signature === this.currentPersistedSignature &&
      (session.turnState !== 'running' ||
        (!session.snapshot.activeThinking && !session.snapshot.activeTurn) ||
        signature === this.recoveredActiveThinkingSignature)
    )
      return null;
    if (heldLease) return this.restoreLoaded(session, true);
    // Callers outside a persistent turn do not hold a lease. Avoid refreshing a
    // live writer's snapshot; read it again once we can own the lease ourselves.
    const lease = micaSession.acquireTurnLease(session.id);
    if (!lease) return null;
    try {
      const current = this.store.load(session.id);
      return current ? this.restoreLoaded(current, true) : null;
    } finally {
      lease.release();
    }
  }

  /** Save the display checkpoint and the matching provider history for recovery. */
  private saveThinkingProgress(): void {
    if (this.cloud || !this.todoPersistenceEnabled || !this.agent.isRunning || this.currentTurnState !== 'running')
      return;
    const existing = this.store.load(this.currentSessionId);
    if (!existing || existing.turnState !== 'running') return;
    const current = this.agent.getSnapshot();
    const { activeThinking, activeTurn, messages, lastToolSchemas } = current;
    // Thinking changes much more often than the provider history. Compare the
    // small checkpoint fields first so a new part does not serialize all prior
    // messages merely to establish that it needs saving.
    if (
      jsonValuesEqual(activeThinking, existing.snapshot.activeThinking) &&
      jsonValuesEqual(activeTurn, existing.snapshot.activeTurn) &&
      jsonValuesEqual(messages, existing.snapshot.messages) &&
      jsonValuesEqual(lastToolSchemas, existing.snapshot.lastToolSchemas)
    )
      return;
    const { activeThinking: _oldThinking, activeTurn: _oldTurn, ...snapshot } = existing.snapshot;
    const session: PersistedSession = {
      ...existing,
      revision: (existing.revision ?? 0) + 1,
      updatedAt: new Date().toISOString(),
      snapshot: {
        ...snapshot,
        messages,
        ...(lastToolSchemas ? { lastToolSchemas } : {}),
        ...(activeThinking ? { activeThinking } : {}),
        ...(activeTurn ? { activeTurn } : {}),
      },
    };
    this.storeSnapshot(session, false);
    this.currentPersistedSignature = sessionSignature(session);
    this.currentPersistedCwd = session.cwd;
    this.currentFileSignature = null;
  }

  /**
   * Stable idle polls only stat the file. On metadata changes, compare its
   * contents before asking the caller to resume it.
   */
  peekExternalChange(): { session: PersistedSession; changed: boolean } | null {
    const before = this.store.statSignature?.(this.currentSessionId) ?? null;
    if (before && before === this.currentFileSignature) return null;
    const session = this.store.load(this.currentSessionId);
    if (!session) {
      this.currentFileSignature = null;
      return null;
    }
    const after = this.store.statSignature?.(this.currentSessionId) ?? null;
    // A replacement during the read may have supplied an older inode.
    if (before !== after) {
      this.currentFileSignature = null;
      return null;
    }
    const changed = sessionSignature(session) !== this.currentPersistedSignature;
    this.currentFileSignature = changed ? null : after;
    return { session, changed };
  }

  private discardCurrentIfEmpty(): boolean {
    const snapshot = this.agent.getSnapshot();
    const conversationMessages = getPersistableConversationMessages(this.agent);
    if (hasConversation(snapshot.messages, conversationMessages)) return false;
    if (hasUsage(snapshot)) return false;
    // 用户亲手起过名字的空会话不是草稿：重命名就是「这条会话要留下」的表达。
    // 换会话时把它删掉，侧栏里那条刚命名好的会话就会凭空消失。
    if (this.currentTitleSource === 'manual') return false;
    return this.store.delete(this.currentSessionId);
  }
}

function matchingSessionSignature(left: PersistedSession, right: PersistedSession): string | null {
  // A new iteration normally appends messages or usage. These cheap, definite
  // differences avoid serializing two complete long sessions before the write.
  if (
    left.turnState !== right.turnState ||
    left.title !== right.title ||
    left.titleSource !== right.titleSource ||
    left.cwd !== right.cwd ||
    left.parentSessionId !== right.parentSessionId ||
    left.awaitingInput !== right.awaitingInput ||
    left.snapshot.messages.length !== right.snapshot.messages.length ||
    left.snapshot.conversationMessages.length !== right.snapshot.conversationMessages.length ||
    left.snapshot.usageHistory.length !== right.snapshot.usageHistory.length ||
    left.snapshot.subagentUsageHistory?.length !== right.snapshot.subagentUsageHistory?.length
  )
    return null;

  const comparableLeft = stripComparableFields(left);
  const comparableRight = stripComparableFields(right);
  // Parsed sessions and runtime snapshots use different sets of optional keys.
  // Ignore undefined keys at these two schema levels, just as JSON does. Native
  // structural equality avoids allocating full JSON strings in the common no-op
  // case; the fallback retains JSON semantics for nested optional values.
  const normalizedLeft = omitUndefinedFields({
    ...comparableLeft,
    snapshot: omitUndefinedFields(comparableLeft.snapshot),
  });
  const normalizedRight = omitUndefinedFields({
    ...comparableRight,
    snapshot: omitUndefinedFields(comparableRight.snapshot),
  });
  if (isDeepStrictEqual(normalizedLeft, normalizedRight)) return sessionSignature(left);
  const comparable = JSON.stringify(comparableLeft);
  if (comparable !== JSON.stringify(comparableRight)) return null;
  const json = left.snapshot.contextWindowSize === undefined ? comparable : JSON.stringify(left);
  return createHash('sha256').update(json).digest('hex');
}

function omitUndefinedFields<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as T;
}

function jsonValuesEqual(left: unknown, right: unknown): boolean {
  return isDeepStrictEqual(left, right) || JSON.stringify(left) === JSON.stringify(right);
}

/**
 * `snapshot.contextWindowSize` is derived from the model rule at save time,
 * so older snapshots lack it and async model-rule loads can change it. It
 * must not make an otherwise unchanged resumed session get rewritten (which
 * bumps revision and refreshes updatedAt).
 */
function stripDerivedContextWindow(session: PersistedSession): PersistedSession {
  if (session.snapshot.contextWindowSize === undefined) return session;
  return { ...session, snapshot: { ...session.snapshot, contextWindowSize: undefined } };
}

/**
 * 比「内容有没有变」时要去掉的字段。
 *
 * 机器来源是**补写**而不是变更：老会话第一次带上它不该被算成内容变了。否则每条
 * 早于本字段的会话都会在下次打开时被静默重写一次——revision 涨、mtime 变、云同步
 * 又要多传一遍整份会话。真正的保存（这一轮确实有新内容）仍然会把它写进文件。
 */
function stripComparableFields(session: PersistedSession): PersistedSession {
  const stripped = stripDerivedContextWindow(session);
  if (stripped.originMachineId === undefined) return stripped;
  return { ...stripped, originMachineId: undefined };
}

function sessionSignature(session: PersistedSession): string {
  // 刚 `save()` 过的那个对象，写出去的那份紧凑 JSON 就是 `JSON.stringify(session)`：
  // 直接拿它算签名，省掉一次整份序列化（20MB 会话约 16–20ms，每个请求边界都走一次）。
  // 从磁盘读回来的会话没有这份交接，退回正常路径。
  const json = takeLastSerializedSession(session) ?? JSON.stringify(session);
  return createHash('sha256').update(json).digest('hex');
}

function hasConversation(providerMessages: unknown[], conversationMessages: MicaUiConversationMessage[]): boolean {
  if (conversationMessages.some((message) => message.role === 'user' || message.role === 'assistant')) return true;
  return providerMessages.some((message) => {
    if (!message || typeof message !== 'object') return false;
    const role = (message as { role?: unknown }).role;
    return role === 'user' || role === 'assistant';
  });
}

function hasUsage(snapshot: AgentRuntimeSnapshot): boolean {
  return snapshot.usageHistory.length > 0 || (snapshot.subagentUsageHistory?.length ?? 0) > 0;
}

function normalizeSessionTitle(title: string): string {
  return title.trim() || 'Untitled session';
}

/** 父会话 id 只接受非空字符串；其余（`undefined` / 空串 / 自己）一律当没有。 */
function normalizeParentSessionId(value: string | null | undefined): string | null {
  const id = typeof value === 'string' ? value.trim() : '';
  return id || null;
}

/** 落盘时只在有父会话时写这个键：没有就整条不出现，老会话的读法不受影响。 */
function resolveParentField(parentSessionId: string | null | undefined): { parentSessionId?: string } {
  const id = normalizeParentSessionId(parentSessionId);
  return id ? { parentSessionId: id } : {};
}

const defaultSessionConfigAdapter: SessionConfigAdapter = {
  apply: applySessionConfig,
};

const defaultSessionUiAdapter: SessionUiAdapter = {
  contextSaved(agent, { snapshot, revision }) {
    const sessions = getActiveContext<ApplicationContext>()?.agentSessions;
    const owner = agent instanceof AgentRuntime ? sessions?.findByAgent(agent) : undefined;
    if (!owner) return;
    const tokens = currentContextUsage(snapshot).totalTokens;
    owner.uiState.contextSize = tokens;
    owner.uiState.cachedTokenRate = calculateUsageCachedTokenRate(snapshot.lastUsage);
    if (sessions?.current() === owner) {
      micaUi.panels.contextSize.set(tokens);
      micaUi.panels.cachedTokenRate.set(owner.uiState.cachedTokenRate);
      micaUi.panels.contextRevision.set(revision ?? 0);
    }
  },
  restore(agent, _lastUsage, conversationMessages) {
    micaUi.conversation.setMessages(conversationMessages);
    micaUi.conversation.clearResponseText();
    micaUi.conversation.clearPendingInput();
    micaUi.panels.thinkingText.set('');
    micaUi.panels.clearAgentTurnLogItems();
    const snapshot = agent.getSnapshot();
    const interruptedThinking = snapshot.interruptedThinking?.text;
    if (interruptedThinking) {
      micaUi.bottom.agentTurnLog.appendItem(micaUi.createThinkingLogItem('restored-thinking', interruptedThinking));
    }
    micaUi.panels.clearPluginUIs();
    micaUi.messageBar.clearMessages();
    micaUi.panels.status.idle();
    micaUi.terminalInput.clearText();

    micaUi.panels.contextSize.set(currentContextUsage(snapshot).totalTokens);
    micaUi.panels.cachedTokenRate.set(calculateUsageCachedTokenRate(snapshot.lastUsage));
  },
};

function isSessionControllerOptions(
  value: SessionAgentAdapter | SessionControllerOptions,
): value is SessionControllerOptions {
  return Boolean(value && typeof value === 'object' && 'agent' in value);
}

/**
 * 本机机器 id。一个进程里只解析一次：`machine.json` 在运行期不会变，而每保存一次
 * 会话都读一次文件没有必要。
 */
let cachedLocalMachineId: string | null = null;
function localMachineId(): string {
  cachedLocalMachineId ??= ensureMachineIdentity().id;
  return cachedLocalMachineId;
}

function retainedDisplayUsage(
  snapshot: AgentRuntimeSnapshot,
  disk?: PersistedRuntimeSnapshot,
): PersistedSnapshotDisplayUsage | undefined {
  if (snapshot.displayUsage) return activeDisplayUsage(snapshot.displayUsage, snapshot.lastUsage);
  const saved = activeDisplayUsage(disk?.displayUsage, snapshot.lastUsage);
  if (!saved || !disk) return undefined;
  // An independent writer may have compacted the saved prefix. An edit rollback can also
  // restore a different prefix with exactly the same length. Compare only for this rare handoff.
  const count = saved.messageCount ?? disk.messages.length;
  if (count > snapshot.messages.length || count > disk.messages.length) return undefined;
  for (let i = 0; i < count; i++) {
    if (!isDeepStrictEqual(snapshot.messages[i], disk.messages[i])) return undefined;
  }
  return saved.messageCount === undefined ? { ...saved, messageCount: count } : saved;
}

function toPersistedSnapshot(
  snapshot: AgentRuntimeSnapshot,
  conversationMessages: MicaUiConversationMessage[],
): PersistedRuntimeSnapshot {
  return {
    providerId: snapshot.providerId,
    protocol: snapshot.protocol,
    model: snapshot.model,
    effort: snapshot.effort,
    role: snapshot.role,
    capabilitySelection: snapshot.capabilitySelection,
    // 只在定制过时写这个键：`parsePersistedSession` 把非 true 归一成 undefined，
    // 若这里写 `false`，磁盘上是 `false`、读回来是 undefined，`sessionSignature`
    // 每轮都对不上，于是每个 turn 都会误判「别的进程改过」而整份 resume 一次
    // （turn/start 刚应用的 role 会被快照里的旧角色盖回去）。
    ...(snapshot.capabilitiesCustomized ? { capabilitiesCustomized: true } : {}),
    pluginState: snapshot.pluginState,
    pluginSessionSettings: snapshot.pluginSessionSettings,
    contextWindowSize: snapshot.contextWindowSize,
    // 提示词不进对话历史，但属于会话事实：存最近一次请求真实发出去的那一份，界面据此
    // 展示完整内容（角色 + AGENTS.md + skills + 插件段落），不必自己再拼一遍。
    ...(snapshot.systemPrompt ? { systemPrompt: snapshot.systemPrompt } : {}),
    ...(snapshot.lastToolSchemas ? { lastToolSchemas: snapshot.lastToolSchemas } : {}),
    messageFormat: snapshot.messageFormat,
    messages: snapshot.messages,
    conversationMessages,
    ...(snapshot.interruptedThinking ? { interruptedThinking: snapshot.interruptedThinking } : {}),
    ...(snapshot.activeThinking ? { activeThinking: snapshot.activeThinking } : {}),
    ...(snapshot.activeTurn ? { activeTurn: snapshot.activeTurn } : {}),
    usageHistory: snapshot.usageHistory,
    lastUsage: snapshot.lastUsage,
    subagentUsageHistory: snapshot.subagentUsageHistory,
    ...(snapshot.turnTimings?.length ? { turnTimings: snapshot.turnTimings } : {}),
  };
}

function fromPersistedSnapshot(
  snapshot: PersistedRuntimeSnapshot,
  role = resolveSnapshotRole(snapshot.role),
): AgentRuntimeSnapshot {
  return {
    providerId: snapshot.providerId,
    protocol: snapshot.protocol,
    model: snapshot.model,
    effort: snapshot.effort,
    role,
    capabilitySelection: snapshot.capabilitySelection,
    capabilitiesCustomized: snapshot.capabilitiesCustomized,
    pluginState: snapshot.pluginState,
    pluginSessionSettings: snapshot.pluginSessionSettings,
    systemPrompt: snapshot.systemPrompt,
    lastToolSchemas: snapshot.lastToolSchemas,
    displayUsage: snapshot.displayUsage,
    messageFormat: snapshot.messageFormat,
    messages: snapshot.messages,
    usageHistory: snapshot.usageHistory,
    lastUsage: snapshot.lastUsage,
    interruptedThinking: snapshot.interruptedThinking,
    activeThinking: snapshot.activeThinking,
    activeTurn: snapshot.activeTurn,
    subagentUsageHistory: snapshot.subagentUsageHistory,
    turnTimings: snapshot.turnTimings,
  };
}

function resolveSnapshotRole(roleName?: string): string {
  return typeof roleName === 'string' && roleName.trim() ? roleName.trim() : DEFAULT_ROLE_NAME;
}

function getPersistableConversationMessages(agent: SessionAgentAdapter): MicaUiConversationMessage[] {
  const session =
    agent instanceof AgentRuntime
      ? getActiveContext<ApplicationContext>()?.agentSessions.findByAgent(agent)
      : undefined;
  const activeMessages = session?.uiState.conversationMessages;
  // The TUI keeps a cumulative stream on screen. Ordinary saves between tool iterations
  // must not overwrite the already-checkpointed assistant row with the screen-only history.
  if (session?.displayCheckpoint) {
    return sanitizeConversationMessages([...session.uiState.conversationMessages, session.displayCheckpoint]);
  }
  return sanitizeConversationMessages(activeMessages?.length ? activeMessages : agent.toConversationMessages());
}

function getPersistedConversationMessages(snapshot: PersistedRuntimeSnapshot): MicaUiConversationMessage[] {
  return sanitizeConversationMessages(snapshot.conversationMessages);
}

function getTitleConversationMessages(
  agent: SessionAgentAdapter,
  fallbackMessages: MicaUiConversationMessage[],
): MicaUiConversationMessage[] {
  // Compact rewrites model history so that it starts with synthetic user
  // messages. The UI conversation still contains the original prompt and is
  // therefore the authoritative title source when one is available.
  return fallbackMessages.some(isTitleUserMessage)
    ? fallbackMessages
    : sanitizeConversationMessages(agent.toConversationMessages());
}

function sanitizeConversationMessages(value: unknown): MicaUiConversationMessage[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((message) => {
    const sanitized = sanitizeConversationMessage(message);
    return sanitized ? [sanitized] : [];
  });
}

function sanitizeConversationMessage(value: unknown): MicaUiConversationMessage | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const content = sanitizeConversationContent(record.content);
  if (content === null) return null;
  const displayContent = sanitizeConversationContent(record.displayContent);
  const display = displayContent === null ? {} : { displayContent };

  if (record.role === 'user') {
    const sentAt = unixMs(record.sentAt);
    return { role: 'user', content, ...display, ...(sentAt !== undefined ? { sentAt } : {}) };
  }
  if (record.role === 'assistant') {
    const finishedAt = unixMs(record.finishedAt);
    return { role: 'assistant', content, ...display, ...(finishedAt !== undefined ? { finishedAt } : {}) };
  }
  if (record.role === 'notice') {
    const title = typeof record.title === 'string' ? record.title.trim() : '';
    return {
      role: 'notice',
      content,
      ...display,
      ...(title ? { title } : {}),
      ...(record.variant === 'commit' ||
      record.variant === 'config' ||
      record.variant === 'compact' ||
      record.variant === 'digest' ||
      record.variant === 'error' ||
      record.variant === 'success'
        ? { variant: record.variant }
        : {}),
      ...(typeof record.command === 'string' ? { command: record.command } : {}),
      ...(isNoticeStatus(record.status) ? { status: record.status } : {}),
    };
  }
  return null;
}

function isNoticeStatus(value: unknown): value is MicaUiCommandStatus {
  return value === 'running' || value === 'success' || value === 'warning' || value === 'error' || value === 'info';
}

/** Recorded message time (Unix ms). Anything else means "no time recorded" — never guess one. */
function unixMs(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : undefined;
}

function sanitizeConversationContent(value: unknown): MicaUiConversationMessage['content'] | null {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return null;

  const blocks: MicaUiTextBlock[] = [];
  let omittedImages = 0;
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const block = item as Record<string, unknown>;
    if (block.type === 'text' && typeof block.text === 'string') {
      blocks.push({ type: 'text', text: block.text });
      continue;
    }
    if (block.type === 'image') omittedImages++;
  }

  if (blocks.length > 0) {
    return blocks.length === 1 ? blocks[0]!.text : blocks;
  }
  if (omittedImages > 0) return omittedImages === 1 ? '[Image]' : `[${omittedImages} images]`;
  return '';
}

export function applySessionConfig(snapshot: PersistedRuntimeSnapshot): PersistedRuntimeSnapshot {
  let resolvedSnapshot = snapshot;
  micaConfig.update((config) => {
    const snapshotProvider = config.providers.find(
      (item) => item.id === snapshot.providerId && isProviderEnabled(item),
    );
    const provider =
      snapshotProvider ??
      config.providers.find((item) => item.id === config.provider && isProviderEnabled(item)) ??
      config.providers.find(isProviderEnabled);
    if (!provider) return config;

    const snapshotModelAvailable = providerSupportsModel(provider, snapshot.model);
    const model =
      snapshotProvider && snapshotModelAvailable
        ? snapshot.model
        : provider.id === config.provider && providerSupportsModel(provider, config.model)
          ? config.model
          : (provider.models?.[0] ?? snapshot.model);
    const effort =
      provider.supportsEffort === false ? 'none' : micaConfig.normalizeModelEffort(model, snapshot.effort, provider);
    resolvedSnapshot = {
      ...snapshot,
      providerId: provider.id,
      protocol: provider.protocol,
      model,
      effort,
    };
    return {
      ...config,
      provider: provider.id,
      model,
      effort,
      contextWindowSize: micaConfig.getModelRule(model, provider).contextSize,
    };
  });
  return resolvedSnapshot;
}

function deriveTitle(messages: MicaUiConversationMessage[]): string {
  // The title tracks what the session is currently about, so it follows the
  // most recent user prompt instead of the first one.
  const lastUserMessage = messages.findLast(isTitleUserMessage);
  const text = lastUserMessage ? contentToText(lastUserMessage.content) : '';
  // 图片占位符（`[Image](路径)`）只属于输入原文，标题里留着会变成一串本地路径。
  const title = stripMediaPlaceholders(text).replace(/\s+/g, ' ').trim();
  if (!title) return 'Untitled session';
  return title.length > 60 ? `${title.slice(0, 57)}...` : title;
}

function isTitleUserMessage(message: MicaUiConversationMessage): boolean {
  if (message.role !== 'user') return false;
  if (isInjectedUserMessage(message)) return false;
  const text = contentToText(message.content).trimStart();
  return !isInternalCompactText(text);
}

/**
 * Plugin-injected prompts are submitted with a `displayText`, so their
 * `displayContent` differs from the real wire content. They are not user input
 * and must never become the title.
 */
function isInjectedUserMessage(message: MicaUiConversationMessage): boolean {
  if (message.displayContent === undefined) return false;
  return contentToText(message.displayContent).trim() !== contentToText(message.content).trim();
}

function isInternalCompactText(text: string): boolean {
  const normalized = text.trimStart();
  return (
    normalized.startsWith(micaContext.COMPACT_BOUNDARY_PREFIX) ||
    normalized.startsWith(micaContext.COMPACT_SUMMARY_PREFIX)
  );
}

function contentToText(content: MicaUiConversationMessage['content']): string {
  if (typeof content === 'string') return content;
  return content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n');
}
