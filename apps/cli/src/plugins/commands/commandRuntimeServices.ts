import { calculateUsageCachedTokenRate } from '@packages/mica-agent/index.js';
import {
  micaBuiltinCommands,
  type CommandNoticeOptions,
  type CommandRuntimeServices,
  type PluginStatusOptions,
  type SubagentTaskDetail,
  type SubagentTaskOwner,
  type SubagentTaskSummary,
} from '@packages/mica-builtin-commands/index.js';
import type { Message } from '@earendil-works/pi-ai';
import { currentContextUsage } from '@packages/mica-context/contextUsage.js';
import { micaContext } from '@packages/mica-context/index.js';
import { micaConfig } from '@packages/mica-config/index.js';
import type { PluginNoticeOptions } from '@packages/mica-plugin/index.js';
import { startConfigWeb } from '@apps/config-web/index.js';
import {
  micaUi,
  type MicaUiCommandPanelItem,
  type MicaUiConversationMessage,
  type MicaUiWorkingStatus,
} from '@packages/mica-ui/index.js';
import { normalizeUiState, type TerminalAgentUiState } from '../../agents/terminalAgentSessions.js';
import { AgentRuntime } from '../../agent/AgentRuntime.js';
import type { SubagentTaskRecord } from '../../agents/SubagentTaskManager.js';
import { getActiveContext } from '../../app/activeContext.js';
import type { ApplicationContext } from '../../app/ApplicationContext.js';
import type { SessionController } from '../../session/SessionController.js';
import { clearUI, showMessage as showGlobalMessage, syncModelDisplay } from '../../runtime/uiBridge.js';
import { resolveCommandAgent } from './activeCommandProxies.js';
import { saveRewrittenHistory } from './compactConversation.js';
import { compactContextResult, summarizeWithSubAgent } from '../../agent/agentCompaction.js';

function currentContext(): ApplicationContext | null {
  return getActiveContext<ApplicationContext>();
}

function captureSessionUi(): TerminalAgentUiState {
  return {
    conversationMessages: micaUi.conversation.messages.get(),
    responseText: micaUi.conversation.responseText.get(),
    pendingInputs: micaUi.conversation.pendingInputs.get(),
    pendingQueueMode: micaUi.conversation.pendingQueueMode.get(),
    messageBarMessages: micaUi.messageBar.getMessages(),
    agentTurnLogItems: micaUi.panels.agentTurnLogItems.get(),
    commandPanelItems: micaUi.panels.commandPanelItems.get(),
    thinkingText: micaUi.panels.thinkingText.get(),
    pluginUIs: micaUi.panels.pluginUIs.get(),
    workingStatus: micaUi.panels.workingStatus.get(),
    lastTurnOutcome: currentContext()?.agentSessions.current().uiState.lastTurnOutcome ?? 'idle',
    contextSize: micaUi.panels.contextSize.get(),
    cachedTokenRate: micaUi.panels.cachedTokenRate.get(),
  };
}

function setAgentWorkingStatus(
  context: ApplicationContext,
  agent: AgentRuntime,
  status: MicaUiWorkingStatus,
  ownerSessionId?: string,
): void {
  const session = ownerSessionId
    ? context.agentSessions.findById(ownerSessionId)
    : context.agentSessions.findByAgent(agent);
  const targetSession = session ?? context.agentSessions.current();
  const targetAgent = session?.agent ?? agent;
  context.agentSessions.setStatusForAgent(targetAgent, status);
  targetSession.uiState = normalizeUiState({ ...targetSession.uiState, workingStatus: status });
  if (context.agentSessions.current().id === targetSession.id) {
    micaUi.panels.setWorkingStatus(status);
  }
  context.uiBridge.syncAgentStatusItems();
}

function updateCommandPanelItemForSession(
  context: ApplicationContext | null,
  ownerSessionId: string | undefined,
  id: string,
  update: (existing: MicaUiCommandPanelItem | undefined) => MicaUiCommandPanelItem,
): void {
  const session = ownerSessionId ? context?.agentSessions.findById(ownerSessionId) : context?.agentSessions.current();
  if (!context || !session) {
    const existing = micaUi.panels.commandPanelItems.get().find((item) => item.id === id);
    micaUi.panels.upsertCommandPanelItem(update(existing));
    return;
  }

  const commandPanelItems = session.uiState.commandPanelItems ?? [];
  const existing = commandPanelItems.find((item) => item.id === id);
  const nextItem = update(existing);
  const nextItems = [...commandPanelItems.filter((item) => item.id !== id), nextItem];
  session.uiState = normalizeUiState({ ...session.uiState, commandPanelItems: nextItems });
  if (context.agentSessions.current().id === session.id) {
    micaUi.panels.setCommandPanelItems(session.uiState.commandPanelItems);
  }
}

function removeCommandPanelItemForSession(
  context: ApplicationContext | null,
  ownerSessionId: string | undefined,
  id: string,
): void {
  const session = ownerSessionId ? context?.agentSessions.findById(ownerSessionId) : context?.agentSessions.current();
  if (!context || !session) {
    micaUi.panels.removeCommandPanelItem(id);
    return;
  }

  const commandPanelItems = session.uiState.commandPanelItems ?? [];
  const nextItems = commandPanelItems.filter((item) => item.id !== id);
  if (nextItems.length === commandPanelItems.length) return;
  session.uiState = normalizeUiState({ ...session.uiState, commandPanelItems: nextItems });
  if (context.agentSessions.current().id === session.id) {
    micaUi.panels.setCommandPanelItems(session.uiState.commandPanelItems);
  }
}

function setCommandPanelStatusForSession(
  context: ApplicationContext | null,
  ownerSessionId: string | undefined,
  text: string,
  options: PluginStatusOptions,
): void {
  const command = options.command ?? 'command';
  removeCommandPanelItemForSession(context, ownerSessionId, commandPanelId(command));
  upsertNoticeForSession(context, ownerSessionId, text, {
    variant: options.variant,
    command,
    status: 'running',
  });
}

function showCommandPanelNoticeForSession(
  context: ApplicationContext | null,
  ownerSessionId: string | undefined,
  text: string,
  options: CommandNoticeOptions,
): void {
  const command = options.command ?? 'command';
  const id = commandPanelId(command);
  const now = Date.now();
  const title = typeof options.title === 'string' ? options.title.trim() : '';
  updateCommandPanelItemForSession(context, ownerSessionId, id, (existing) => ({
    id,
    command,
    ...(title ? { title } : {}),
    variant: options.variant === 'digest' ? undefined : options.variant,
    status: options.status ?? 'success',
    text,
    lines: existing?.lines ?? [],
    startedAt: existing?.startedAt ?? now,
    updatedAt: now,
  }));
}

function commandPanelId(command: string): string {
  return command.trim() || 'command';
}

function restoreSessionUi(agent: AgentRuntime, uiState: TerminalAgentUiState): void {
  const snapshot = agent.getSnapshot();
  micaUi.conversation.setMessages(
    uiState.conversationMessages.length > 0 ? uiState.conversationMessages : agent.toConversationMessages(),
  );
  micaUi.conversation.setResponseText(uiState.responseText);
  micaUi.conversation.setPendingInputs(uiState.pendingInputs, uiState.pendingQueueMode);
  micaUi.panels.thinkingText.set(uiState.thinkingText);
  micaUi.panels.setAgentTurnLogItems(uiState.agentTurnLogItems);
  micaUi.panels.setCommandPanelItems(uiState.commandPanelItems ?? []);
  micaUi.panels.setPluginUIs(uiState.pluginUIs);
  micaUi.messageBar.setMessages(uiState.messageBarMessages);
  micaUi.panels.setWorkingStatus(uiState.workingStatus);
  micaUi.terminalInput.clearText();
  if (uiState.contextSize > 0 || uiState.cachedTokenRate > 0) {
    micaUi.panels.contextSize.set(uiState.contextSize);
    micaUi.panels.cachedTokenRate.set(uiState.cachedTokenRate);
  } else {
    micaUi.panels.contextSize.set(currentContextUsage(snapshot).totalTokens);
    micaUi.panels.cachedTokenRate.set(calculateUsageCachedTokenRate(snapshot.lastUsage));
  }
}

function showNoticeForSession(
  context: ApplicationContext | null,
  ownerSessionId: string | undefined,
  text: string,
  options: CommandNoticeOptions = {},
): void {
  if (options.surface === 'command_panel') {
    showCommandPanelNoticeForSession(context, ownerSessionId, text, options);
    return;
  }
  if (options.command) {
    removeCommandPanelItemForSession(context, ownerSessionId, commandPanelId(options.command));
  }
  const { surface: _surface, replace, ...noticeOptions } = options;
  upsertNoticeForSession(context, ownerSessionId, text, { ...noticeOptions, status: options.status }, true, {
    replace,
  });
}

/**
 * `ctx.ui.notice` 的 TUI 实现：插件的 notice 与内置命令的 notice 走同一条通道
 * （`command_panel` 固定面板、完成后落进对话、跟着会话保存），差别只在谁来写。
 *
 * `owner` 是内核的不透明句柄（插件从 `ctx.session` 拿到的 agent）：找不到对应会话时
 * 直接不写，而不是把内容塞进用户当前看着的另一条会话。
 */
export function showPluginNotice(content: string, options: PluginNoticeOptions = {}): void {
  const context = currentContext();
  const ownerSessionId =
    options.owner === undefined ? undefined : context?.agentSessions.findByAgent(options.owner as AgentRuntime)?.id;
  if (options.owner !== undefined && !ownerSessionId) return;
  const title = typeof options.title === 'string' ? options.title.trim() : '';
  showNoticeForSession(context, ownerSessionId, content, {
    ...(title ? { title } : {}),
    ...(options.variant ? { variant: options.variant } : {}),
    ...(options.command ? { command: options.command } : {}),
    ...(options.surface ? { surface: options.surface } : {}),
    ...(options.status ? { status: options.status } : {}),
    ...(options.replace ? { replace: true } : {}),
  });
}

function upsertNoticeForSession(
  context: ApplicationContext | null,
  ownerSessionId: string | undefined,
  text: string,
  options: Pick<MicaUiConversationMessage & { role: 'notice' }, 'variant' | 'command' | 'status' | 'title'>,
  save = false,
  extra: { replace?: boolean } = {},
): void {
  const session = ownerSessionId ? context?.agentSessions.findById(ownerSessionId) : context?.agentSessions.current();
  const { title, ...noticeOptions } = options;
  const normalizedTitle = typeof title === 'string' ? title.trim() : '';
  const message = {
    role: 'notice' as const,
    content: text,
    ...noticeOptions,
    ...(normalizedTitle ? { title: normalizedTitle } : {}),
  };
  if (!context || !session) {
    micaUi.conversation.setMessages(upsertCommandNotice(micaUi.conversation.messages.get(), message, extra));
    return;
  }
  const nextMessages = upsertCommandNotice(session.uiState.conversationMessages, message, extra);
  session.uiState = normalizeUiState({ ...session.uiState, conversationMessages: nextMessages });
  if (context.agentSessions.current().id === session.id) {
    micaUi.conversation.setMessages(session.uiState.conversationMessages);
  }
  if (save) session.sessionController.saveCurrent({ allowEmpty: true });
}

export function upsertCommandNotice(
  messages: MicaUiConversationMessage[],
  message: Extract<MicaUiConversationMessage, { role: 'notice' }>,
  options: { replace?: boolean } = {},
): MicaUiConversationMessage[] {
  if (!message.command) return [...messages, message];
  // `replace` 是状态型 notice：同一个 command 只留最新一条，旧的（无论什么状态、在哪个
  // 位置）都撤掉，新的放到当前位置——留旧位置等于把最新结论埋进已经滚过去的那段对话。
  // 没有它时只替换「还挂在 running」的那条进度，历史结论留痕。
  if (options.replace) {
    return [...messages.filter((entry) => !(entry.role === 'notice' && entry.command === message.command)), message];
  }
  const existingIndex = message.status ? findLastRunningNoticeIndex(messages, message.command) : -1;
  if (existingIndex < 0) return [...messages, message];
  return [...messages.slice(0, existingIndex), message, ...messages.slice(existingIndex + 1)];
}

function findLastRunningNoticeIndex(messages: MicaUiConversationMessage[], command: string): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role === 'notice' && message.command === command && message.status === 'running') return i;
  }
  return -1;
}

function showCommitNoticeForSession(
  context: ApplicationContext | null,
  ownerSessionId: string | undefined,
  text: string,
): void {
  showNoticeForSession(context, ownerSessionId, text, {
    variant: 'commit',
    command: '/commit',
    status: 'success',
  });
}

type SubagentTaskRecordWithDetail = SubagentTaskRecord & {
  prompt?: string;
  context_mode?: SubagentTaskDetail['contextMode'];
  context_files?: string[];
  write_mode?: SubagentTaskDetail['writeMode'];
};

function toSubagentTaskSummary(task: SubagentTaskRecord, owner: SubagentTaskOwner): SubagentTaskSummary {
  return {
    id: task.id,
    description: task.description,
    subagentType: task.subagent_type,
    model: task.model,
    effort: task.effort,
    status: task.status,
    startedAt: task.started_at,
    ...(task.finished_at === undefined ? {} : { finishedAt: task.finished_at }),
    owner,
  };
}

function toSubagentTaskDetail(task: SubagentTaskRecordWithDetail, owner: SubagentTaskOwner): SubagentTaskDetail {
  return {
    ...toSubagentTaskSummary(task, owner),
    ...(task.prompt === undefined ? {} : { prompt: task.prompt }),
    ...(task.max_turns === undefined ? {} : { maxTurns: task.max_turns }),
    ...(task.context_mode === undefined ? {} : { contextMode: task.context_mode }),
    contextFiles: [...(task.context_files ?? [])],
    ownedPaths: [...(task.owned_paths ?? [])],
    ...(task.write_mode === undefined ? {} : { writeMode: task.write_mode }),
    ...(task.usage === undefined ? {} : { usage: { ...task.usage } }),
    ...(task.error === undefined ? {} : { error: task.error }),
    ...(task.result === undefined ? {} : { result: task.result }),
  };
}

export function createCommandRuntimeServices(): CommandRuntimeServices {
  const applySessionHistory: NonNullable<CommandRuntimeServices['applySessionHistory']> = async (agent, sessionController, ownerSessionId, options) => {
    const context = currentContext();
    const ownerSession = ownerSessionId
      ? context?.agentSessions.findById(ownerSessionId)
      : context?.agentSessions.current();
    const concreteAgent = ownerSession?.agent ?? (agent as AgentRuntime);
    const concreteSessionController = ownerSession?.sessionController ?? (sessionController as SessionController);
    const { conversationMessages, tokens, afterCount } = saveRewrittenHistory(
      concreteAgent, concreteSessionController, options.messages as Message[], options.contextTokens,
    );
    const previousUiState = ownerSession?.uiState ?? captureSessionUi();
    const nextUiState = normalizeUiState({
      ...previousUiState,
      conversationMessages,
      responseText: '',
      pendingInputs: [],
      pendingQueueMode: null,
      contextSize: tokens,
    });
    if (ownerSession) ownerSession.uiState = nextUiState;
    if (!ownerSession || context?.agentSessions.current().id === ownerSession.id) {
      micaUi.conversation.setMessages(conversationMessages);
      micaUi.conversation.clearResponseText();
      micaUi.conversation.clearPendingInput();
      micaUi.panels.contextSize.set(tokens);
      if (ownerSession) ownerSession.uiState = normalizeUiState(captureSessionUi());
    }
    return { beforeCount: options.beforeCount, afterCount };
  };

  return {
    clearSubagentTasks(agent) {
      const context = currentContext();
      if (!context) return 0;
      const target = resolveCommandAgent(agent);
      const killed = context.subagentTasks.killForOwner(target, 'Session was cleared.');
      context.uiBridge.syncSubagentTaskItems();
      return killed;
    },
    async clearUI(agent, sessionController) {
      const context = currentContext();
      const session = context?.agentSessions.current();
      context?.runtime.clear();
      context?.uiBridge.clearToolLogs();
      await clearUI(
        session?.agent ?? (agent as AgentRuntime),
        session?.sessionController ?? (sessionController as SessionController | undefined),
      );
      if (session) {
        session.titleOverride = session.sessionController.getCurrentTitle();
        session.uiState = normalizeUiState({ ...captureSessionUi(), lastTurnOutcome: 'idle' });
        context?.uiBridge.syncAgentStatusItems();
      }
    },
    showMessage(text, ttl, ownerSessionId) {
      const context = currentContext();
      const session = ownerSessionId
        ? context?.agentSessions.findById(ownerSessionId)
        : context?.agentSessions.current();
      if (context && session) {
        context.uiBridge.showMessageForAgent(session.agent, text, ttl);
        return;
      }
      showGlobalMessage(text, ttl);
    },
    showNotice(text, ownerSessionId, options) {
      showNoticeForSession(currentContext(), ownerSessionId, text, options);
    },
    showCommitNotice(text, ownerSessionId) {
      showCommitNoticeForSession(currentContext(), ownerSessionId, text);
    },
    setPluginStatus(agent, text, options = {}) {
      const context = currentContext();
      if (options.surface === 'command_panel') {
        setCommandPanelStatusForSession(context, options.ownerSessionId, text, options);
        return;
      }
      if (!context) return;
      const target = resolveCommandAgent(agent);
      const status: MicaUiWorkingStatus = { type: 'plugin_task', text, level: options.level };
      setAgentWorkingStatus(context, target, status, options.ownerSessionId);
    },
    clearPluginStatus(agent, ownerSessionId) {
      const context = currentContext();
      if (!context) return;
      setAgentWorkingStatus(context, resolveCommandAgent(agent), { type: 'idle' }, ownerSessionId);
    },
    syncModelDisplay(_agent) {
      const session = currentContext()?.agentSessions.current();
      const target = _agent as AgentRuntime;
      if (session && target instanceof AgentRuntime && session.agent !== target) return;
      syncModelDisplay(session?.agent ?? target);
    },
    async ensureModelRule(model) {
      await micaConfig.ensureModelRule(model, undefined, micaConfig.providerForModel(model));
    },
    startConfigWeb,
    isAgentRunning() {
      return currentContext()?.runtime.getStatus().running ?? false;
    },
    isAgentBusy(agent) {
      const context = currentContext();
      if (!context) return false;
      const target = agent ? resolveCommandAgent(agent) : context.agentSessions.current().agent;
      return context.runtime.isAgentBusy(target);
    },
    hasBusyAgents() {
      const context = currentContext();
      if (!context) return false;
      return context.agentSessions.list().some((record) => {
        const session = context.agentSessions.findById(record.id);
        return session ? context.runtime.isAgentBusy(session.agent) : false;
      });
    },
    getCurrentAgentSessionId() {
      return currentContext()?.agentSessions.current().id;
    },
    getCurrentAgent() {
      return currentContext()?.agentSessions.current().agent;
    },
    getCurrentSessionController() {
      return currentContext()?.agentSessions.current().sessionController;
    },
    renameCurrentAgentSession(title) {
      const context = currentContext();
      if (!context) return;
      context.agentSessions.renameCurrent(title);
      context.uiBridge.syncAgentStatusItems();
    },
    listRunningAgents() {
      return currentContext()?.agentSessions.list() ?? [];
    },
    listSubagentTasks() {
      const context = currentContext();
      if (!context) return [];
      return context.agentSessions.list().flatMap((record) => {
        const session = context.agentSessions.findById(record.id);
        if (!session) return [];
        const owner: SubagentTaskOwner = {
          sessionId: record.id,
          index: record.index,
          title: record.title,
          current: record.current,
        };
        return context.subagentTasks.list(session.agent).map((task) => toSubagentTaskSummary(task, owner));
      });
    },
    getSubagentTask(id) {
      const context = currentContext();
      if (!context) return undefined;
      for (const record of context.agentSessions.list()) {
        const session = context.agentSessions.findById(record.id);
        if (!session) continue;
        const task = context.subagentTasks.get(id, session.agent);
        if (!task) continue;
        return toSubagentTaskDetail(task, {
          sessionId: record.id,
          index: record.index,
          title: record.title,
          current: record.current,
        });
      }
      return undefined;
    },
    clearIdleAgents() {
      const context = currentContext();
      if (!context) return { cleared: [], remaining: [] };
      const result = context.agentSessions.clearIdleSessions({
        onClear: (session) => {
          context.events.publish({ type: 'session:disposed', owner: session.agent });
          context.subagentTasks.killForOwner(session.agent);
          context.runtime.disposeAgent(session.agent);
          context.uiBridge.disposeAgent(session.agent);
        },
      });
      context.uiBridge.syncAgentStatusItems();
      return result;
    },
    async requestExit(exitCode = 0) {
      await micaUi.terminalInput.requestExit(exitCode);
    },
    async newAgentSession() {
      const defaults = await micaConfig.prepareSessionModelDefaults();
      const context = currentContext();
      const record = context?.agentSessions.createSession({
        providerId: defaults.provider,
        model: defaults.model,
        effort: defaults.effort,
      });
      if (!context || !record) throw new Error('Application is not ready');
      const session = context.agentSessions.findById(record.id);
      if (session) context.uiBridge.watchAgent(session.agent);
      context.uiBridge.syncAgentStatusItems();
      return record;
    },
    submitAgentSessionInput(id, text, options) {
      const context = currentContext();
      if (!context) throw new Error('Application is not ready');
      const session = context.agentSessions.findById(id);
      if (!session) throw new Error(`Agent session not found: ${id}`);
      context.uiBridge.watchAgent(session.agent);
      return context.runtime.submitToAgent(session.agent, session.sessionController, text, {
        source: 'command',
        queueMode: options?.queueMode,
        displayText: options?.displayText,
        ifIdle: options?.ifIdle,
        shouldSubmit: options?.shouldSubmit,
      });
    },
    forkCurrentAgent() {
      const context = currentContext();
      if (!context) throw new Error('Application is not ready');

      const sourceSession = context.agentSessions.current();
      const sourceWasRunning = sourceSession.agent.isRunning;
      const historyConversationCount = sourceSession.agent.toConversationMessages().length;
      const uiConversationCount = sourceSession.uiState.conversationMessages.length;
      const sourceSnapshot = sourceSession.agent.getForkSnapshot({
        dropLastUserMessageAndAfter: sourceWasRunning && uiConversationCount <= historyConversationCount,
      });
      // fork 不继承来源会话的用量记账，缓存率沿用来源会话自身的历史来展示。
      const created = context.agentSessions.createSession({
        providerId: sourceSnapshot.providerId,
        model: sourceSnapshot.model,
        effort: sourceSnapshot.effort,
      });
      const targetSession = context.agentSessions.findById(created.id);
      if (!targetSession) throw new Error(`Forked agent session not found: ${created.id}`);

      targetSession.agent.loadSnapshot(sourceSnapshot);
      targetSession.sessionController.saveCurrent();
      targetSession.uiState = normalizeUiState({
        ...targetSession.uiState,
        conversationMessages: targetSession.agent.toConversationMessages(),
        responseText: '',
        pendingInputs: [],
        pendingQueueMode: null,
        messageBarMessages: [],
        agentTurnLogItems: [],
        commandPanelItems: [],
        thinkingText: '',
        pluginUIs: [],
        workingStatus: { type: 'idle' },
        lastTurnOutcome: 'idle',
        contextSize: currentContextUsage(sourceSnapshot).totalTokens,
        cachedTokenRate: calculateUsageCachedTokenRate(sourceSnapshot.lastUsage),
      });
      const record = context.agentSessions.list().find((agent) => agent.id === created.id) ?? created;
      return { ...record, sourceWasRunning };
    },
    switchAgentSession(id) {
      const context = currentContext();
      if (!context) throw new Error('Application is not ready');

      const previous = context.agentSessions.current();
      previous.uiState = normalizeUiState(captureSessionUi());
      const record = context.agentSessions.switchTo(id);
      if (!record) throw new Error(`Agent session not found: ${id}`);
      const session = context.agentSessions.current();
      micaBuiltinCommands.syncConfigFromAgent(session.agent);
      context.runtime.switchSession(session.agent, session.sessionController);
      context.uiBridge.switchAgent(session.agent);
      restoreSessionUi(session.agent, session.uiState);
      return record;
    },
    refreshCurrentAgentSessionUi() {
      const context = currentContext();
      if (!context) return;
      const session = context.agentSessions.current();
      session.titleOverride = session.sessionController.getCurrentTitle();
      session.uiState = normalizeUiState({
        ...captureSessionUi(),
        lastTurnOutcome: session.agent.getSnapshot().interruptedThinking ? 'aborted' : 'idle',
      });
      context.events.publish({ type: 'session:invalidated', reason: 'resume', owner: session.agent });
      context.uiBridge.syncAgentStatusItems();
    },
    syncAgentStatusItems() {
      currentContext()?.uiBridge.syncAgentStatusItems();
    },
    async runExclusiveTask(agent, options, task) {
      const context = currentContext();
      if (!context) return task();
      const target = resolveCommandAgent(agent);
      const release = context.runtime.beginExclusiveTask(target, options.statusText);
      if (options.surface === 'command_panel') {
        setCommandPanelStatusForSession(context, options.ownerSessionId, options.statusText, options);
      } else {
        const status: MicaUiWorkingStatus = {
          type: 'plugin_task',
          text: options.statusText,
          level: options.level,
        };
        setAgentWorkingStatus(context, target, status, options.ownerSessionId);
      }
      try {
        return await task();
      } finally {
        release();
        if (options.surface === 'command_panel') {
          removeCommandPanelItemForSession(
            context,
            options.ownerSessionId,
            commandPanelId(options.command ?? 'command'),
          );
        } else {
          setAgentWorkingStatus(context, target, { type: 'idle' }, options.ownerSessionId);
        }
      }
    },
    async compact(agent, sessionController, ownerSessionId, options) {
      const context = currentContext();
      const ownerSession = ownerSessionId
        ? context?.agentSessions.findById(ownerSessionId)
        : context?.agentSessions.current();
      const concreteAgent = ownerSession?.agent ?? (agent as AgentRuntime);
      const concreteSessionController = ownerSession?.sessionController ?? (sessionController as SessionController);
      const lease = concreteSessionController.acquireTurnLease();
      if (!lease) throw new Error('会话正忙，请在本轮结束后压缩');
      try {
        concreteSessionController.refreshFromStore();
        const snapshot = concreteAgent.getSnapshot();
        setCommandPanelStatusForSession(context, ownerSession?.id, 'compact: building transcript', {
          ownerSessionId: ownerSession?.id,
          surface: 'command_panel',
          command: '/compact',
          variant: 'compact',
        });
        const service = new micaContext.CompactionService();
        const compacted = await service.compact({
          messages: snapshot.messages,
          options,
          summarize: async (transcript, prompt) => {
            setCommandPanelStatusForSession(context, ownerSession?.id, 'compact: summarizing context', {
              ownerSessionId: ownerSession?.id,
              surface: 'command_panel',
              command: '/compact',
              variant: 'compact',
            });
            // 与插件触发的模型压缩共用一份实现：提示词、禁工具与用量记账都在那里，
            // 各写一份的话「摘要请求算不算用量」这种问题迟早分叉（这里曾经把失败也记成完成）。
            return summarizeWithSubAgent(concreteAgent, transcript, prompt);
          },
        });

        const result = compactContextResult(snapshot, compacted);
        if (result.preview) return result;

        setCommandPanelStatusForSession(context, ownerSession?.id, 'compact: applying checkpoint', {
          ownerSessionId: ownerSession?.id,
          surface: 'command_panel',
          command: '/compact',
          variant: 'compact',
        });
        await applySessionHistory(concreteAgent, concreteSessionController, ownerSessionId, {
          messages: result.messages, beforeCount: result.beforeCount, contextTokens: result.afterTokenEstimate,
        });
        return result;
      } finally {
        lease.release();
      }
    },
    applySessionHistory,
  };
}
