import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { resolveMicaHome } from '@packages/mica-config/brand.js';
import { micaConfig } from '@packages/mica-config/index.js';
import {
  ConfigConflictError,
  configDocument,
  configRevision,
  isConfigLoaded,
  reloadConfig,
  saveConfigDocument,
} from '@packages/mica-config/configStore.js';
import { localSettingsPath } from '@packages/mica-config/localSettings.js';
import {
  sessionServiceConfig,
  sessionServiceEnabled,
} from '@packages/mica-config/sessionServiceConfig.js';
import type { PersistedMicaConfig } from '@packages/mica-config/types.js';
import type { ConfigWebFilePayload, ConfigWebSource } from '../shared/types.js';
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
    source: configSource(),
    legacyNotice: legacyConfigJsonNotice(),
  };
}

/**
 * `~/.mica/config.json` 是旧版的配置存放点，早已不在读取路径上。
 *
 * 留着的坏处是它会持续误导：文件名、格式都和真配置一样，改完之后毫无反应，
 * 还容易被当成「配置没保存成功」。检测到就明确告诉用户它可以删。
 */
function legacyConfigJsonNotice(): string | undefined {
  try {
    const path = resolve(resolveMicaHome(), 'config.json');
    if (!existsSync(path)) return undefined;
    return `${path} 是旧版配置文件，Mica 已不再读取它——改它不会生效。当前配置存在上面显示的位置，这份文件可以直接删除。`;
  } catch {
    return undefined;
  }
}

/**
 * 当前配置落在哪。
 *
 * 页头用它回答「改的东西存到哪去了」：云端是账号级 app_settings，本地是本机 SQLite，
 * 两者的同步语义完全不同。装载失败时不给来源，让页头保持原来的路由名，而不是猜一个。
 */
function configSource(): ConfigWebSource | undefined {
  try {
    const revision = configRevision();
    if (sessionServiceEnabled()) {
      const { url } = sessionServiceConfig();
      if (url) return { kind: 'cloud', url, revision };
    }
    return { kind: 'local', path: localSettingsPath(), revision };
  } catch {
    return undefined;
  }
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
