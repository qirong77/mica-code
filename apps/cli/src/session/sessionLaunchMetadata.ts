import { existsSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resolveMicaHome } from '@packages/mica-config/brand.js';
import { getSetting, putSetting, SettingsServiceError } from '@packages/mica-config/index.js';
import { sessionServiceEnabled } from '@packages/mica-config/sessionServiceConfig.js';
import { acquireProcessLock } from '@packages/mica-common/processLock.js';
import {
  normalizeSessionAnnotations,
  readSessionAnnotations,
  readSessionAnnotationsFile,
  sessionAnnotationsPath,
  writeSessionAnnotationsFile,
  type SessionAnnotationOption,
} from '@packages/mica-plugin/sessionAnnotations.js';
import {
  BUILTIN_TAGS_FILE,
  BUILTIN_TAGS_NAME,
  BUILTIN_TAGS_PROVIDER_ID,
  DEFAULT_BUILTIN_TAGS,
  applySessionTags,
  decodeSessionTags,
  encodeSessionTags,
  mergeSessionTags,
  sessionTagsHash,
} from '@packages/mica-plugin/sessionTags.js';

/** `mica exec` / `mica app-server` 启动新会话时可带的元数据。 */
export type SessionLaunchMetadata = {
  title?: string;
  /** Thread 名称或 id（由 Thread 插件在 `session:launch` 钩子里解析并绑定）。 */
  thread?: string;
  /** 内置会话标签的名称或 id；可多个。 */
  tags: string[];
};

export function hasLaunchMetadata(metadata: Partial<SessionLaunchMetadata> | undefined): boolean {
  return Boolean(metadata?.title || metadata?.thread || metadata?.tags?.length);
}

export function resolveLaunchHome(home = resolveMicaHome()): string {
  return home;
}

/** 与桌面 session-annotations 同一份内置标签文件（含首次预置和旧插件数据接管）。 */
function readBuiltinTagsLocked(home: string) {
  const file = join(home, BUILTIN_TAGS_FILE);
  if (existsSync(file)) return readSessionAnnotationsFile(file);
  const legacy = sessionAnnotationsPath(home, BUILTIN_TAGS_PROVIDER_ID);
  const carried = existsSync(legacy) ? readSessionAnnotations(home, BUILTIN_TAGS_PROVIDER_ID) : null;
  const data =
    carried ??
    normalizeSessionAnnotations({ name: BUILTIN_TAGS_NAME, options: DEFAULT_BUILTIN_TAGS });
  writeSessionAnnotationsFile(file, data);
  if (existsSync(legacy)) rmSync(dirname(legacy), { recursive: true, force: true });
  return data;
}

function isSessionTagSetting(value: unknown): value is { bytes: string; hash?: string } {
  return Boolean(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      typeof (value as { bytes?: unknown }).bytes === 'string',
  );
}

/**
 * 给会话挂上内置标签（`--tag`）。
 *
 * 本地模式直接改 `$MICA_HOME/session-tags.json`；云端模式读账号级 `app_settings` 的
 * `session-tags` 文档，做无共同祖先的合并后带 revision CAS 写回，409 时重读合并再试。
 * 本机文件同步写成合并后的镜像，桌面侧每次轮询会话列表也会顺带读回它。
 */
export async function applySessionLaunchTags(options: {
  home?: string;
  sessionId: string;
  tags: readonly string[];
}): Promise<SessionAnnotationOption[]> {
  const requested = options.tags.map((tag) => String(tag ?? '').trim()).filter(Boolean);
  if (requested.length === 0) return [];
  if (!options.sessionId.trim()) throw new Error('缺少会话 id，无法打标签');
  const home = options.home ?? resolveMicaHome();
  const file = join(home, BUILTIN_TAGS_FILE);
  const release = acquireProcessLock(`${file}.lock`);
  if (!release) throw new Error('其他进程正在更新会话标签，请稍后重试');
  try {
    let local = readBuiltinTagsLocked(home);
    if (!sessionServiceEnabled()) {
      const applied = applySessionTags(local, options.sessionId, requested);
      if (!applied.ok) throw new Error(applied.error);
      writeSessionAnnotationsFile(file, applied.data);
      return applied.resolved;
    }

    let lastError: unknown;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const stored = await getSetting('session-tags');
      let base = local;
      if (stored && isSessionTagSetting(stored.value)) {
        let remote;
        try {
          remote = decodeSessionTags(Buffer.from(stored.value.bytes, 'base64'));
        } catch (error) {
          throw new Error(error instanceof Error ? error.message : String(error));
        }
        const merged = mergeSessionTags(null, encodeSessionTags(local), encodeSessionTags(remote));
        base = merged.bytes ? decodeSessionTags(merged.bytes) : remote;
      }
      const applied = applySessionTags(base, options.sessionId, requested);
      if (!applied.ok) throw new Error(applied.error);
      const bytes = encodeSessionTags(applied.data);
      writeSessionAnnotationsFile(file, applied.data);
      try {
        await putSetting(
          'session-tags',
          { bytes: bytes.toString('base64'), hash: sessionTagsHash(bytes) },
          stored?.revision ?? 0,
        );
        return applied.resolved;
      } catch (error) {
        lastError = error;
        const conflict =
          error instanceof SettingsServiceError &&
          error.status === 409;
        if (!conflict || attempt === 3) throw error;
        local = applied.data;
      }
    }
    throw lastError instanceof Error ? lastError : new Error('更新会话标签冲突，请重试');
  } finally {
    release();
  }
}
