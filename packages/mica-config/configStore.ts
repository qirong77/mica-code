import { atom } from 'nanostores';
import type { PromptControls } from '@packages/mica-common/promptControls.js';
import defaultConfig from './default.json';
import { normalizePromptControls } from './promptControls.js';
import { mergeRuntimeConfig, stripRuntimeFields } from './runtimeConfig.js';
import { getSetting, putSetting, SettingsServiceError } from './settingsClient.js';
import type { IMicaConfig, PersistedMicaConfig } from './types.js';
import {
  fallbackSessionServiceToLocalForThisRun,
  type SessionServiceLocalFallback,
} from './sessionServiceConfig.js';
import { readLocalSetting, writeLocalSetting } from './localSettings.js';
import { readNetworkProxySettings } from './networkProxyStore.js';

export class ConfigNotLoadedError extends Error {
  constructor() {
    super('Mica config has not been loaded; await loadConfig() first');
    this.name = 'ConfigNotLoadedError';
  }
}

export class ConfigConflictError extends Error {
  constructor(readonly revision: number | undefined, cause: SettingsServiceError) {
    super(`Config revision conflict${revision === undefined ? '' : ` (current revision ${revision})`}; reload before saving again`, { cause });
    this.name = 'ConfigConflictError';
  }
}

const CONFIG_KEY = 'config';
const PROMPT_KEY = 'prompt-controls';
// Role files are machine-local.  Keep the selected default role out of the
// account-level config document as well; a role name can point at a file that
// only exists on this machine.
const DEFAULT_ROLE_KEY = 'default-role';
const configAtom = atom<IMicaConfig | undefined>(undefined);
let configState: { document: PersistedMicaConfig; baseline: { revision: number } } | undefined;
let promptState: { document: PromptControls; revision: number } | undefined;
let loading: Promise<IMicaConfig> | undefined;
let tail = Promise.resolve();
let writeFailure: { error: unknown } | undefined;
const writeErrorHandlers = new Set<(error: unknown) => void>();
let editSequence = 0;
type Batch = NonNullable<typeof configState>;
let pending: Batch | undefined;

/** Subscribe to failures from the optimistic updateConfig write queue. */
export function onConfigWriteError(handler: (error: unknown) => void): () => void {
  writeErrorHandlers.add(handler);
  return () => { writeErrorHandlers.delete(handler); };
}

function serialize<T>(operation: () => Promise<T>): Promise<T> {
  const result = tail.then(operation);
  tail = result.then(() => undefined, () => undefined);
  return result;
}

function configEntry(): NonNullable<typeof configState> {
  if (!configState) throw new ConfigNotLoadedError();
  return configState;
}

function promptEntry(): NonNullable<typeof promptState> {
  if (!promptState) throw new ConfigNotLoadedError();
  return promptState;
}

async function fetchDocuments(editAtStart: number): Promise<IMicaConfig> {
  const [stored, controls] = await Promise.all([getSetting(CONFIG_KEY), getSetting(PROMPT_KEY)]);
  const prompt = controls ? normalizePromptControls(controls.value) : { version: 1 as const, disabledPlugins: [], sections: {} };
  const remoteDocument = stored ? parseConfigDocument(stored.value) : structuredClone(defaultConfig) as PersistedMicaConfig;
  const document = {
    ...remoteDocument,
    ...readDefaultRoleDocument(),
  };
  // A synchronous edit during reload still belongs to its old revision. Do not
  // publish over it or let its queued PUT borrow the newly fetched revision.
  if (editSequence === editAtStart) {
    const snapshot = mergeRuntimeConfig(document);
    configState = { document, baseline: { revision: stored?.revision ?? 0 } };
    configAtom.set(snapshot);
  }
  promptState = { document: prompt, revision: controls?.revision ?? 0 };
  return readConfig();
}

function parseConfigDocument(value: unknown): PersistedMicaConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid settings://config document: expected an object');
  // Accept an empty provider catalog, but never fall back to defaults for a present document.
  const document = structuredClone(value) as PersistedMicaConfig;
  // Older cloud documents may still contain this field. Ignore it rather than
  // making the old cloud value look like a synchronized local preference.
  delete document.defaultRole;
  return stripRuntimeFields(document, false);
}

function readDefaultRoleDocument(): Pick<PersistedMicaConfig, 'defaultRole'> {
  const stored = readLocalSetting(DEFAULT_ROLE_KEY);
  return typeof stored?.value === 'string' && stored.value.trim()
    ? { defaultRole: stored.value.trim() }
    : {};
}

function splitCloudDocument(document: PersistedMicaConfig): PersistedMicaConfig {
  const localRole = document.defaultRole?.trim();
  if (localRole) writeLocalSetting(DEFAULT_ROLE_KEY, localRole);
  const cloudDocument = structuredClone(document);
  delete cloudDocument.defaultRole;
  return cloudDocument;
}

export function isConfigLoaded(): boolean { return configState !== undefined; }

export async function loadConfig(): Promise<IMicaConfig> {
  // 本机代理设置同步读取：必须在第一份配置/会话请求发出之前生效。
  readNetworkProxySettings();
  if (isConfigLoaded()) return readConfig();
  return reloadConfig();
}

export type ConfigLoadResult = Readonly<{
  config: IMicaConfig;
  fallback?: SessionServiceLocalFallback;
}>;

/**
 * 启动装载时允许远程服务失败一次并在当前进程改用本地 SQLite。
 *
 * 该回退只发生在选择后端阶段；配置装入后的会话运行不自动迁移数据库。
 */
export async function loadConfigWithSessionServiceFallback(): Promise<ConfigLoadResult> {
  try {
    return { config: await loadConfig() };
  } catch (error) {
    const fallback = fallbackSessionServiceToLocalForThisRun(error);
    if (!fallback) throw error;
    try {
      return { config: await loadConfig(), fallback };
    } catch (localError) {
      throw new Error(
        `Session Service startup failed (${fallback.reason}); local fallback also failed: ${
          localError instanceof Error ? localError.message : String(localError)
        }`,
        { cause: localError },
      );
    }
  }
}

export async function reloadConfig(): Promise<IMicaConfig> {
  readNetworkProxySettings();
  if (loading) return loading;
  pending = undefined;
  // Capture the edit before queuing the GET, so a subsequent optimistic edit
  // won't be overwritten even when the GET itself has not yet started.
  const editAtStart = editSequence;
  loading = serialize(() => fetchDocuments(editAtStart)).finally(() => { loading = undefined; });
  return loading;
}

export function readConfig(): IMicaConfig {
  const snapshot = configAtom.get();
  if (!snapshot) throw new ConfigNotLoadedError();
  return structuredClone(snapshot);
}
export const getConfig = readConfig;

/** Replace only the runtime projection; never queue a storage write. */
export function replaceRuntimeConfig(next: IMicaConfig): IMicaConfig {
  configEntry();
  configAtom.set(structuredClone(next));
  return readConfig();
}

export function configRevision(): number { return configEntry().baseline.revision; }
export function configDocument(): PersistedMicaConfig {
  const document = structuredClone(configEntry().document);
  delete document.defaultRole;
  return document;
}

export function readDefaultRole(): string {
  return readDefaultRoleDocument().defaultRole || 'default';
}

export function saveDefaultRole(name: string): void {
  const normalized = name.trim();
  if (!normalized) throw new Error('Default role must not be empty');
  writeLocalSetting(DEFAULT_ROLE_KEY, normalized);
  if (configState) {
    configAtom.set({ ...readConfig(), defaultRole: normalized });
    configState = { ...configState, document: { ...configState.document, defaultRole: normalized } };
  }
}

export function updateConfig(updater: (current: IMicaConfig) => IMicaConfig): IMicaConfig {
  const previous = configEntry();
  const snapshot = structuredClone(updater(readConfig()));
  const document = stripRuntimeFields(snapshot);
  if (stableJson(document) !== stableJson(previous.document)) {
    editSequence++;
    configState = { document, baseline: previous.baseline };
    if (pending) pending.document = document;
    else {
      const batch = { document, baseline: previous.baseline };
      pending = batch;
      void serialize(async () => {
        if (pending === batch) pending = undefined;
        try {
          await writeConfig(batch.document, batch.baseline, batch.baseline.revision);
        } catch (error) {
          writeFailure ??= { error };
          for (const handler of [...writeErrorHandlers]) { try { handler(error); } catch { /* observer */ } }
        }
      });
    }
  }
  configAtom.set(snapshot);
  return readConfig();
}

async function writeConfig(document: PersistedMicaConfig, baseline: Batch['baseline'], expectedRevision: number): Promise<void> {
  try {
    const stored = await putSetting(CONFIG_KEY, splitCloudDocument(document), expectedRevision);
    baseline.revision = stored.revision;
  } catch (error) {
    if (error instanceof SettingsServiceError && error.status === 409 && error.code === 'revision_conflict') {
      throw new ConfigConflictError(error.revision, error);
    }
    throw error;
  }
}

export async function saveConfigDocument(doc: PersistedMicaConfig): Promise<void> {
  const current = configEntry();
  const expectedRevision = current.baseline.revision;
  const document = structuredClone(stripRuntimeFields(doc, 'provider' in doc && 'contextWindowSize' in doc));
  // Save the Roles-page selection locally, while the Config page document
  // remains the only configuration document eligible for cloud sync.
  pending = undefined;
  await serialize(async () => {
    const baseline = { revision: expectedRevision };
    // Validate and derive the runtime view before the PUT. On conflict nothing is published.
    mergeRuntimeConfig(document, false);
    await writeConfig(document, baseline, expectedRevision);
    if (configState === current) {
      configState = { document, baseline };
      configAtom.set(mergeRuntimeConfig(document));
    }
  });
}

export async function flushConfigWrites(): Promise<void> {
  let awaited: Promise<void>;
  do {
    awaited = tail;
    await awaited;
  } while (awaited !== tail);
  if (writeFailure) {
    const { error } = writeFailure;
    writeFailure = undefined;
    throw error;
  }
}

export function readPromptControlsDocument(): PromptControls { return structuredClone(promptEntry().document); }

export async function savePromptControlsDocument(document: PromptControls): Promise<void> {
  promptEntry();
  await serialize(async () => {
    const stored = await putSetting(PROMPT_KEY, document, promptEntry().revision);
    promptState = { document: structuredClone(document), revision: stored.revision };
  });
}

function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
    : item);
}
