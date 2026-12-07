import { micaConfig } from '@packages/mica-config/index.js';
import { micaUi } from '@packages/mica-ui/index.js';
import { logger } from '@packages/mica-diagnostics/index.js';
import { getActiveContext } from '../app/activeContext.js';
import type { AgentRuntime, AgentRuntimeStatus } from '../agent/AgentRuntime.js';
import type { SessionController } from '../session/SessionController.js';

const tuiErrorLog = logger('tui');

export function reportRuntimeError(error: unknown, title = '运行错误') {
  const message = error instanceof Error ? error.message : String(error);
  const active = getActiveContext<{
    agentSessions?: { current?: () => { sessionController?: { getCurrentSessionId?: () => string } } };
  }>();
  const session = active?.agentSessions?.current?.().sessionController?.getCurrentSessionId?.();
  tuiErrorLog.error('runtime-error', {
    title,
    error: error instanceof Error ? { name: error.name, message: error.message, stack: error.stack } : message,
    session,
    model: micaConfig.get().model || undefined,
  });
  // A process-level diagnostic is not a cache/session reset. Keep the partial
  // response and thinking checkpoint visible; the user can decide whether to
  // abort or retry instead of losing the only useful failure context.
  micaUi.panels.status.error();
  micaUi.messageBar.addMessage({ id: `error-${Date.now()}`, text: `${title}: ${message}` });
}

export function syncModelDisplay(agent: AgentRuntime) {
  micaUi.panels.modelDisplay.name.set(agent.config.model);
  micaUi.panels.modelDisplay.effort.set(agent.config.provider.supportsEffort !== false ? agent.config.effort : 'none');
  micaUi.panels.modelDisplay.contextWindowSize.set(agent.config.provider.contextWindowIsFallback ? 0 : agent.config.provider.contextWindowSize);
  micaUi.terminalInput.role.set(agent.role);
}

export async function clearUI(agent: AgentRuntime, sessionController?: SessionController) {
  const defaults = await micaConfig.prepareSessionModelDefaults();
  sessionController?.startNewSession();
  agent.clearSession();
  agent.configureForRun({ providerId: defaults.provider, model: defaults.model, effort: defaults.effort }, false);
  syncModelDisplay(agent);
  micaUi.conversation.clearMessages();
  micaUi.conversation.clearResponseText();
  micaUi.conversation.clearPendingInput();
  micaUi.panels.thinkingText.set('');
  micaUi.panels.clearAgentTurnLogItems();
  micaUi.panels.clearPluginUIs();
  micaUi.panels.clearCommandPanelItems();
  micaUi.messageBar.clearMessages();
  micaUi.panels.contextSize.set(0);
  micaUi.panels.cachedTokenRate.set(0);
  micaUi.panels.status.idle();
  micaUi.terminalInput.clearText();
}

export function applyStatus(status: AgentRuntimeStatus) {
  switch (status.type) {
    case 'idle':
      micaUi.panels.status.idle();
      break;
    case 'connecting':
      micaUi.panels.status.connecting(status.startedAt, status.moduleStartedAt);
      break;
    case 'thinking':
      micaUi.panels.status.thinking(status.startedAt, status.moduleStartedAt);
      break;
    case 'streaming':
      micaUi.panels.status.streaming(status.startedAt, status.moduleStartedAt);
      break;
    case 'calling_tool':
      micaUi.panels.status.callingTool(status.toolNames, undefined, status.startedAt, status.moduleStartedAt);
      break;
    case 'completed':
      micaUi.panels.status.completed(status.elapsedMs, status.startedAt);
      break;
    case 'error':
      micaUi.panels.status.error();
      break;
  }
}

export function showMessage(text: string, ttl = 3000) {
  const id = `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  micaUi.messageBar.addMessage({ id, text });
  setTimeout(() => micaUi.messageBar.removeMessage(id), ttl);
}
