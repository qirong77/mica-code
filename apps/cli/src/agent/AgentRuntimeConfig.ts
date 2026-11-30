import {
  micaConfig,
  isProviderEnabled,
  type EffortOption,
  type ProviderDefinition,
  type ProviderProtocol,
} from '@packages/mica-config/index.js';
import type { ModelClientOptions } from '@packages/mica-agent/index.js';

export type RuntimeProviderDefinition = ProviderDefinition & { contextWindowSize: number; contextWindowIsFallback?: true };

export type AgentRuntimeConfig = {
  provider: RuntimeProviderDefinition;
  model: string;
  effort: EffortOption;
};

export type AgentRuntimeConfigSnapshot = {
  providerId: string;
  protocol: ProviderProtocol;
  model: string;
  effort: EffortOption;
};

export type AgentRuntimeConfigOverride = {
  providerId?: string;
  model?: string;
  effort?: EffortOption;
};

export function readAgentRuntimeConfig(override: AgentRuntimeConfigOverride = {}): AgentRuntimeConfig {
  const config = micaConfig.get();
  const modelProvider = [...config.providers]
    .sort((left, right) => right.id.length - left.id.length)
    .find((provider) => override.model?.startsWith(`${provider.id}/`));
  if (modelProvider && !isProviderEnabled(modelProvider)) {
    throw new Error(`Provider is disabled: ${modelProvider.id}`);
  }
  const providerId = override.providerId ?? config.provider;
  const provider = config.providers.find((item) => item.id === providerId);
  if (!provider) {
    throw new Error(`Provider not found: ${providerId || '(empty)'}`);
  }
  if (!isProviderEnabled(provider)) {
    throw new Error(`Provider is disabled: ${provider.id}`);
  }
  const model = override.model ?? (provider.id === config.provider ? config.model : (provider.models?.[0] ?? ''));
  // model 为空时允许启动（无 key/无模型列表的新用户），首次发送消息前才需要可用 model。
  const normalizedProvider = normalizeProviderForModel(provider, model);
  const requestedEffort = override.effort ?? config.effort;
  return {
    provider: normalizedProvider,
    model,
    effort:
      normalizedProvider.supportsEffort === false
        ? 'none'
        : micaConfig.normalizeModelEffort(model, requestedEffort, normalizedProvider),
  };
}

export function agentRuntimeConfigFromSnapshot(snapshot: AgentRuntimeConfigSnapshot): AgentRuntimeConfig {
  const config = micaConfig.get();
  const provider = config.providers.find((item) => item.id === snapshot.providerId && isProviderEnabled(item));
  if (!provider) {
    // 会话引用的 provider 已从配置移除（旧配置/重命名/迁移）。降级到当前
    // 默认 provider 恢复会话，而不是让整个会话变成 "Session not found"。
    const fallback =
      config.providers.find((item) => item.id === config.provider && isProviderEnabled(item)) ??
      config.providers.find(isProviderEnabled);
    if (fallback) {
      const model = fallback.models?.includes(snapshot.model)
        ? snapshot.model
        : (fallback.models?.[0] ?? config.model ?? '');
      return {
        provider: normalizeProviderForModel(fallback, model),
        model,
        effort:
          fallback.supportsEffort === false
            ? 'none'
            : micaConfig.normalizeModelEffort(model, snapshot.effort, fallback),
      };
    }
    throw new Error(`Provider not found: ${snapshot.providerId || '(empty)'}`);
  }
  // The transcript is pi-ai regardless of transport. A provider changing its
  // protocol keeps its identity, model and history when this session resumes.
  const model = snapshot.model;
  const normalizedProvider = normalizeProviderForModel(provider, model);
  return {
    provider: normalizedProvider,
    model,
    effort:
      normalizedProvider.supportsEffort === false
        ? 'none'
        : micaConfig.normalizeModelEffort(model, snapshot.effort, normalizedProvider),
  };
}

export function createAgentClientOptions(config: AgentRuntimeConfig): ModelClientOptions {
  return {
    apiKey: config.provider.api_key,
    baseURL: config.provider.api_base,
    model: config.model,
    effort: config.effort,
    supportsVision: micaConfig.getModelRule(config.model, config.provider).supportsVision ?? true,
    provider: config.provider,
  };
}

function normalizeProviderForModel(provider: ProviderDefinition, model: string): RuntimeProviderDefinition {
  const rule = micaConfig.getModelRule(model, provider);
  return {
    ...provider,
    contextWindowSize: rule.contextSize,
    contextWindowIsFallback: rule.contextSizeIsFallback,
  };
}
