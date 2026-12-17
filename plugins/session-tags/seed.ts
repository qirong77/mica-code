import { mkdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { acquireProcessLock } from '@packages/mica-common/processLock.js';
import {
  SESSION_ANNOTATIONS_FILE,
  SESSION_ANNOTATIONS_VERSION,
  normalizeSessionAnnotations,
} from '@packages/mica-plugin/sessionAnnotations.js';

export const SESSION_TAGS_NAME = '标签';

/** 第一次装上时预置的标签：待办 / 稍后 / 参考。颜色沿用旧版色板，明暗主题上都看得清。 */
export const DEFAULT_SESSION_TAGS = [
  { id: 'todo', label: '待办', color: '#FF9500' },
  { id: 'later', label: '稍后', color: '#007AFF' },
  { id: 'reference', label: '参考', color: '#28CD41' },
] as const;

function exists(file: string): boolean {
  try {
    statSync(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * 首次运行时在插件自己的数据目录里写出默认标签表；已有文件一律不动（删空、改过、坏掉都保留）。
 *
 * 桌面运行时的后台 launcher 与会话宿主里的 setup 都会调用这里：共用同一把文件锁，
 * 先到的写、后到的看见文件已存在直接跳过。返回是否真的写了。
 */
export function ensureSessionTags(directory: string, warn?: (message: string) => void): boolean {
  const file = join(directory, SESSION_ANNOTATIONS_FILE);
  if (exists(file)) return false;
  const release = acquireProcessLock(`${file}.lock`);
  if (!release) return false;
  try {
    if (exists(file)) return false;
    const data = normalizeSessionAnnotations({
      version: SESSION_ANNOTATIONS_VERSION,
      name: SESSION_TAGS_NAME,
      options: DEFAULT_SESSION_TAGS,
      assignments: {},
    });
    mkdirSync(directory, { recursive: true });
    // 先写临时文件再 rename：宿主可能同时在读，不能让它读到半份 JSON。
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    renameSync(temp, file);
    return true;
  } catch (error) {
    warn?.(error instanceof Error ? error.message : String(error));
    return false;
  } finally {
    release();
  }
}
