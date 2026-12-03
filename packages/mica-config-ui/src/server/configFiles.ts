import { micaConfig } from '@packages/mica-config/index.js';
import { ConfigConflictError, configDocument, isConfigLoaded, reloadConfig, saveConfigDocument } from '@packages/mica-config/configStore.js';
import type { PersistedMicaConfig } from '@packages/mica-config/types.js';
import type { ConfigWebFilePayload } from '../shared/types.js';
import { assertValidConfig, validateConfigText } from '@packages/mica-builtin-commands/startup/validate-config.js';

export async function readConfigWebFile(): Promise<ConfigWebFilePayload> {
  // Hosts initialize the store; the page's reload button fetches the latest revision.
  if (isConfigLoaded()) await reloadConfig();
  return configPayload();
}

function configPayload(): ConfigWebFilePayload {
  return {
    path: micaConfig.location,
    content: `${JSON.stringify(configDocument(), null, 2)}\n`,
  };
}

export async function writeConfigWebFile(content: string): Promise<ConfigWebFilePayload> {
  const validation = validateConfigText(content, micaConfig.location);
  assertValidConfig(validation, micaConfig.location);
  await saveConfigWebDocument(validation.config as PersistedMicaConfig);
  return configPayload();
}

export async function saveConfigWebDocument(document: PersistedMicaConfig): Promise<void> {
  await saveConfigDocument(document).catch(rethrowConfigWriteError);
}

export function rethrowConfigWriteError(error: unknown): never {
  if (error instanceof ConfigConflictError) error.message = '配置已在别处被修改，请刷新后再保存';
  throw error;
}
