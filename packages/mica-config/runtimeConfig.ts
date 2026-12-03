import { firstProviderModel, isProviderEnabled, type EffortOption, type IMicaConfig, type PersistedMicaConfig } from './types.js';
import { isEnvOnlyProvider, synthesizeEnvProviders } from './envProvider.js';
import { getModelRule, normalizeModelEffort } from './getModelRule.js';

export function stripRuntimeFields(config: PersistedMicaConfig, stripEnv = true): PersistedMicaConfig {
  const {
    provider: _provider,
    model: _model,
    effort: _effort,
    contextWindowSize: _contextWindowSize,
    ...persisted
  } = config;
  return {
    ...persisted,
    providers: (Array.isArray(persisted.providers) ? persisted.providers : []).filter((provider) => !stripEnv || !isEnvOnlyProvider(provider.id)),
  };
}

export function mergeRuntimeConfig(config: PersistedMicaConfig, trackEnv = true): IMicaConfig {
  const configured = Array.isArray(config.providers) ? config.providers : [];
  const providers = synthesizeEnvProviders(configured, trackEnv);
  const defaults = config.defaultModel;
  const provider =
    (defaults ? providers.find((item) => item.id === defaults.provider && isProviderEnabled(item)) : undefined) ??
    providers.find(isProviderEnabled);
  const activeDefaults = provider && defaults?.provider === provider.id ? defaults : undefined;
  const configuredProvider = configured.find((item) => item.id === provider?.id);
  const model =
    activeDefaults?.model ??
    (configuredProvider ? firstProviderModel(configuredProvider) : undefined) ??
    (provider ? firstProviderModel(provider) : undefined) ??
    '';
  const rule = getModelRule(model, provider);
  const effort: EffortOption =
    provider?.supportsEffort === false
      ? 'none'
      : activeDefaults?.effort === undefined
        ? rule.defaultEffort
        : normalizeModelEffort(model, activeDefaults.effort, provider);
  return {
    ...config,
    providers,
    provider: provider?.id ?? '',
    model,
    effort,
    contextWindowSize: rule.contextSize,
  };
}

