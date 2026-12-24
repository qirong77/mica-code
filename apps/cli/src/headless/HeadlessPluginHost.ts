import { APP_NAME } from '@packages/mica-config/brand.js';
import { readActiveProviderConfig } from '@packages/mica-config/index.js';
import type { CommandRegistry } from '@packages/mica-commands/index.js';
import { micaCommands } from '@packages/mica-commands/index.js';
import { formatExecError, gitText } from '@packages/mica-common/index.js';
import type { MicaUiConversationMessage } from '@packages/mica-ui/index.js';
import type {
  HookRegistry,
  MicaPlugin,
  PluginIdleCompactOutcome,
  PluginMaintenanceWindow,
  PluginPanelRegistry,
  PluginManager,
  PluginBaseContext,
  PluginSessionMenuRegistry,
  ServiceContainer,
} from '@packages/mica-plugin/index.js';
import type { RuntimeSessionLaunchHookEvent } from '@packages/mica-runtime/index.js';
import { micaPlugin } from '@packages/mica-plugin/index.js';
import type {
  MessageQueueService,
  RuntimeEventBus,
  RuntimeInput,
  SubmitGate,
  SubmitOptions,
  SubmitResult,
} from '@packages/mica-runtime/index.js';
import { micaRuntime } from '@packages/mica-runtime/index.js';
import { micaTools } from '@packages/mica-tools/index.js';
import type { AgentRuntime } from '../agent/AgentRuntime.js';
import {
  configureAgentMaintenance,
  configureIterationRewrite,
  registerIterationRewrite,
} from '../agent/iterationRewrite.js';
import { compactIdleSessionHistory } from '../agent/agentCompaction.js';
import { createPluginSubagentHost } from '../agents/PluginSubagentHost.js';
import { capturePluginModelUsageRecorder, createPluginModels } from '../plugins/pluginModels.js';
import type { SubagentTaskManager } from '../agents/SubagentTaskManager.js';
import type { SessionController } from '../session/SessionController.js';
import { micaSession } from '@packages/mica-session/index.js';
import {
  getPluginHistoricalSession,
  listPluginHistoricalChildren,
  listPluginHistoricalSessions,
} from '../plugins/pluginSessionHistory.js';
import { commandHostToken } from '@packages/mica-builtin-commands/commandHost.js';
import { createPluginPaths } from '../plugins/pluginPaths.js';
import {
  setupMessageQueue,
  setupMicaCodeAppNotify,
  setupSessionAutonomy,
} from '@packages/mica-builtin-commands/index.js';
import { officialPlugins } from '@packages/mica-official-plugins/index.js';
import { createHeadlessRuntimeServices } from './headlessRuntimeServices.js';
import {
  createTurnNoticePublisher,
  TurnNoticeLog,
  type NoticeUpsertOptions,
  type TurnNotice,
  type TurnNoticePush,
} from '../runtime/turnNotices.js';
import type { HeadlessTurnStartResult } from '../runtime/HeadlessTurnExecutor.js';
import type { PluginAskHost } from './PluginAskBroker.js';

export type HeadlessPluginHostOptions = {
  runtimeOverride?: import('../agent/AgentRuntimeConfig.js').AgentRuntimeConfigOverride;
  hooks: HookRegistry;
  agent: AgentRuntime;
  sessionController: SessionController;
  subagentTasks: SubagentTaskManager;
  isBusy: () => boolean;
  /**
   * 这次运行是一次性任务（`mica exec`）还是常驻会话（app-server）。
   *
   * 会改变成本或输出的插件（会话压缩）只在常驻会话里生效：一次性运行没有第二轮，
   * 压缩历史只会改变这一次的开销与结果，基准测试不能被它悄悄影响。
   */
  oneShot?: boolean;
  /**
   * 运行在 desktop 宿主里（Electron 壳 / Web 运行时的 app-server 子进程）。
   *
   * 决定插件能不能拿到 `desktop` 能力面：只有桌面端能看到插件声明的菜单页面、
   * 打开系统设置页，所以依赖它的插件在 CLI / TUI / exec 里整插件跳过，而不是
   * 装载成功却什么都做不了。
   */
  desktopHost?: boolean;
  /**
   * 这个宿主能把会话菜单动作转发给一个真实客户端，但它不是桌面端
   * （`mica app-server --session-menu-host`，远程会话宿主用）。
   *
   * 只开出 `ctx.sessionMenu` 这一面：插件能注册处理器、协议层能转发一次动作，但**没有**
   * `desktop` 身份、面板、桌面入口——那些要真的有人画。与 `desktopHost` 可以同时为真：
   * 桌面宿主本身就是会话菜单宿主。
   */
  sessionMenuHost?: boolean;
  /**
   * 是否加载 `$MICA_HOME/plugins` 下的用户插件。
   *
   * 常驻宿主（`mica app-server`）要加载；`mica exec` 这类一次性运行不加载，避免插件的
   * 定时器、外部命令与额外模型请求混进一次基准运行。
   */
  loadUserPlugins?: boolean;
  /**
   * 轮次之外独占会话做一次改写（会话压缩拿它把历史提前压小）。
   *
   * 由常驻会话宿主提供（它持有 turn lease 与落盘时机）；`mica exec` 不传，插件因此
   * 拿不到 `compactIdleHistory`。
   */
  runIdleTask?: <T>(task: () => Promise<T>, busy: T) => Promise<T>;
  /**
   * 轮次之外单独做一次带租约的写入（落盘后由宿主 flush）。
   *
   * 与 `runIdleTask` 分开是因为后者带着压缩的维护窗口与 `historyReplaced` 通知；
   * 这里只给迟到的异步结果补一次落盘（例如 `turn:after` 之后才返回的长回复摘要）。
   * 正在跑一轮、别的进程持锁时回 `busy`，调用方稍后重试。
   */
  runIdleWrite?: <T>(task: () => Promise<T>, busy: T) => Promise<T>;
  /**
   * 在维护窗口里执行一段耗时工作（`ctx.agent.withMaintenance`）。
   *
   * 窗口意味着「这几秒宿主占着会话」：客户端据此把用户这段时间的发送放进自己的排队行，
   * 等窗口结束后再补发。由常驻会话宿主提供（它才有通知客户端的通路）；不传时插件拿不到
   * 这个能力，只能自己照常执行 task。
   */
  runMaintenance?: <T>(window: PluginMaintenanceWindow, task: () => Promise<T>) => Promise<T>;
  /**
   * 「插件问、用户点一个选项」的通路。
   *
   * 由桌面端的 app-server 提供：它才有 `mica/ask/updated` 这条通知与 `mica/ask/answer`
   * 这个请求。`mica exec` 与 TUI 不传，插件因此拿不到 `ctx.ask`，声明了
   * `requires: ['ask']` 的插件在这些宿主里整插件跳过。
   */
  asks?: PluginAskHost;
  /** Push saved display-only notices with their derived notice slot, without replacing provider history. */
  /** 常驻宿主把一条已记录的 notice 推给客户端（`mica exec` 没有这一半）。 */
  onNotice?: TurnNoticePush;
  onQueueChanged?: (pending: RuntimeInput[]) => void;
  submit: (text: string, options?: SubmitOptions) => Promise<SubmitResult>;
};

export type HeadlessPluginHost = {
  hooks: HookRegistry;
  services: ServiceContainer;
  commands: CommandRegistry;
  events: RuntimeEventBus;
  plugins: PluginManager;
  /** 对话右侧面板的登记表：协议层按 pluginId 取视图、转发动作。 */
  panels: PluginPanelRegistry;
  /** 会话右键菜单动作的登记表：协议层按 pluginId 转发一次动作。 */
  sessionMenus: PluginSessionMenuRegistry;
  /** 「插件问、用户点一个选项」的通路；宿主没提供时为 null。 */
  asks: PluginAskHost | null;
  /** Single-slot queue shared with the HeadlessTurnExecutor. */
  queue: MessageQueueService;
  getCurrentSessionId(): string;
  /** 把启动参数里需要插件认领的部分（目前是 `--thread`）交给插件处理。 */
  applySessionLaunch(options: { thread?: string }): Promise<void>;
  /** Persisted conversation messages: provider history + plugin notices. */
  getConversationMessages(extra?: MicaUiConversationMessage[]): MicaUiConversationMessage[] | undefined;
  /** Session notices (retry hints, failures, command results), never in the provider history. */
  notices: {
    ensure(): TurnNoticeLog;
    /** 落盘并推给客户端；`mica exec` 这类没有客户端的地方只落盘。 */
    show(notice: TurnNotice, options?: NoticeUpsertOptions): void;
  };
  emitRuntimeStart(): Promise<void>;
  emitRuntimeStop(): Promise<void>;
  dispose(): Promise<void>;
};

/**
 * Bridges a HeadlessTurnExecutor.start() result into the plugin-facing
 * SubmitResult shape, so plugins (message-queue and friends) can submit
 * inputs through ctx.runtime.submit exactly like in the interactive runtime.
 *
 * A `busy-remote` start (another process owns the session's turn lease) is
 * reported as `busy` too: the plugin's input was not accepted, and the desktop
 * app surfaces the same state through the turn-level rejection.
 */
export async function startAsSubmit(
  start: (input: RuntimeInput, gate?: SubmitGate) => Promise<HeadlessTurnStartResult>,
  text: string,
  options?: SubmitOptions,
): Promise<SubmitResult> {
  // 插件可以声明自己是系统输入（`source: 'system'`）：自动唤醒、后台任务回报这类
  // 消息不该在会话记录里长成一个「用户说的话」，但模型必须看得到。
  const result = await start(micaRuntime.createRuntimeInput(text, options?.source ?? 'plugin', options), {
    ifIdle: options?.ifIdle,
    shouldSubmit: options?.shouldSubmit,
  });
  // `changed`：提交方的 `shouldSubmit` 在最后一刻放弃了这一轮，不是「忙」，别让它回去排队重试。
  if (result === 'changed') return { ok: false, reason: 'changed' };
  if (result === 'rejected' || result === 'busy-remote') return { ok: false, reason: 'busy' };
  return { ok: true, handled: result === 'queued', queued: result === 'queued' };
}

/**
 * Runs the same built-in plugins as the interactive application, minus the
 * ones that are inherently tied to the terminal UI or to CLI arguments:
 *
 * - MCP stays hand-managed by each headless entry point (it accepts
 *   --mcp-config / --strict-mcp-config / --mcp-init-timeout-ms);
 * - file-mention and the command plugins (/model, /compact, ...) are
 *   input-box features and have no headless equivalent;
 * - user file plugins ($MICA_HOME/plugins) are not scanned.
 *
 * Everything that shapes the agent's capabilities is shared: session_* tools,
 * message queueing, todo_write and the app-notify hooks.
 */
export function createHeadlessPluginHost(options: HeadlessPluginHostOptions): HeadlessPluginHost {
  const { hooks, agent, sessionController, subagentTasks } = options;
  configureIterationRewrite({
    mode: options.oneShot ? 'one-shot' : 'session',
    resolveSessionId: () => sessionController.getCurrentSessionId(),
    onError: (error, pluginId) => {
      const message = error instanceof Error ? error.message : String(error);
      micaPlugin.createPluginLogger(pluginId).error('plugin:iteration-rewrite-failed', { error: message });
      micaPlugin.writePluginHealth(pluginId, { level: 'error', message: `模型请求重写失败：${message}` });
    },
  });
  // 谁的宿主能兑现维护窗口由调用方回答：app-server 有通知客户端的通路，`mica exec` 没有。
  configureAgentMaintenance(options.runMaintenance ?? null);
  const services = new micaPlugin.ServiceContainer();
  const commands = new micaCommands.CommandRegistry();
  const events = new micaRuntime.RuntimeEventBus();
  const plugins = new micaPlugin.PluginManager();
  const panels = new micaPlugin.PluginPanelRegistry();
  const sessionMenus = new micaPlugin.PluginSessionMenuRegistry();
  const queue = new micaRuntime.MessageQueueService();
  // Notices live in the persisted session's conversationMessages, not in the
  // provider history: they are display-only and never reach the model.
  const noticeLog = new TurnNoticeLog(() => agent.toConversationMessages());
  let noticesSessionId: string | null = null;
  const ensureNotices = (): TurnNoticeLog => {
    // A resumed session (or a /new) brings its own persisted notices.
    const sessionId = sessionController.getCurrentSessionId();
    if (sessionId !== noticesSessionId) {
      noticesSessionId = sessionId;
      noticeLog.restore(sessionController.load(sessionId)?.snapshot.conversationMessages);
    }
    return noticeLog;
  };
  // 所有会话通知都从这一个发布点出去：平时「落盘 + 推送」，压缩事务窗口里只暂存进日志，
  // 交给那一次提交（或回滚）决定归宿——见 `createTurnNoticePublisher`。
  const noticePublisher = createTurnNoticePublisher({
    log: ensureNotices,
    save: (conversationMessages) => {
      if (!sessionController.saveCurrent({ allowEmpty: true, conversationMessages })) {
        throw new Error('会话提示未能保存');
      }
    },
    onNotice: options.onNotice,
  });
  const notices = {
    ensure: ensureNotices,
    /**
     * 落盘 + 推给客户端。执行器用它写重试提示：那条提示先是「在重试」，重试成功后
     * 就地改成「重试成功」，客户端得跟着变，不能等重新打开会话才看到。
     */
    show(
      notice: TurnNotice,
      noticeOptions: NoticeUpsertOptions = {},
      extra: MicaUiConversationMessage[] = [],
    ): void {
      noticePublisher.show(notice, noticeOptions, extra);
    },
  };

  const runtimeServices = createHeadlessRuntimeServices({
    runtimeOverride: options.runtimeOverride,
    agent,
    sessionController,
    subagentTasks,
    notices,
    isBusy: options.isBusy,
    submit: options.submit,
  });
  // headless 下 `agent` 就是当前会话的 agent：没有多会话菜单，所以它就是默认 owner。
  const pluginSubagents = createPluginSubagentHost({
    defaultAgent: agent,
    taskManager: subagentTasks,
    resolveCurrentAgent: () => agent,
    resolveSessionId: () => sessionController.getCurrentSessionId(),
    // 旁问不属于任何 turn：记完立刻落盘，否则重启后这次开销就没了。
    persistUsage: (owner) => {
      if (owner.isRunning) return;
      const pending = sessionController.saveCurrentAsync?.({ allowEmpty: true });
      if (pending) void pending.catch((error) => console.error('Failed to persist plugin usage:', error));
      else sessionController.saveCurrent({ allowEmpty: true });
    },
  });

  const hostRegistration = services.register(commandHostToken, {
    agent,
    sessionController,
    services: runtimeServices,
    registerCommand(ctx, command, commandOptions = {}) {
      const disposable = ctx.commands.register({
        name: command.name,
        description: command.description,
        completionItems: command.completionItems,
        scope: 'local-only',
        allowDuringTurn: commandOptions.allowDuringTurn,
        pluginId: ctx.pluginId,
        async handler(_commandCtx, args) {
          await command.action(args || undefined);
          return { ok: true };
        },
      });
      ctx.onDispose(() => disposable.dispose());
    },
  });
  plugins.register({
    id: 'builtin.headless-command-host',
    name: 'Headless Command Host',
    priority: -1000,
    required: true,
    setup(ctx) {
      ctx.onDispose(() => hostRegistration.dispose());
    },
  });

  const builtinPlugins: Array<{ id: string; name: string; required?: boolean; setup: MicaPlugin['setup'] }> = [
    { id: 'runtime.messageQueue', name: 'Message Queue', setup: setupMessageQueue },
    { id: 'session-autonomy', name: 'Session Autonomy', setup: setupSessionAutonomy },
    // 内置 prompt 与工具注册在 TUI / app-server / exec 三端必须一致：只注册在一处，
    // 三端装配必须一致。
    { id: 'builtin.mica-code-app-notify', name: `Built-in ${APP_NAME} App Notify`, setup: setupMicaCodeAppNotify },
  ];
  for (const plugin of builtinPlugins) {
    plugins.register({
      id: `builtin.${plugin.id}`,
      name: `Built-in ${plugin.name}`,
      required: plugin.required ?? false,
      setup: plugin.setup,
    });
  }
  for (const plugin of officialPlugins) {
    plugins.register(plugin);
  }

  // Persisted conversation = provider history + notices threaded back into the
  // position they were created at (see TurnNoticeLog), matching the
  // interactive session's uiState without rendering anything.
  // An empty list must stay "unset": SessionController.saveCurrent treats an
  // empty conversation as "delete this session" unless allowEmpty is passed.
  const getConversationMessages = (extra?: MicaUiConversationMessage[]): MicaUiConversationMessage[] | undefined => {
    const messages = notices.ensure().compose(extra);
    return messages.length > 0 ? messages : undefined;
  };

  // 迟到的异步 notice 可能落在轮次租约释放之后（云端尤其如此）：此时同步的
  // `withCurrentWriteLease` 拿不到写租约，改由空闲写入路径补一次带租约的落盘。
  // 一轮还没收尾、或者别的进程正拿着租约时短暂重试几次，不把提示直接丢掉。
  const DEFERRED_NOTICE_RETRY_MS = 200;
  const DEFERRED_NOTICE_MAX_ATTEMPTS = 25;
  let hostDisposed = false;
  const deferredNoticeTimers = new Set<ReturnType<typeof setTimeout>>();
  const clearDeferredNotices = () => {
    for (const timer of deferredNoticeTimers) clearTimeout(timer);
    deferredNoticeTimers.clear();
  };
  const writeDeferredNotice = (sessionId: string, publish: () => void, attempt = 0): void => {
    if (hostDisposed || !options.runIdleWrite) return;
    if (sessionController.getCurrentSessionId() !== sessionId) return;
    let handled = false;
    void options
      .runIdleWrite<boolean>(async () => {
        if (hostDisposed || sessionController.getCurrentSessionId() !== sessionId) return false;
        const loaded = sessionController.load(sessionId);
        if (loaded) notices.ensure().restore(loaded.snapshot.conversationMessages);
        publish();
        handled = true;
        return true;
      }, false)
      .then((written) => {
        if (written || handled || hostDisposed) return;
        if (attempt >= DEFERRED_NOTICE_MAX_ATTEMPTS) {
          console.warn('[mica] plugin notice was not written: session stayed busy', { sessionId });
          return;
        }
        const timer = setTimeout(() => {
          deferredNoticeTimers.delete(timer);
          writeDeferredNotice(sessionId, publish, attempt + 1);
        }, DEFERRED_NOTICE_RETRY_MS);
        timer.unref?.();
        deferredNoticeTimers.add(timer);
      })
      .catch((error) => {
        console.warn('[mica] plugin notice write failed:', error instanceof Error ? error.message : String(error));
      });
  };

  const paths = createPluginPaths();
  const sessionStore = micaSession.createStore();

  const baseContext: PluginBaseContext = {
    paths,
    // 启停是运行期的事：官方插件照单注册（停用的在装配阶段被跳过），用户插件目录也由
    // manager 按当前名单重新扫描——下一轮开始前对齐一次，所以改完不必重开这个进程。
    ...(options.loadUserPlugins
      ? {
          pluginStateSync: {
            host: 'app-server' as const,
            // 名单一变就对齐；正在跑的一轮里先记下来，等 `turn:after` 再动。
            canSyncNow: () => !options.isBusy(),
            loadUserPlugins: ({ disabled }: { disabled: string[] }) =>
              micaPlugin.loadUserPlugins(plugins, { pluginsDir: paths.plugins, disabled }),
          },
        }
      : {}),
    ...(options.desktopHost ? { desktop: { host: 'desktop' as const } } : {}),
    // 面板是「插件给数据、宿主画出来」的界面，只有桌面宿主有位置渲染它；CLI / exec 里
    // 传了登记表也没人读，所以跟着 desktopHost 一起开关。
    ...(options.desktopHost ? { desktopPanels: panels } : {}),
    // 会话右键菜单同理：菜单在桌面上，动作处理器活在插件所在的这个进程里。
    ...(options.desktopHost ? { desktopSessionMenus: sessionMenus } : {}),
    // 画菜单的不一定是桌面端：远程会话宿主只开「注册并运行一次动作」这一面，两份入口
    // 指向同一个登记表，协议层只认里面那一个处理器。
    ...(options.desktopHost || options.sessionMenuHost ? { sessionMenus } : {}),
    services,
    hooks,
    commands,
    events,
    // 一个进程一条会话：owner 在这里不参与解析，改名也只会落到当前会话上。
    session: {
      captureOwner: () => agent,
      describe: () => {
        const parentSessionId = sessionController.getParentSessionId();
        return {
          id: sessionController.getCurrentSessionId(),
          title: sessionController.getCurrentDisplayTitle(),
          titleSource: sessionController.getCurrentTitleSource(),
          cwd: process.cwd(),
          role: agent.role,
          ...(parentSessionId ? { parentSessionId } : {}),
          provider: agent.config.provider.id,
          model: agent.config.model,
        };
      },
      // 用户眼前的那份对话（落盘快照），不是 provider history：后者在 compact 后是摘要，
      // 刚恢复还没跑过轮次的会话在进程里甚至是空的。
      messages: () => sessionController.getConversationMessages(),
      listRecent: (historyOptions) => listPluginHistoricalSessions(sessionStore, historyOptions),
      rename: (title, renameOptions) =>
        sessionController.renameCurrent(title, { source: renameOptions?.source ?? 'auto' }),
    },
    historicalSessions: {
      listRecent: (historyOptions) => listPluginHistoricalSessions(sessionStore, historyOptions),
      get: (id) => getPluginHistoricalSession(sessionStore, id),
      listChildren: (parentSessionId, historyOptions) =>
        listPluginHistoricalChildren(sessionStore, parentSessionId, historyOptions),
    },
    sessionStateFor: (pluginId) => ({
      get: () => agent.getPluginState(pluginId),
      // 没有会话就抛出：静默丢弃写入会让插件以为状态存住了，实际下一轮读回 undefined。
      set: (value) => {
        if (!agent.setPluginState) throw new Error(`session state unavailable for ${pluginId}`);
        agent.setPluginState(pluginId, value);
      },
      clear: () => agent.clearPluginState?.(pluginId),
    }),
    sessionSettingsFor: (pluginId) => ({
      read: () => agent.getPluginSessionSettings?.(pluginId),
      write: (value) => {
        if (!agent.setPluginSessionSettings) throw new Error(`session settings unavailable for ${pluginId}`);
        agent.setPluginSessionSettings(pluginId, value);
      },
    }),
    ...(options.asks ? { askFor: (pluginId: string) => options.asks!.forPlugin(pluginId) } : {}),
    promptSections: agent.promptSections,
    agentRegistry: {
      mode: options.oneShot ? 'one-shot' : 'session',
      onIterationRewrite: (pluginId, handler) => registerIterationRewrite(pluginId, handler),
      lastUsage: () => {
        const usage = agent.getSnapshot()?.lastUsage;
        if (!usage || !Number.isFinite(usage.inputTokens)) return null;
        return { inputTokens: usage.inputTokens, model: usage.model ?? '' };
      },
      contextWindowSize: () => agent.getSnapshot()?.contextWindowSize,
      // 轮次之外的压缩走同一条落盘路径：由宿主决定「现在能不能写」（lease + 对齐磁盘），
      // 插件只决定「什么时候值得压」。一次调用 = 一个租约 + 一个维护窗口 + 一次落盘：
      // 快速压缩与「要不要接着模型压缩」都在宿主内部完成，失败一起回滚。
      ...(options.runIdleTask
        ? {
            compactIdleHistory: (pluginId, hook) =>
              options.runIdleTask!<PluginIdleCompactOutcome>(
                () =>
                  // `afterApply` 里插件的 `ctx.ui.notice` 也属于这次压缩：窗口里它只进
                  // notice 日志，由下面那一次 `saveCurrent` 一起写下去；压缩失败则连它
                  // 一起撤回。成功不单独推送——客户端按 `historyReplaced` 重载这条会话。
                  compactIdleSessionHistory({
                    withNoticeTransaction: noticePublisher.transaction,
                    agent,
                    sessionController,
                    // 压缩本身就是一次清理：先撤掉旧的过程回执（上一次的压缩回执、重试结果、
                    // 失败的长回复摘要），`afterApply` 再把这次压缩的结果写进去。
                    pruneNotices: () => notices.ensure().dropProcessReceipts(),
                    // 摘要请求要能归到发起它的插件：统计页按插件归组，缺了这个 id
                    // 就只能显示成「内核兜底」。
                    pluginId,
                    conversationMessages: () => getConversationMessages(),
                    ...(hook?.mode ? { mode: hook.mode } : {}),
                    ...(hook?.clearToolResultsOnly ? { clearToolResultsOnly: true } : {}),
                    ...(hook?.summarize ? { summarize: hook.summarize } : {}),
                    // 插件在「读到那份历史」时决定要压；宿主取到 lease 后先对齐磁盘，
                    // 所以这一次核对看到的就是真要压的那份记录。
                    ...(hook?.shouldApply ? { shouldApply: hook.shouldApply } : {}),
                    ...(hook?.afterApply ? { afterApply: hook.afterApply } : {}),
                  }),
                // 拿不到租约是「这次没做」，不是失败：插件据此等下一拍再试。
                { status: 'skipped', reason: 'busy' },
              ),
          }
        : {}),
      ...(options.runMaintenance ? { withMaintenance: options.runMaintenance } : {}),
    },
    subagentsFor: (pluginId) => pluginSubagents.forPlugin(pluginId),
    // 插件自己的模型请求同样要记账：app-server 就是常驻会话，漏了这一笔 Stats 会少算。
    pluginModels: createPluginModels({
      captureRecorder: () => capturePluginModelUsageRecorder(sessionController),
      // 插件选的服务商或「跟随默认模型」都由宿主按配置解析。
      resolveProvider: (selection) => readActiveProviderConfig(selection),
      // 插件自己的模型请求同样要进轨迹：app-server 是常驻会话，漏了这一笔，
      // 「起标题为什么慢」「哪个插件在反复失败」在复盘里就永远没有出处。
      trace: ({ pluginId, purpose, model, providerId, protocol, input }) => {
        const run = agent.startHelperRun({ kind: 'plugin-llm', pluginId, purpose, model, providerId, protocol, input });
        return { ...run.callbacks, finish: run.finish };
      },
    }),
    runtime: {
      submit: options.submit,
      queue: {
        isBusy: () => options.isBusy(),
        enqueue: (_owner, input) => queue.enqueue(input),
        dequeue: () => {
          const removed = queue.dequeue();
          if (removed) options.onQueueChanged?.(queue.list());
          return removed;
        },
        list: () => queue.list(),
      },
    },
    tools: {
      register: (tool, toolOptions = {}) => {
        const registered = micaTools.registerRuntime(tool, {
          primaryAgentOnly: toolOptions.primaryAgentOnly,
          group: toolOptions.group,
          // 图标跟着工具实例走：桌面渲染层读的是注册表的投影（见 publishIcons）。
          icon: toolOptions.icon,
          // 门控工具：会话里加载过这条 skill 之后才进工具列表（见 AgentRuntime 的工具过滤）。
          skill: toolOptions.skill,
          // 会话条件：按当前会话状态决定工具进不进本轮工具列表。
          available: toolOptions.available,
        });
        return {
          dispose: () => {
            micaTools.unregisterRuntime(registered);
          },
        };
      },
    },
    ui: {
      submit() {},
      showMessage() {},
      notice(content, noticeOptions = {}) {
        const publish = () =>
          runtimeServices.showNotice(content, undefined, {
            ...(noticeOptions.displayContent !== undefined ? { displayContent: noticeOptions.displayContent } : {}),
            ...(typeof noticeOptions.title === 'string' && noticeOptions.title.trim()
              ? { title: noticeOptions.title.trim() }
              : {}),
            ...(noticeOptions.variant ? { variant: noticeOptions.variant } : {}),
            ...(noticeOptions.command ? { command: noticeOptions.command } : {}),
            ...(noticeOptions.surface ? { surface: noticeOptions.surface } : {}),
            ...(noticeOptions.status ? { status: noticeOptions.status } : {}),
            ...(noticeOptions.replace ? { replace: true } : {}),
          });
        if (!options.runIdleTask) return publish();
        const written = sessionController.withCurrentWriteLease((acquired) => {
          if (acquired) {
            const loaded = sessionController.refreshFromStore();
            if (loaded?.ok) notices.ensure().restore(loaded.session.snapshot.conversationMessages);
          }
          publish();
        });
        if (written) return;
        if (!options.runIdleWrite) throw new Error('会话已关闭或正在其他窗口写入，提示未保存');
        writeDeferredNotice(sessionController.getCurrentSessionId(), publish);
      },
      status: {
        upsert() {},
        remove() {
          return true;
        },
      },
      input: {
        getText: () => '',
        registerFileMentionProvider: () => ({ dispose() {} }),
      },
    },
    git: {
      text: gitText,
      formatError: formatExecError,
    },
    logger: {
      info() {},
      warn(message, data) {
        console.error(`[plugin] ${message}`, data ?? '');
      },
      error(message, data) {
        console.error(`[plugin] ${message}`, data ?? '');
      },
    },
  };

  // `mica app-server`（桌面端的常驻宿主）也要装用户插件：桌面入口、对话右侧面板都要靠
  // 它。`mica exec` 是一次性运行，不装——那边任何定时器/外部命令都会污染一次基准运行。
  // 那一步（含 `plugin-status.json` 的写入）由 manager 按 `pluginStateSync` 一并完成：
  // 启停要在运行期重新走同一条路，写盘不能只发生在启动那一次。
  // 这个进程装配插件，注册表就是能力的唯一事实来源：关掉配置页那套静态兜底，
  // 否则停用一个插件之后它的工具仍会从描述里补回来。
  micaTools.setRuntimeToolFallback(false);
  // 工具图标投影：桌面渲染层在另一个进程，靠 `$MICA_HOME/tool-icons.json` 拿到插件工具
  // 长什么样（没启动会话的历史消息也要画对）。
  //
  // 只由常驻宿主写：`mica exec` 是回合一结束就退的一次性运行，它写出来的那份会少掉
  // 「那里没装配的插件」（桌面专属的 `ask` 之类），反而让桌面工具行只能靠名字推断。
  if (!options.oneShot) {
    micaTools.publishIcons(paths.config);
    // 目录投影：配置页 / 桌面设置页不加载插件，靠 `$MICA_HOME/plugin-tools.json` 列出
    // 插件自己注册的工具（`subagent_*` 这类没法在静态表里逐条维护）。
    micaTools.publishCatalog(paths.config);
  }
  const setupPromise = plugins.setupAll(baseContext);

  const host: HeadlessPluginHost = {
    hooks,
    services,
    commands,
    events,
    plugins,
    panels,
    sessionMenus,
    asks: options.asks ?? null,
    queue,
    getCurrentSessionId: () => sessionController.getCurrentSessionId(),
    async applySessionLaunch(launch) {
      const thread = typeof launch.thread === 'string' ? launch.thread.trim() : '';
      if (!thread) return;
      await setupPromise;
      const event: RuntimeSessionLaunchHookEvent = {
        runtime: host,
        owner: agent,
        sessionId: sessionController.getCurrentSessionId(),
        thread,
      };
      const result = await hooks.guard('session:launch', event);
      if (!result.handled) {
        throw new Error(
          `无法绑定 Thread「${thread}」：没有插件认领 session:launch（Thread 插件可能未启用）`,
        );
      }
    },
    getConversationMessages,
    notices,
    async emitRuntimeStart() {
      await setupPromise;
      await hooks.emit('runtime:start', { runtime: host });
    },
    async emitRuntimeStop() {
      await hooks.emit('runtime:stop', { runtime: host });
    },
    async dispose() {
      hostDisposed = true;
      clearDeferredNotices();
      try {
        await plugins.disposeAll();
      } finally {
        pluginSubagents.disposeAll();
        // 还在等的问题按「宿主停了」结束：卡片留在页面上会永远没有人回答。
        options.asks?.dispose();
      }
    },
  };
  return host;
}
