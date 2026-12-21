import { Plugin } from './Plugin.js';
import { PluginManager } from './PluginManager.js';
import { createPluginDataApi, readPluginData, readPluginDataVersion, writePluginData } from './PluginData.js';
import { HookRegistry } from './HookRegistry.js';
import { ServiceContainer } from './ServiceContainer.js';
import { createServiceToken } from './ServiceToken.js';
import { inspectPlugins, loadFilePlugins } from './FilePluginLoader.js';
import { loadUserPlugins } from './UserPlugins.js';
import { createPluginStatus, writePluginStatus } from './PluginStatus.js';
import { parsePluginManifest, PLUGIN_API_VERSION, PLUGIN_MANIFEST_FILE } from './PluginManifest.js';
import {
  PLUGIN_SETTINGS_DIR,
  createPluginSettingsStore,
  normalizePluginSettingValues,
  readPluginSettings,
  resolvePluginSettingsPath,
  writePluginSettings,
} from './PluginSettings.js';
import { createPluginLogger, pluginLogDir, pluginLogPath } from './PluginLog.js';
import {
  describePluginLlm,
  describePluginLlmView,
  isPluginLlmConfigured,
  pluginLlmSettingFields,
  resolvePluginLlmConfig,
} from './PluginLlm.js';
import {
  PLUGIN_HEALTH_DIR,
  clearPluginHealth,
  createPluginHealthStore,
  readPluginHealth,
  resolvePluginHealthPath,
  writePluginHealth,
} from './PluginHealth.js';
import { PluginPromptSections } from './PluginPrompt.js';
import { normalizePluginNewSession } from './PluginNewSession.js';
import {
  PluginPanelRegistry,
  normalizePluginPanelAction,
  normalizePluginPanelActionResult,
  normalizePluginPanelView,
} from './PluginPanel.js';
import {
  PluginSessionMenuRegistry,
  normalizePluginSessionMenuInput,
  normalizePluginSessionMenuResult,
} from './PluginSessionMenu.js';
import { PluginSettingsValidationError, validatePluginSettingValues } from './PluginSettings.js';
import { PluginActionRegistry } from './PluginActions.js';
import { MAX_PLUGIN_STATE_BYTES, normalizePluginStateRecord, validatePluginStateValue } from './PluginSessionState.js';
import {
  PLUGIN_DATA_DIR,
  SESSION_ANNOTATIONS_FILE,
  SESSION_ANNOTATIONS_VERSION,
  annotationCounts,
  annotationsOf,
  emptySessionAnnotations,
  normalizeSessionAnnotations,
  pluginDataDir,
  readAllSessionAnnotations,
  readSessionAnnotations,
  readSessionAnnotationsFile,
  resolveAnnotationOptions,
  sessionAnnotationsExists,
  sessionAnnotationsPath,
  setSessionAnnotations,
  toggleSessionAnnotation,
  writeSessionAnnotations,
  writeSessionAnnotationsFile,
} from './sessionAnnotations.js';
import {
  PLUGIN_STATE_FILE,
  readDisabledPluginIds,
  readPluginState,
  setPluginDisabled,
  writePluginState,
} from './PluginState.js';
import {
  PLUGIN_SKILLS_DIR,
  publishPluginSkills,
  readPublishedPluginSkills,
  resolvePluginSkillsDir,
} from './PluginSkills.js';
import {
  PLUGIN_ROLES_DIR,
  loadManifestRoles,
  publishPluginRoles,
  readPublishedPluginRoles,
  resolvePluginRolesDir,
} from './PluginRoles.js';

export const micaPlugin = {
  Plugin,
  createPluginDataApi,
  readPluginData,
  readPluginDataVersion,
  writePluginData,
  PLUGIN_DATA_DIR,
  SESSION_ANNOTATIONS_FILE,
  SESSION_ANNOTATIONS_VERSION,
  annotationCounts,
  annotationsOf,
  emptySessionAnnotations,
  normalizeSessionAnnotations,
  pluginDataDir,
  readAllSessionAnnotations,
  readSessionAnnotations,
  readSessionAnnotationsFile,
  resolveAnnotationOptions,
  sessionAnnotationsExists,
  sessionAnnotationsPath,
  setSessionAnnotations,
  toggleSessionAnnotation,
  writeSessionAnnotations,
  writeSessionAnnotationsFile,
  PluginManager,
  HookRegistry,
  ServiceContainer,
  createServiceToken,
  loadFilePlugins,
  inspectPlugins,
  loadUserPlugins,
  createPluginStatus,
  writePluginStatus,
  parsePluginManifest,
  createPluginSettingsStore,
  normalizePluginSettingValues,
  readPluginSettings,
  writePluginSettings,
  resolvePluginSettingsPath,
  validatePluginSettingValues,
  resolvePluginLlmConfig,
  isPluginLlmConfigured,
  describePluginLlm,
  describePluginLlmView,
  pluginLlmSettingFields,
  PluginSettingsValidationError,
  createPluginLogger,
  PLUGIN_HEALTH_DIR,
  createPluginHealthStore,
  readPluginHealth,
  writePluginHealth,
  clearPluginHealth,
  resolvePluginHealthPath,
  PluginPromptSections,
  PluginPanelRegistry,
  normalizePluginNewSession,
  normalizePluginPanelAction,
  normalizePluginPanelActionResult,
  normalizePluginPanelView,
  PluginActionRegistry,
  PluginSessionMenuRegistry,
  normalizePluginSessionMenuInput,
  normalizePluginSessionMenuResult,
  MAX_PLUGIN_STATE_BYTES,
  normalizePluginStateRecord,
  validatePluginStateValue,
  pluginLogDir,
  pluginLogPath,
  readPluginState,
  readDisabledPluginIds,
  writePluginState,
  setPluginDisabled,
  PLUGIN_MANIFEST_FILE,
  PLUGIN_API_VERSION,
  PLUGIN_SETTINGS_DIR,
  PLUGIN_STATE_FILE,
  PLUGIN_SKILLS_DIR,
  publishPluginSkills,
  readPublishedPluginSkills,
  resolvePluginSkillsDir,
  PLUGIN_ROLES_DIR,
  loadManifestRoles,
  publishPluginRoles,
  readPublishedPluginRoles,
  resolvePluginRolesDir,
};

export type { Plugin } from './Plugin.js';
export type { MicaPlugin } from './Plugin.js';
export {
  PLUGIN_DATA_MAX_BYTES,
  PLUGIN_DOCUMENT_MAX_BYTES,
  PLUGIN_DATA_FILE,
  isValidPluginId,
  isValidPluginDocumentKey,
  pluginDataPath,
  encodePluginData,
  decodePluginData,
  createPluginDataApi,
  readPluginData,
  readPluginDataVersion,
  writePluginData,
} from './PluginData.js';
export type {
  PluginDataApi,
  PluginDataOptions,
  PluginDataReadResult,
  PluginDataVersionResult,
  PluginDataWriteOptions,
  PluginDataWriteResult,
} from './PluginData.js';
export {
  PluginPanelRegistry,
  normalizePluginPanelAction,
  normalizePluginPanelActionResult,
  normalizePluginPanelView,
} from './PluginPanel.js';
export { PLUGIN_ACTION_TONES, PluginActionRegistry } from './PluginActions.js';
export { PLUGIN_SHORTCUT_COLORS, PLUGIN_SHORTCUT_SHAPES, shortcutStyleOf } from './PluginDesktop.js';
export type { PluginPanelShortcutColor, PluginPanelShortcutShape, PluginPanelShortcutStyle } from './PluginDesktop.js';
export { MAX_NEW_SESSION_PROMPT, normalizePluginNewSession } from './PluginNewSession.js';
export type { PluginNewSession } from './PluginNewSession.js';
export type {
  PluginActionDeclaration,
  PluginActionHandler,
  PluginActionInput,
  PluginActionResult,
  PluginActionTone,
} from './PluginActions.js';
export {
  PluginSessionMenuRegistry,
  normalizePluginSessionMenuInput,
  normalizePluginSessionMenuResult,
} from './PluginSessionMenu.js';
export type {
  PluginSessionMenuApi,
  PluginSessionMenuHandler,
  PluginSessionMenuInput,
  PluginSessionMenuItem,
  PluginSessionMenuRegistration,
  PluginSessionMenuResult,
} from './PluginSessionMenu.js';
export { loadUserPlugins } from './UserPlugins.js';
export { createPluginStatus, writePluginStatus } from './PluginStatus.js';
export type { PluginHostKind, PluginStatusEntry, PluginStatusFile } from './PluginStatus.js';
export {
  PLUGIN_API_VERSION,
  PLUGIN_MANIFEST_FILE,
  PLUGIN_ENTRY_CANDIDATES,
  isSafePluginRelativePath,
  parsePluginManifest,
} from './PluginManifest.js';
export {
  PLUGIN_SETTINGS_DIR,
  createPluginSettingsStore,
  isPluginSettingType,
  isValidPluginSettingKey,
  normalizePluginSettingValues,
  readPluginSettings,
  resolvePluginSettingsPath,
  writePluginSettings,
  validatePluginSettingValues,
  PluginSettingsValidationError,
} from './PluginSettings.js';
export type {
  PluginSettingField,
  PluginSettingOption,
  PluginSettingType,
  PluginSettingValues,
  PluginSettingsStore,
} from './PluginSettings.js';
export { createPluginLogger, pluginLogDir, pluginLogPath } from './PluginLog.js';
export {
  createPluginExperience,
  EXPERIENCE_SCHEMA_VERSION,
  EXPERIENCE_LOG_EVENT,
  EXPERIENCE_EVENTS,
} from './PluginExperience.js';
export type { ExperienceEvent, ExperienceFields, ExperienceRecord } from './PluginExperience.js';
export { summarizePluginExperience } from './PluginExperienceReport.js';
export type { ExperienceSummary } from './PluginExperienceReport.js';
export { createPluginOperations } from './PluginOperations.js';
export type { PluginOperations } from './PluginOperations.js';
export type { PluginLogOptions, PluginLogger } from './PluginLog.js';
export {
  PLUGIN_STATE_FILE,
  normalizePluginState,
  readDisabledPluginIds,
  readPluginState,
  resolvePluginStatePath,
  setPluginDisabled,
  writePluginState,
} from './PluginState.js';
export type {
  PluginBaseContext,
  PluginManager,
  PluginSetupReport,
  PluginStateChange,
  PluginStateSyncOptions,
} from './PluginManager.js';
export {
  PLUGIN_SKILLS_DIR,
  publishPluginSkills,
  readPublishedPluginSkills,
  resolvePluginSkillsDir,
} from './PluginSkills.js';
export type { PublishedPluginSkill } from './PluginSkills.js';
export {
  PLUGIN_ROLES_DIR,
  loadManifestRoles,
  publishPluginRoles,
  readPublishedPluginRoles,
  resolvePluginRolesDir,
} from './PluginRoles.js';
export type { PublishedPluginRole } from './PluginRoles.js';
export type { PluginContext } from './PluginContext.js';
export type {
  PluginLauncherContext,
  PluginLauncherHandler,
  PluginLauncherSessionResult,
  PluginLauncherSessionRun,
  PluginLauncherSessions,
  PluginLauncherSettings,
} from './PluginLauncher.js';
export type { PluginMcpContext, PluginMcpHandler, PluginMcpTool } from './PluginMcp.js';
export type {
  PluginApiContext,
  PluginApiEndpoint,
  PluginApiHandler,
  PluginApiMethod,
  PluginApiParameter,
  PluginApiRequest,
  PluginApiResponse,
} from './PluginApi.js';
export {
  PLUGIN_API_METHODS,
  PLUGIN_API_PREFIX,
  PluginApiError,
  isPluginApiMethod,
  pluginApiBasePath,
  pluginApiId,
  pluginApiPath,
  pluginApiSegments,
} from './PluginApi.js';
export type { PluginWebContext, PluginWebHandler } from './PluginWeb.js';
export { isPluginWebQuery, pluginWebPath } from './PluginWeb.js';
export { PLUGIN_MCP_PREFIX, pluginMcpId, pluginMcpPath, pluginMcpServerName } from './PluginMcp.js';
export type {
  PluginFileMentionItem,
  PluginFileMentionProvider,
  PluginNoticeOptions,
  PluginHistoricalSession,
  PluginHistoricalSessionApi,
  PluginHistoricalSessionInfo,
  PluginHistoricalSessionOptions,
  PluginHistoricalToolCall,
  PluginSessionApi,
  PluginSessionInfo,
  PluginSessionRenameOptions,
  PluginStatusItem,
  PluginToolRegistrationOptions,
} from './PluginContext.js';
export type { PluginPromptSection } from './PluginPrompt.js';
export {
  DEFAULT_PLUGIN_ASK_TIMEOUT_MS,
  MAX_PLUGIN_ASK_OPTIONS,
  MAX_PLUGIN_ASK_SUMMARY,
  MAX_PLUGIN_ASK_TIMEOUT_MS,
  normalizePluginAskQuestion,
  pluginAskSummary,
  resolvePluginAskDisplay,
} from './PluginAsk.js';
export type {
  PluginAskAnswer,
  PluginAskApi,
  PluginAskDisplay,
  PluginAskHandle,
  PluginAskOption,
  PluginAskQuestion,
  PluginAskReason,
  PluginAskRequestOptions,
  PluginAskUi,
} from './PluginAsk.js';
export type { PluginBackgroundApi, PluginBackgroundState, PluginBackgroundTask } from './PluginBackground.js';
export { createPluginBackgroundScheduler } from './PluginBackground.js';
export { PluginPromptSections } from './PluginPrompt.js';
export { registerBundledSkill } from './PluginBundledSkill.js';
export type { BundledSkillResult } from './PluginBundledSkill.js';
export {
  DESKTOP_CHECKS,
  DESKTOP_CHECK_IDS,
  PLUGIN_ENTRY_PLACEMENTS,
  PLUGIN_ENTRY_POSITIONS,
  PROMPTABLE_DESKTOP_CHECKS,
  isDesktopCheckId,
  isPluginEntryPosition,
  isPluginEntryPlacement,
  isPromptableDesktopCheck,
} from './PluginDesktop.js';
export type {
  DesktopCheckDefinition,
  DesktopCheckId,
  PluginDesktopApi,
  PluginDesktopEntry,
  PluginDesktopLauncher,
  PluginDesktopPage,
  PluginDesktopRequirements,
  PluginEntryPlacement,
  PluginEntryPosition,
  PluginSkillDefinition,
  PluginSkillRegistration,
  PluginSkillRegistrationOptions,
  PluginSkillsApi,
} from './PluginDesktop.js';
export type { PluginStatusField, PluginStatusType } from './PluginManifest.js';
export type {
  PluginSubagentApi,
  PluginSubagentAwaitOptions,
  PluginSubagentCaller,
  PluginSubagentContextMode,
  PluginSubagentRegistry,
  PluginSubagentRunResult,
  PluginSubagentSpawnRequest,
  PluginSubagentTaskHandle,
  PluginSubagentTaskSnapshot,
  PluginSubagentTaskStatus,
  PluginSubagentWaitMode,
  PluginSubagentThread,
  PluginSubagentThreadAskOptions,
  PluginSubagentThreadOptions,
  PluginSubagentThreadUsage,
  PluginSubagentType,
  PluginSubagentWriteMode,
} from './PluginSubagents.js';
export type {
  PluginAgentHandle,
  PluginAgentRegistry,
  PluginAgentUsage,
  PluginTurnPrepareEvent,
  PluginCompactKind,
  PluginCompactMode,
  PluginCompactOptions,
  PluginCompactResult,
  PluginIdleCompactOptions,
  PluginIdleCompactOutcome,
  PluginIterationRewriter,
  PluginMaintenanceWindow,
} from './PluginAgent.js';
export type {
  PluginModelProtocol,
  PluginModelRequest,
  PluginModelResult,
  PluginModelUsage,
  PluginModelsApi,
  PluginModelsHandler,
} from './PluginModels.js';
export {
  PLUGIN_LLM_SETTING_KEYS,
  createPluginLlmApi,
  describePluginLlm,
  describePluginLlmView,
  isPluginLlmConfigured,
  isPluginLlmSettingKey,
  pluginLlmSettingFields,
  resolvePluginLlmConfig,
} from './PluginLlm.js';
export type {
  CreatePluginLlmApiOptions,
  PluginLlmApi,
  PluginLlmConfig,
  PluginLlmDefaultModelInfo,
  PluginLlmProviderOption,
  PluginLlmRequest,
  PluginLlmSpec,
  PluginLlmView,
  PluginLlmViewContext,
} from './PluginLlm.js';
export {
  PLUGIN_HEALTH_DIR,
  readPluginHealth,
  writePluginHealth,
  clearPluginHealth,
  createPluginHealthStore,
  resolvePluginHealthPath,
} from './PluginHealth.js';
export type { PluginHealthLevel, PluginHealthReport, PluginHealthInput, PluginHealthStore } from './PluginHealth.js';
export type {
  PluginPanelCard,
  PluginPanelCardAction,
  PluginPanelAction,
  PluginPanelActionInput,
  PluginPanelActionResult,
  PluginPanelButtonTone,
  PluginPanelDialog,
  PluginPanelDialogAction,
  PluginPanelDialogCell,
  PluginPanelField,
  PluginPanelFieldOption,
  PluginPanelFieldType,
  PluginPanelHandler,
  PluginPanelItem,
  PluginPanelItemAction,
  PluginPanelMenu,
  PluginPanelMenuRow,
  PluginPanelOpenReview,
  PluginPanelPlan,
  PluginPanelPlanItem,
  PluginPanelPlanItemStatus,
  PluginPanelRegistration,
  PluginPanelRow,
  PluginPanelSection,
  PluginPanelShortcutPreview,
  PluginPanelComposerTag,
  PluginPanelStatusBar,
  PluginPanelSubmenu,
  PluginPanelSubmenuItem,
  PluginPanelTable,
  PluginPanelTableCell,
  PluginPanelTableColumn,
  PluginPanelTableRow,
  PluginPanelTone,
  PluginPanelView,
  PluginPanelViewInput,
  PluginPanelViewShortcut,
  PluginPanelOpenPath,
} from './PluginPanel.js';
export { PLUGIN_PANEL_FIELD_TYPES } from './PluginPanel.js';
export type { PluginSettingIssue } from './PluginSettings.js';
export { PLUGIN_REQUIREMENTS, isPluginRequirement } from './PluginManifest.js';
export type { PluginRequirement } from './PluginManifest.js';
export { MAX_PLUGIN_STATE_BYTES, normalizePluginStateRecord, validatePluginStateValue } from './PluginSessionState.js';
export type { PluginSessionStateApi, PluginStateRecord } from './PluginSessionState.js';
export {
  MAX_PLUGIN_SESSION_SETTINGS_BYTES,
  createPluginSessionSettingsApi,
  mergeSessionSettingOverrides,
  normalizePluginSessionSettingsRecord,
  resolveEffectiveSettingValues,
  sessionScopedSettingFields,
  validateSessionSettingValues,
} from './PluginSessionSettings.js';
export type {
  PluginSessionSettingsApi,
  PluginSessionSettingsHostApi,
  PluginSessionSettingsRecord,
  PluginSessionSettingsView,
} from './PluginSessionSettings.js';
export type { HookRegistry } from './HookRegistry.js';
export type { AgentObservationEvent } from './AgentObservation.js';
export type { PluginObservationEvent } from './PluginObservation.js';
export type { GuardHookResult, HookExecutionContext, HookHandler, HookKind, HookOptions } from './HookTypes.js';
export type { ServiceContainer } from './ServiceContainer.js';
export type { ServiceToken } from './ServiceToken.js';
export type {
  FilePluginLoaderOptions,
  FilePluginLoadResult,
  LoadedFilePlugin,
  PluginInspection,
  PluginInspectionResult,
} from './FilePluginLoader.js';
export type { PluginManifest, PluginManifestParseResult } from './PluginManifest.js';
export type { PluginState, PluginStateOptions } from './PluginState.js';
export {
  PLUGIN_DATA_DIR,
  SESSION_ANNOTATIONS_FILE,
  SESSION_ANNOTATIONS_VERSION,
  annotationCounts,
  annotationsOf,
  emptySessionAnnotations,
  normalizeSessionAnnotations,
  pluginDataDir,
  readAllSessionAnnotations,
  readSessionAnnotations,
  readSessionAnnotationsFile,
  resolveAnnotationOptions,
  sessionAnnotationsExists,
  sessionAnnotationsPath,
  setSessionAnnotations,
  toggleSessionAnnotation,
  writeSessionAnnotations,
  writeSessionAnnotationsFile,
} from './sessionAnnotations.js';
export type { SessionAnnotationOption, SessionAnnotations, SessionAnnotationsProvider } from './sessionAnnotations.js';
