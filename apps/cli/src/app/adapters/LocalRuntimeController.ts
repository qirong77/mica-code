import { LiveTurnProjection } from '../../runtime/LiveTurnProjection.js';
import { turnControl } from '../../runtime/turnControl.js';
import type { AgentQueryContent } from '@packages/mica-agent/index.js';
import { describeRequestError, REQUEST_MAX_RETRIES } from '@packages/mica-agent/core/retry.js';
import { runtimeEnv } from '@packages/mica-config/runtimeEnv.js';
import { readPromptControls } from '@packages/mica-config/promptControls.js';

import { micaUi, type MicaUiConversationMessage } from '@packages/mica-ui/index.js';
import type { CommandRegistry } from '@packages/mica-commands/index.js';
import type { HookRegistry, ServiceContainer } from '@packages/mica-plugin/index.js';
import {
  micaRuntime,
  type AbortResult,
  type RuntimeController,
  type RuntimeInput,
  type RuntimeInputReceivedHookEvent,
  type RuntimeStatus,
  type RuntimeTurnAfterHookEvent,
  type RuntimeViewSnapshot,
  type SubmitGate,
  type SubmitOptions,
  type SubmitResult,
  type TurnOutcome,
} from '@packages/mica-runtime/index.js';
import { AgentAbortError, type AgentRuntime } from '../../agent/AgentRuntime.js';
import type { SubagentTaskManager } from '../../agents/SubagentTaskManager.js';
import type { RuntimeTurnLease, SessionController } from '../../session/SessionController.js';
import { getActiveContext } from '../activeContext.js';
import {
  normalizeUiState,
  type TerminalAgentSession,
  type TerminalAgentTurnOutcome,
} from '../../agents/terminalAgentSessions.js';
import { uncommittedResponseText } from '../../runtime/conversationHistory.js';

const ALLOW_DURING_EXCLUSIVE_TASK_COMMANDS = new Set(['status', 'task', 'agents', 'new']);
const MAX_RESPONSE_BUFFER_CHARS = runtimeEnv.ui.responseTextMaxChars;
const RESPONSE_TRUNCATION_MARKER = '[response display truncated]\n';
const ERROR_NOTICE_COMMAND = '/error';
const STOP_ABORT_WAIT_MS = 5000;
const EXTERNAL_SESSION_REFRESH_MS = 1000;

type RuntimeActiveContext = {
  agentSessions: {
    findByAgent(agent: AgentRuntime): TerminalAgentSession | undefined;
  };
  uiBridge?: {
    syncAgentStatusItems(): void;
  };
};

type MicaUiNoticeMessage = Extract<MicaUiConversationMessage, { role: 'notice' }>;

export class LocalRuntimeController implements RuntimeController {
  readonly events = new micaRuntime.RuntimeEventBus();
  readonly queue = {
    enqueue: (input: RuntimeInput) => this.queueFor(this.queueAgent()).enqueue(input),
    dequeue: () => this.queueFor(this.queueAgent()).dequeue(),
    dequeueByMode: (mode: RuntimeInput['queueMode']) => this.queueFor(this.queueAgent()).dequeueByMode(mode),
    clear: () => this.queueFor(this.queueAgent()).clear(),
    list: () => this.queueFor(this.queueAgent()).list(),
    count: () => this.queueFor(this.queueAgent()).count(),
  };
  private readonly runningAgents = new Set<AgentRuntime>();
  private readonly responseBuffers = new Map<AgentRuntime, string>();
  private readonly liveTurns = new Map<AgentRuntime, LiveTurnProjection>();

  liveTurnFor(agent: AgentRuntime): LiveTurnProjection | undefined {
    return this.liveTurns.get(agent);
  }

  private readonly committedResponseBuffers = new Map<AgentRuntime, string>();
  private readonly queues = new Map<AgentRuntime, InstanceType<typeof micaRuntime.MessageQueueService>>();
  private readonly systemQueues = new Map<AgentRuntime, RuntimeInput[]>();
  private readonly sessionControllers = new Map<AgentRuntime, SessionController>();
  /** 本会话已请求清空或重写历史时，正在跑的轮次按清理收尾，不回写中断内容。 */
  private readonly clearingAgents = new Set<AgentRuntime>();
  private readonly exclusiveTasks = new Map<AgentRuntime, { id: number; label: string }>();
  private readonly activeTurns = new Set<Promise<unknown>>();
  private hookAgent: AgentRuntime | null = null;
  private nextExclusiveTaskId = 1;
  private stopping = false;
  private sessionRefreshTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private agent: AgentRuntime,
    private sessionController: SessionController,
    private readonly commands: CommandRegistry,
    private readonly hooks: HookRegistry,
    private readonly services: ServiceContainer,
    private readonly subagentTasks?: Pick<SubagentTaskManager, 'killRunningForOwner'>,
  ) {
    this.sessionControllers.set(agent, sessionController);
  }

  async start(): Promise<void> {
    this.stopping = false;
    if (!this.sessionRefreshTimer) {
      this.sessionRefreshTimer = setInterval(() => this.refreshIdleCurrentSession(), EXTERNAL_SESSION_REFRESH_MS);
    }
    await this.hooks.emit('runtime:start', { runtime: this });
  }

  getCurrentSessionId(): string {
    return this.sessionController.getCurrentSessionId();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.sessionRefreshTimer) {
      clearInterval(this.sessionRefreshTimer);
      this.sessionRefreshTimer = null;
    }
    for (const agent of this.runningAgents) {
      agent.abort();
    }
    if (this.activeTurns.size > 0) {
      await waitForActiveTurns(this.activeTurns, STOP_ABORT_WAIT_MS);
    }
    await this.hooks.emit('runtime:stop', { runtime: this });
    this.responseBuffers.clear();
    this.committedResponseBuffers.clear();
    this.queues.clear();
    this.systemQueues.clear();
    this.sessionControllers.clear();
    this.clearingAgents.clear();
    this.exclusiveTasks.clear();
  }

  disposeAgent(agent: AgentRuntime): void {
    this.responseBuffers.delete(agent);
    this.committedResponseBuffers.delete(agent);
    this.queues.delete(agent);
    this.systemQueues.delete(agent);
    this.sessionControllers.delete(agent);
    this.clearingAgents.delete(agent);
    this.exclusiveTasks.delete(agent);
    this.runningAgents.delete(agent);
  }

  getStatus(): RuntimeStatus {
    return { running: this.runningAgents.has(this.queueAgent()) };
  }

  getSnapshot(): RuntimeViewSnapshot {
    return {
      status: this.getStatus(),
      pendingInputs: this.queue.list(),
    };
  }

  appendResponseText(text: string): string {
    const next = appendBoundedText(
      this.responseBuffers.get(this.agent) ?? '',
      text,
      MAX_RESPONSE_BUFFER_CHARS,
      RESPONSE_TRUNCATION_MARKER,
    );
    this.responseBuffers.set(this.agent, next);
    return next;
  }

  appendResponseTextFor(agent: AgentRuntime, text: string): string {
    const next = appendBoundedText(
      this.responseBuffers.get(agent) ?? '',
      text,
      MAX_RESPONSE_BUFFER_CHARS,
      RESPONSE_TRUNCATION_MARKER,
    );
    this.responseBuffers.set(agent, next);
    return next;
  }

  setResponseBufferFor(agent: AgentRuntime, text: string): void {
    this.responseBuffers.set(agent, text);
  }

  getResponseBufferFor(agent: AgentRuntime): string {
    return this.responseBuffers.get(agent) ?? '';
  }

  clearResponseBuffer(): void {
    this.responseBuffers.set(this.agent, '');
  }

  clearResponseBufferFor(agent: AgentRuntime): void {
    this.responseBuffers.set(agent, '');
  }

  clear(): void {
    const isRunning = this.runningAgents.has(this.agent);
    this.responseBuffers.set(this.agent, '');
    if (isRunning) {
      this.clearingAgents.add(this.agent);
    } else {
      this.clearingAgents.delete(this.agent);
    }
    this.queue.clear();
    this.systemQueues.delete(this.agent);
    this.events.publish({ type: 'queue:changed', pendingInputs: this.queue.list(), owner: this.agent });
  }

  switchSession(agent: AgentRuntime, sessionController: SessionController): void {
    this.agent = agent;
    this.sessionController = sessionController;
    this.sessionControllers.set(agent, sessionController);
    this.events.publish({ type: 'queue:changed', pendingInputs: this.queue.list(), owner: agent });
  }

  getQueueOwner(): AgentRuntime {
    return this.queueAgent();
  }

  enqueueForAgent(agent: AgentRuntime, input: RuntimeInput): boolean {
    return this.queueFor(agent).enqueue(input);
  }

  dequeueForAgent(agent: AgentRuntime): RuntimeInput | null {
    return this.queueFor(agent).dequeue();
  }

  listQueueForAgent(agent: AgentRuntime): RuntimeInput[] {
    return this.queueFor(agent).list();
  }

  countQueueForAgent(agent: AgentRuntime): number {
    return this.queueFor(agent).count();
  }

  deliverSystemInput(agent: AgentRuntime, text: string, displayMessage: string): void {
    if (this.stopping) return;
    if (!this.sessionControllerFor(agent)) return;
    const input = micaRuntime.createRuntimeInput(text, 'system');
    const queue = this.systemQueues.get(agent) ?? [];
    queue.push(input);
    this.systemQueues.set(agent, queue);
    this.events.publish({ type: 'notification', level: 'info', message: displayMessage, owner: agent, ttl: 6000 });
  }

  isAgentBusy(agent = this.agent): boolean {
    return this.runningAgents.has(agent) || this.exclusiveTasks.has(agent);
  }

  getExclusiveTask(agent = this.agent): { label: string } | null {
    return this.exclusiveTasks.get(agent) ?? null;
  }

  beginExclusiveTask(agent: AgentRuntime, label: string): () => void {
    if (this.runningAgents.has(agent)) {
      throw new Error('Agent is running; wait or abort before starting another task');
    }
    const existing = this.exclusiveTasks.get(agent);
    if (existing) {
      throw new Error(`${existing.label} is already running`);
    }
    const id = this.nextExclusiveTaskId++;
    this.exclusiveTasks.set(agent, { id, label });
    return () => {
      const current = this.exclusiveTasks.get(agent);
      if (current?.id !== id) return;
      this.exclusiveTasks.delete(agent);
    };
  }

  editLastPendingInput(): string | null {
    const owner = this.queueAgent();
    const input = this.queueFor(owner).removeLast();
    this.events.publish({ type: 'queue:changed', pendingInputs: this.queueFor(owner).list(), owner });
    return input?.text ?? null;
  }

  async submit(rawText: string, options: SubmitOptions = {}): Promise<SubmitResult> {
    const text = rawText.trim();
    if (!text) return { ok: false, reason: 'empty' };

    const parsedCommand = this.commands.resolve(text);
    if (parsedCommand) {
      const activeTask = this.exclusiveTasks.get(this.agent);
      if (activeTask && !ALLOW_DURING_EXCLUSIVE_TASK_COMMANDS.has(parsedCommand.command.name)) {
        this.events.publish({
          type: 'notification',
          level: 'warn',
          message: `${activeTask.label} 正在执行，完成后再执行该命令`,
          owner: this.agent,
        });
        return { ok: false, reason: 'busy' };
      }
      if (this.runningAgents.has(this.agent) && parsedCommand.command.allowDuringTurn !== true) {
        this.events.publish({
          type: 'notification',
          level: 'warn',
          message: '当前任务运行中，稍后再执行该命令',
          owner: this.agent,
        });
        return { ok: false, reason: 'busy' };
      }

      await this.hooks.emit('command:before', {
        runtime: this,
        command: parsedCommand.command,
        args: parsedCommand.args,
      });
      const result = await this.commands.execute(text, { runtime: this, services: this.services });
      await this.hooks.emit('command:after', {
        runtime: this,
        command: parsedCommand.command,
        args: parsedCommand.args,
        result,
      });
      if (!result.ok) {
        this.events.publish({
          type: 'notification',
          level: 'error',
          message: result.error instanceof Error ? result.error.message : String(result.error),
          owner: this.agent,
        });
        return { ok: false, reason: 'command_failed', error: result.error };
      }
      return { ok: true, handled: true };
    }

    // 以 `/` 开头但不是已注册命令的输入是敲错的命令，不应当作普通消息
    // 发给模型（会得到一段莫名其妙的长回复）。提示 Unknown command。
    if (text.startsWith('/') && text.length > 1) {
      this.events.publish({
        type: 'notification',
        level: 'warn',
        message: `Unknown command: ${text}。输入 /help 查看可用命令`,
        owner: this.agent,
      });
      return { ok: false, reason: 'unknown_command' };
    }

    const targetAgent = this.submissionAgent(options);
    const targetSessionController = this.sessionControllers.get(targetAgent) ?? this.sessionController;
    return this.submitInputToAgent(text, targetAgent, targetSessionController, options);
  }

  async submitToAgent(
    agent: AgentRuntime,
    sessionController: SessionController,
    rawText: string,
    options: SubmitOptions = {},
  ): Promise<SubmitResult> {
    const text = rawText.trim();
    if (!text) return { ok: false, reason: 'empty' };
    this.sessionControllers.set(agent, sessionController);
    return this.submitInputToAgent(text, agent, sessionController, options);
  }

  private async submitInputToAgent(
    text: string,
    targetAgent: AgentRuntime,
    targetSessionController: SessionController,
    options: SubmitOptions,
  ): Promise<SubmitResult> {
    const gate: SubmitGate = { ifIdle: options.ifIdle === true, shouldSubmit: options.shouldSubmit };
    // 延迟生成的自动消息不许排队：只要这一轮在跑、有独占任务或排队槽被占，就不算空闲，
    // 直接拒绝——让它排进用户的队列，会在别人的一轮结束后突然插进一句没打算回的话。
    if (gate.ifIdle && !this.isIdleForSubmission(targetAgent)) {
      return { ok: false, reason: 'busy' };
    }
    // 入口就先问一次，避免过了 hook（message-queue 会在那里入队）才发现该放弃。
    if (!micaRuntime.passesSubmitGate(gate)) return { ok: false, reason: 'changed' };

    const input = micaRuntime.createRuntimeInput(text, options.source ?? 'ui', {
      queueMode: options.queueMode,
      displayText: options.displayText,
    });
    const activeTask = this.exclusiveTasks.get(targetAgent);
    if (activeTask) {
      this.events.publish({
        type: 'notification',
        level: 'warn',
        message: `${activeTask.label} 正在执行，完成后再发送对话`,
        owner: targetAgent,
      });
      return { ok: false, reason: 'busy' };
    }

    const inputHook = await this.hooks.guard<RuntimeInputReceivedHookEvent>('input:received', {
      input,
      isCommand: false,
      owner: targetAgent,
      // guard 是异步的：交给插件的准入条件让真正入队的那一方（message-queue）在同步入队
      // 前再问一次，别把一条已经过期的自动消息留在队列里。
      gate,
    });

    if (inputHook.blocked) {
      // `changed` 是提交方自己放弃（历史变了），`busy` / `queue_full` 是这会儿发不了：
      // 前者别让调用方回去排队重试，后者可以。
      return { ok: false, reason: inputHook.reason === 'changed' ? 'changed' : 'busy' };
    }
    if (inputHook.handled) {
      return { ok: true, handled: true, queued: inputHook.reason === 'queued' };
    }

    // 等 hook 回来时会话可能已经不空闲了（用户在 guard 里发了一轮、或刚好排进一条输入）：
    // `ifIdle` 的提交到这一步仍要拒绝，而不是接着开一轮。
    if (gate.ifIdle && !this.isIdleForSubmission(targetAgent)) {
      return { ok: false, reason: 'busy' };
    }
    if (this.runningAgents.has(targetAgent)) {
      this.events.publish({
        type: 'notification',
        level: 'warn',
        message: '当前任务运行中',
        owner: targetAgent,
      });
      return { ok: false, reason: 'busy' };
    }

    const lease = await targetSessionController.acquireRuntimeLease();
    if (!lease) {
      this.events.publish({
        type: 'notification',
        level: 'warn',
        message: '该会话正在另一个终端或远程页面运行，请等待完成后再发送',
        owner: targetAgent,
      });
      return { ok: false, reason: 'busy' };
    }

    const outcome = await this.trackTurn(
      this.runTurnWithLease(inputHook.event.input, targetAgent, targetSessionController, lease, gate),
    );
    return outcome === 'changed' ? { ok: false, reason: 'changed' } : { ok: true };
  }

  private async runTurnWithLease(
    input: RuntimeInput,
    agent: AgentRuntime,
    sessionController: SessionController,
    lease: RuntimeTurnLease,
    gate: SubmitGate,
  ): Promise<'ran' | 'changed'> {
    try {
      const refreshed = await sessionController.refreshFromStoreAsync();
      if (refreshed?.ok) {
        this.applyRefreshedSession(agent, refreshed.session.turnState);
      }
      // 拿到锁、看过磁盘上最新的会话之后再问最后一次：这一轮真正要写的就是这份历史。
      // 返回 false 就整轮不开始——不写用户消息、不播报 turn:started、输入也不进队列。
      if (!micaRuntime.passesSubmitGate(gate)) return 'changed';
      await this.runTurn(input, agent, sessionController, lease);
      return 'ran';
    } finally {
      await sessionController.releaseRuntimeLease(lease);
    }
  }

  private refreshIdleCurrentSession(): void {
    try {
      const agent = this.agent;
      const sessionController = this.sessionController;
      if (this.stopping || this.isAgentBusy(agent)) return;
      // Inspect the current session once (not twice): skip when it is running
      // in another process or unchanged, and only then resume on a real
      // external change. This keeps the per-second poll cheap even for large
      // sessions, where the old double-load + full signature compare blocked
      // the main thread for ~100ms+ every tick.
      const peek = sessionController.peekExternalChange();
      if (!peek || peek.session.turnState === 'running') return;
      if (!peek.changed) return;
      const draft = micaUi.terminalInput.text.get();
      const refreshed = sessionController.resumeLoaded(peek.session);
      if (!refreshed?.ok) return;
      this.applyRefreshedSession(agent, refreshed.session.turnState);
      micaUi.terminalInput.text.set(draft);
    } catch {
      // The next poll retries; external session refresh must never stop the UI.
    }
  }

  private applyRefreshedSession(agent: AgentRuntime, turnState: string): void {
    const terminalSession = getActiveContext<RuntimeActiveContext>()?.agentSessions.findByAgent(agent);
    if (terminalSession) {
      terminalSession.uiState = normalizeUiState({
        ...terminalSession.uiState,
        conversationMessages: micaUi.conversation.messages.get(),
        agentTurnLogItems: micaUi.bottom.agentTurnLog.items.get(),
        responseText: '',
        thinkingText: '',
        workingStatus: { type: 'idle' },
        lastTurnOutcome: turnState === 'aborted' ? 'aborted' : turnState === 'error' ? 'error' : 'completed',
      });
    }
  }

  private async trackTurn<T>(turn: Promise<T>): Promise<T> {
    this.activeTurns.add(turn);
    try {
      return await turn;
    } finally {
      this.activeTurns.delete(turn);
    }
  }

  /** 会话是否真的空闲：没有轮次、没有独占任务，排队槽里也没有待发的输入。 */
  private isIdleForSubmission(agent: AgentRuntime): boolean {
    return !this.isAgentBusy(agent) && this.queueFor(agent).count() === 0;
  }

  async abort(): Promise<AbortResult> {
    const isRunning = this.runningAgents.has(this.agent);
    const killedSubagents =
      this.subagentTasks?.killRunningForOwner(this.agent, 'Parent turn was aborted.', { interrupted: true }) ?? 0;
    if (!isRunning && killedSubagents === 0) return { ok: false, reason: 'not_running' };
    try {
      if (isRunning) this.agent.abort();
      return { ok: true };
    } catch (error) {
      return { ok: false, reason: 'error', error };
    }
  }

  private async runTurn(
    input: RuntimeInput,
    agent: AgentRuntime,
    sessionController: SessionController,
    lease?: RuntimeTurnLease,
  ): Promise<void> {
    this.runningAgents.add(agent);
    const reservedRunId = agent.reserveRunId();
    const startedAt = Date.now();
    const initialSystemInputs = input.source === 'system' ? [] : this.takeAllSystemInputs(agent);
    let content: AgentQueryContent = appendSystemInputs(input.text, initialSystemInputs);
    let displayedUserContent: AgentQueryContent = input.text;
    let runId: number | null = null;
    let hasError = false;
    let wasAborted = false;
    // provider 重试提示在会话里的位置，以及一共重试了几次：失败收尾时把同一条就地
    // 改成结论，而不是再追加一条看起来像第二件事的错误。
    let providerRetryNoticeIndex = -1;
    let providerRetryAttempts = 0;
    this.responseBuffers.set(agent, '');
    this.committedResponseBuffers.set(agent, '');
    const activeContext = getActiveContext<RuntimeActiveContext>();
    const session = activeContext?.agentSessions.findByAgent(agent);
    try {
      const inputContent =
        input.source === 'system' ? input.text : ((await micaUi.parseImageRefs(input.text)) as AgentQueryContent);
      content = appendSystemInputs(inputContent, initialSystemInputs);
      displayedUserContent = input.source === 'system' ? content : inputContent;
      const displayContent = await parseDisplayContent(input, inputContent);
      if (!agent.isCurrent(reservedRunId)) {
        // The run was invalidated while parsing/preparing the input.  Use the
        // same abort path as a stale provider resolution so the session is not
        // left in `running` and turn:after/turn:finished still run exactly once.
        throw new AgentAbortError(reservedRunId);
      }
      const clearPreviousTurnUi = shouldClearPreviousTurnUi(session?.uiState.lastTurnOutcome);
      const previousConversationMessages = displayConversationMessages(session, agent);
      if (!agent.isCurrent(reservedRunId)) throw new AgentAbortError(reservedRunId);
      if (session) {
        session.uiState = normalizeUiState({
          ...session.uiState,
          conversationMessages:
            input.source === 'system'
              ? previousConversationMessages
              : [
                  ...previousConversationMessages,
                  { role: 'user', content: displayedUserContent, displayContent, sentAt: Date.now() },
                ],
          responseText: '',
          pendingInputs: [],
          pendingQueueMode: null,
          agentTurnLogItems: clearPreviousTurnUi ? [] : session.uiState.agentTurnLogItems,
          thinkingText: clearPreviousTurnUi ? '' : session.uiState.thinkingText,
          workingStatus: { type: 'connecting' },
          lastTurnOutcome: 'running',
        });
        activeContext?.uiBridge?.syncAgentStatusItems();
      }
      this.events.publish({ type: 'turn:started', input, owner: agent, preservePreviousTurnUi: !clearPreviousTurnUi });
      if (this.isActiveAgent(agent)) {
        if (input.source !== 'system') micaUi.terminalInput.clearText();
        if (session) {
          micaUi.conversation.setMessages(session.uiState.conversationMessages);
        } else if (input.source !== 'system') {
          micaUi.conversation.appendUserMessage(displayContent ?? displayedUserContent);
        }
        micaUi.conversation.clearResponseText();
        if (clearPreviousTurnUi) {
          micaUi.panels.clearAgentTurnLogItems();
        }
        micaUi.panels.status.connecting();
      }
      const live = lease && !('turnId' in lease) ? new LiveTurnProjection(lease, agent, sessionController) : undefined;
      if (live) this.liveTurns.set(agent, live);
      const initialSaved = await this.saveCurrentAfterIteration(sessionController, {
        allowEmpty: true,
        turnState: 'running',
      });
      live?.checkpoint(initialSaved);
      const turn = turnControl(() => {
        if (agent.isCurrent(reservedRunId) && this.runningAgents.has(agent)) agent.abort();
      });
      await this.hooks.emit('turn:before', { runtime: this, owner: agent, input, content, control: turn.control });
      const promptBuildEvent = await this.hooks.pipeline('prompt:build', { runtime: this, input, content });
      const runContent = promptBuildEvent.content ?? content;

      // provider 层重试 notice：本轮只占一个槽位，10 次重试都在同一条上原地更新，
      // 不刷屏。
      const promptControls = readPromptControls();
      const result = await agent.run(runContent, {
        reservedRunId,
        policy: turn.policy,
        promptControls,
        onAfterIterationInputQueued: (handler) => this.queueFor(agent).onAfterIterationUserInputQueued(() => {
          if (!this.systemQueues.get(agent)?.length) handler();
        }),
        onIterationComplete: async () => {
          const saved = await this.saveIterationCheckpoint(agent, sessionController);
          live?.checkpoint(saved);
          return this.takeQueuedIterationInput(agent, turn.steer);
        },
        onRetry: (info) => {
          live?.rollback();
          if (!session && !this.isActiveAgent(agent)) return;
          providerRetryAttempts = info.attempt;
          const retryNotice = createRetryNoticeMessage(info.error, info.attempt, info.delayMs);
          if (session) {
            if (
              providerRetryNoticeIndex >= 0 &&
              session.uiState.conversationMessages[providerRetryNoticeIndex]?.role === 'notice'
            ) {
              session.uiState = normalizeUiState({
                ...session.uiState,
                conversationMessages: [
                  ...session.uiState.conversationMessages.slice(0, providerRetryNoticeIndex),
                  retryNotice,
                  ...session.uiState.conversationMessages.slice(providerRetryNoticeIndex + 1),
                ],
              });
            } else {
              session.uiState = normalizeUiState({
                ...session.uiState,
                conversationMessages: [...session.uiState.conversationMessages, retryNotice],
              });
              providerRetryNoticeIndex = session.uiState.conversationMessages.length - 1;
            }
            if (this.isActiveAgent(agent)) {
              micaUi.conversation.setMessages(session.uiState.conversationMessages);
            }
          } else if (this.isActiveAgent(agent)) {
            micaUi.conversation.appendNoticeMessage(retryNotice.content, {
              variant: retryNotice.variant,
              command: retryNotice.command,
            });
          }
        },
      });
      runId = result.runId;
      const finalText = result.text;
      // A resolved query already committed the final provider response.
      // A stale result still needs aborted finalization, but not another
      // copy of that response in preserveAbortedTurn.
      this.committedResponseBuffers.set(agent, this.responseBuffers.get(agent) ?? '');
      if (!agent.isCurrent(runId)) {
        // A provider can resolve after another action invalidated this
        // run.  Do not fall through to the completed UI/save path.
        throw new AgentAbortError(runId);
      }

      const responseBuffer = this.responseBuffers.get(agent) ?? '';
      this.committedResponseBuffers.set(agent, '');
      this.responseBuffers.set(agent, '');
      const assistantMessage = createAssistantTextMessage(responseBuffer || finalText || '(empty response)');
      if (session) {
        // responseBuffer already contains the entire checkpointed prefix.
        delete session.displayCheckpoint;
        session.uiState = normalizeUiState({
          ...session.uiState,
          conversationMessages: [...session.uiState.conversationMessages, assistantMessage],
          responseText: '',
        });
      }
      if (this.isActiveAgent(agent)) {
        if (session) {
          micaUi.conversation.setMessages(session.uiState.conversationMessages);
        } else {
          micaUi.conversation.appendAssistantMessage(assistantMessage.content);
        }
        micaUi.conversation.clearResponseText();
      }

      live?.finalResponseInHistory();
      await this.hooks.emit('turn:beforePersist', { runtime: this, input, content, result });
      if (!agent.isCurrent(runId)) throw new AgentAbortError(runId);
      await sessionController.saveCurrentAsync({ turnState: 'completed' });
      return;
    } catch (error) {
      if (error instanceof AgentAbortError) {
        this.prependSystemInputs(agent, initialSystemInputs);
        wasAborted = true;
        runId = error.runId;
        const responseBuffer = this.responseBuffers.get(agent) ?? '';
        const responseForHistory = uncommittedResponseText(
          responseBuffer,
          this.committedResponseBuffers.get(agent) ?? '',
        );
        this.responseBuffers.set(agent, '');
        this.committedResponseBuffers.set(agent, '');
        if (!this.clearingAgents.has(agent)) {
          agent.preserveAbortedTurn(displayedUserContent, responseForHistory);
        }
        if (session && !this.clearingAgents.has(agent)) {
          delete session.displayCheckpoint;
          const conversationMessages = appendAssistantResponseForDisplay(
            displayConversationMessages(session, agent),
            responseBuffer,
          );
          session.uiState = normalizeUiState({
            ...session.uiState,
            conversationMessages,
            responseText: '',
            workingStatus: { type: 'idle' },
            lastTurnOutcome: 'aborted',
          });
        }
        this.liveTurns.get(agent)?.finalResponseInHistory();
        await this.hooks.emit('turn:abort', { runtime: this, input, content, error });
        if (!this.clearingAgents.has(agent)) await sessionController.saveCurrentAsync({ turnState: 'aborted' });
        if (this.isActiveAgent(agent)) {
          micaUi.panels.status.idle();
          this.events.publish({ type: 'turn:aborted', input, owner: agent });
        }
        return;
      }

      hasError = true;
      this.prependSystemInputs(agent, initialSystemInputs);
      await this.hooks.emit('turn:error', { runtime: this, input, content, error });
      const errorNotice = createFinalErrorNoticeMessage(error, providerRetryAttempts);
      if (session) {
        if (session.displayCheckpoint) {
          session.uiState.conversationMessages = [...session.uiState.conversationMessages, session.displayCheckpoint];
          delete session.displayCheckpoint;
        }
        // 这一轮重试过就改写那条「将在 Ns 后重试」，不另起一条。
        const rewriteRetryNotice =
          providerRetryNoticeIndex >= 0 &&
          session.uiState.conversationMessages[providerRetryNoticeIndex]?.role === 'notice';
        session.uiState = normalizeUiState({
          ...session.uiState,
          conversationMessages: rewriteRetryNotice
            ? session.uiState.conversationMessages.map((message, index) =>
                index === providerRetryNoticeIndex ? errorNotice : message,
              )
            : [...session.uiState.conversationMessages, errorNotice],
          responseText: '',
          thinkingText: '',
          workingStatus: { type: 'idle' },
          lastTurnOutcome: 'error',
        });
      }
      if (this.isActiveAgent(agent)) {
        this.events.publish({ type: 'turn:error', input, error, owner: agent });
        if (session) {
          micaUi.conversation.setMessages(session.uiState.conversationMessages);
        } else {
          micaUi.conversation.appendNoticeMessage(errorNotice.content, {
            variant: errorNotice.variant,
            command: errorNotice.command,
          });
        }
        micaUi.conversation.clearResponseText();
        micaUi.panels.thinkingText.set('');
        micaUi.panels.status.idle();
      }
      this.liveTurns.get(agent)?.finalResponseInHistory();
      await sessionController.saveCurrentAsync({ turnState: 'error' });
    } finally {
      if (session) delete session.displayCheckpoint;
      this.liveTurns.get(agent)?.close();
      this.liveTurns.delete(agent);
      this.runningAgents.delete(agent);
      this.clearingAgents.delete(agent);
      this.committedResponseBuffers.delete(agent);
      if (!hasError && !wasAborted) {
        if (session) {
          session.uiState = normalizeUiState({
            ...session.uiState,
            agentTurnLogItems: [],
            thinkingText: '',
            lastTurnOutcome: 'completed',
          });
        }
        if (this.isActiveAgent(agent)) {
          micaUi.panels.clearAgentTurnLogItems();
          micaUi.panels.thinkingText.set('');
        }
      }
      const elapsedMs = Date.now() - startedAt;
      this.events.publish({ type: 'turn:finished', input, elapsedMs, owner: agent });
      // 这一轮已经收尾：它起的后台子代理不会再有消费者。结果只能经 `agent
      // operation=read` 取回，而下一轮的模型不会去读上一个 turn 的 task_id——
      // 留着它们只会在状态栏挂一条永远 running 的条目，并继续烧 token。
      // `killRunningForOwner` 只处理仍在跑的任务，且不发完成通知，所以重试、
      // 中止与排队轮次都不会因此多出一条系统消息。
      this.subagentTasks?.killRunningForOwner(agent, 'Parent turn finished.');
      // Release the turn lease before turn:after hooks run. The message-queue
      // plugin dequeues after-turn inputs there and starts the next turn, which
      // needs a free lease; releasing after the hook made that submit fail with
      // a false "running in another terminal" warning and dropped the input.
      lease?.release();
      this.hookAgent = agent;
      try {
        const outcome: TurnOutcome = wasAborted ? 'aborted' : hasError ? 'error' : 'completed';
        await this.hooks.emit<RuntimeTurnAfterHookEvent>('turn:after', {
          input,
          elapsedMs,
          hasError,
          outcome,
          owner: agent,
        });
      } finally {
        this.hookAgent = null;
      }
    }
  }

  private async takeQueuedIterationInput(agent: AgentRuntime, steer: (input: RuntimeInput) => void): Promise<AgentQueryContent | null> {
    const queue = this.queueFor(agent);
    this.committedResponseBuffers.set(agent, this.responseBuffers.get(agent) ?? '');
    const systemQueue = this.systemQueues.get(agent);
    const systemInput = systemQueue?.shift() ?? null;
    if (systemQueue?.length === 0) this.systemQueues.delete(agent);
    const queuedInput = queue.dequeueAfterCompletedIteration(!systemInput);
    const next = systemInput ?? queuedInput;
    if (!systemInput) this.events.publish({ type: 'queue:changed', pendingInputs: queue.list(), owner: agent });
    if (!next) return null;

    const responseBuffer = this.responseBuffers.get(agent) ?? '';
    if (responseBuffer) {
      const session = getActiveContext<RuntimeActiveContext>()?.agentSessions.findByAgent(agent);
      if (session) {
        delete session.displayCheckpoint;
        session.uiState = normalizeUiState({
          ...session.uiState,
          conversationMessages: appendAssistantResponseForDisplay(session.uiState.conversationMessages, responseBuffer),
          responseText: '',
        });
      }
      this.responseBuffers.set(agent, '');
      this.committedResponseBuffers.set(agent, '');
      if (this.isActiveAgent(agent)) {
        if (session) {
          micaUi.conversation.setMessages(session.uiState.conversationMessages);
        } else {
          micaUi.conversation.appendAssistantMessage([{ type: 'text', text: responseBuffer }]);
        }
        micaUi.conversation.clearResponseText();
      }
    }

    const content =
      next.source === 'system' ? next.text : ((await micaUi.parseImageRefs(next.text)) as AgentQueryContent);
    const displayContent = await parseDisplayContent(next, content);
    steer(next);
    const session = getActiveContext<RuntimeActiveContext>()?.agentSessions.findByAgent(agent);
    if (session && next.source !== 'system') {
      session.uiState = normalizeUiState({
        ...session.uiState,
        conversationMessages: [
          ...session.uiState.conversationMessages,
          { role: 'user', content, displayContent, sentAt: Date.now() },
        ],
      });
    }
    if (this.isActiveAgent(agent) && next.source !== 'system') {
      if (session) {
        micaUi.conversation.setMessages(session.uiState.conversationMessages);
      } else {
        micaUi.conversation.appendUserMessage(displayContent ?? content);
      }
      micaUi.conversation.clearResponseText();
    }
    return content;
  }

  private async saveIterationCheckpoint(agent: AgentRuntime, sessionController: SessionController): Promise<boolean> {
    const session = getActiveContext<RuntimeActiveContext>()?.agentSessions.findByAgent(agent);
    const responseBuffer = this.responseBuffers.get(agent) ?? '';
    if (!session || !responseBuffer.trim()) {
      return this.saveCurrentAfterIteration(sessionController, { turnState: 'running' });
    }

    const previous = session.displayCheckpoint;
    // Keep this bounded display prefix available to *all* later saves until the UI
    // itself archives the stream (queued input, completion or interruption).
    const projection = normalizeUiState({
      ...session.uiState,
      conversationMessages: appendAssistantResponseForDisplay(session.uiState.conversationMessages, responseBuffer),
      responseText: '',
    }).conversationMessages;
    session.displayCheckpoint = projection.at(-1);
    let saved = false;
    try {
      saved = await this.saveCurrentAfterIteration(sessionController, {
        turnState: 'running',
        conversationMessages: projection,
      });
      return saved;
    } finally {
      if (!saved) session.displayCheckpoint = previous;
    }
  }

  private async saveCurrentAfterIteration(
    sessionController: SessionController,
    options: Parameters<SessionController['saveCurrent']>[0],
  ): Promise<boolean> {
    const checkpoint = sessionController.saveCurrentAfterIteration;
    return typeof checkpoint === 'function'
      ? checkpoint.call(sessionController, options)
      : sessionController.saveCurrentAsync(options);
  }

  private isActiveAgent(agent: AgentRuntime): boolean {
    return this.agent === agent;
  }

  private queueAgent(): AgentRuntime {
    return this.hookAgent ?? this.agent;
  }

  private submissionAgent(options: SubmitOptions): AgentRuntime {
    return options.source === 'plugin' && this.hookAgent ? this.hookAgent : this.agent;
  }

  private queueFor(agent: AgentRuntime): InstanceType<typeof micaRuntime.MessageQueueService> {
    let queue = this.queues.get(agent);
    if (!queue) {
      queue = new micaRuntime.MessageQueueService();
      this.queues.set(agent, queue);
    }
    return queue;
  }

  private sessionControllerFor(agent: AgentRuntime): SessionController | undefined {
    const existing = this.sessionControllers.get(agent);
    if (existing) return existing;
    const session = getActiveContext<RuntimeActiveContext>()?.agentSessions.findByAgent(agent);
    if (!session) return undefined;
    this.sessionControllers.set(agent, session.sessionController);
    return session.sessionController;
  }

  private takeAllSystemInputs(agent: AgentRuntime): RuntimeInput[] {
    const inputs = this.systemQueues.get(agent) ?? [];
    this.systemQueues.delete(agent);
    return inputs;
  }

  private prependSystemInputs(agent: AgentRuntime, inputs: RuntimeInput[]): void {
    if (inputs.length === 0) return;
    this.systemQueues.set(agent, [...inputs, ...(this.systemQueues.get(agent) ?? [])]);
  }
}

function appendSystemInputs(content: AgentQueryContent, inputs: RuntimeInput[]): AgentQueryContent {
  if (inputs.length === 0) return content;
  const notifications = inputs.map((input) => input.text).join('\n\n');
  if (typeof content === 'string') return `${notifications}\n\n${content}`;
  return [{ type: 'text', text: notifications }, ...content];
}

function shouldClearPreviousTurnUi(outcome: TerminalAgentTurnOutcome | undefined): boolean {
  return outcome === undefined || outcome === 'idle' || outcome === 'completed' || outcome === 'error';
}

function displayConversationMessages(
  session: TerminalAgentSession | undefined,
  agent: AgentRuntime,
): ReturnType<AgentRuntime['toConversationMessages']> {
  return session?.uiState.conversationMessages.length
    ? session.uiState.conversationMessages
    : agent.toConversationMessages();
}

async function parseDisplayContent(
  input: RuntimeInput,
  parsedInputContent: AgentQueryContent,
): Promise<AgentQueryContent | undefined> {
  if (!input.displayText) return undefined;
  if (input.displayText === input.text) return parsedInputContent;
  return (await micaUi.parseImageRefs(input.displayText)) as AgentQueryContent;
}

function createRetryNoticeMessage(error: unknown, retryAttempt: number, delayMs: number): MicaUiNoticeMessage {
  const seconds = Math.max(1, Math.ceil(delayMs / 1000));
  return {
    role: 'notice',
    content: [
      `请求暂时失败，将在 ${seconds}s 后自动重试（第 ${retryAttempt}/${REQUEST_MAX_RETRIES} 次）`,
      `错误：${describeRequestError(error)}`,
    ].join('\n'),
    variant: 'error',
    command: ERROR_NOTICE_COMMAND,
  };
}

function createFinalErrorNoticeMessage(error: unknown, retries: number): MicaUiNoticeMessage {
  const tried = retries > 0 ? `已重试 ${retries}/${REQUEST_MAX_RETRIES} 次` : '未重试';
  return {
    role: 'notice',
    content: [`请求失败（${tried}）`, `错误：${describeRequestError(error)}`].join('\n'),
    variant: 'error',
    command: ERROR_NOTICE_COMMAND,
  };
}

function createAssistantTextMessage(
  text: string,
  finishedAt = Date.now(),
): ReturnType<AgentRuntime['toConversationMessages']>[number] {
  return { role: 'assistant', content: [{ type: 'text', text }], finishedAt };
}

function appendAssistantResponseForDisplay(
  messages: ReturnType<AgentRuntime['toConversationMessages']>,
  responseText: string,
  finishedAt = Date.now(),
): ReturnType<AgentRuntime['toConversationMessages']> {
  const text = responseText.trim();
  if (!text) return messages;
  return [...messages, createAssistantTextMessage(responseText, finishedAt)];
}

function appendBoundedText(previous: string, chunk: string, maxChars: number, marker: string): string {
  const next = `${previous}${chunk}`;
  if (next.length <= maxChars) return next;
  const body = next.startsWith(marker) ? next.slice(marker.length) : next;
  return `${marker}${body.slice(-(maxChars - marker.length))}`;
}

async function waitForActiveTurns(activeTurns: Set<Promise<unknown>>, timeoutMs: number): Promise<void> {
  const timeout = new Promise<void>((resolve) => setTimeout(resolve, timeoutMs));
  await Promise.race([Promise.allSettled([...activeTurns]).then(() => undefined), timeout]);
}
