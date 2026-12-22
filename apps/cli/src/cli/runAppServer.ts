import { createInterface } from 'node:readline';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import setupModelEffortContext from '@packages/mica-builtin-commands/startup/model-effort-context/index.js';
import { ensureMachineIdentity, micaConfig } from '@packages/mica-config/index.js';
import { micaFetch } from '@packages/mica-common/networkProxy.js';
import { cloudSessionEnabled } from '@packages/mica-session/index.js';
import {
  serveLocalHostControl,
  type LocalHostControlPeer,
  type LocalHostControlServer,
} from '@packages/mica-session/localHostControl.js';
import { contextUsageMeta } from '@packages/mica-context/contextUsage.js';
import { VERSION_LABEL, resolveMicaHome } from '@packages/mica-config/brand.js';
import { SLOW_MS } from '@packages/mica-diagnostics/index.js';
import { micaMcp } from '@packages/mica-mcp/index.js';
import { micaPlugin } from '@packages/mica-plugin/index.js';
import type { PluginMaintenanceWindow } from '@packages/mica-plugin/index.js';
import {
  prepareImageForApi,
  readStoredSubagentTasks,
  storedSubagentTasksStamp,
  writeStoredSubagentTasks,
} from '@packages/mica-common/index.js';
import { micaSkills } from '@packages/mica-skills/index.js';
import type { AgentContentBlockParam, AgentQueryContent } from '@packages/mica-agent/index.js';
import {
  CODEX_ERROR_INTERNAL,
  CODEX_ERROR_INVALID_REQUEST,
  CODEX_ERROR_INVALID_PARAMS,
  CODEX_ERROR_METHOD_NOT_FOUND,
  CODEX_METHODS,
  CODEX_NOTIFICATIONS,
  MICA_ASK_NOTIFICATIONS,
  MICA_SESSION_STATE_NOTIFICATIONS,
  MICA_HOST_NOTIFICATIONS,
  MICA_METHODS,
  MICA_QUEUE_NOTIFICATIONS,
  MICA_SESSION_NOTIFICATIONS,
  MICA_TASK_NOTIFICATIONS,
  MICA_TURN_NOTIFICATIONS,
  MICA_CAPABILITY_NOTIFICATIONS,
  encodeCodexError,
  encodeCodexNotification,
  encodeCodexResponse,
  parseCodexLine,
  type CodexJsonRpcMessage,
  type CodexRequestId,
  type CodexThread,
  type CodexTurn,
  type CodexUserInput,
  type MicaHostAttachReplayEntry,
  type MicaHostMaintenance,
  type MicaQueueItem,
  type MicaTurnRetrying,
  type MicaTurnInput,
  type RuntimeInput,
} from '@packages/mica-runtime/index.js';
import { micaRuntime } from '@packages/mica-runtime/index.js';
import type { MicaRuntimePluginCapability } from '@packages/mica-runtime/codexProtocol.js';
import {
  cleanBackgroundTaskOutput,
  killBackgroundTask as killBackgroundTaskById,
  listBackgroundTasks,
  loadBackgroundTask,
  listActiveWaits,
  micaTools,
  readBackgroundTaskOutput,
  terminateCurrentBackgroundTasks,
} from '@packages/mica-tools/index.js';
import { AgentRuntime } from '../agent/AgentRuntime.js';
import { startDiagnostics, type DiagnosticsHandle } from '../diagnostics/index.js';
import { readAgentRuntimeConfig, type AgentRuntimeConfigOverride } from '../agent/AgentRuntimeConfig.js';
import { SubagentTaskManager } from '../agents/SubagentTaskManager.js';
import type { SubagentTaskRecord } from '../agents/SubagentTaskManager.js';
import {
  isOwnedBackgroundTask,
  projectBackgroundTask,
  projectBackgroundTasks,
  projectSubagentTaskDetail,
  projectSubagentTasks,
  projectWaitTasks,
} from './taskProjection.js';
export {
  isOwnedBackgroundTask,
  projectBackgroundTask,
  projectBackgroundTasks,
  projectSubagentTaskDetail,
  projectSubagentTasks,
  projectWaitTasks,
} from './taskProjection.js';
import {
  HeadlessTurnExecutor,
  REMOTE_TURN_MESSAGE,
  type HeadlessTurnEvent,
  type HeadlessTurnStartResult,
} from '../runtime/HeadlessTurnExecutor.js';
import { attachCodexProjector, type CodexProjector } from '../runtime/CodexProjector.js';
import { truncateHistoryBeforeUserMessage } from '../runtime/conversationHistory.js';
import { SessionController } from '../session/SessionController.js';
import { createHeadlessPluginHost, startAsSubmit } from '../headless/HeadlessPluginHost.js';
import { createPluginAskBroker } from '../headless/PluginAskBroker.js';
import { resolveRuntimeConfigOverride, type EffortAdjustment, type ResolvedRuntimeOverride } from './modelCatalog.js';
import { applyPluginSessionSettings, listPluginSessionSettings } from './pluginSessionSettings.js';
import { AppServerRequestQueue } from './appServerRequestQueue.js';
import { appServerFailureFields } from './appServerDiagnostics.js';
import { applySessionLaunchTags, hasLaunchMetadata } from '../session/sessionLaunchMetadata.js';

const CLOUD_TASK_STATE = 'builtin.subagent-tasks';
const CLOUD_TASK_STATE_VERSION = 1;
export function toCloudSubagentTaskRecord(task: SubagentTaskRecord): Record<string, unknown> {
  const { result: _result, timeline: _timeline, timeline_truncated: _timelineTruncated, activities: _activities, execution_pid: _pid, ...state } = task;
  // A cloud snapshot never owns an OS process. Mark a running definition as
  // ended so the manager's existing restore path turns it into a recoverable
  // failed task instead of presenting a permanently-running ghost.
  return {
    ...state,
    ...(task.prompt ? { prompt: task.prompt.slice(0, 1_500) } : {}),
    description: task.description.slice(0, 500),
    ...(task.error ? { error: task.error.slice(-1_000) } : {}),
    ...(task.status === 'running' ? { execution_pending: false } : {}),
  };
}
function cloudTaskRecords(agent: AgentRuntime): SubagentTaskRecord[] {
  const value = agent.getPluginState<{ version?: unknown; tasks?: unknown[] }>(CLOUD_TASK_STATE);
  if (!value || value.version !== CLOUD_TASK_STATE_VERSION || !Array.isArray(value.tasks)) return [];
  return value.tasks.filter((item): item is SubagentTaskRecord => {
    if (!item || typeof item !== 'object') return false;
    const task = item as Partial<SubagentTaskRecord>;
    return typeof task.id === 'string' && typeof task.description === 'string' && typeof task.started_at === 'string';
  });
}

export type AppServerOptions = {
  sessionId?: string;
  /** 新建会话时记录的父会话（侧栏据此嵌套）；resume 时以持久化元数据为准。 */
  parentSessionId?: string;
  cwd?: string;
  model?: string;
  variant?: string;
  role?: string;
  maxTurns?: number;
  title?: string;
  thread?: string;
  tags?: string[];
  mcpConfigPath?: string;
  strictMcpConfig?: boolean;
  mcpInitTimeoutMs?: number;
  thinking?: boolean;
  /** The attached client handles the ask notification and answer RPC. */
  askHost?: boolean;
  /**
   * The attached client renders session menus and forwards one action back
   * (`--session-menu-host`).
   *
   * Only opens the session-menu surface: plugins may register a handler and the
   * protocol forwards `pluginId + action`, but this does not make the process a
   * desktop host (no `desktop` identity, panels or desktop entries). Unlike
   * `--ask-host` it also has to name the thread: a remote client may drive more
   * than one session over its lifetime, so `mica/sessionMenu/run` must carry the
   * `threadId` it means and it has to be the one this process serves.
   */
  sessionMenuHost?: boolean;
};

/**
 * `mica app-server`: a per-session resident process exposing a Codex v2
 * app-server protocol subset over stdio (JSON-RPC style, one JSON object per
 * line, no `jsonrpc` field). The desktop app drives it with
 * `initialize`/`thread/start`/`turn/start`/`turn/steer`/`turn/interrupt` and
 * consumes v2 notifications (`turn/started`, `turn/completed`,
 * `item/agentMessage/delta`, `item/reasoning/textDelta`,
 * `item/commandExecution/outputDelta`, `thread/tokenUsage/updated`, ...).
 *
 * Holds the AgentRuntime, MCP connections and the shared HeadlessTurnExecutor
 * for the whole session lifetime, so repeated turns skip process startup,
 * session reload and MCP re-init. `turn/steer` maps to the executor's
 * after_iteration queue (iteration-boundary injection, matching every busy
 * Enter/Tab/Shift+Tab in the app); `turn/start` starts a fresh turn when idle.
 *
 * Exits when stdin closes or on SIGINT/SIGTERM.
 */
export async function runAppServer(options: AppServerOptions): Promise<void> {
  const requests = new AppServerRequestQueue();
  let stdoutClosed = false;
  const writeOutput = (text: string, callback?: () => void): boolean => {
    if (stdoutClosed || process.stdout.destroyed || process.stdout.writableEnded) return false;
    try {
      process.stdout.write(text, callback);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'EPIPE') {
        stdoutClosed = true;
        return false;
      }
      throw error;
    }
  };
  process.stdout.on('error', (error) => {
    if ((error as NodeJS.ErrnoException)?.code === 'EPIPE') stdoutClosed = true;
  });
  /**
   * 本机控制通道（桌面运行时连进来的 `mica/host/attach` 连接）。
   *
   * stdio 依然是主客户端（父进程 / subagent 插件）：只有它会 `shutdown` 进程。控制通道
   * 是**同一条会话的另一个客户端**——通知广播给所有连接，请求响应只回给发起的那一条；
   * 它断开只是少了一个观察者，不影响这一轮继续跑。
   */
  const controlPeers = new Set<LocalHostControlPeer>();
  type LineClient = { send(line: string): void | boolean; primary?: boolean };
  const primaryClient: LineClient = { send: (line) => writeOutput(line), primary: true };
  /**
   * 当前这一轮的通知日志：给中途附着上来的客户端重放用。
   *
   * 只记「这一轮从开始到现在的输出」，不落盘；相邻的正文 / 思考 / 工具输出增量合并成
   * 一条（否则一次长回复要留几千条记录）。整值快照类通知（任务快照、提问、维护窗口、
   * 队列、上下文占用）只保留最新一条，附在重放末尾。
   */
  type TurnJournalEntry = { method: string; params: unknown; emittedAtMs: number };
  const SNAPSHOT_NOTIFICATION_METHODS = new Set<string>([
    MICA_TASK_NOTIFICATIONS.backgroundTasksUpdated,
    MICA_TASK_NOTIFICATIONS.subagentTasksUpdated,
    MICA_TASK_NOTIFICATIONS.waitTasksUpdated,
    MICA_ASK_NOTIFICATIONS.updated,
    MICA_HOST_NOTIFICATIONS.maintenance,
    MICA_QUEUE_NOTIFICATIONS.changed,
    MICA_SESSION_NOTIFICATIONS.contextUpdated,
    MICA_CAPABILITY_NOTIFICATIONS.updated,
    'mica/sessionState/updated',
    'mica/pluginSettings/updated',
  ]);
  const DELTA_NOTIFICATION_METHODS: Record<string, string> = {
    'item/agentMessage/delta': 'delta',
    'item/reasoning/textDelta': 'delta',
    'item/commandExecution/outputDelta': 'delta',
  };
  const MAX_JOURNAL_ENTRIES = 4000;
  const MAX_JOURNAL_BYTES = 16 * 1024 * 1024;
  let turnJournal: TurnJournalEntry[] = [];
  let journalBytes = 0;
  let journalTruncated = false;
  let journalActive = false;
  let activeTurnPrompt = '';
  let activeTurnStartedAt: number | null = null;
  const stateNotifications = new Map<string, TurnJournalEntry>();

  const sameDeltaTarget = (
    method: string,
    left: Record<string, unknown>,
    right: Record<string, unknown>,
  ): boolean => {
    if (left.threadId !== right.threadId) return false;
    if (method === 'item/commandExecution/outputDelta') return left.itemId === right.itemId;
    return (left.micaAttemptId ?? null) === (right.micaAttemptId ?? null);
  };

  const recordTurnJournal = (method: string, params: unknown, emittedAtMs: number): void => {
    if (SNAPSHOT_NOTIFICATION_METHODS.has(method)) {
      stateNotifications.set(method, { method, params, emittedAtMs });
      return;
    }
    if (method === MICA_TURN_NOTIFICATIONS.input) {
      const value = (params ?? {}) as Record<string, unknown>;
      if (!journalActive) {
        turnJournal = [];
        journalBytes = 0;
        journalTruncated = false;
        journalActive = true;
        activeTurnPrompt = typeof value.text === 'string' ? value.text : '';
      }
      activeTurnStartedAt = emittedAtMs;
    } else if (method === CODEX_NOTIFICATIONS.turnStarted) {
      if (!journalActive) {
        turnJournal = [];
        journalBytes = 0;
        journalTruncated = false;
        journalActive = true;
      }
      activeTurnStartedAt = emittedAtMs;
    } else if (method === CODEX_NOTIFICATIONS.turnCompleted) {
      // 终态保留在这一轮的重放里，之后不再累积；下一条 turn/started 重新开一份。
    }
    if (!journalActive) return;
    const deltaField = DELTA_NOTIFICATION_METHODS[method];
    if (deltaField) {
      const previous = turnJournal.at(-1);
      const previousParams = previous?.params as Record<string, unknown> | undefined;
      if (
        previous &&
        previous.method === method &&
        previousParams &&
        sameDeltaTarget(method, previousParams, (params ?? {}) as Record<string, unknown>)
      ) {
        turnJournal[turnJournal.length - 1] = {
          method,
          params: {
            ...previousParams,
            [deltaField]: `${String(previousParams[deltaField] ?? '')}${String(
              ((params ?? {}) as Record<string, unknown>)[deltaField] ?? '',
            )}`,
          },
          emittedAtMs,
        };
        return;
      }
    }
    if (turnJournal.length >= MAX_JOURNAL_ENTRIES || journalBytes >= MAX_JOURNAL_BYTES) {
      journalTruncated = true;
      return;
    }
    turnJournal.push({ method, params, emittedAtMs });
    try {
      journalBytes += JSON.stringify(params).length;
    } catch {
      /* 不可序列化的载荷不该拖住通知 */
    }
    if (method === CODEX_NOTIFICATIONS.turnCompleted) journalActive = false;
  };

  const currentTurnReplay = (): MicaHostAttachReplayEntry[] => {
    const replay: MicaHostAttachReplayEntry[] = turnJournal.map((entry) => ({ ...entry }));
    // 整值快照：最新一条就是此刻的真相，放在重放末尾覆盖旧值。
    for (const [method, entry] of stateNotifications) {
      replay.push({ method, params: entry.params, emittedAtMs: entry.emittedAtMs });
    }
    const pending = executor?.pendingInputs ?? [];
    replay.push({
      method: MICA_QUEUE_NOTIFICATIONS.changed,
      params: { threadId: sessionId, pending: pending.map(inputToQueueItem) },
      emittedAtMs: Date.now(),
    });
    return replay;
  };

  const writeNotification = (method: string, params: unknown) => {
    const emittedAtMs = Date.now();
    const line = encodeCodexNotification(method, params, emittedAtMs);
    recordTurnJournal(method, params, emittedAtMs);
    writeOutput(line);
    for (const peer of controlPeers) {
      try {
        peer.send(line);
      } catch {
        /* 单个观察者出错不影响其余客户端 */
      }
    }
  };
  // 主循环（stdio 解析 → 请求队列）在初始化之后才接好；控制连接在此之前不会进来。
  let handleIncomingLine: (client: LineClient, line: string) => void = () => undefined;
  let controlHost: LocalHostControlServer | null = null;
  let controlHostSession = '';
  const closeControlHost = () => {
    if (!controlHost) return;
    const current = controlHost;
    controlHost = null;
    controlHostSession = '';
    controlPeers.clear();
    current.close();
  };
  /** 一轮开始时把自己的控制通道挂出去；轮次结束（executor idle）时收起。 */
  const ensureControlHost = () => {
    const target = sessionId || sessionController?.getCurrentSessionId() || '';
    if (!target) return;
    if (controlHost && controlHostSession === target) return;
    closeControlHost();
    const server = serveLocalHostControl(target, {
      onPeer: (peer) => {
        controlPeers.add(peer);
      },
      onLine: (peer, line) => {
        handleIncomingLine(peer, line);
      },
      onClose: (peer) => {
        controlPeers.delete(peer);
      },
    });
    controlHost = server;
    controlHostSession = target;
  };
  /**
   * 宿主占着会话（空闲压缩、轮内模型压缩）的开始 / 收尾，客户端据此排队这几秒里的发送。
   *
   * `active: false` 时只有原因：窗口的名字（`label`）属于「正在等的那件事」，收尾时
   * 再带一遍反而让客户端以为又开了一个窗口。
   */
  const announceMaintenance = (active: boolean, window?: PluginMaintenanceWindow) => {
    writeNotification(MICA_HOST_NOTIFICATIONS.maintenance, {
      threadId: sessionController?.getCurrentSessionId() ?? null,
      active,
      reason: window?.reason ?? 'compaction',
      ...(active && window?.label ? { label: window.label } : {}),
    } satisfies MicaHostMaintenance);
  };
  /**
   * 维护窗口的嵌套计数：只有第一层发 `active: true`、最后一层退出才发 `active: false`。
   *
   * 轮内模型压缩可能嵌在轮次之外的一次空闲维护里（也可能反过来），各自发一遍会让客户端
   * 在第一层退出时就补发排队消息，而内层其实还在压——那正是这个能力面要拦的事。
   * task 抛错也照常收尾：窗口不能因为压缩失败就一直开着。
   */
  let maintenanceDepth = 0;
  const runMaintenance = async <T>(window: PluginMaintenanceWindow, task: () => Promise<T>): Promise<T> => {
    const run = async () => {
      if (maintenanceDepth === 0) announceMaintenance(true, window);
      maintenanceDepth += 1;
      try {
        return await task();
      } finally {
        maintenanceDepth -= 1;
        if (maintenanceDepth === 0) announceMaintenance(false, window);
      }
    };
    return window.scope === 'input' ? run() : requests.withReadOnlyBypass(run);
  };
  /**
   * Non-fatal degradation (stale --dir, failed MCP init, stray rejection).
   * Never a Codex `error` notification: clients treat `error` as terminal for
   * the run, so the host would look crashed even though it keeps serving.
   */
  const writeWarning = (threadId: string, message: string) => {
    try {
      writeNotification(CODEX_NOTIFICATIONS.warning, {
        threadId,
        turnId: '',
        warning: { message },
      });
    } catch {
      // stdout may be gone at shutdown; the call site's console.error is the fallback.
    }
  };
  const disposeModelEffortContext = setupModelEffortContext();
  if (options.cwd) {
    try {
      process.chdir(resolve(options.cwd));
    } catch (error) {
      if (options.sessionMenuHost) throw error;
      // A stale/deleted --dir must not kill the whole host: surface the real
      // reason and keep serving from the current directory.
      const message = error instanceof Error ? error.message : String(error);
      console.error(message);
      writeWarning('', message);
    }
  }

  let agent: AgentRuntime | null = null;
  let sessionController: SessionController | null = null;
  let subagentTasks: SubagentTaskManager | null = null;
  let projector: CodexProjector | null = null;
  const clientRollbackCapabilities = new ClientRollbackNegotiation();
  // Only a particular accepted turn/start input may carry its model settings.
  // Weak keys also release requests that never reach a turn (recall/parse failure).
  const turnOverrides = new WeakMap<RuntimeInput, AgentRuntimeConfigOverride>();
  let executor: HeadlessTurnExecutor | null = null;
  let pluginHost: ReturnType<typeof createHeadlessPluginHost> | null = null;
  let mcpStarted = false;
  let mcpInitPromise: Promise<unknown> | null = null;
  let sessionId = '';
  let currentTurnId: string | null = null;
  /** 启动参数里的标题 / Thread / 标签：在会话身份稳定后应用，按 session id 幂等。 */
  let applyLaunchMetadata: () => Promise<void> = async () => {};
  /**
   * 客户端能在别处画会话菜单并转发动作（`--session-menu-host`，远程会话宿主用）。
   *
   * 与 `MICA_PLUGIN_DESKTOP_HOST` 无关：它只开出 `ctx.sessionMenu`，请求处理器据此
   * 要求菜单动作带上 `threadId`（同一个客户端手里可能有好几条会话）。
   */
  const sessionMenuHost = options.sessionMenuHost === true;
  let diagnostics: DiagnosticsHandle | null = null;
  let taskSnapshotTimer: NodeJS.Timeout | null = null;
  // Assigned inside the try block once the host state exists; the request
  // handlers (kill/output) call it to push an immediate snapshot after a
  // mutation instead of waiting for the 1s interval.
  let pushTaskSnapshots: () => void = () => {};

  const cleanup = async (): Promise<void> => {
    if (taskSnapshotTimer) {
      clearInterval(taskSnapshotTimer);
      taskSnapshotTimer = null;
    }
    closeControlHost();
    executor?.abort();
    projector?.dispose();
    await Promise.all([
      // 退出前先把会话租约交还。轮次的 finalizer 可能还没跑到 release（卡在模型请求或
      // 一次慢 checkpoint 上），不主动释放的话云端租约要等 TTL（30s）过期才消失，这段
      // 时间里下一次发送会拿到 lease_conflict，被报成「该会话正在另一个窗口或终端运行」。
      // 这一步不等在途写盘，且有上限：网络慢也不会拖住退出。
      cleanupTask(
        'release session leases',
        () => sessionController?.releaseHeldTurnLeases() ?? Promise.resolve(),
        4_000,
      ),
      cleanupTask('stop subagents', () => subagentTasks?.stop()),
      cleanupTask('stop background tools', () =>
        terminateCurrentBackgroundTasks({ signal: 'SIGTERM', forceAfterMs: 1500 }),
      ),
      ...(mcpStarted ? [cleanupTask('shut down MCP', () => micaMcp.shutdown(), 5000)] : []),
    ]);
    if (pluginHost) {
      await cleanupTask('stop headless plugins', () => pluginHost!.emitRuntimeStop());
      // 比默认的 2s 宽：插件收尾可能要等子进程退出（subagent 子进程一路降到 SIGKILL），
      // 2s 会在子进程还没死的时候切断，留下没人收的孤儿进程。正常情况几十毫秒就返回。
      await cleanupTask('dispose headless plugins', () => pluginHost!.dispose(), 6_000);
    }
    disposeModelEffortContext();
  };

  const exit = async (code: number): Promise<never> => {
    await cleanup();
    diagnostics?.stop(`exit ${code}`);
    // Flush stdout/stderr before exiting: a bare process.exit(1) right after
    // console.error can drop the buffered reason, leaving the app with only
    // "mica 进程已退出（code 1）" and no explanation.
    await Promise.all([
      new Promise<void>((resolveFlush) => {
        if (!writeOutput('', resolveFlush)) resolveFlush();
      }),
      new Promise<void>((resolveFlush) => process.stderr.write('', () => resolveFlush())),
    ]);
    process.exit(code);
  };

  // 会话宿主的现场：和桌面运行时的诊断日志落在同一个目录、同一套 JSONL。
  // 每个宿主自报一条内存（`--session` 就是它的会话 id），父进程那侧的运行时不重复算它。
  diagnostics = startDiagnostics({
    host: 'app-server',
    describe: () => ({ session: sessionId || undefined, turn: currentTurnId || undefined }),
  });

  // 档位要读模型的真实档位，而 models.dev 的磁盘缓存是异步读的：先把元数据等就位，
  // 再解析 effort。否则「只存在于缓存、不在随包种子里」的模型（刚接入的网关模型就是
  // 这种）会被判成没有档位，整个 host 起不来，用户看到一条永远发不出去的消息。
  const startupModel = resolveRuntimeConfigOverride(micaConfig.get(), options.model).model ?? micaConfig.get().model;
  await ensureChatHostModelRule(startupModel ?? '', providerHintForModel(startupModel));
  const runtimeOverride = resolveRuntimeConfigOverride(micaConfig.get(), options.model, options.variant, {
    effortPolicy: 'clamp',
  });
  if (runtimeOverride.effortAdjustment) {
    // --variant 来自桌面端 spawn 时带的 override，不是用户手打的命令行参数：
    // 收敛档位并提示，而不是拒绝启动（strict 只留给 mica exec）。
    writeWarning('', describeEffortAdjustment(startupModel ?? '', runtimeOverride.effortAdjustment));
  }

  try {
    const initialModel = runtimeOverride.model ?? micaConfig.get().model;
    await ensureChatHostModelRule(initialModel, providerHintForModel(initialModel));
    micaConfig.resetSessionModelDefaults();

    const hooks = new micaPlugin.HookRegistry();
    agent = new AgentRuntime(runtimeOverride, hooks);
    sessionController = new SessionController({
      agent,
      ...(sessionMenuHost && options.cwd
        ? {
            boundWorkspace: { cwd: process.cwd(), machineId: ensureMachineIdentity().id },
          }
        : {}),
      config: { apply() {} },
      ui: {
        contextSaved(_agent, session) {
          writeNotification(MICA_SESSION_NOTIFICATIONS.contextUpdated, {
            threadId: session.id,
            revision: session.revision,
            ...contextUsageMeta(session.snapshot),
          });
        },
        restore() {
          // Chat host has no interactive UI to restore.
        },
      },
    });
    // `--parent` 只在新建会话时有意义：resume 的父会话以文件里记录的那条为准，
    // 用启动参数覆盖它会把一条老会话的来历悄悄改掉。
    if (!options.sessionId && options.parentSessionId) {
      sessionController.startNewSession({ parentSessionId: options.parentSessionId });
    }
    subagentTasks = new SubagentTaskManager({
      readRestoredTasks: (owner) =>
        owner !== agent || !sessionId
          ? []
          : cloudSessionEnabled()
            ? cloudTaskRecords(owner)
            : readStoredSubagentTasks(sessionId),
      // 快照每秒推一次：任务记录没变就别重新解析一遍（每份最多 200k 字符）。
      readRestoredStamp: (owner) =>
        sessionId && owner === agent
          ? cloudSessionEnabled()
            ? JSON.stringify(agent.getPluginState(CLOUD_TASK_STATE) ?? null)
            : storedSubagentTasksStamp(sessionId)
          : '',
      onChange: (task, owner) => {
        if (!sessionId || owner !== agent) return;
        if (cloudSessionEnabled()) {
          const tasks = cloudTaskRecords(owner).filter((item) => item.id !== task.id);
          tasks.push(task);
          // pluginState has a fixed per-plugin quota; retain the newest
          // recoverable definitions rather than allowing a task farm to make
          // the whole session snapshot unsaveable.
          tasks.splice(0, Math.max(0, tasks.length - 24));
          agent.setPluginState(CLOUD_TASK_STATE, {
            version: CLOUD_TASK_STATE_VERSION,
            tasks: tasks.map(toCloudSubagentTaskRecord),
          });
          // CloudStore stages the regular checkpoint/codec envelope. Do not
          // introduce a second task-specific persistence path.
          void sessionController?.saveCurrentAsync({ allowEmpty: true }).catch(() => undefined);
        } else writeStoredSubagentTasks(sessionId, [task]);
      },
    });

    if (options.sessionId) {
      let resumed: { ok: true } | { ok: false; message?: string };
      try {
        resumed = await sessionController.resumeAsync(options.sessionId);
      } catch (error) {
        // resumeLoaded can throw (e.g. snapshot/provider config issues) instead
        // of returning { ok: false }. Degrade to a fresh session with the real
        // reason surfaced, never exit(1) with a bare code.
        const message = error instanceof Error ? error.message : String(error);
        writeNotification(CODEX_NOTIFICATIONS.error, {
          error: { message },
          willRetry: false,
          threadId: options.sessionId,
          turnId: '',
        });
        console.error(message);
        options.sessionId = undefined;
        resumed = { ok: false, message };
      }
      if (!resumed.ok) {
        writeNotification(CODEX_NOTIFICATIONS.error, {
          error: { message: resumed.message ?? `No conversation found with session ID: ${options.sessionId}` },
          willRetry: false,
          threadId: options.sessionId,
          turnId: '',
        });
        console.error(resumed.message ?? `No conversation found with session ID: ${options.sessionId}`);
        // Degrade to a fresh session instead of killing the host: the client
        // sees the error notification above and can keep chatting.
        options.sessionId = undefined;
      }
      if (resumed.ok) {
        await ensureChatHostModelRule(
          runtimeOverride.model ?? agent.config.model,
          providerHintForModel(runtimeOverride.model) ?? agent.config.provider,
        );
        // A --model/--variant override must take priority over the session
        // snapshot's provider/model/effort. Without this, resume discards the
        // CLI override (the agent reloaded config from the snapshot inside
        // resume), so `--model deepseek/deepseek-v4-flash` is silently ignored
        // when resuming a session. Mirrors runExec's hasRuntimeOverride check.
        agent.configureForRun(
          hasRuntimeOverride(runtimeOverride)
            ? runtimeOverride
            : {
                providerId: agent.config.provider.id,
                model: agent.config.model,
                effort: agent.config.effort,
              },
          true,
        );
      }
    }
    if (options.role) {
      // 角色文件被删掉不该让宿主起不来：这是宿主，不是一次性命令。降级成
      // 默认角色 + 一条 warning，与 applyRoleOverride（turn/start 路径）和
      // resume 的角色回退同一策略。不接住的话 `subagent_drive({ role })` 写错
      // 一个名字就得到「app-server 已退出（code 1）」，看不出是角色的问题。
      try {
        agent.setRole(options.role);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        console.error(`Failed to apply --role ${options.role}: ${detail}`);
        writeWarning(
          sessionController.getCurrentSessionId() ?? '',
          `角色 "${options.role}" 无法应用（${detail}），已沿用默认角色。`,
        );
      }
    }

    sessionId = sessionController.getCurrentSessionId();
    subagentTasks.restore(
      cloudSessionEnabled() ? cloudTaskRecords(agent) : readStoredSubagentTasks(sessionId),
      agent,
    );

    // MCP 初始化与 host ready 解耦：交互模式是 UI 先渲染、MCP 插件在
    // runtime:start 后台连接，app-server 之前却把 `await micaMcp.init()` 放在
    // ready 路径上，慢 MCP 会把整个 host 就绪卡住。改成后台初始化后 host 立即
    // 发出首帧快照（可服务），turn/start 开始前才等待 mcpReady——用户打字到
    // 发送之间的间隔通常已覆盖 MCP 初始化，首轮感知延迟接近零。
    // init 失败降级：记录 stderr + 发 warning 通知，host 继续服务（无 MCP 工具），
    // 与交互模式 mcp.mjs 的"初始化失败只报错不崩溃"语义一致，不 exit(1)。
    // 单台 server 连接/超时失败不会走到这里（micaMcp.init 内部 markFailed 后返回），
    // 这里只覆盖配置读取失败等整层失败。
    mcpStarted = true;
    mcpInitPromise = micaMcp
      .init({
        ...(options.mcpConfigPath ? { configPath: resolve(options.mcpConfigPath) } : {}),
        strict: options.strictMcpConfig === true,
        initTimeoutMs: options.mcpInitTimeoutMs,
        parallel: true,
      })
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`MCP init failed: ${message}`);
        writeWarning(sessionId, `MCP init failed: ${message}`);
      });

    /**
     * Start a turn's protocol lifecycle: allocate the turn id, attach a fresh
     * projector (turn deltas are scoped to one turn) and emit turn/started.
     * Driven by the executor's `turn:start` event, not by the turn/start
     * request, so turns the host drains from its own queue (plugin after_turn
     * inputs, leftovers of an aborted turn) get the same lifecycle instead of
     * running invisibly while the client still believes it is idle.
     */
    const beginTurn = (input: RuntimeInput): string => {
      const turnId = randomUUID();
      currentTurnId = turnId;
      projector?.dispose();
      projector = attachTurnProjector(
        agent!,
        writeNotification,
        {
          threadId: sessionId,
          turnId,
          cwd: process.cwd(),
          thinking: options.thinking === true,
        },
        clientRollbackCapabilities,
        input,
      );
      writeNotification(CODEX_NOTIFICATIONS.turnStarted, {
        threadId: sessionId,
        turn: turnSnapshot(turnId, 'inProgress'),
      });
      return turnId;
    };
    const endTurn = () => {
      currentTurnId = null;
      projector?.dispose();
      projector = null;
    };

    executor = new HeadlessTurnExecutor({
      agent,
      sessionController,
      subagentTasks,
      maxTurns: options.maxTurns,
      applyInputSettings: (input) => {
        const override = turnOverrides.get(input);
        if (!override) return;
        turnOverrides.delete(input);
        agent!.configureForRun(override, true);
      },
      onEvent: (event) => {
        // turn/start reports queued inputs as an error. Discard the association
        // as soon as queueing is observed, before an active turn can drain it.
        if (event.type === 'queued') turnOverrides.delete(event.input);
        if (event.type === 'turn:start') {
          activeTurnPrompt = displayInputText(event.input);
          ensureControlHost();
        }
        if (event.type === 'turn:finish') projector?.completeAgentMessage();
        handleTurnEvent(writeNotification, event, sessionId, {
          beginTurn,
          getTurnId: () => currentTurnId,
          endTurn,
        });
      },
      // 轮次全部跑完（含排队输入）：收起控制通道。桌面那条连接随之关闭，会话回到
      // 普通空闲状态——下一次发送由桌面自己起宿主接管。
      onIdle: () => closeControlHost(),
    });
    // 插件的「问用户一个问题」：只有这个宿主能把问题推给页面、并从页面收回答案。
    // 等待期间在会话快照上标一句「在等你选」，侧栏据此提醒——即使会话没被打开。
    const pluginAsks = createPluginAskBroker({
      notify: (snapshot) => writeNotification(MICA_ASK_NOTIFICATIONS.updated, snapshot),
      markWaiting: (summary) => sessionController!.setAwaitingInput(summary),
      threadId: () => sessionId || null,
    });
    // A command-line capability applies to this connection. Child app-servers require their own client.
    const desktopHost = process.env.MICA_PLUGIN_DESKTOP_HOST === '1';
    // 定时任务这类无人值守的一轮没有页面能回答问题：即使由桌面端 spawn，
    // 也不要把 `ctx.ask` 打开，否则 ask 插件会等到超时才继续。
    const unattended = process.env.MICA_PLUGIN_UNATTENDED === '1';
    const askHost = !unattended && (desktopHost || options.askHost === true);
    pluginHost = createHeadlessPluginHost({
      runtimeOverride,
      hooks,
      agent,
      sessionController,
      subagentTasks,
      asks: askHost ? pluginAsks : undefined,
      onQueueChanged: (pending) => {
        const change = turnEventToQueueNotification({ type: 'queue:changed', pending }, sessionId);
        if (change) writeNotification(change.method, change.params);
      },
      onNotice: (notice, noticeOptions) => {
        writeNotification(MICA_SESSION_NOTIFICATIONS.noticeUpdated, {
          threadId: sessionController!.getCurrentSessionId(),
          notice,
          replace: noticeOptions.replace === true,
          noticeIndex: noticeOptions.noticeIndex,
        });
      },
      // 桌面端的运行时 spawn 这个进程时会带上标记（见 apps/desktop/src/host/chat.js）。
      // 插件据此决定自己要不要提供只有桌面页面能兑现的能力。
      desktopHost,
      // 会话菜单的另一半宿主：远程会话宿主能画菜单、能转发动作，但不是桌面端。桌面宿主
      // 天然也有这一面（同一张登记表，旧插件仍走 `ctx.desktop.sessionMenu()`）。
      sessionMenuHost,
      // 桌面端常驻宿主：装上 `$MICA_HOME/plugins` 里的用户插件（面板、桌面入口都靠它）。
      loadUserPlugins: true,
      isBusy: () => executor!.isBusy,
      // 用户在输入框敲字时插件可能要提前改一次会话（例如压缩）。Executor 负责
      // 「现在能不能写」：轮次中、别的进程持锁、或者刚好有人按了发送都返回 busy。
      runIdleTask: (task, busy) =>
        executor!.runIdleMaintenance(async () => {
          // 压缩期间仍可响应只读面板，但会话写操作必须保持串行。动手之前先说一声，
          // 客户端将发送留在可见、可撤回的队列里，active:false 之后才补发。
          return runMaintenance({ reason: 'compaction', label: '压缩' }, async () => {
            const outcome = await task();

            // 轮次之外改掉的历史没有对应的 Codex 事件，客户端会一直显示旧记录（压缩后的
            // 工具结果、插件随压缩写的 notice 都看不到）。复用「历史被替换」这条通知重载
            // ——排在 active:false 之前，页面先换上压缩后的记录，再把排队那条发过来。
            if ((outcome as { status?: string } | null)?.status === 'applied') {
              writeNotification(MICA_SESSION_NOTIFICATIONS.historyReplaced, {
                threadId: sessionController!.getCurrentSessionId(),
              });
            }

            return outcome;
          });
        }, busy),
      // 迟到的插件 notice（长回复摘要这类轮次结束后才回来的结果）在云端没有租约可借：
      // 和压缩共用同一套空闲写入路径，但不带压缩的维护窗口与历史重载通知。
      runIdleWrite: (task, busy) => executor!.runIdleMaintenance(task, busy),
      // 插件自己的耗时任务（`ctx.agent.withMaintenance`）同样占住会话：它是异步的，
      // 宿主这段时间读得到 stdin，用户的发送会直接 steer 进正在跑的这一轮——正好被塞进
      // 正在重写的历史里。开窗口让客户端把这几秒的发送留在排队行，做完再补发。
      runMaintenance,
      submit: (inputText, submitOptions) =>
        startAsSubmit((input, gate) => executor!.start(input, gate), inputText, submitOptions),
    });
    executor.attachPluginLayer({
      hooks: pluginHost.hooks,
      host: pluginHost,
      queue: pluginHost.queue,
      getConversationMessages: pluginHost.getConversationMessages,
      notices: pluginHost.notices,
    });
    await pluginHost.emitRuntimeStart();
    const launchMetadata = {
      title: options.title?.trim() || undefined,
      thread: options.thread?.trim() || undefined,
      tags: options.tags?.map((tag) => tag.trim()).filter(Boolean) ?? [],
    };
    let launchAppliedSessionId: string | null = null;
    applyLaunchMetadata = async () => {
      const currentSessionId = sessionController!.getCurrentSessionId();
      if (launchAppliedSessionId === currentSessionId) return;
      if (!hasLaunchMetadata(launchMetadata)) {
        launchAppliedSessionId = currentSessionId;
        return;
      }
      // 标题 / Thread 绑定通过 writeCurrentAsync 写入：云端会先取租约、对齐最新快照，
      // 否则刚改的内存状态会被随后的 refresh 覆盖；本地则直接落盘。
      // 新建的空会话也要立刻有标题/Thread 绑定（侧栏和下一次附着才看得到）。
      if (launchMetadata.title || launchMetadata.thread) {
        await sessionController!.writeCurrentAsync(async () => {
          if (launchMetadata.thread) {
            await pluginHost!.applySessionLaunch({ thread: launchMetadata.thread });
          }
          if (launchMetadata.title) {
            sessionController!.renameCurrent(launchMetadata.title, { source: 'manual' });
          }
          sessionController!.saveCurrent({ allowEmpty: true });
        });
      }
      if (launchMetadata.tags.length > 0) {
        await applySessionLaunchTags({ sessionId: currentSessionId, tags: launchMetadata.tags });
      }
      launchAppliedSessionId = currentSessionId;
    };
    // 恢复的会话身份一开始就固定了，启动时即可应用；新建会话要等 thread/start 或
    // turn/start，避免在客户端仍可能用 parentSessionId 改会话 id 之前就占住草稿。
    if (options.sessionId) await applyLaunchMetadata();

    // Long-lived host state that outlives a single turn: background shell tasks
    // and running subagents (including `run_in_background` ones still active
    // after the parent turn finished). The Codex protocol has no event for
    // either, so push change-driven snapshots so the desktop app can render the
    // same task rows above the composer as the CLI shows above its input.
    let lastBackgroundTasksKey = '';
    let lastSubagentTasksKey = '';
    let lastWaitTasksKey = '';
    pushTaskSnapshots = () => {
      if (!agent || !subagentTasks) return;
      const backgroundTasks = projectBackgroundTasks(
        listBackgroundTasks({ status: 'all' }).filter((task) => isOwnedBackgroundTask(task, agent!.taskOwnerId)),
      );
      const backgroundKey = JSON.stringify(backgroundTasks);
      if (backgroundKey !== lastBackgroundTasksKey) {
        lastBackgroundTasksKey = backgroundKey;
        writeNotification(MICA_TASK_NOTIFICATIONS.backgroundTasksUpdated, {
          threadId: sessionId,
          tasks: backgroundTasks,
        });
      }
      const subagentItems = projectSubagentTasks(subagentTasks.list(agent));
      const subagentKey = JSON.stringify(subagentItems);
      if (subagentKey !== lastSubagentTasksKey) {
        lastSubagentTasksKey = subagentKey;
        writeNotification(MICA_TASK_NOTIFICATIONS.subagentTasksUpdated, {
          threadId: sessionId,
          tasks: subagentItems,
        });
      }
      const waitItems = projectWaitTasks(listActiveWaits());
      const waitKey = JSON.stringify(waitItems);
      if (waitKey !== lastWaitTasksKey) {
        lastWaitTasksKey = waitKey;
        writeNotification(MICA_TASK_NOTIFICATIONS.waitTasksUpdated, {
          threadId: sessionId,
          tasks: waitItems,
        });
      }
    };
    pushTaskSnapshots();
    taskSnapshotTimer = setInterval(pushTaskSnapshots, 1000);
    taskSnapshotTimer.unref?.();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeNotification(CODEX_NOTIFICATIONS.error, {
      error: { message },
      willRetry: false,
      threadId: sessionId || '',
      turnId: '',
    });
    console.error(message);
    await exit(1);
  }

  process.once('SIGINT', () => void exit(0));
  process.once('SIGTERM', () => void exit(0));
  process.once('SIGHUP', () => void exit(0));

  // Guard the long-lived host against silent crashes: an unhandled rejection
  // (e.g. a stray provider/tool promise) must surface to the client instead of
  // exiting with a bare code 1 that the app reports as
  // "mica 进程已退出（code 1）" with no reason. It is non-fatal (the host keeps
  // serving), so it is a warning: an `error` notification would make clients
  // end the run. Uncaught exceptions still terminate after the notification so
  // corrupted state cannot keep serving.
  process.on('unhandledRejection', (reason) => {
    const message = reason instanceof Error ? reason.message : String(reason);
    console.error(`Unhandled rejection: ${message}`);
    diagnostics?.log.error('unhandledRejection', { error: reason, session: sessionId || undefined });
    writeWarning(sessionId, `Unhandled rejection: ${message}`);
  });
  process.on('uncaughtException', (error) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Uncaught exception: ${message}`, error instanceof Error ? (error.stack ?? '') : '');
    // 进程马上要退：这条是「为什么死的」唯一的落盘线索（stderr 由父进程兜着，但会随
    // 进程一起丢——桌面端只保留最后 32KB 在内存里）。
    diagnostics?.log.error('uncaughtException', { error, session: sessionId || undefined });
    diagnostics?.stop('uncaughtException');
    try {
      writeNotification(CODEX_NOTIFICATIONS.error, {
        error: { message: `Uncaught exception: ${message}` },
        willRetry: false,
        threadId: sessionId,
        turnId: currentTurnId ?? '',
      });
    } catch {
      // ignore
    }
    void exit(1);
  });

  const slowRequestAt = new Map<string, number>();
  let primaryShutdownRequested = false;
  handleIncomingLine = (client: LineClient, line: string) => {
    if (!line.trim()) return;
    let message: CodexJsonRpcMessage | undefined;
    try {
      message = parseCodexLine(line);
    } catch {
      client.send(encodeCodexError(-32700, CODEX_ERROR_INVALID_REQUEST, 'Parse error'));
      return;
    }
    if (!message) {
      client.send(encodeCodexError(-32700, CODEX_ERROR_INVALID_REQUEST, 'Parse error'));
      return;
    }
    if ('id' in message && 'result' in message) return; // client response
    if ('id' in message && 'error' in message) return; // client error
    if (!('method' in message)) return;
    if (!('id' in message)) {
      // Client notification (`initialized`); no handshake gate is enforced, so
      // only the primary (stdio) client's `shutdown` matters here. A control
      // channel observer disconnecting never ends the host.
      if (message.method === 'shutdown' && client.primary) primaryShutdownRequested = true;
      return;
    }
    const id = message.id as CodexRequestId;
    const method = message.method;
    const params = (message.params ?? {}) as Record<string, unknown>;
    const receivedAt = performance.now();
    const respond = (result: unknown) => {
      try {
        client.send(encodeCodexResponse(id, result));
      } catch {
        /* client went away */
      }
    };
    const respondError = (code: number, errorMessage: string, data?: unknown) => {
      try {
        client.send(encodeCodexError(id, code, errorMessage, data));
      } catch {
        /* client went away */
      }
    };
    // Parsing must keep going while a maintenance operation awaits external work.
    // The queue preserves mutation order; only this read-only method can bypass it.
    void requests
      .enqueue(
        async () => {
          const startedAt = performance.now();
          try {
            await handleCodexRequest(id, method, params, {
              agent: agent!,
              sessionController: sessionController!,
              plugins: pluginHost?.plugins,
              panels: pluginHost?.panels,
              sessionMenus: pluginHost?.sessionMenus,
              sessionMenuHost,
              asks: pluginHost?.asks ?? undefined,
              events: pluginHost?.events,
              configDir: resolveMicaHome(),
              subagentTasks: subagentTasks!,
              refreshTaskSnapshots: () => pushTaskSnapshots(),
              runtimeOverride,
              executor: executor!,
              mcpReady: mcpInitPromise ?? Promise.resolve(),
              ...(options.mcpConfigPath ? { mcpConfigPath: resolve(options.mcpConfigPath) } : {}),
              // 用 getter 读外层变量：thread/start 或 thread/resume 会切换会话 id，
              // 同一请求上下文里后续的 threadSnapshot / 校验必须看到新 id，而不是请求开始时
              // 那一份快照（否则带 parentSessionId 的 thread/start 返回旧草稿 id）。
              get sessionId() {
                return sessionId;
              },
              setSessionId: (nextSessionId) => {
                if (sessionId !== nextSessionId) clientRollbackCapabilities.reset();
                sessionId = nextSessionId;
              },
              getCurrentTurnId: () => currentTurnId,
              applyLaunchMetadata,
              attachSnapshot: () => ({
                prompt: activeTurnPrompt || null,
                startedAt: activeTurnStartedAt,
                replay: currentTurnReplay(),
                ...(journalTruncated ? { truncated: true } : {}),
              }),
              clientRollbackCapabilities,
              turnOverrides,
              writeNotification,
              writeResponse: respond,
              writeError: (code, errorMessage, data) => {
                diagnostics?.log.warn('request.failed', appServerFailureFields(method, randomUUID(), code));
                respondError(code, errorMessage, data);
              },
              warn: (warningMessage) => writeWarning(sessionId, warningMessage),
            });
          } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            diagnostics?.log.warn(
              'request.failed',
              appServerFailureFields(method, randomUUID(), CODEX_ERROR_INTERNAL, error),
            );
            respondError(CODEX_ERROR_INTERNAL, errorMessage);
          } finally {
            const finishedAt = performance.now();
            if (
              (method === MICA_METHODS.pluginPanelView || method === MICA_METHODS.pluginSessionMenuRun) &&
              finishedAt - receivedAt >= SLOW_MS &&
              finishedAt - (slowRequestAt.get(method) ?? -Infinity) >= 10_000
            ) {
              slowRequestAt.set(method, finishedAt);
              diagnostics?.log.warn('request.slow', {
                method,
                pid: process.pid,
                session: sessionId || undefined,
                plugin: typeof params.pluginId === 'string' ? params.pluginId.slice(0, 128) : undefined,
                queueMs: Math.round(startedAt - receivedAt),
                executionMs: Math.round(finishedAt - startedAt),
              });
            }
          }
        },
        { readOnly: method === MICA_METHODS.pluginPanelView },
      )
      .catch(() => {
        // stdout may already be closed. Do not turn a response write failure into
        // an unhandled rejection while accepted requests are being drained.
      });
  };
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    handleIncomingLine(primaryClient, line);
    if (primaryShutdownRequested) break;
  }

  // `shutdown` 通知或 stdin 关闭（桌面端关了页签 / 退了应用）：先中止在跑的一轮并交还
  // 租约，再 drain 在途请求——drain 可能等很久（例如卡住的维护任务），租约不能排在它后面。
  closeControlHost();
  executor?.abort();
  await cleanupTask(
    'release session leases',
    () => sessionController?.releaseHeldTurnLeases() ?? Promise.resolve(),
    4_000,
  );
  await requests.drain();
  await exit(0);
}

type HostContext = {
  agent: AgentRuntime;
  sessionController: SessionController;
  /** 插件表：会话设置这类「按插件声明渲染」的界面要按清单列出字段。 */
  plugins?: import('@packages/mica-plugin/index.js').PluginManager;
  /**
   * 对话右侧面板的登记表（只有桌面宿主才有）。协议层按 pluginId 取视图、转发动作——
   * 具体插件长什么样、有哪些按钮，全在插件自己的处理器里。
   */
  panels?: import('@packages/mica-plugin/index.js').PluginPanelRegistry;
  /**
   * 会话右键菜单动作的登记表（只有桌面宿主才有）。协议层按 pluginId 转发一次动作，
   * 结果里的剪贴板内容交回页面去写。
   */
  sessionMenus?: import('@packages/mica-plugin/index.js').PluginSessionMenuRegistry;
  /**
   * 这个宿主是不是「能在别处画会话菜单」的宿主（`--session-menu-host`）。
   *
   * 只用来收紧协议：这类宿主一次服务一条会话，但客户端手里可能同时有几条，所以菜单
   * 动作必须指名 `threadId`；桌面端不带（侧栏右键时常还没绑到页签上）。
   */
  sessionMenuHost?: boolean;
  /**
   * 插件的一次提问（`ctx.ask`）在这里等着被回答。
   *
   * 只有桌面宿主提供：`mica/ask/updated` 推给页面、`mica/ask/answer` 从页面回来，
   * 两条腿都在这一层。
   */
  asks?: import('../headless/PluginAskBroker.js').PluginAskHost;
  /** 插件设置的落盘目录，读全局默认值用（缺了只能读到字段默认值）。 */
  configDir?: string;
  /**
   * 插件看到的那条运行期事件总线。协议层把客户端信号（`mica/input/activity`）
   * 翻译成事件，插件订阅同一条总线决定自己的动作。
   */
  events?: import('@packages/mica-runtime/index.js').RuntimeEventBus;
  /** Live subagent task manager: the desktop detail modal reads records here. */
  subagentTasks: SubagentTaskManager;
  /** Push a fresh background/subagent snapshot after a task mutation. */
  refreshTaskSnapshots: () => void;
  runtimeOverride: AgentRuntimeConfigOverride;
  executor: HeadlessTurnExecutor;
  /** Resolves once the background MCP init finished (never rejects). */
  mcpReady: Promise<unknown>;
  /**
   * 会话级的 `--mcp-config` 路径（桌面端把受控浏览器 / 终端按会话挂进来）。
   * 能力目录要据此列出这些 server：它们不在用户的配置文档里。
   */
  mcpConfigPath?: string;
  sessionId: string;
  setSessionId: (sessionId: string) => void;
  getCurrentTurnId: () => string | null;
  /** 应用启动参数里的标题 / Thread / 标签（幂等；新建会话由首个 thread/start 或 turn/start 触发）。 */
  applyLaunchMetadata?: () => Promise<void>;
  /**
   * 当前这一轮的起始信息与通知重放（`mica/host/attach` 用）。
   *
   * 常驻宿主在开轮时开始累积、轮次结束时收尾；没有提供时（测试里的轻量 host）附着
   * 只回线程快照、不带重放。
   */
  attachSnapshot?: () => {
    prompt: string | null;
    startedAt: number | null;
    replay: MicaHostAttachReplayEntry[];
    truncated?: boolean;
  };
  clientRollbackCapabilities: ClientRollbackNegotiation;
  turnOverrides: WeakMap<RuntimeInput, AgentRuntimeConfigOverride>;
  writeNotification: (method: string, params: unknown) => void;
  writeResponse: (result: unknown) => void;
  writeError: (code: number, message: string, data?: unknown) => void;
  /** 非致命降级提示（host 继续服务），渲染层显示成一条 warn notice。 */
  warn: (message: string) => void;
};

type RollbackCapabilities = { textRollback: boolean; thinkingRollback: boolean };

/**
 * An explicit turn supplies capabilities for that turn and later host-initiated
 * turns. Associate them with its input until turn:start: a plugin can start a
 * different turn while the request is awaiting an input guard or idle task.
 * Rejected requests must not change the capabilities inherited by that turn.
 */
export class ClientRollbackNegotiation {
  private inherited: RollbackCapabilities = { textRollback: false, thinkingRollback: false };
  private readonly pending = new Map<RuntimeInput, RollbackCapabilities>();

  async withRequest<T>(input: RuntimeInput, params: Record<string, unknown>, start: () => Promise<T>): Promise<T> {
    this.pending.set(input, {
      textRollback: params.micaTextRollback === true,
      thinkingRollback: params.micaThinkingRollback === true,
    });
    try {
      return await start();
    } finally {
      this.pending.delete(input);
    }
  }

  forTurn(input: RuntimeInput): RollbackCapabilities {
    const declared = this.pending.get(input);
    if (declared) {
      this.inherited = declared;
      this.pending.delete(input);
    }
    return this.inherited;
  }

  reset(): void {
    this.inherited = { textRollback: false, thinkingRollback: false };
    this.pending.clear();
  }
}

export function attachTurnProjector(
  agent: AgentRuntime,
  writeNotification: (method: string, params: unknown) => void,
  context: Omit<Parameters<typeof attachCodexProjector>[2], 'textRollback' | 'thinkingRollback'>,
  capabilities: ClientRollbackNegotiation,
  input: RuntimeInput,
): CodexProjector {
  return attachCodexProjector(agent, writeNotification, { ...context, ...capabilities.forTurn(input) });
}

function threadSnapshot(ctx: HostContext, model: string): CodexThread {
  const cwd = process.cwd();
  return {
    id: ctx.sessionId,
    status: ctx.executor.isBusy ? { active: { activeFlags: [] } } : 'idle',
    cwd,
    createdAt: Math.floor(Date.now() / 1000),
    updatedAt: Math.floor(Date.now() / 1000),
    recencyAt: null,
    cliVersion: 'mica',
    source: 'cli',
    modelProvider: ctx.agent.config.provider.id,
    model,
    name: ctx.sessionController.getCurrentTitle(),
  };
}

function turnSnapshot(turnId: string, status: CodexTurn['status'], error?: string | null): CodexTurn {
  return {
    id: turnId,
    items: [],
    itemsView: 'notLoaded',
    status,
    error: error ? { message: error } : null,
    startedAt: null,
    completedAt: null,
    durationMs: null,
  };
}

function paramString(params: Record<string, unknown>, key: string): string | undefined {
  const value = params[key];
  return typeof value === 'string' && value ? value : undefined;
}

const CODEX_IMAGE_MAX_BYTES = 20 * 1024 * 1024;

type CodexRuntimeInputPayload = {
  text: string;
  content?: AgentQueryContent;
};

/** Convert Codex multimodal items to the content blocks understood by Mica. */
export async function codexInputToRuntimePayload(
  input: CodexUserInput[] | undefined,
): Promise<CodexRuntimeInputPayload> {
  if (!Array.isArray(input) || input.length === 0) {
    throw new Error('input must contain at least one item');
  }

  const displayParts: string[] = [];
  const content: AgentContentBlockParam[] = [];
  let hasImage = false;
  for (const item of input) {
    if (!item || typeof item !== 'object') throw new Error('input contains an invalid item');
    if (item.type === 'text') {
      if (typeof item.text !== 'string') throw new Error('text input must contain a string text field');
      displayParts.push(item.text);
      content.push({ type: 'text', text: item.text });
      continue;
    }
    if (item.type !== 'image' && item.type !== 'localImage') throw new Error('unsupported input type');

    hasImage = true;
    const imagePath = item.type === 'localImage' ? item.path : undefined;
    const source = item.type === 'image' ? item.url : undefined;
    const image = await loadCodexImage(source, imagePath);
    content.push({
      type: 'image',
      source: { type: 'base64', media_type: image.mediaType, data: image.buffer.toString('base64') },
    });
    displayParts.push(imagePath ? `[Image](${imagePath})` : '[Image]');
  }

  const text = displayParts.join('\n').trim();
  if (!text && !hasImage) {
    throw new Error('input must contain at least one text or image item');
  }
  return { text: text || '[Image]', ...(hasImage ? { content } : {}) };
}

async function loadCodexImage(
  source: string | undefined,
  localPath: string | undefined,
): Promise<{ buffer: Buffer; mediaType: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp' }> {
  let bytes: Buffer;
  if (localPath) {
    const path = localPath.startsWith('~/') ? resolve(homedir(), localPath.slice(2)) : resolve(localPath);
    bytes = await readFile(path);
  } else if (source?.startsWith('data:')) {
    const match = /^data:[^;,]+;base64,(.*)$/s.exec(source);
    if (!match) throw new Error('image url must be a base64 data URL or an http(s) URL');
    bytes = Buffer.from(match[1]!, 'base64');
  } else if (source?.startsWith('http://') || source?.startsWith('https://')) {
    const response = await micaFetch(source, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`image download failed with HTTP ${response.status}`);
    const length = Number(response.headers.get('content-length') ?? 0);
    if (length > CODEX_IMAGE_MAX_BYTES) throw new Error('image is larger than 20 MiB');
    bytes = Buffer.from(await response.arrayBuffer());
  } else {
    throw new Error('image input requires a local path or image URL');
  }
  if (bytes.length > CODEX_IMAGE_MAX_BYTES) throw new Error('image is larger than 20 MiB');
  return prepareImageForApi(bytes);
}

const MICA_APPROVAL_POLICY = 'never';
const MICA_SANDBOX_POLICY = { type: 'dangerFullAccess' };

/**
 * Mica extension: `turn/start` and `mica/turn/editMessage` may carry `role`.
 * The resident chat host is spawned once, so `--role` never changes for its
 * lifetime; without applying the param here a role switched in the app would
 * stay in the renderer only — the session snapshot keeps the role it was opened
 * with, and the composer silently reverts on the next launch. Applying it
 * before the turn starts is also what makes the turn's running checkpoint (and
 * every later save) persist the new role.
 */
function applyRoleOverride(ctx: HostContext, params: Record<string, unknown>): void {
  const role = paramString(params, 'role');
  if (!role || role === ctx.agent.role) return;
  try {
    ctx.agent.setRole(role);
  } catch (error) {
    // A deleted role file must not block the message: keep the current role and
    // degrade to a non-fatal warning (same policy as resume's role fallback).
    ctx.writeNotification(CODEX_NOTIFICATIONS.warning, {
      threadId: ctx.sessionId,
      turnId: '',
      warning: {
        message: `Role "${role}" could not be applied: ${error instanceof Error ? error.message : String(error)}`,
      },
    });
  }
}

function warnIfCodexPolicyCannotBeEnforced(ctx: HostContext, params: Record<string, unknown>): void {
  const approval = params.approvalPolicy;
  const sandbox = params.sandboxPolicy ?? params.sandbox;
  const approvalIsCompatible = approval === undefined || approval === 'never' || approval === 'unapproved';
  const sandboxText = typeof sandbox === 'string' ? sandbox : JSON.stringify(sandbox);
  const sandboxIsCompatible =
    sandbox === undefined || sandboxText === 'dangerFullAccess' || sandboxText === 'danger-full-access';
  if (approvalIsCompatible && sandboxIsCompatible) return;
  ctx.writeNotification(CODEX_NOTIFICATIONS.warning, {
    threadId: ctx.sessionId,
    turnId: '',
    warning: {
      message:
        'Mica accepts Codex approval/sandbox parameters for protocol compatibility, but does not enforce a sandbox or interactive approval boundary; effective policy is approvalPolicy=never, sandboxPolicy=dangerFullAccess.',
    },
  });
}

/**
 * 用户推翻了刚才那句话：改写重跑、撤回排队、或原样重发。
 *
 * 只翻译成一次运行期事件，由插件决定怎么用——宿主不认识任何具体策略。订阅方抛错
 * 不能打断编辑或撤回本身：`publish` 是同步派发，一个坏订阅者会让整个请求失败。
 */
function publishInputCorrected(ctx: HostContext, kind: 'edit' | 'recall' | 'retry', chars: number): void {
  try {
    ctx.events?.publish({ type: 'input:corrected', kind, chars, owner: ctx.agent });
  } catch (error) {
    console.error('[mica] input:corrected dispatch failed', error);
  }
}

function threadResponse(ctx: HostContext): Record<string, unknown> {
  const model = ctx.agent.config.model;
  return {
    thread: threadSnapshot(ctx, model),
    model,
    modelProvider: ctx.agent.config.provider.id,
    role: ctx.agent.role,
    cwd: process.cwd(),
    parentSessionId: ctx.sessionController.getParentSessionId(),
    approvalPolicy: MICA_APPROVAL_POLICY,
    sandboxPolicy: MICA_SANDBOX_POLICY,
  };
}

/**
 * UI 动作（面板按钮、插件设置、会话级状态、能力选择）之后补一次落盘。
 *
 * 这些动作都发生在两轮之间，手上没有 turn 的租约：本地会话直接写就行，云端会话却要求
 * 「写入必须持有已 await 的租约」，同步 `saveCurrent` 会抛 `Cloud session writes require
 * an awaited lease`——用户点一下按钮就收到一条后台错误，而这次点击本身什么也没做成。
 * `saveCurrentAsync` 会自己租一次、写完释放；拿不到租约（另一个窗口正在写同一条会话）
 * 时只把这一份留到下一轮 checkpoint，动作不该因此失败。
 */
export async function saveSessionAfterUiAction(ctx: HostContext): Promise<void> {
  if (!ctx.sessionId) return;
  try {
    await ctx.sessionController.saveCurrentAsync({ allowEmpty: true });
  } catch {
    // 动作本身已经生效（状态在内存里），落盘竞争下一轮会补上；这里不把用户的操作变成报错。
  }
}

async function handleCodexRequest(
  _id: CodexRequestId,
  method: string,
  params: Record<string, unknown>,
  ctx: HostContext,
): Promise<void> {
  switch (method) {
    case MICA_METHODS.attachHost: {
      // 本机控制通道上的附着：只回当前线程与这一轮的快照，不切会话、不重读、不改状态。
      const snapshot = ctx.attachSnapshot?.();
      const parentSessionId = ctx.sessionController.getParentSessionId();
      ctx.writeResponse({
        ...threadResponse(ctx),
        sessionId: ctx.sessionId || null,
        running: ctx.executor.isBusy,
        turnId: ctx.getCurrentTurnId(),
        prompt: snapshot?.prompt ?? null,
        startedAt: snapshot?.startedAt ?? null,
        ...(parentSessionId ? { parentSessionId } : {}),
        replay: snapshot?.replay ?? [],
        ...(snapshot?.truncated ? { replayTruncated: true } : {}),
      });
      return;
    }
    case CODEX_METHODS.initialize: {
      ctx.writeResponse({
        capabilities: { protocolVersion: 2, ...(cloudSessionEnabled() ? { sessionStorage: 'cloud-sql-v1' } : {}) },
        userAgent: `${VERSION_LABEL}/app-server`,
        codexHome: process.env.MICA_HOME || '',
        platformFamily: 'unix',
        platformOs: process.platform,
      });
      return;
    }
    case CODEX_METHODS.threadStart: {
      const cwdParam = paramString(params, 'cwd');
      if (cwdParam) process.chdir(resolve(cwdParam));
      warnIfCodexPolicyCannotBeEnforced(ctx, params);
      // Mica extension: `parentSessionId` records which session spawned this
      // one so the sidebar can nest it. Only adopted by a session that has not
      // been persisted yet — a client re-opening an existing thread must not
      // rewrite where it came from.
      const parentSessionId = paramString(params, 'parentSessionId');
      const currentSessionId = ctx.sessionController.getCurrentSessionId();
      // `getParentSessionId()` 有值时说明这台宿主已经为本次会话定过来历（启动参数或
      // 上一次 thread/start）。再 startNewSession 会换掉会话 id，而客户端手里拿的
      // 还是上一份 thread —— 落盘时文件名与它记的 id 就对不上了。
      if (
        parentSessionId &&
        !ctx.sessionController.getParentSessionId() &&
        !ctx.sessionController.load(currentSessionId)
      ) {
        if (!ctx.subagentTasks.canSwitchSession(ctx.agent)) {
          ctx.writeError(CODEX_ERROR_INVALID_PARAMS, 'cannot switch threads while subagent execution is active');
          return;
        }
        ctx.sessionController.startNewSession({ parentSessionId });
        ctx.subagentTasks.clearOwner(ctx.agent);
        ctx.setSessionId(ctx.sessionController.getCurrentSessionId());
      }
      // A codex-family driver (e.g. Multica) conveys the agent's model via
      // thread/start's `model` field, not via a launch flag. Honor it here like
      // turn/start does, otherwise the requested model is silently replaced by
      // the persisted default provider/model (MUL-…).
      const model = paramString(params, 'model');
      const effort = paramString(params, 'effort');
      if (model || effort) {
        try {
          const override = await resolveClientOverride(ctx, model, effort);
          ctx.agent.configureForRun(
            {
              providerId: override.providerId,
              model: override.model,
              effort: override.effort,
            },
            true,
          );
          warnIfEffortAdjusted(ctx, override);
        } catch (error) {
          ctx.writeError(CODEX_ERROR_INVALID_PARAMS, error instanceof Error ? error.message : String(error));
          return;
        }
      }
      try {
        // 启动参数里的 title / thread / tags 在客户端确认要这条 thread 后再落盘：
        // 新建会话仍可能在这之前因 parentSessionId 换掉会话 id。
        await ctx.applyLaunchMetadata?.();
      } catch (error) {
        ctx.writeError(CODEX_ERROR_INVALID_PARAMS, error instanceof Error ? error.message : String(error));
        return;
      }
      const thread = threadSnapshot(ctx, ctx.agent.config.model);
      ctx.writeNotification(CODEX_NOTIFICATIONS.threadStarted, { thread });
      ctx.writeResponse(threadResponse(ctx));
      return;
    }
    case CODEX_METHODS.threadResume: {
      if (ctx.executor.isBusy) {
        ctx.writeError(CODEX_ERROR_INVALID_PARAMS, 'cannot resume a thread while a turn is active');
        return;
      }
      const threadId = paramString(params, 'threadId');
      if (!threadId) {
        ctx.writeError(CODEX_ERROR_INVALID_PARAMS, 'threadId must not be empty');
        return;
      }
      if (threadId !== ctx.sessionId && !ctx.subagentTasks.canSwitchSession(ctx.agent)) {
        ctx.writeError(CODEX_ERROR_INVALID_PARAMS, 'cannot switch threads while subagent execution is active');
        return;
      }
      const resumed = await ctx.sessionController.resumeAsync(threadId);
      if (!resumed.ok) {
        ctx.writeError(CODEX_ERROR_INVALID_PARAMS, resumed.message);
        return;
      }
      if (threadId !== ctx.sessionId) {
        ctx.subagentTasks.clearOwner(ctx.agent);
        ctx.subagentTasks.restore(
          cloudSessionEnabled() ? cloudTaskRecords(ctx.agent) : readStoredSubagentTasks(threadId),
          ctx.agent,
        );
      }
      ctx.sessionId = threadId;
      ctx.setSessionId(threadId);
      // Same override-priority logic as the --session resume path above, but a
      // codex-family driver (e.g. Multica) also conveys the model via the
      // thread/resume `model` field (see codex.go thread/resume params). Honor
      // that first so a driver-selected model survives resume instead of being
      // replaced by the CLI override or the persisted snapshot. Order:
      // params.model → CLI --model/--variant → session snapshot.
      const paramsModel = paramString(params, 'model');
      const paramsEffort = paramString(params, 'effort');
      let resumeOverride = ctx.runtimeOverride;
      if (paramsModel || paramsEffort) {
        try {
          resumeOverride = await resolveClientOverride(ctx, paramsModel, paramsEffort);
          warnIfEffortAdjusted(ctx, resumeOverride);
        } catch (error) {
          ctx.writeError(CODEX_ERROR_INVALID_PARAMS, error instanceof Error ? error.message : String(error));
          return;
        }
      }
      const overrideModel = resumeOverride.model ?? ctx.agent.config.model;
      await ensureChatHostModelRule(overrideModel, providerHintForModel(overrideModel) ?? ctx.agent.config.provider);
      ctx.agent.configureForRun(
        hasRuntimeOverride(resumeOverride)
          ? resumeOverride
          : {
              providerId: ctx.agent.config.provider.id,
              model: ctx.agent.config.model,
              effort: ctx.agent.config.effort,
            },
        true,
      );
      const cwdParam = paramString(params, 'cwd');
      if (cwdParam) process.chdir(resolve(cwdParam));
      warnIfCodexPolicyCannotBeEnforced(ctx, params);
      try {
        await ctx.applyLaunchMetadata?.();
      } catch (error) {
        ctx.writeError(CODEX_ERROR_INVALID_PARAMS, error instanceof Error ? error.message : String(error));
        return;
      }
      const thread = threadSnapshot(ctx, ctx.agent.config.model);
      ctx.writeNotification(CODEX_NOTIFICATIONS.threadStarted, { thread });
      ctx.writeResponse(threadResponse(ctx));
      return;
    }
    case CODEX_METHODS.turnStart: {
      if (ctx.executor.isBusy) {
        ctx.writeError(
          CODEX_ERROR_INVALID_PARAMS,
          'A turn is already active. Use turn/steer to queue input into the active turn.',
        );
        return;
      }
      let input: CodexRuntimeInputPayload;
      try {
        input = await codexInputToRuntimePayload(params.input as CodexUserInput[] | undefined);
      } catch (error) {
        ctx.writeError(CODEX_ERROR_INVALID_PARAMS, error instanceof Error ? error.message : String(error));
        return;
      }
      warnIfCodexPolicyCannotBeEnforced(ctx, params);
      applyRoleOverride(ctx, params);
      const model = paramString(params, 'model');
      const effort = paramString(params, 'effort');
      let turnOverride: AgentRuntimeConfigOverride | undefined;
      {
        try {
          // params.model carries the app's full id (`krill/gpt-5.6-luna`), not
          // a bare model name. Resolve provider + model like the CLI does,
          // otherwise the current provider receives an unknown model name and
          // the turn fails immediately with a 400.
          const override = await resolveClientOverride(ctx, model, effort);
          turnOverride = {
            ...(model ? { providerId: override.providerId, model: override.model } : {}),
            effort: override.effort,
          };
          validateTurnOverride(ctx.agent, turnOverride);
          warnIfEffortAdjusted(ctx, override);
        } catch (error) {
          ctx.writeError(CODEX_ERROR_INVALID_PARAMS, error instanceof Error ? error.message : String(error));
          return;
        }
      }
      const cwdParam = paramString(params, 'cwd');
      if (cwdParam) process.chdir(resolve(cwdParam));
      try {
        await ctx.applyLaunchMetadata?.();
      } catch (error) {
        ctx.writeError(CODEX_ERROR_INTERNAL, error instanceof Error ? error.message : String(error));
        return;
      }
      // MCP init 与 host ready 解耦：首个 turn 在这里等后台 MCP 连接完成，
      // 用户打字间隔通常已覆盖初始化，首轮感知延迟接近零。
      await ctx.mcpReady;
      const runtimeInput = micaRuntime.createRuntimeInput(input.text, 'ui', {
        queueMode: 'after_iteration',
        ...(input.content ? { content: input.content } : {}),
      });
      if (turnOverride) ctx.turnOverrides.set(runtimeInput, turnOverride);
      let result: HeadlessTurnStartResult;
      try {
        result = await ctx.clientRollbackCapabilities.withRequest(runtimeInput, params, () =>
          ctx.executor.start(runtimeInput),
        );
      } catch (error) {
        ctx.turnOverrides.delete(runtimeInput);
        throw error;
      }
      if (result !== 'started') {
        // A queued turn/start is reported as an error; it must not later apply
        // settings from a request the client was told did not start.
        ctx.turnOverrides.delete(runtimeInput);
        // 'rejected': the single queue slot is occupied. 'queued': the plugin
        // layer took the input instead of starting a turn. Either way no turn
        // exists, so no turn/started was emitted — report it instead of
        // answering with a turn the client would wait on forever.
        ctx.writeError(CODEX_ERROR_INTERNAL, turnStartFailureMessage(result));
        return;
      }
      // turn/started was already emitted by the executor's turn:start event.
      const turnId = ctx.getCurrentTurnId();
      if (!turnId) {
        ctx.writeError(CODEX_ERROR_INTERNAL, 'turn started without a turn id');
        return;
      }
      const turn = turnSnapshot(turnId, 'inProgress');
      ctx.writeResponse({ turn });
      return;
    }
    case CODEX_METHODS.turnSteer: {
      if (!ctx.executor.isBusy) {
        ctx.writeError(CODEX_ERROR_INVALID_PARAMS, 'no active turn to steer');
        return;
      }
      const threadId = paramString(params, 'threadId');
      if (threadId && threadId !== ctx.sessionId) {
        ctx.writeError(
          CODEX_ERROR_INVALID_PARAMS,
          `expected active thread id \`${threadId}\` but found \`${ctx.sessionId}\``,
        );
        return;
      }
      const expectedTurnId = paramString(params, 'expectedTurnId');
      if (!expectedTurnId) {
        ctx.writeError(CODEX_ERROR_INVALID_PARAMS, 'expectedTurnId must not be empty');
        return;
      }
      const activeTurnId = ctx.getCurrentTurnId();
      if (expectedTurnId !== activeTurnId) {
        ctx.writeError(
          CODEX_ERROR_INVALID_PARAMS,
          `expected active turn id \`${expectedTurnId}\` but found \`${activeTurnId}\``,
        );
        return;
      }
      let input: CodexRuntimeInputPayload;
      try {
        input = await codexInputToRuntimePayload(params.input as CodexUserInput[] | undefined);
      } catch (error) {
        ctx.writeError(CODEX_ERROR_INVALID_PARAMS, error instanceof Error ? error.message : String(error));
        return;
      }
      // Mica extension: carry the client message id through so queue events can
      // correlate with the optimistic message the app already rendered. Codex
      // clients simply never send this field.
      const clientMessageId = typeof params.clientMessageId === 'string' ? params.clientMessageId : undefined;
      const result = await ctx.executor.start(
        micaRuntime.createRuntimeInput(input.text, 'ui', {
          queueMode: 'after_iteration',
          ...(input.content ? { content: input.content } : {}),
          ...(clientMessageId ? { id: clientMessageId } : {}),
        }),
      );
      if (result === 'rejected') {
        ctx.writeError(CODEX_ERROR_INTERNAL, '已有一条排队消息，等待发送或重新编辑');
        return;
      }
      ctx.writeResponse({ turnId: expectedTurnId });
      return;
    }
    case CODEX_METHODS.turnInterrupt: {
      if (ctx.executor.isBusy) {
        const threadId = paramString(params, 'threadId');
        const turnId = paramString(params, 'turnId');
        const activeTurnId = ctx.getCurrentTurnId();
        if (threadId && threadId !== ctx.sessionId) {
          ctx.writeError(
            CODEX_ERROR_INVALID_PARAMS,
            `expected active thread id \`${threadId}\` but found \`${ctx.sessionId}\``,
          );
          return;
        }
        if (!turnId) {
          ctx.writeError(CODEX_ERROR_INVALID_PARAMS, 'turnId must not be empty');
          return;
        }
        if (turnId !== activeTurnId) {
          ctx.writeError(
            CODEX_ERROR_INVALID_PARAMS,
            `expected active turn id \`${turnId}\` but found \`${activeTurnId}\``,
          );
          return;
        }
      }
      ctx.executor.abort();
      ctx.writeResponse({});
      return;
    }
    case MICA_METHODS.interruptAndStart: {
      // This escape hatch is intentionally a single ordered runtime operation:
      // abort the blocked turn, wait for its interrupted checkpoint to finish,
      // then start the inserted message. It must not be implemented as two
      // client requests, otherwise a normal queue/compact request could race
      // between them and change the history/cache boundary.
      if (!ctx.executor.isBusy) {
        ctx.writeError(CODEX_ERROR_INVALID_PARAMS, 'no active turn to interrupt');
        return;
      }
      const expectedTurnId = paramString(params, 'expectedTurnId');
      if (!expectedTurnId) {
        ctx.writeError(CODEX_ERROR_INVALID_PARAMS, 'expectedTurnId must not be empty');
        return;
      }
      const activeTurnId = ctx.getCurrentTurnId();
      if (expectedTurnId !== activeTurnId) {
        ctx.writeError(
          CODEX_ERROR_INVALID_PARAMS,
          `expected active turn id \`${expectedTurnId}\` but found \`${activeTurnId}\``,
        );
        return;
      }
      let input: CodexRuntimeInputPayload;
      try {
        input = await codexInputToRuntimePayload(params.input as CodexUserInput[] | undefined);
      } catch (error) {
        ctx.writeError(CODEX_ERROR_INVALID_PARAMS, error instanceof Error ? error.message : String(error));
        return;
      }
      const clientMessageId = typeof params.clientMessageId === 'string' ? params.clientMessageId : undefined;
      const displayText = input.text;
      const interruptPrompt = [
        '用户插入了一条消息。当前任务可能仍在等待或后台执行，请先重新读取相关任务状态，再处理这条消息：',
        '',
        displayText,
      ].join('\n');
      const content = input.content ? [{ type: 'text' as const, text: interruptPrompt }, ...input.content] : undefined;
      const runtimeInput = micaRuntime.createRuntimeInput(interruptPrompt, 'ui', {
        queueMode: 'after_iteration',
        displayText,
        ...(content ? { content } : {}),
        ...(clientMessageId ? { id: clientMessageId } : {}),
      });
      const result = await ctx.clientRollbackCapabilities.withRequest(runtimeInput, params, () =>
        ctx.executor.interruptAndStart(runtimeInput),
      );
      if (result !== 'started') {
        ctx.writeError(CODEX_ERROR_INTERNAL, turnStartFailureMessage(result));
        return;
      }
      const turnId = ctx.getCurrentTurnId();
      if (!turnId) {
        ctx.writeError(CODEX_ERROR_INTERNAL, 'turn started without a turn id');
        return;
      }
      ctx.writeResponse({ turnId, interrupted: true });
      return;
    }
    case MICA_METHODS.editMessage: {
      // Mica extension: 改写一条已发送的用户消息并重跑（desktop 双击编辑）。
      // Codex 协议只能追加 turn，历史必须先在 host 侧截断，否则编辑后的内容会
      // 带着旧问答一起发给模型。
      if (ctx.executor.isBusy) {
        ctx.writeError(CODEX_ERROR_INVALID_PARAMS, 'Mica 正在运行，空闲后才能编辑重发');
        return;
      }
      const prompt = (paramString(params, 'prompt') ?? '').trim();
      const text = (paramString(params, 'text') ?? '').trim();
      if (!prompt || !text) {
        ctx.writeError(CODEX_ERROR_INVALID_PARAMS, 'prompt 与 text 不能为空');
        return;
      }
      const occurrenceParam = Number(params.occurrenceFromEnd);
      const previous = ctx.agent.getSnapshot();
      const truncated = truncateHistoryBeforeUserMessage(previous, {
        prompt,
        occurrenceFromEnd: Number.isFinite(occurrenceParam) && occurrenceParam > 0 ? occurrenceParam : 1,
      });
      if (!truncated.ok) {
        ctx.writeError(CODEX_ERROR_INVALID_PARAMS, truncated.message);
        return;
      }
      const model = paramString(params, 'model');
      const effort = paramString(params, 'effort');
      if (model || effort) {
        try {
          const override = await resolveClientOverride(ctx, model, effort);
          ctx.agent.configureForRun(
            {
              providerId: override.providerId,
              model: override.model,
              effort: override.effort,
            },
            true,
          );
          warnIfEffortAdjusted(ctx, override);
        } catch (error) {
          ctx.writeError(CODEX_ERROR_INVALID_PARAMS, error instanceof Error ? error.message : String(error));
          return;
        }
      }
      const cwdParam = paramString(params, 'cwd');
      if (cwdParam) process.chdir(resolve(cwdParam));
      // 截断只动 provider history：UI conversationMessages 由 client 从 provider
      // messages 派生（PiModelClient.toConversationMessages），
      // loadSnapshot 会一并重建，所以这里不能单独截 UI 层，否则两边错位。
      ctx.agent.loadSnapshot({ ...previous, ...truncated.snapshot, interruptedThinking: undefined });
      // 必须在 loadSnapshot 之后：loadSnapshot 会按快照里的 role 重置 currentRole，
      // 先应用角色会被上面这份「截断前快照」覆盖回旧角色。
      applyRoleOverride(ctx, params);
      await ctx.mcpReady;
      // 落盘要在通知之前：turn 启动后的首次保存跑在 executor.start 之后的异步
      // 路径上（runTurn 里先 await parseImageRefs），此刻客户端若直接读文件会拿到
      // 截断后、还没有本轮用户消息的历史，界面上的消息会凭空消失。
      ctx.sessionController.saveCurrent({
        allowEmpty: true,
        conversationMessages: [...ctx.agent.toConversationMessages(), { role: 'user', content: text }],
      });
      ctx.writeNotification(MICA_SESSION_NOTIFICATIONS.historyReplaced, { threadId: ctx.sessionId });
      // 截断已经成功、重跑还没开始：此刻这一句才算「用户改写了上一轮的输入」。
      publishInputCorrected(ctx, 'edit', text.length);
      const runtimeInput = micaRuntime.createRuntimeInput(text, 'ui', { queueMode: 'after_iteration' });
      const result = await ctx.clientRollbackCapabilities.withRequest(runtimeInput, params, () =>
        ctx.executor.start(runtimeInput),
      );
      if (result !== 'started') {
        // 新 turn 没起来（单槽队列被占）：把历史恢复成编辑前的样子再通知重载，
        // 否则会话被截断却没有任何东西补回来。
        ctx.agent.loadSnapshot(previous);
        ctx.sessionController.saveCurrent({ allowEmpty: true });
        ctx.writeNotification(MICA_SESSION_NOTIFICATIONS.historyReplaced, { threadId: ctx.sessionId });
        ctx.writeError(CODEX_ERROR_INTERNAL, turnStartFailureMessage(result));
        return;
      }
      const turnId = ctx.getCurrentTurnId();
      if (!turnId) {
        ctx.writeError(CODEX_ERROR_INTERNAL, 'turn started without a turn id');
        return;
      }
      ctx.writeResponse({ turn: turnSnapshot(turnId, 'inProgress') });
      return;
    }
    case MICA_METHODS.inputActivity: {
      // Mica extension: 用户在输入框敲了字（不是提交）。只翻译成一次运行期事件，
      // 由插件自己判断「这次回来的间隔够不够长、要不要先把历史压小」——宿主不认识
      // 任何具体策略。轮次运行中同样转发：插件自己会看到会话正忙。
      ctx.events?.publish({ type: 'input:activity', owner: ctx.agent });
      // 用户在敲字 = 马上就要发送：提前把云端写租约预热好（休眠租约，不续租、到期自灭）。
      ctx.sessionController.prewarmRuntimeLease?.();
      ctx.writeResponse({});
      return;
    }
    case MICA_METHODS.inputFocus: {
      // Mica extension: 用户把焦点放回了输入框（还没敲字）。同样只翻译成一次运行期
      // 事件：客户端只在没在跑的时候发，轮次运行中到达的（状态晚了一拍）由插件与
      // 宿主的 lease 判定挡掉。
      ctx.events?.publish({ type: 'input:focus', owner: ctx.agent });
      ctx.sessionController.prewarmRuntimeLease?.();
      ctx.writeResponse({});
      return;
    }
    case MICA_METHODS.queueRecall: {
      // Mica extension: pull a queued after_iteration input back out of the
      // host's single slot so the client can restore it to its composer (the
      // CLI's shift + ←). Not a turn, so it stays usable while one is running —
      // which is exactly when a queue entry exists.
      const clientMessageId = paramString(params, 'clientMessageId');
      const removed = ctx.executor.recall(clientMessageId);
      // 真取回了才算撤回：已开始发送或 id 对不上的那次什么都没发生。
      if (removed) publishInputCorrected(ctx, 'recall', removed.text.length);
      ctx.writeResponse({
        ok: Boolean(removed),
        input: removed ? inputToQueueItem(removed) : null,
        pending: ctx.executor.pendingInputs.map(inputToQueueItem),
        ...(removed ? {} : { message: '该消息已开始发送或已不在队列中' }),
      });
      return;
    }
    case MICA_METHODS.queueHold: {
      // Mica extension: freeze the queued input for the recall round-trip. The
      // client holds before pulling the entry back into the composer, so an
      // iteration boundary cannot inject the text the user is about to re-edit.
      const clientMessageId = paramString(params, 'clientMessageId');
      const held = params.held !== false;
      const frozen = ctx.executor.holdQueued(clientMessageId, held);
      ctx.writeResponse({
        ok: frozen,
        held: held && frozen,
        pending: ctx.executor.pendingInputs.map(inputToQueueItem),
      });
      return;
    }
    case MICA_METHODS.killBackgroundTask: {
      // Mica extension: background shell tasks are owned by the host process, so
      // the desktop can only stop one through it (mirrors the CLI background_tasks action:"kill").
      const taskId = paramString(params, 'taskId');
      if (!taskId) {
        ctx.writeError(CODEX_ERROR_INVALID_PARAMS, 'taskId must not be empty');
        return;
      }
      const task = loadBackgroundTask(taskId);
      if (!task || !isOwnedBackgroundTask(task, ctx.agent.taskOwnerId)) {
        ctx.writeResponse({ ok: false, message: `未知后台任务: ${taskId}` });
        return;
      }
      const forceAfterParam = Number(params.forceAfterMs);
      const forceAfterMs = Number.isFinite(forceAfterParam) && forceAfterParam >= 0 ? forceAfterParam : 1500;
      const result = await killBackgroundTaskById(taskId, 'SIGTERM', forceAfterMs);
      ctx.refreshTaskSnapshots();
      ctx.writeResponse({
        ok: result.ok,
        message: result.message,
        ...(result.stillRunning === undefined ? {} : { stillRunning: result.stillRunning }),
      });
      return;
    }
    case MICA_METHODS.backgroundTaskOutput: {
      // Include current task metadata alongside the output.
      const taskId = paramString(params, 'taskId');
      if (!taskId) {
        ctx.writeError(CODEX_ERROR_INVALID_PARAMS, 'taskId must not be empty');
        return;
      }
      const meta = loadBackgroundTask(taskId);
      if (!meta || !isOwnedBackgroundTask(meta, ctx.agent.taskOwnerId)) {
        ctx.writeResponse({
          ok: false,
          message: `未知后台任务: ${taskId}`,
          content: '',
          size: 0,
          start: 0,
          end: 0,
          task: null,
        });
        return;
      }
      const tailParam = Number(params.tailBytes);
      const tailBytes = Number.isFinite(tailParam) && tailParam > 0 ? Math.min(Math.floor(tailParam), 200_000) : 32_000;
      const range = readBackgroundTaskOutput(meta, { tailBytes, maxBytes: tailBytes });
      ctx.writeResponse({
        ok: true,
        content: cleanBackgroundTaskOutput(range.content),
        size: range.size,
        start: range.start,
        end: range.end,
        task: projectBackgroundTask(meta),
      });
      return;
    }
    case MICA_METHODS.subagentTaskDetail: {
      // Subagent records (prompt, timeline, result, usage) live only in the
      // host's SubagentTaskManager; the desktop fetches them on demand.
      const taskId = paramString(params, 'taskId');
      if (!taskId) {
        ctx.writeError(CODEX_ERROR_INVALID_PARAMS, 'taskId must not be empty');
        return;
      }
      const record = ctx.subagentTasks.get(taskId, ctx.agent);
      if (!record) {
        ctx.writeResponse({ ok: false, message: `未找到 subagent 任务: ${taskId}` });
        return;
      }
      ctx.writeResponse({ ok: true, task: projectSubagentTaskDetail(record) });
      return;
    }
    case MICA_METHODS.killSubagentTask: {
      const taskId = paramString(params, 'taskId');
      if (!taskId) {
        ctx.writeError(CODEX_ERROR_INVALID_PARAMS, 'taskId must not be empty');
        return;
      }
      const record = ctx.subagentTasks.get(taskId, ctx.agent);
      if (!record) {
        ctx.writeResponse({ ok: false, message: `未找到 subagent 任务: ${taskId}` });
        return;
      }
      if (record.status !== 'running') {
        ctx.writeResponse({ ok: false, message: `subagent ${taskId} 当前状态为 ${record.status}，无需停止。` });
        return;
      }
      if (!ctx.subagentTasks.kill(taskId, ctx.agent, { interrupted: true })) {
        ctx.writeResponse({ ok: false, message: `无法停止由其他进程管理的 subagent ${taskId}。` });
        return;
      }
      ctx.refreshTaskSnapshots();
      ctx.writeResponse({ ok: true, message: `已请求停止 subagent ${taskId}。` });
      return;
    }
    case MICA_METHODS.restartSubagentTask: {
      const taskId = paramString(params, 'taskId');
      if (!taskId) {
        ctx.writeError(CODEX_ERROR_INVALID_PARAMS, 'taskId must not be empty');
        return;
      }
      try {
        const newTaskId = ctx.subagentTasks.restart(taskId, ctx.agent);
        ctx.refreshTaskSnapshots();
        ctx.writeResponse({ ok: true, taskId: newTaskId });
      } catch (error) {
        ctx.writeResponse({ ok: false, message: error instanceof Error ? error.message : String(error) });
      }
      return;
    }
    case MICA_METHODS.renameSession: {
      // Mica extension: rename the session. The resident host owns the session
      // file and writes it from its in-memory snapshot on every save, so a
      // client-side read-modify-write would be overwritten by the next turn
      // (and is refused outright while one runs). `renameCurrent` keeps the
      // manual title in memory, which is what later saves persist — the same
      // path the CLI's `/rename` takes.
      const title = (paramString(params, 'title') ?? '').trim();
      if (!title) {
        ctx.writeError(CODEX_ERROR_INVALID_PARAMS, 'title must not be empty');
        return;
      }
      if (!ctx.sessionId) {
        ctx.writeError(CODEX_ERROR_INVALID_PARAMS, 'rename requires a session');
        return;
      }
      ctx.sessionController.renameCurrent(title);
      // 回 sessionId 是给「还没有消息、只改过名字」的会话用的：宿主在改名时就把空会话
      // 落盘了，客户端要拿这个 id 把它绑成一条真实会话（见 desktop 的 chat:rename-session）。
      ctx.writeResponse({
        ok: true,
        title: ctx.sessionController.getCurrentTitle() ?? title,
        sessionId: ctx.sessionId,
      });
      return;
    }
    case MICA_METHODS.sessionCwd: {
      // Mica extension: 换本会话的工作目录（页面右下角的项目路径）。
      //
      // 宿主是这条会话快照的写者，而且 cwd 在盘上是 `process.cwd()` 的快照：页面自己
      // 改文件会被下一轮保存覆盖回去，那一轮也还在旧目录里跑。所以这里真的 chdir，
      // 再按新目录落盘——「下一轮生效」与「保存一致」因此是同一件事。
      //
      // 运行中拒绝：这一轮已经按旧目录起了工具与 prompt，中途换 cwd 会让同一轮的后半段
      // 落在另一个仓库里。
      if (ctx.executor.isBusy) {
        ctx.writeError(CODEX_ERROR_INVALID_PARAMS, '本轮正在运行，结束后再切换项目目录');
        return;
      }
      const requested = (paramString(params, 'cwd') ?? '').trim();
      if (!requested) {
        ctx.writeError(CODEX_ERROR_INVALID_PARAMS, 'cwd must not be empty');
        return;
      }
      const dir = resolve(requested);
      const stats = await stat(dir).catch(() => null);
      if (!stats?.isDirectory()) {
        ctx.writeError(CODEX_ERROR_INVALID_PARAMS, `目录不存在：${dir}`);
        return;
      }
      // 只换进程目录，不碰会话快照：云端的 cwd 由桌面宿主走一次元数据 PATCH
      // 落盘。这样改一个目录字段不用把整段对话重新读一遍、再整份写回去。
      if (params.chdirOnly === true) {
        try {
          ctx.sessionController.assertCurrentCwdChangeAllowed(dir);
          process.chdir(dir);
          ctx.writeResponse({ ok: true, cwd: process.cwd(), persisted: false });
        } catch (error) {
          ctx.writeError(
            CODEX_ERROR_INVALID_PARAMS,
            `切换目录失败：${error instanceof Error ? error.message : String(error)}`,
          );
        }
        return;
      }
      try {
        // 没有落过盘的草稿没有文件可改，但宿主进程同样要站到新目录里，下一轮的工具
        // 才不会还跑在旧仓库。
        const persisted = await ctx.executor.runIdleMaintenance<boolean | null>(
          async () => ctx.sessionController.setCurrentCwd(dir),
          null,
        );
        if (persisted === null) {
          ctx.writeError(CODEX_ERROR_INVALID_PARAMS, '该会话正在运行，请等待完成后再切换项目目录');
          return;
        }
        ctx.writeResponse({ ok: true, cwd: process.cwd(), persisted });
      } catch (error) {
        ctx.writeError(
          CODEX_ERROR_INVALID_PARAMS,
          `切换目录失败：${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return;
    }
    case MICA_METHODS.capabilitiesGet: {
      // 本会话的能力开关 + 完整目录。目录始终是当前进程的注册表（MCP 重连后随之变化），
      // 开关只属于这条会话，客户端不需要自己拼。
      const selection = ctx.agent.capabilitySelection;
      // 状态来自连接过程，配置来自 config 文件：还没开始连（服务刚起来、或者这一轮
      // 之前从没发过消息）时状态列表是空的，但「本会话禁用哪个 server」仍然可配，
      // 所以用配置补上缺失的名字，状态标成 configured。
      const configuredMcp = await micaMcp.loadConfig();
      // 会话自己带的 `--mcp-config`（桌面端的受控浏览器 / 终端）同样属于这条会话的能力，
      // 但它从不写进用户配置：漏掉它，界面上既看不到也关不掉。
      const sessionMcp = ctx.mcpConfigPath ? await micaMcp.readSessionConfig(ctx.mcpConfigPath).catch(() => ({})) : {};
      const statusByName = new Map(micaMcp.servers.get().map((server) => [server.name, server]));
      const prompt = ctx.agent.inspectPrompt();
      const tools = micaTools
        .getCatalog()
        .map((tool) => ({
          name: tool.name,
          description: tool.description,
          readOnly: tool.readOnly,
          parameters: tool.parameters,
          group: tool.group,
          source: tool.source,
          ...(tool.mcpServer ? { mcpServer: tool.mcpServer } : {}),
          ...(tool.group?.key.startsWith('plugin:') ? { pluginId: tool.group.key.slice('plugin:'.length) } : {}),
          inputSchema: tool.inputSchema ?? null,
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
      const skills = micaSkills
        .getCatalog()
        .map((skill) => ({
          name: skill.name,
          description: skill.description,
          path: join(skill.baseDir, 'SKILL.md'),
          ...(skill.pluginId ? { pluginId: skill.pluginId } : {}),
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
      const report = ctx.plugins?.setupReport();
      const plugins = new Map<string, MicaRuntimePluginCapability>();
      for (const plugin of ctx.plugins?.list() ?? []) {
        const failed = report?.failed.find((entry) => entry.pluginId === plugin.id);
        const skipped = report?.skipped.find((entry) => entry.pluginId === plugin.id);
        plugins.set(plugin.id, {
          id: plugin.id,
          name: plugin.manifest?.name ?? plugin.id,
          status: failed
            ? 'failed'
            : skipped
              ? 'skipped'
              : report?.loaded.includes(plugin.id)
                ? 'loaded'
                : 'registered',
          ...(failed ? { error: failed.error instanceof Error ? failed.error.message : String(failed.error) } : {}),
          ...(skipped ? { error: `Missing host capabilities: ${skipped.missing.join(', ')}` } : {}),
          toolNames: [],
          skillNames: [],
          promptSectionIds: [],
        });
      }
      const capabilityPlugin = (id: string, name = id): MicaRuntimePluginCapability => {
        let plugin = plugins.get(id);
        if (!plugin) {
          plugin = { id, name, status: 'loaded', toolNames: [], skillNames: [], promptSectionIds: [] };
          plugins.set(id, plugin);
        }
        return plugin;
      };
      for (const tool of tools) {
        if (tool.pluginId) capabilityPlugin(tool.pluginId, tool.group?.label).toolNames.push(tool.name);
      }
      for (const skill of skills) {
        if (skill.pluginId) capabilityPlugin(skill.pluginId).skillNames.push(skill.name);
      }
      for (const section of prompt.sections) {
        if (section.pluginId && section.sectionId) capabilityPlugin(section.pluginId).promptSectionIds.push(section.id);
      }
      ctx.writeResponse({
        ok: true,
        selection,
        prompt,
        plugins: [...plugins.values()].sort((a, b) => a.name.localeCompare(b.name)),
        skills,
        tools: tools.filter((tool) => tool.source !== 'mcp'),
        mcpTools: tools.filter((tool) => tool.source === 'mcp'),
        mcpServers: micaMcp.catalog({
          configured: configuredMcp,
          extra: sessionMcp,
          statuses: statusByName,
        }),
      });
      return;
    }
    case MICA_METHODS.capabilitiesSet: {
      const raw = params.selection;
      if (!raw || typeof raw !== 'object') {
        ctx.writeError(CODEX_ERROR_INVALID_PARAMS, 'selection must be an object');
        return;
      }
      let selection;
      try {
        selection = ctx.agent.setCapabilities(raw as Parameters<typeof ctx.agent.setCapabilities>[0]);
      } catch (error) {
        // 运行中拒绝：一轮里的工具集不能中途变化，客户端保留旧面板并在本轮结束后重试。
        ctx.writeResponse({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      // 选择存在会话快照里（不是 config），所以只影响这条会话；落盘后其他窗口/进程
      // 打开同一会话也能读到。
      // 草稿会话（还没有 id）没有可写的文件；首轮保存时会带上这份选择。
      await saveSessionAfterUiAction(ctx);
      ctx.writeNotification(MICA_CAPABILITY_NOTIFICATIONS.updated, {
        threadId: ctx.sessionId,
        disabledSkills: selection.disabledSkills,
        disabledTools: selection.disabledTools,
        disabledMcpServers: selection.disabledMcpServers,
      });
      ctx.writeResponse({ ok: true, selection });
      return;
    }
    case MICA_METHODS.sessionStateGet: {
      const pluginId = paramString(params, 'pluginId');
      if (!pluginId) {
        ctx.writeResponse({ ok: false, error: 'pluginId 缺失' });
        return;
      }
      ctx.writeResponse({ ok: true, value: ctx.agent.getPluginState(pluginId) ?? null });
      return;
    }
    case MICA_METHODS.pluginSettingsGet: {
      ctx.writeResponse({ ok: true, plugins: listPluginSessionSettings(ctx) });
      return;
    }
    case MICA_METHODS.pluginSettingsSet: {
      const result = applyPluginSessionSettings(ctx, params);
      if (!result.ok) {
        ctx.writeResponse({ ok: false, error: result.error, issues: result.issues });
        return;
      }
      await saveSessionAfterUiAction(ctx);
      ctx.writeResponse({ ok: true, plugins: listPluginSessionSettings(ctx) });
      return;
    }
    case MICA_METHODS.sessionStateSet: {
      // 会话级状态不进对话历史：写到内存不会打断在途请求，也不会让本轮换上下文——
      // 下一个请求自然带上新内容。这里只多一步落盘，好让它在重启后还在。
      const pluginId = paramString(params, 'pluginId');
      if (!pluginId) {
        ctx.writeResponse({ ok: false, error: 'pluginId 缺失' });
        return;
      }
      const value = params.value ?? null;
      ctx.agent.setPluginState(pluginId, value === null ? undefined : value);
      await saveSessionAfterUiAction(ctx);
      ctx.writeNotification(MICA_SESSION_STATE_NOTIFICATIONS.updated, {
        threadId: ctx.sessionId,
        pluginId,
        value,
      });
      ctx.writeResponse({ ok: true, pluginId });
      return;
    }
    case MICA_METHODS.pluginPanelView: {
      const result = await readPluginPanel(ctx, params);
      ctx.writeResponse(result);
      return;
    }
    case MICA_METHODS.askActivity: {
      const askId = paramString(params, 'askId');
      const active = params.active === true;
      const result = ctx.asks?.activity({ askId: askId ?? '', active }) ?? {
        ok: false,
        error: '当前宿主没有可交互的提问',
      };
      ctx.writeResponse(result);
      return;
    }
    case MICA_METHODS.askAnswer: {
      // 只是把答案交给那个正在等的工具：工具在同一次迭代里继续，不发起新的 turn。
      // 因此这里立刻回包，不占请求循环——`turn/interrupt` 这些必须排得进来。
      const askHost = ctx.asks;
      if (!askHost) {
        ctx.writeResponse({ ok: false, error: '这个宿主不支持向用户提问' });
        return;
      }
      const answer = askHost.answer({
        askId: paramString(params, 'askId') ?? '',
        optionIds: Array.isArray(params.optionIds)
          ? params.optionIds.filter((id): id is string => typeof id === 'string')
          : [],
        ...(typeof params.custom === 'string' ? { custom: params.custom } : {}),
        // 关掉卡片（没选任何东西）与「选了空」是两件事：前者让等在工具里的一方
        // 明确知道用户放弃了，后者应当按参数错误拒掉。
        ...(params.cancelled === true ? { cancelled: true } : {}),
      });
      ctx.writeResponse(answer);
      return;
    }
    case MICA_METHODS.pluginPanelAction: {
      const pluginId = paramString(params, 'pluginId');
      const panel = pluginId ? ctx.panels?.get(pluginId) : null;
      if (!pluginId || !panel) {
        ctx.writeResponse({ ok: false, error: '插件面板不可用（插件未加载或未声明面板）' });
        return;
      }
      const action = micaPlugin.normalizePluginPanelAction({
        action: params.action,
        key: params.key,
        values: params.values,
        // 就地编辑器提交的整篇正文（角色文档这类）。它不走 `values`：那里每个值 2000 字
        // 上限，是「一行状态」的通道。
        text: params.text,
      });
      if (!action) {
        ctx.writeResponse({ ok: false, error: '动作缺少 id' });
        return;
      }
      let outcome: unknown;
      try {
        outcome = await panel.action(action);
      } catch (error) {
        // 动作失败不该让面板整块消失：把原因回给页面，用户还能继续操作。
        ctx.writeResponse({
          ok: false,
          pluginId,
          error: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      // 面板动作可以改会话级插件状态（渠道清单、调度参数这类），而会话状态平时只在
      // 本轮结束时随 checkpoint 落盘。动作之后不补一次落盘，用户配完关掉窗口就丢，
      // 也许久不会开下一轮。落盘交给宿主，插件不需要知道这件事。
      await saveSessionAfterUiAction(ctx);
      // 动作可以回一句话（「先添加频道」这类），页面把它显示在按钮旁边。
      ctx.writeResponse({
        ...(await readPluginPanel(ctx, params)),
        ...micaPlugin.normalizePluginPanelActionResult(outcome),
      });
      return;
    }
    case MICA_METHODS.pluginSessionMenuRun: {
      // 菜单项来自插件清单，处理器来自插件自己的注册：宿主只认 `pluginId + action`，
      // 不认识任何具体插件，也不替它组织结果。
      const pluginId = paramString(params, 'pluginId');
      const menu = pluginId ? ctx.sessionMenus?.get(pluginId) : null;
      if (!pluginId || !menu) {
        ctx.writeResponse({ ok: false, error: '插件菜单动作不可用（插件未加载或未声明菜单项）' });
        return;
      }
      // 带 `threadId` 的调用指名要动哪条会话（远程客户端手里可能同时有几条）；不带就是
      // 「这个宿主正在服务的那条」，桌面端页面一直是这样。
      const threadId = paramString(params, 'threadId');
      const input = micaPlugin.normalizePluginSessionMenuInput({
        action: params.action,
        sessionId: threadId ?? ctx.sessionId ?? '',
      });
      if (!input) {
        ctx.writeResponse({ ok: false, error: '动作缺少 id' });
        return;
      }
      const declaredActions = ctx.plugins
        ?.list()
        .find((entry) => entry.id === pluginId)
        ?.manifest?.desktopSessionMenu.map((item) => item.action);
      const rejection = sessionMenuRequestError({
        action: input.action,
        ...(threadId ? { threadId } : {}),
        sessionId: ctx.sessionId ?? '',
        requireThreadId: ctx.sessionMenuHost === true,
        ...(declaredActions ? { declaredActions } : {}),
      });
      if (rejection) {
        ctx.writeResponse({ ok: false, pluginId, error: rejection });
        return;
      }
      let outcome: unknown;
      try {
        outcome = await menu.run(input);
      } catch (error) {
        ctx.writeResponse({
          ok: false,
          pluginId,
          error: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      ctx.writeResponse({
        ok: true,
        pluginId,
        ...micaPlugin.normalizePluginSessionMenuResult(outcome),
      });
      return;
    }
    default:
      ctx.writeError(CODEX_ERROR_METHOD_NOT_FOUND, `Method not found: ${method}`);
      return;
  }
}

/**
 * 一次会话菜单动作能不能打到插件上：会话对不对、动作清单里有没有。
 *
 * 两条规则都与具体插件无关，所以不写在插件里，也不靠「调用方记得传对」：
 *
 * - **会话**：带了 `threadId` 就必须是宿主正在服务的那条。远程宿主（`--session-menu-host`）
 *   还必须带——同一个客户端手里可能有好几条会话，不指名就可能压错一条；桌面端不带
 *   （侧栏右键时会话可能还没绑到页签上），带了同样要对得上。
 * - **动作**：清单 `desktop.sessionMenu` 是唯一白名单。清单是「有哪些项」的事实来源，
 *   客户端只能点出其中一项；没声明的 action 一律不转发给插件（它本来也没有入口）。
 *
 * 返回错误正文，`null` 表示可以执行。规则本身是纯函数，单测直接对着它跑。
 */
export function sessionMenuRequestError(input: {
  action: string;
  threadId?: string;
  /** 这个宿主正在服务的会话 id（还没有会话时为空串）。 */
  sessionId: string;
  /** 远程会话宿主：`threadId` 必填。 */
  requireThreadId: boolean;
  /** 清单声明过的动作；没有清单（内置插件、旧用户插件）时不传，表示不额外限制。 */
  declaredActions?: readonly string[];
}): string | null {
  if (input.threadId && input.threadId !== input.sessionId) {
    return `会话不匹配：这个宿主正在服务 \`${input.sessionId}\`，请求的是 \`${input.threadId}\``;
  }
  if (!input.threadId && input.requireThreadId) {
    return '会话菜单动作要带 threadId：这个宿主可能同时服务多条会话';
  }
  if (input.declaredActions && !input.declaredActions.includes(input.action)) {
    return `插件清单没有声明这个会话菜单动作：${input.action}`;
  }
  return null;
}

/**
 * 读一块插件面板的视图。
 *
 * 视图由插件给、宿主只做归一化：插件是自己写的代码，返回畸形视图不该让整块面板（乃至
 * 页面）崩掉，所以长度、条目数与字段类型都在 `normalizePluginPanelView` 里收敛一次。
 */
async function readPluginPanel(ctx: HostContext, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const pluginId = paramString(params, 'pluginId');
  const panel = pluginId ? ctx.panels?.get(pluginId) : null;
  if (!pluginId || !panel) {
    return { ok: false, error: '插件面板不可用（插件未加载或未声明面板）' };
  }
  try {
    const view = await panel.view({ role: ctx.agent.role });
    const name = ctx.plugins?.list().find((plugin) => plugin.id === pluginId)?.name;
    return {
      ok: true,
      pluginId,
      view: micaPlugin.normalizePluginPanelView(view, name || pluginId),
    };
  } catch (error) {
    return {
      ok: false,
      pluginId,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * `turn/start` (and the edit-message replay) failed before any turn existed.
 * `busy-remote` means another process owns this session's turn lease: the app
 * shows this message and rolls its optimistic message back.
 */
function turnStartFailureMessage(result: HeadlessTurnStartResult): string {
  if (result === 'busy-remote') return REMOTE_TURN_MESSAGE;
  // `changed`：提交方的准入检查在最后一刻放弃了这一轮，输入没有排队、也没有写进会话。
  // 以后端这条协议的 turn/start 不带准入条件，但别把这种情况说成「排队已满」。
  if (result === 'changed') return '会话已经变了，这条消息没有发出去，请重新发送';
  return '已有一条排队消息，等待发送或重新编辑';
}

/** Per-turn protocol lifecycle owned by the executor's event stream. */
type TurnLifecycle = {
  /** Allocate a turn id, attach a fresh projector and emit turn/started. */
  beginTurn: (input: RuntimeInput) => string;
  getTurnId: () => string | null;
  /** Clear the active turn id and detach the projector. */
  endTurn: () => void;
};

/** 推送用户消息时用的文本：插件给的 `displayText` 优先，它是给用户看的那一句。 */
function displayInputText(input: RuntimeInput): string {
  const display = typeof input.displayText === 'string' ? input.displayText.trim() : '';
  return display || input.text;
}

function handleTurnEvent(
  writeNotification: (method: string, params: unknown) => void,
  event: HeadlessTurnEvent,
  sessionId: string,
  lifecycle: TurnLifecycle,
): void {
  switch (event.type) {
    case 'turn:start':
      // 插件提交的轮次（`ctx.runtime.submit`）在客户端没有乐观气泡：把启动文本推过去，
      // 桌面端才能把这条用户消息补进对话。必须**先于** turn/started——客户端在那条通知
      // 上就会把本轮的用户消息补出来，文本得已经就位。客户端自己发起的轮次不推：那边
      // 已有一行，重复推送会让同一句话出现两次。
      // 只有「客户端没发起、但会话记录里会有这条用户消息」的轮次才推（与 executor 写
      // 用户消息的条件一致）：`system` 是内部注入，推过去会多出一条没落盘的假消息。
      if (event.input.source !== 'ui' && event.input.source !== 'system') {
        writeNotification(MICA_TURN_NOTIFICATIONS.input, {
          threadId: sessionId,
          turnId: lifecycle.getTurnId(),
          text: displayInputText(event.input),
        } satisfies MicaTurnInput);
      }
      // Every executor turn owns a turn id and a turn/started, including turns
      // drained from the host queue. The request handler no longer pre-assigns
      // the id: a drained turn used to run with no turn/started and no
      // turn/completed, leaving the client idle while the host rejected its
      // next turn/start with "A turn is already active".
      lifecycle.beginTurn(event.input);
      break;
    case 'turn:retrying':
      // The host retries transient provider errors (same policy as the CLI).
      // Log to stderr only: a Codex `error` notification would make the desktop
      // app mark the run as failed and exit instead of waiting for the retry.
      // The Mica extension notification below is what the app renders as
      // "retrying n/5" — stderr never reaches it.
      console.error(
        `[mica] turn will retry (${event.attempt}/${event.maxAttempts}) in ${Math.ceil(event.delayMs / 1000)}s: ${
          event.error ?? 'unknown error'
        }`,
      );
      writeNotification(MICA_TURN_NOTIFICATIONS.retrying, {
        threadId: sessionId,
        turnId: lifecycle.getTurnId(),
        attempt: event.attempt,
        maxAttempts: event.maxAttempts,
        delayMs: event.delayMs,
        error: event.error ?? '',
      } satisfies MicaTurnRetrying);
      break;
    case 'turn:finalizing':
      // 模型输出结束、宿主开始收尾（终态 checkpoint / 释放租约 / turn:after）。
      // 这不是终态：客户端只把状态词换成「保存结果」，run 仍然是 running。
      writeNotification(MICA_TURN_NOTIFICATIONS.finalizing, {
        threadId: sessionId,
        turnId: lifecycle.getTurnId(),
      });
      break;
    case 'turn:finish': {
      const turnId = lifecycle.getTurnId();
      lifecycle.endTurn();
      if (!turnId) break;
      const status = event.status === 'completed' ? 'completed' : event.status === 'aborted' ? 'interrupted' : 'failed';
      const turn: CodexTurn = {
        id: turnId,
        items: [],
        itemsView: 'full',
        status,
        error: event.status === 'error' && event.error ? { message: event.error } : null,
        startedAt: null,
        completedAt: Math.floor(Date.now() / 1000),
        durationMs: event.elapsedMs,
      };
      writeNotification(CODEX_NOTIFICATIONS.turnCompleted, { threadId: sessionId, turn });
      break;
    }
    case 'queued':
    case 'dequeue':
    case 'queue:changed': {
      // Mica extension: the Codex protocol has no queue event, so clients would
      // never see an after_iteration input waiting at the host. Emit incremental
      // `mica/queue/*` notifications; Codex clients ignore the unknown method.
      const notification = turnEventToQueueNotification(event, sessionId);
      if (notification) writeNotification(notification.method, notification.params);
      break;
    }
  }
}

export function turnEventToQueueNotification(
  event: HeadlessTurnEvent,
  sessionId: string,
): { method: string; params: unknown } | null {
  if (event.type !== 'queued' && event.type !== 'dequeue' && event.type !== 'queue:changed') return null;
  const pending = (event.type === 'dequeue' ? [] : (event.pending ?? [])).map(inputToQueueItem);
  const base = { threadId: sessionId };
  if (event.type === 'queued') {
    return {
      method: MICA_QUEUE_NOTIFICATIONS.queued,
      params: {
        ...base,
        input: inputToQueueItem(event.input),
        position: event.position,
        pending,
      },
    };
  }
  if (event.type === 'dequeue') {
    return {
      method: MICA_QUEUE_NOTIFICATIONS.dequeue,
      params: { ...base, input: inputToQueueItem(event.input), pending: [] },
    };
  }
  return { method: MICA_QUEUE_NOTIFICATIONS.changed, params: { ...base, pending } };
}

function inputToQueueItem(input: {
  id: string;
  text: string;
  source: RuntimeInput['source'];
  queueMode?: 'after_iteration' | 'after_turn';
}): MicaQueueItem {
  return {
    id: input.id,
    text: input.text,
    source: input.source,
    queueMode: input.queueMode ?? null,
  };
}

/** Models whose metadata was already ensured for this host process. The resume
 * path would otherwise resolve the same model twice in a row (once before the
 * session load, once after), and when models.dev is unreachable each attempt
 * blocks up to 15s — resuming a session then looks hung (and the app-server
 * flow tests' 30s host-ready wait fails). A host only needs the rule once per
 * model; a later snapshot model that differs re-enters through a fresh key. */
const ensuredHostModelRules = new Set<string>();

const providerHintForModel = (model: string | undefined) => micaConfig.providerForModel(model);
async function ensureChatHostModelRule(model: string, provider?: { id?: string; api_base?: string }): Promise<void> {
  if (!model) return;
  // 同一个模型名在网关与原生服务下的档位可以不同，缓存键必须带上服务商。
  const key = provider?.id ? `${provider.id.toLowerCase()}::${model}` : model;
  if (ensuredHostModelRules.has(key)) return;
  ensuredHostModelRules.add(key);
  try {
    await micaConfig.ensureModelRule(model, undefined, provider);
  } catch (error) {
    console.error(
      `Model metadata unavailable for ${model}; using generic defaults: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function cleanupTask(label: string, action: () => unknown | Promise<unknown>, timeoutMs = 2000): Promise<void> {
  let timeout: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      Promise.resolve().then(action),
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error(`cleanup timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } catch (error) {
    console.error(`Failed to ${label}: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function hasRuntimeOverride(override: AgentRuntimeConfigOverride): boolean {
  return override.providerId !== undefined || override.model !== undefined || override.effort !== undefined;
}

/** Match configureForRun's request-time checks without changing the shared agent. */
function validateTurnOverride(agent: AgentRuntime, override: AgentRuntimeConfigOverride): void {
  if (agent.isRunning) throw new Error('Cannot configure agent while it is running');
  const current = agent.config;
  const providerId = override.providerId ?? current.provider.id;
  readAgentRuntimeConfig({
    providerId,
    model: override.model ?? (providerId === current.provider.id ? current.model : undefined),
    effort: override.effort ?? current.effort,
  });
}

/**
 * 解析客户端带上来的 model/effort（desktop 的模型与推理强度选择器、Codex 驱动的
 * thread/* 字段）。
 *
 * 与 `mica exec --variant` 的关键区别：这些值不是用户当场敲的参数，可能是上一次会话
 * 留下的、或者属于另一个模型。所以这里走 clamp —— 档位对不上就收敛并提示，绝不抛错。
 * 抛错会让 host 直接退出，用户看到的是一条永远发不出去的消息。
 *
 * 元数据必须先 await 再算档位：档位集合来自 models.dev（可能只存在于磁盘缓存，随包
 * 种子没有），缓存是异步读的，先算等于把这类模型判成「没有档位」。
 */
const removedProviderIds = new Set<string>();

async function resolveClientOverride(
  ctx: HostContext,
  model: string | undefined,
  effort: string | undefined,
): Promise<ResolvedRuntimeOverride> {
  const previousProviders = micaConfig.get().providers;
  // 配置页可以在这个常驻宿主之外修改 provider 目录与 endpoint。模型选择发生在下一轮
  // 请求开始时，必须比较宿主旧快照与最新 revision；只刷新内存里的旧文档会把新 provider
  // 和已删除的 provider 都判断错。
  await micaConfig.reload();
  const refreshed = micaConfig.refreshProviders();
  for (const provider of previousProviders) {
    if (!refreshed.providers.some((item) => item.id === provider.id)) removedProviderIds.add(provider.id);
  }
  for (const provider of refreshed.providers) removedProviderIds.delete(provider.id);
  const matchedPrefix = model && refreshed.providers.some((provider) => model.startsWith(`${provider.id}/`));
  const removedPrefix = !matchedPrefix && model && [...removedProviderIds].find((id) => model.startsWith(`${id}/`));
  if (removedPrefix) throw new Error(`Provider not found: ${removedPrefix}`);
  const fallbackProviderId = ctx.agent.config.provider.id;
  const probe = resolveRuntimeConfigOverride(refreshed, model, undefined, { fallbackProviderId });
  const targetProvider = refreshed.providers.find(
    (provider) => provider.id === (probe.providerId ?? fallbackProviderId),
  );
  if (!targetProvider) throw new Error(`Provider not found: ${probe.providerId ?? fallbackProviderId}`);
  const targetModel = probe.model ?? ctx.agent.config.model;
  await ensureChatHostModelRule(targetModel, targetProvider);
  // 只给了 effort 时用「会话当前模型」解析，而不是全局默认模型：两者可以不同（切换过
  // 模型、或恢复的会话用的是别的 provider），拿默认模型的档位去收敛会算出另一个值。
  return resolveRuntimeConfigOverride(micaConfig.get(), model ?? targetModel, effort, {
    effortPolicy: 'clamp',
    fallbackProviderId,
  });
}

/** clamp 生效时把「你要的档位」和「实际发出去的档位」告诉用户，避免界面说一套、请求发一套。 */
function warnIfEffortAdjusted(ctx: HostContext, override: ResolvedRuntimeOverride): void {
  if (!override.effortAdjustment) return;
  ctx.warn(describeEffortAdjustment(override.model ?? ctx.agent.config.model, override.effortAdjustment));
}

function describeEffortAdjustment(model: string, adjustment: EffortAdjustment): string {
  if (adjustment.reason === 'unknown-level') {
    return `忽略未知的推理强度「${adjustment.requested}」：可用档位由模型自己声明。`;
  }
  if (adjustment.reason === 'undeclared') {
    return `${model} 没有声明推理强度档位，「${adjustment.requested}」这次不会生效（请求不带推理参数）。`;
  }
  return `${model} 没有「${adjustment.requested}」档，已改用「${adjustment.applied ?? '默认'}」。`;
}
