import { formatTokenCount } from '@packages/mica-common/format.js';
import {
  isEffortLevelName,
  isProviderEnabled,
  micaConfig,
  type EffortOption,
  type IMicaConfig,
  type ProviderDefinition,
} from '@packages/mica-config/index.js';
import type { CommandAgent, CommandRuntimeServices, CommandSessionController } from '../services.js';

export type ConfigSwitchReason = 'model' | 'effort' | 'provider';

type ConfigSwitchAdjustment =
  | { field: 'effort'; from: EffortOption; to: EffortOption; model: string; provider: string }
  | { field: 'contextWindowSize'; from: number; to: number; model: string; provider: string };

export function reportConfigSwitchError(
  services: CommandRuntimeServices,
  reason: ConfigSwitchReason,
  error: unknown,
): void {
  const message = error instanceof Error ? error.message : String(error);
  services.showNotice(`Switch ${reason} failed: ${message}`, services.getCurrentAgentSessionId(), {
    command: `/${reason}`,
    status: 'error',
  });
}

export async function applyConfigSwitchUpdate({
  agent,
  sessionController,
  services,
  update,
  successMessage,
  successHint,
  command = '/config',
}: {
  agent: CommandAgent;
  sessionController: CommandSessionController;
  services: CommandRuntimeServices;
  update: (config: IMicaConfig) => IMicaConfig;
  successMessage: (config: IMicaConfig) => string;
  successHint?: string;
  command?: string;
}): Promise<IMicaConfig> {
  let adjustments: ConfigSwitchAdjustment[] = [];
  const candidate = update(configForAgent(micaConfig.get(), agent));
  const candidateProvider = candidate.providers.find((item) => item.id === candidate.provider);
  if (candidateProvider && !isProviderEnabled(candidateProvider)) {
    throw new Error(`Provider is disabled: ${candidateProvider.id}`);
  }
  await micaConfig.ensureModelRule(candidate.model, undefined, candidateProvider);
  assertProtocolCompatible(agent, candidate);
  const next = micaConfig.update((config) => {
    const normalized = normalizeConfigSwitchSelection(update(configForAgent(config, agent)));
    adjustments = normalized.adjustments;
    return normalized.config;
  });
  agent.reloadConfig(false);
  // Model/effort commands run outside the turn executor. A synchronous
  // saveCurrent() is fine for SQLite, but a *persisted* cloud session requires an
  // awaited writer lease; otherwise the next prompt can race a half-applied model
  // switch and surface a misleading session/lease error. A brand-new draft is the
  // exception: an async save would create an empty cloud session before the first
  // message, so leave it in memory for the first turn's checkpoint.
  const currentId = sessionController.getCurrentSessionId?.();
  const persisted = currentId && sessionController.load ? sessionController.load(currentId) : null;
  if (sessionController.saveCurrentAsync && persisted) await sessionController.saveCurrentAsync();
  else sessionController.saveCurrent();
  services.syncModelDisplay(agent);
  services.showNotice(formatConfigSwitchSuccess(successMessage(next), adjustments, successHint), undefined, {
    command,
    status: 'success',
  });
  return next;
}

/**
 * A provider protocol switch cannot carry the current conversation history into
 * the new client (mirrors configureForRun's cross-protocol resume guard), so block
 * the switch before any config is written. Empty sessions may switch freely.
 */
function assertProtocolCompatible(agent: CommandAgent, candidate: IMicaConfig): void {
  const previousProtocol = agent.config.provider.protocol;
  const nextProvider = micaConfig.get().providers.find((item) => item.id === candidate.provider);
  const nextProtocol = nextProvider?.protocol ?? previousProtocol;
  if (previousProtocol === nextProtocol) return;
  if ((agent.getSnapshot().messages?.length ?? 0) === 0) return;
  throw new Error(
    `Cannot switch a ${previousProtocol} session to ${nextProtocol}; conversation history would be lost. Start a fresh session (/new) or clear this one (/clear) first.`,
  );
}

export function syncConfigFromAgent(agent: CommandAgent): IMicaConfig {
  return micaConfig.update((config) => normalizeConfigSwitchSelection(configForAgent(config, agent)).config);
}

function normalizeConfigSwitchSelection(config: IMicaConfig): {
  config: IMicaConfig;
  adjustments: ConfigSwitchAdjustment[];
} {
  const provider = findCurrentProvider(config);
  if (!provider) return { config, adjustments: [] };

  const model = config.model || provider.models?.[0] || '';
  const selectedEffort = isEffortLevelName(config.effort) ? config.effort : 'medium';
  const effort =
    provider.supportsEffort === false ? 'none' : micaConfig.normalizeModelEffort(model, selectedEffort, provider);
  const contextWindowSize = micaConfig.getModelRule(model, provider).contextSize;
  const adjustments: ConfigSwitchAdjustment[] = [];

  if (config.effort !== effort) {
    adjustments.push({
      field: 'effort',
      from: config.effort,
      to: effort,
      model,
      provider: provider.id,
    });
  }
  if (config.contextWindowSize !== contextWindowSize) {
    adjustments.push({
      field: 'contextWindowSize',
      from: config.contextWindowSize,
      to: contextWindowSize,
      model,
      provider: provider.id,
    });
  }

  return {
    config: {
      ...config,
      model,
      effort,
      contextWindowSize,
    },
    adjustments,
  };
}

function configForAgent(config: IMicaConfig, agent: CommandAgent): IMicaConfig {
  const agentProvider = agent.config.provider;
  const provider = config.providers.find((item) => item.id === agentProvider.id) ?? agentProvider;
  const model = agent.config.model || provider.models?.[0] || '';
  const effort =
    provider.supportsEffort === false
      ? 'none'
      : isEffortLevelName(agent.config.effort)
        ? agent.config.effort
        : config.effort;

  return {
    ...config,
    provider: provider.id,
    model,
    effort,
    contextWindowSize: micaConfig.getModelRule(model, provider).contextSize,
  };
}

function findCurrentProvider(config: IMicaConfig): ProviderDefinition | undefined {
  return config.providers.find((item) => item.id === config.provider && isProviderEnabled(item));
}

function formatConfigSwitchSuccess(message: string, adjustments: ConfigSwitchAdjustment[], hint?: string): string {
  return [message, adjustments.length > 0 ? formatConfigSwitchAdjustments(adjustments) : undefined, hint]
    .filter((part): part is string => Boolean(part))
    .join('; ');
}

function formatConfigSwitchAdjustments(adjustments: ConfigSwitchAdjustment[]): string {
  const parts = adjustments.map((adjustment) => {
    if (adjustment.field === 'effort') {
      return `effort ${adjustment.from} -> ${adjustment.to}`;
    }
    return `context ${formatTokenCount(adjustment.from, { roundedThousands: true })} -> ${formatTokenCount(adjustment.to, { roundedThousands: true })}`;
  });
  return `Adjusted defaults: ${parts.join(', ')}`;
}
