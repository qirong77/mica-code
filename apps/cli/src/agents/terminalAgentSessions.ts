import { micaConfig } from '@packages/mica-config/index.js';
import { runtimeEnv } from '@packages/mica-config/runtimeEnv.js';
import { sanitizeUiContent } from '@packages/mica-ui/utils/sanitizeContent.js';
import { stripMediaPlaceholders } from '@packages/mica-common/promptText.js';
import type { HookRegistry } from '@packages/mica-plugin/index.js';
import type { AgentRuntimeConfigOverride } from '../agent/AgentRuntimeConfig.js';
import { AgentRuntime, type AgentRuntimeStatus } from '../agent/AgentRuntime.js';
import { SessionController } from '../session/SessionController.js';
import type {
  MicaUiAgentTurnLogItem,
  MicaUiConversationMessage,
  MessageItem,
  MicaUiPluginUI,
  MicaUiPendingInputQueueMode,
  MicaUiWorkingStatus,
  MicaUiCommandPanelItem,
} from '@packages/mica-ui/index.js';

export type TerminalAgentUiState = {
  conversationMessages: MicaUiConversationMessage[];
  responseText: string;
  pendingInputs: string[];
  pendingQueueMode: MicaUiPendingInputQueueMode | null;
  messageBarMessages: MessageItem[];
  agentTurnLogItems: MicaUiAgentTurnLogItem[];
  commandPanelItems: MicaUiCommandPanelItem[];
  thinkingText: string;
  pluginUIs: MicaUiPluginUI[];
  workingStatus: MicaUiWorkingStatus;
  lastTurnOutcome: TerminalAgentTurnOutcome;
  contextSize: number;
  cachedTokenRate: number;
};

export type TerminalAgentTurnOutcome = 'idle' | 'running' | 'completed' | 'error' | 'aborted';

export type TerminalAgentSessionRecord = {
  id: string;
  taskOwnerId: string;
  index: number;
  title: string;
  cwd: string;
  providerId: string;
  providerName: string;
  model: string;
  status: MicaUiWorkingStatus;
  current: boolean;
  startedAt: string;
  updatedAt: string;
};

export type TerminalAgentSession = {
  id: string;
  index: number;
  agent: AgentRuntime;
  sessionController: SessionController;
  titleOverride: string | null;
  uiState: TerminalAgentUiState;
  /** Saved iteration prefix still shown in the streaming buffer rather than in UI history. */
  displayCheckpoint?: MicaUiConversationMessage;
  startedAt: string;
  updatedAt: string;
  status: MicaUiWorkingStatus;
  disposeStatusListener: () => void;
};

const MAX_UI_CONVERSATION_MESSAGES = 200;
const MAX_RESPONSE_TEXT_CHARS = runtimeEnv.ui.responseTextMaxChars;
const MAX_PENDING_INPUTS = 50;
const MAX_MESSAGE_BAR_MESSAGES = 8;
const MAX_AGENT_TURN_LOG_ITEMS = 120;
const MAX_COMMAND_PANEL_ITEMS = 4;
const MAX_COMMAND_PANEL_LINES = 8;
const MAX_THINKING_TEXT_CHARS = runtimeEnv.ui.thinkingTextMaxChars;
const MAX_UI_MESSAGE_TEXT_CHARS = runtimeEnv.ui.messageTextMaxChars;

export class TerminalAgentSessionManager {
  private readonly sessions: TerminalAgentSession[] = [];
  private nextIndex = 1;
  private currentSessionId: string | null = null;

  constructor(private readonly hooks?: HookRegistry) {}

  registerCurrent(agent: AgentRuntime, sessionController: SessionController): void {
    if (this.sessions.some((session) => session.agent === agent)) return;
    const session = this.addSession(agent, sessionController);
    this.currentSessionId = session.id;
  }

  createSession(override?: AgentRuntimeConfigOverride): TerminalAgentSessionRecord {
    if (!override) micaConfig.resetSessionModelDefaults();
    const agent = new AgentRuntime(override ?? {}, this.hooks, this.sessions[0]?.agent.promptSections);
    const sessionController = new SessionController(agent);
    const session = this.addSession(agent, sessionController);
    return this.toRecord(session);
  }

  current(): TerminalAgentSession {
    const session = this.sessions.find((entry) => entry.id === this.currentSessionId) ?? this.sessions[0];
    if (!session) throw new Error('No agent session is registered');
    return session;
  }

  findByAgent(agent: AgentRuntime): TerminalAgentSession | undefined {
    return this.sessions.find((session) => session.agent === agent);
  }

  findById(id: string): TerminalAgentSession | undefined {
    return this.sessions.find((session) => session.id === id);
  }

  switchTo(id: string): TerminalAgentSessionRecord | null {
    const session = this.sessions.find((entry) => entry.id === id);
    if (!session) return null;
    session.updatedAt = new Date().toISOString();
    this.currentSessionId = session.id;
    return this.toRecord(session);
  }

  list(): TerminalAgentSessionRecord[] {
    return this.sessions.map((session) => this.toRecord(session));
  }

  setStatusForAgent(agent: AgentRuntime, status: MicaUiWorkingStatus): TerminalAgentSessionRecord | null {
    const session = this.findByAgent(agent);
    if (!session) return null;
    session.status = status;
    session.updatedAt = new Date().toISOString();
    session.uiState = normalizeUiState({ ...session.uiState, workingStatus: status });
    return this.toRecord(session);
  }

  renameCurrent(title: string): TerminalAgentSessionRecord {
    const session = this.current();
    session.titleOverride = normalizeTitle(title);
    session.updatedAt = new Date().toISOString();
    return this.toRecord(session);
  }

  /**
   * 按 agent 改名（插件给「产生这个 turn 的会话」改名时用，不一定是当前会话）。
   *
   * 只改 UI 侧的标题覆盖，落盘由该会话自己的 `SessionController` 负责——两处都写会让
   * 「谁是标题的真相」变模糊。
   */
  renameAgent(agent: AgentRuntime, title: string): TerminalAgentSessionRecord | null {
    const session = this.findByAgent(agent);
    if (!session) return null;
    session.titleOverride = normalizeTitle(title);
    session.updatedAt = new Date().toISOString();
    return this.toRecord(session);
  }

  clearIdleSessions(options: { onClear?: (session: TerminalAgentSession) => void } = {}): {
    cleared: TerminalAgentSessionRecord[];
    remaining: TerminalAgentSessionRecord[];
  } {
    const cleared: TerminalAgentSessionRecord[] = [];
    for (let index = this.sessions.length - 1; index >= 0; index--) {
      const session = this.sessions[index]!;
      if (session.id === this.currentSessionId || isRunningStatus(session.status)) continue;
      cleared.push(this.toRecord(session));
      session.disposeStatusListener();
      session.agent.abort();
      options.onClear?.(session);
      this.sessions.splice(index, 1);
    }
    cleared.reverse();
    if (!this.currentSessionId || !this.sessions.some((session) => session.id === this.currentSessionId)) {
      this.currentSessionId = this.sessions[0]?.id ?? null;
    }
    return { cleared, remaining: this.list() };
  }

  stop(): void {
    for (const session of this.sessions) {
      session.disposeStatusListener();
      session.agent.abort();
    }
    this.sessions.length = 0;
  }

  private addSession(agent: AgentRuntime, sessionController: SessionController): TerminalAgentSession {
    const now = new Date().toISOString();
    const session: TerminalAgentSession = {
      id: `${process.pid}-${Date.now()}-${this.nextIndex}`,
      index: this.nextIndex,
      agent,
      sessionController,
      titleOverride: sessionController.getCurrentTitle(),
      uiState: createEmptyUiState(),
      startedAt: now,
      updatedAt: now,
      status: { type: 'idle' },
      disposeStatusListener: () => undefined,
    };
    this.nextIndex += 1;

    const onStatus = (status: AgentRuntimeStatus) => {
      session.status = toMicaUiWorkingStatus(status);
      session.updatedAt = new Date().toISOString();
    };
    agent.events.on('status', onStatus);
    session.disposeStatusListener = () => agent.events.off('status', onStatus);

    this.sessions.push(session);
    return session;
  }

  private toRecord(session: TerminalAgentSession): TerminalAgentSessionRecord {
    const { provider, model } = session.agent.config;
    return {
      id: session.id,
      taskOwnerId: session.agent.taskOwnerId,
      index: session.index,
      title:
        session.titleOverride ??
        deriveTitle(
          session.uiState.conversationMessages.length
            ? session.uiState.conversationMessages
            : session.agent.toConversationMessages(),
        ),
      cwd: process.cwd(),
      providerId: provider.id,
      providerName: provider.id,
      model,
      status: session.status,
      current: session.id === this.currentSessionId,
      startedAt: session.startedAt,
      updatedAt: session.updatedAt,
    };
  }
}

export function normalizeUiState(state: TerminalAgentUiState): TerminalAgentUiState {
  const pendingInputs = state.pendingInputs.slice(-MAX_PENDING_INPUTS);
  return {
    ...state,
    conversationMessages: state.conversationMessages
      .slice(-MAX_UI_CONVERSATION_MESSAGES)
      .map(sanitizeConversationMessage),
    responseText: tailText(state.responseText, MAX_RESPONSE_TEXT_CHARS),
    pendingInputs,
    pendingQueueMode: pendingInputs.length > 0 ? state.pendingQueueMode : null,
    messageBarMessages: state.messageBarMessages.slice(-MAX_MESSAGE_BAR_MESSAGES),
    agentTurnLogItems: state.agentTurnLogItems.slice(-MAX_AGENT_TURN_LOG_ITEMS),
    commandPanelItems: (state.commandPanelItems ?? []).slice(-MAX_COMMAND_PANEL_ITEMS).map((item) => ({
      ...item,
      lines: (item.lines ?? []).slice(-MAX_COMMAND_PANEL_LINES),
    })),
    thinkingText: tailText(state.thinkingText, MAX_THINKING_TEXT_CHARS),
    lastTurnOutcome: state.lastTurnOutcome ?? 'idle',
  };
}

function createEmptyUiState(): TerminalAgentUiState {
  return {
    conversationMessages: [],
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
    contextSize: 0,
    cachedTokenRate: 0,
  };
}

function deriveTitle(messages: ReturnType<AgentRuntime['toConversationMessages']>): string {
  // Follow the latest user prompt so the agent list shows what the session is
  // currently about, not what it started with.
  const lastUserMessage = messages.findLast(isTitleUserMessage);
  const text = lastUserMessage ? contentToText(lastUserMessage.content) : '';
  // 图片占位符（`[Image](路径)`）只是输入原文，标题里留着会变成一串本地路径。
  const title = stripMediaPlaceholders(text).replace(/\s+/g, ' ').trim();
  if (!title) return 'New session';
  return title.length > 60 ? `${title.slice(0, 57)}...` : title;
}

function isTitleUserMessage(message: ReturnType<AgentRuntime['toConversationMessages']>[number]): boolean {
  if (message.role !== 'user') return false;
  // Plugin-injected prompts are submitted with a displayText, so their
  // displayContent differs from the real content.
  if (message.displayContent === undefined) return true;
  return contentToText(message.displayContent).trim() === contentToText(message.content).trim();
}

function normalizeTitle(title: string): string {
  return title.trim() || 'Untitled session';
}

function contentToText(content: ReturnType<AgentRuntime['toConversationMessages']>[number]['content']): string {
  if (typeof content === 'string') return content;
  return content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n');
}

export function toMicaUiWorkingStatus(status: AgentRuntimeStatus): MicaUiWorkingStatus {
  switch (status.type) {
    case 'idle':
      return { type: 'idle' };
    case 'connecting':
      return { type: 'connecting', startedAt: status.startedAt, moduleStartedAt: status.moduleStartedAt };
    case 'thinking':
      return { type: 'thinking', startedAt: status.startedAt, moduleStartedAt: status.moduleStartedAt };
    case 'streaming':
      return { type: 'streaming', startedAt: status.startedAt, moduleStartedAt: status.moduleStartedAt };
    case 'calling_tool':
      return {
        type: 'calling_tool',
        startedAt: status.startedAt,
        moduleStartedAt: status.moduleStartedAt,
        toolNames: status.toolNames,
      };
    case 'completed':
      return { type: 'completed', startedAt: status.startedAt, elapsedMs: status.elapsedMs };
    case 'error':
      return { type: 'error', message: status.message };
  }
}

function isRunningStatus(status: MicaUiWorkingStatus): boolean {
  return status.type !== 'idle' && status.type !== 'completed' && status.type !== 'error';
}

function tailText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return text.slice(text.length - maxChars);
}

function sanitizeConversationMessage(message: MicaUiConversationMessage): MicaUiConversationMessage {
  return {
    ...message,
    content: sanitizeUiContent(message.content, MAX_UI_MESSAGE_TEXT_CHARS),
  } as MicaUiConversationMessage;
}
