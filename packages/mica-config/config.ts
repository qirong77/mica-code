import { isProviderEnabled, type IMicaConfig } from './types.js';
import { ensureModelRule } from './getModelRule.js';
import { synthesizeEnvProviders } from './envProvider.js';
import { normalizeCapabilitySelection, type CapabilitySelection } from '@packages/mica-common/capabilities.js';
import { configDocument, getConfig, replaceRuntimeConfig, updateConfig } from './configStore.js';
import { mergeRuntimeConfig } from './runtimeConfig.js';

export {
  DEFAULT_MODEL_CONTEXT_SIZE,
  KNOWN_EFFORT_LEVELS,
  PROVIDER_PROTOCOLS,
  isProviderEnabled,
  providerHeaders,
  providerForModel,
  providerSupportsModel,
} from './types.js';
export type {
  EffortOption,
  KnownEffortLevel,
  IMicaConfig,
  ModelEffortRule,
  ModelRequestPatch,
  ModelRule,
  PersistedMicaConfig,
  ProviderDefinition,
  ProviderProtocol,
  ResolvedEffortParams,
} from './types.js';
export {
  ensureModelRule,
  getModelEffortOptions,
  getModelRule,
  normalizeModelEffort,
  orderEffortLevels,
  registerModelRuleResolver,
  registerModelRules,
} from './getModelRule.js';
export { resolveEffortParams } from './effort.js';
export { isEffortLevelRejected, markEffortLevelRejected, resetRejectedEffortLevels } from './effortRejections.js';
export type { EffortParamsRequest } from './effort.js';

export { readConfig, getConfig, updateConfig } from './configStore.js';
export { mergeRuntimeConfig, stripRuntimeFields } from './runtimeConfig.js';

export function refreshProviders(): IMicaConfig {
  const current = getConfig();
  const document = configDocument();
  const providers = synthesizeEnvProviders(document.providers);
  const currentProvider = providers.find((item) => item.id === current.provider);
  return replaceRuntimeConfig(currentProvider && isProviderEnabled(currentProvider) ? { ...current, providers } : mergeRuntimeConfig(document));
}

/** Reset the runtime selection from the loaded document, without a write. */
export function resetSessionModelDefaults(): IMicaConfig {
  return replaceRuntimeConfig(mergeRuntimeConfig(configDocument()));
}

/** Resolve model metadata before creating a new session. */
export async function prepareSessionModelDefaults(): Promise<IMicaConfig> {
  const config = resetSessionModelDefaults();
  const provider = config.providers.find((item) => item.id === config.provider && isProviderEnabled(item));
  if (!provider) {
    throw new Error('Cannot prepare session model defaults: no default provider is configured.');
  }
  if (!config.model.trim()) {
    throw new Error(
      `Cannot prepare session model defaults: provider ${provider.id} has no model configured. ` +
        `Add one to its "models" list in settings://config — the dynamic model discovery (get_model_url) was removed.`,
    );
  }
  await ensureModelRule(config.model, undefined, provider);
  // Recover the original configured effort after loading metadata: the first reset may
  // have normalized it against incomplete rules.
  const prepared = resetSessionModelDefaults();
  if (!prepared.provider || !prepared.model.trim()) {
    throw new Error('Cannot prepare session model defaults: the default provider or model is unavailable.');
  }
  return prepared;
}

/** 新会话的能力设置。skill 的注入默认值由持有实际技能目录的宿主合并。 */
export function readCapabilityDefaults(): CapabilitySelection {
  return normalizeCapabilitySelection(configDocument().capabilityDefaults);
}

/**
 * 保存新会话默认能力。只影响之后创建的会话，已有会话读取自己的 snapshot，
 * 不会被这次写入改写。
 */
export function updateCapabilityDefaults(selection: CapabilitySelection): CapabilitySelection {
  const next = normalizeCapabilitySelection(selection);
  updateConfig((config) => ({
    ...config,
    capabilityDefaults: {
      disabledSkills: next.disabledSkills,
      ...(next.enabledSkills ? { enabledSkills: next.enabledSkills } : {}),
      disabledTools: next.disabledTools,
      disabledMcpServers: next.disabledMcpServers,
    },
  }));
  return next;
}
