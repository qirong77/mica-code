import {
  PROVIDER_PROTOCOLS,
  isProviderEnabled,
  providerForModel,
  readConfig,
  getConfig,
  refreshProviders,
  updateConfig,
  resetSessionModelDefaults,
  prepareSessionModelDefaults,
  ensureModelRule,
  getModelRule,
  getModelEffortOptions,
  isEffortLevelRejected,
  markEffortLevelRejected,
  normalizeModelEffort,
  registerModelRuleResolver,
  registerModelRules,
  resetRejectedEffortLevels,
  resolveEffortParams,
  readCapabilityDefaults,
  updateCapabilityDefaults,
} from './config.js';
import { runtimeEnv } from './runtimeEnv.js';
import { configDocument, configRevision, flushConfigWrites, isConfigLoaded, loadConfig, readDefaultRole, reloadConfig, saveConfigDocument, saveDefaultRole } from './configStore.js';
import {
  MICA_STORAGE_PATH,
  appendInputHistory,
  readInputHistory,
  readMicaStorage,
  updateMicaStorage,
} from './micaStorage.js';

export const micaConfig = {
  location: 'settings://config',
  load: loadConfig,
  reload: reloadConfig,
  isLoaded: isConfigLoaded,
  revision: configRevision,
  document: configDocument,
  readDefaultRole,
  saveDefaultRole,
  saveDocument: saveConfigDocument,
  flushWrites: flushConfigWrites,
  providerProtocols: PROVIDER_PROTOCOLS,
  /** 从 Session Service 装载配置；缺失时使用默认文档。 */
  read: readConfig,
  /** 读取内存中的当前配置快照。 */
  get: getConfig,
  /** 刷新服务商目录，不改变会话模型或其他运行时设置。 */
  refreshProviders,
  /** 通过 updater 修改配置，同时排队写回服务。 */
  update: updateConfig,
  /** 从最新磁盘配置重置新会话的模型和 effort。 */
  resetSessionModelDefaults,
  /** 等模型规则就绪后重算新会话默认值。 */
  prepareSessionModelDefaults,
  /** 按模型名生成固定的模型规则。 */
  getModelRule,
  /** 确保模型规则已通过已注册的 resolver 加载。 */
  ensureModelRule,
  /** 返回当前模型支持的 effort 选项。 */
  getModelEffortOptions,
  /** 将不受模型支持的 effort 校正为模型默认值。 */
  normalizeModelEffort,
  /** 当前主配置的接口地址 / Key / 协议 / 模型（插件模型解析与配置页试连用它）。 */
  readActiveProviderConfig,
  /** 已启用服务商与模型列表：插件模型设置的下拉候选。 */
  readEnabledProviderModels,
  /** 默认模型（新会话默认模型）的摘要与可用性。 */
  readDefaultModelInfo,
  /** 这个模型实际由哪个 provider 服务（模型元数据要按它查）。 */
  providerForModel: (model: string | undefined) => providerForModel(getConfig(), model),
  /** 判断 provider 是否允许参与模型选择和请求。 */
  isProviderEnabled,
  /** 注册数据驱动的模型规则。 */
  registerModelRules,
  /** 注册异步模型规则解析器。 */
  registerModelRuleResolver,
  /** 把 effort 解析成指定协议、指定模型真正要发送的请求参数。 */
  resolveEffortParams,
  /** 服务端拒绝过这个档位：之后不再发给这台服务商的这个模型。 */
  isEffortLevelRejected,
  /** 记下服务端拒绝过的档位（provider 用 400 明确拒绝推理参数时调用）。 */
  markEffortLevelRejected,
  /** 只给测试与配置重载用。 */
  resetRejectedEffortLevels,
  /** 新会话默认能力（配置文档的 capabilityDefaults）。 */
  readCapabilityDefaults,
  /** 保存新会话默认能力；不改动已有会话。 */
  updateCapabilityDefaults,
  /** 运行时调参配置，只读取环境变量，不写入配置文档。 */
  runtimeEnv,
  storage: {
    path: MICA_STORAGE_PATH,
    read: readMicaStorage,
    update: updateMicaStorage,
  },
  inputHistory: {
    path: MICA_STORAGE_PATH,
    read: readInputHistory,
    append: appendInputHistory,
  },
};

export {
  ensureModelRule,
  getModelEffortOptions,
  getModelRule,
  isEffortLevelRejected,
  markEffortLevelRejected,
  normalizeModelEffort,
  providerSupportsModel,
  providerForModel,
  isProviderEnabled,
  providerHeaders,
  registerModelRuleResolver,
  registerModelRules,
  resetRejectedEffortLevels,
  resolveEffortParams,
} from './config.js';
export type { EffortParamsRequest } from './config.js';
export {
  prepareSessionModelDefaults,
  resetSessionModelDefaults,
  readCapabilityDefaults,
  updateCapabilityDefaults,
} from './config.js';
import {
  readActiveProviderConfig,
  readDefaultModelInfo,
  readEnabledProviderModels,
} from './activeProvider.js';
export {
  readActiveProviderConfig,
  readDefaultModelInfo,
  readEnabledProviderModels,
} from './activeProvider.js';
export type { ActiveProviderConfig } from './activeProvider.js';
export { readRuntimeEnvConfig, runtimeEnv } from './runtimeEnv.js';
export type { RuntimeEnvConfig, RuntimeEnvSource } from './runtimeEnv.js';
export type {
  EffortOption,
  KnownEffortLevel,
  ModelRule,
  ModelEffortRule,
  ModelRequestPatch,
  ProviderProtocol,
  ResolvedEffortParams,
  IMicaConfig,
  PersistedMicaConfig,
  ProviderDefinition,
} from './config.js';
export { isEffortLevelName, isProviderProtocol } from './types.js';
export {
  assertLocalSessionEdit,
  ensureMachineIdentity,
  machineSelfIds,
  machineIdentityPath,
  normalizeMachineIdentityId,
  readMachineIdentity,
  readMachineSelfIds,
  writeMachineIdentity,
} from './machineIdentity.js';
export type { MicaMachineIdentity } from './machineIdentity.js';
export {
  MICA_STORAGE_PATH,
  appendInputHistory,
  readInputHistory,
  readMicaStorage,
  updateMicaStorage,
} from './micaStorage.js';
export type { MicaStorageFile } from './micaStorage.js';
export {
  ConfigConflictError, ConfigNotLoadedError, configDocument, configRevision, flushConfigWrites,
  isConfigLoaded, loadConfig, loadConfigWithSessionServiceFallback, reloadConfig, saveConfigDocument, onConfigWriteError,
} from './configStore.js';
export { getSetting, putSetting, resetSettingsTransport, setSettingsTransport, settingsServiceEnabled, SettingsServiceError } from './settingsClient.js';
export {
  ensureSessionServiceRegistered,
  fallbackSessionServiceToLocalForThisRun,
  initializeSessionServiceConfig,
  resolveSessionServiceConfig,
  sessionServiceBaseUrl,
  sessionServiceChildEnv,
  sessionServiceConfig,
  sessionServiceEnabled,
  sessionServiceFallbackMessage,
  sessionServiceLocalFallback,
} from './sessionServiceConfig.js';
export {
  APP_NAME,
  CONFIG_DIR_NAME,
  RUNTIME_NAME,
  VERSION_LABEL,
  resolveMicaHome,
  resolveMicaHomePath,
  resolveLogDir,
} from './brand.js';
