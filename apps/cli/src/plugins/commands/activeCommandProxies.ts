import type { CommandAgent, CommandSessionController } from '@packages/mica-builtin-commands/index.js';
import { AgentRuntime } from '../../agent/AgentRuntime.js';
import { getActiveContext } from '../../app/activeContext.js';
import type { ApplicationContext } from '../../app/ApplicationContext.js';
import type { SessionController } from '../../session/SessionController.js';

function currentContext(): ApplicationContext | null {
  return getActiveContext<ApplicationContext>();
}

export function createActiveAgentProxy(fallback: AgentRuntime): CommandAgent {
  const current = () => currentContext()?.agentSessions.current().agent ?? fallback;
  return {
    get taskOwnerId() {
      return current().taskOwnerId;
    },
    get config() {
      return current().config;
    },
    get currentRunId() {
      return current().currentRunId;
    },
    get isRunning() {
      return current().isRunning;
    },
    get role() {
      return current().role;
    },
    get capabilitySelection() {
      return current().capabilitySelection;
    },
    reloadConfig(resetClient?: boolean) {
      current().reloadConfig(resetClient);
    },
    setRole(roleName: string) {
      current().setRole(roleName);
    },
    setCapabilities(selection: Parameters<NonNullable<CommandAgent['setCapabilities']>>[0]) {
      return current().setCapabilities(selection);
    },
    buildSystemPrompt() {
      return current().buildSystemPrompt();
    },
    createSubAgent(
      options?: { systemPrompt?: string | (() => string); [key: string]: unknown },
      observation?: { helper?: { kind: string; pluginId?: string; purpose?: string } },
    ) {
      return current().createSubAgent(options, observation);
    },
    recordSubagentUsage(record) {
      current().recordSubagentUsage(record);
    },
    getSnapshot() {
      return current().getSnapshot();
    },
  };
}

export function createActiveSessionControllerProxy(fallback: SessionController): CommandSessionController {
  const current = () => currentContext()?.agentSessions.current().sessionController ?? fallback;
  return {
    list(limit?: number) {
      return current().list(limit);
    },
    listRecent(limit?: number) {
      return current().listRecent(limit);
    },
    load(id: string) {
      return current().load(id);
    },
    resume(id: string) {
      return current().resume(id);
    },
    startNewSession() {
      current().startNewSession();
    },
    saveCurrent(options?: { allowEmpty?: boolean }) {
      current().saveCurrent(options);
    },
    saveCurrentAsync(options?: { allowEmpty?: boolean }) {
      const controller = current();
      return controller.saveCurrentAsync?.(options) ?? Promise.resolve(controller.saveCurrent(options));
    },
    renameCurrent(title: string) {
      current().renameCurrent(title);
    },
    getCurrentTitle() {
      return current().getCurrentTitle();
    },
    getCurrentSessionId() {
      return current().getCurrentSessionId();
    },
  };
}

export function resolveCommandAgent(agent: CommandAgent): AgentRuntime {
  if (agent instanceof AgentRuntime) return agent;
  const current = currentContext()?.agentSessions.current().agent;
  if (current) return current;
  return agent as AgentRuntime;
}
