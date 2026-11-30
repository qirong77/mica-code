import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  watch,
  writeFileSync,
  type BigIntStats,
  type FSWatcher,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { normalizePluginState, PLUGIN_STATE_FILE } from '@packages/mica-plugin/PluginState.js';
import type { SyncBaseline, SyncDocumentKind } from './types.js';

const ROOT_DOCUMENTS = new Set([
  'config.json',
  PLUGIN_STATE_FILE,
  'conversation-workspace.json',
  'storage.json',
  'model-rules.json',
  'prompt-controls.json',
]);
const DIRECTORIES = ['sessions', 'images', 'plugin-settings'];
export const SELF_SETTINGS_KEY = 'plugin-settings/cloud-sync.json';
export const DEFAULT_MAX_DOCUMENT_BYTES = 64 * 1024 * 1024;

export type LocalDocument = {
  key: string;
  kind: SyncDocumentKind;
  hash: string;
  size: number;
  mtimeMs: number;
  signature: string;
  updatedAt: string;
};
export type SkippedDocument = { key: string; reason: 'too_large' | 'unreadable' | 'running' | 'changed' };
export type DocumentCache = Record<string, Pick<SyncBaseline, 'hash' | 'size' | 'mtimeMs' | 'signature' | 'localHash'>>;

export function classifyDocumentKey(key: string): SyncDocumentKind | null {
  if (ROOT_DOCUMENTS.has(key)) return 'config';
  const match = /^(sessions|images|plugin-settings)\/([a-zA-Z0-9][a-zA-Z0-9._-]{0,180})$/.exec(key);
  if (!match || match[0] !== key) return null;
  const [, dir, name] = match;
  if (dir === 'sessions')
    return /\.json$/.test(name!) && !['index.json', 'session-index.json'].includes(name!) ? 'session' : null;
  if (dir === 'plugin-settings') return /^(cloud-sync|remote-workspace)\.json($|\.)/i.test(name!) ? null : 'config';
  return 'asset';
}

function statAt(path: string) {
  try {
    return lstatSync(path, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** MICA_HOME itself can be a configured alias. Descendants must be real directories/files. */
export function checkDirectory(path: string) {
  const stat = statAt(path);
  if (stat && !stat.isDirectory()) throw new Error(`同步目录不是普通目录：${path}`);
  return stat;
}
export function resolveDocumentPath(home: string, key: string): string {
  if (!classifyDocumentKey(key)) throw new Error(`不可同步的路径：${key}`);
  const target = resolve(home, key);
  if (key.includes('/')) checkDirectory(dirname(target));
  const stat = statAt(target);
  if (!stat && !statSync(home).isDirectory()) throw new Error('本机同步目录不可用');
  if (stat && !stat.isFile()) throw new Error(`同步文件不是普通文件：${key}`);
  return target;
}
function signature(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}`;
}
export function fileIdentity(home: string, key: string): string | null {
  const stat = statAt(resolveDocumentPath(home, key));
  return stat ? signature(stat) : null;
}
export class DocumentChanged extends Error {}
function assertIdentity(home: string, key: string, expected: string | null) {
  if (fileIdentity(home, key) !== expected) throw new DocumentChanged(`读取期间文件已变化：${key}`);
}
const localPlugin = (id: string) => id === 'cloud-sync' || id === 'remote-workspace';
function disabledPlugins(content: Buffer): string[] {
  let value;
  try {
    value = JSON.parse(content.toString('utf8'));
  } catch {
    throw new Error('插件启停记录无效');
  }
  if (!Array.isArray(value?.disabled)) throw new Error('插件启停记录无效');
  return normalizePluginState(value).disabled;
}
export function sharedPluginState(content: Buffer, local: string[] = []): Buffer {
  const disabled = [...disabledPlugins(content).filter((id) => !localPlugin(id)), ...local].sort();
  return Buffer.from(`${JSON.stringify({ disabled }, null, 2)}\n`);
}
function readStable(home: string, key: string, expected?: string, max = DEFAULT_MAX_DOCUMENT_BYTES): Buffer {
  const path = resolveDocumentPath(home, key);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.size > max) throw new Error(`同步文件无法读取或超过大小上限：${key}`);
    const identity = signature(stat);
    if (expected && expected !== identity) throw new DocumentChanged(key);
    const raw = Buffer.allocUnsafe(Number(stat.size));
    let offset = 0;
    while (offset < raw.length) {
      const count = readSync(fd, raw, offset, raw.length - offset, offset);
      if (!count) throw new DocumentChanged(key);
      offset += count;
    }
    assertIdentity(home, key, identity);
    return raw;
  } finally {
    closeSync(fd);
  }
}
export function readDocument(home: string, key: string, expected?: string, max?: number): Buffer {
  const raw = readStable(home, key, expected, max);
  return key === PLUGIN_STATE_FILE ? sharedPluginState(raw) : raw;
}

function sessionHead(bytes: Buffer) {
  return bytes
    .subarray(0, 8192)
    .toString('utf8')
    .split(/"snapshot"\s*:/, 1)[0]!;
}
export function sessionIsRunning(home: string, key: string): boolean {
  if (classifyDocumentKey(key) !== 'session') return false;
  if (!fileIdentity(home, key)) return false;
  const fd = openSync(resolveDocumentPath(home, key), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const head = Buffer.allocUnsafe(8192);
    return /"turnState"\s*:\s*"running"/.test(sessionHead(head.subarray(0, readSync(fd, head, 0, head.length, 0))));
  } finally {
    closeSync(fd);
  }
}

/** Hash and candidate upload bytes come from the same open file. A cache hit needs only lstat. */
export function inspectDocument(
  home: string,
  key: string,
  cached?: DocumentCache[string],
  max = DEFAULT_MAX_DOCUMENT_BYTES,
): (LocalDocument & { bytes?: Buffer }) | SkippedDocument | null {
  try {
    const path = resolveDocumentPath(home, key);
    const stat = statAt(path);
    if (!stat) return null;
    const kind = classifyDocumentKey(key)!;
    const id = signature(stat);
    const mtimeMs = Number(stat.mtimeNs) / 1e6;
    const base = { key, kind, mtimeMs, signature: id, updatedAt: new Date(mtimeMs).toISOString() };
    if (stat.size > max) return { key, reason: 'too_large' };
    if (cached?.signature === id) {
      return { ...base, hash: cached.localHash ?? cached.hash, size: cached.size };
    }
    if (kind === 'session' && stat.size > 8192 && sessionIsRunning(home, key)) return { key, reason: 'running' };
    const bytes = readDocument(home, key, id, max);
    if (bytes.length > max) return { key, reason: 'too_large' };
    if (kind === 'session') {
      const head = sessionHead(bytes);
      if (/"turnState"\s*:\s*"running"/.test(head)) return { key, reason: 'running' };
      const timestamp = /"updatedAt"\s*:\s*"([0-9T:.+Z-]+)"/.exec(head)?.[1];
      if (timestamp && Number.isFinite(Date.parse(timestamp))) base.updatedAt = timestamp;
    }
    return { ...base, bytes, size: bytes.length, hash: createHash('sha256').update(bytes).digest('hex') };
  } catch (error) {
    return { key, reason: error instanceof DocumentChanged ? 'changed' : 'unreadable' };
  }
}

export function documentKeys(home: string): Set<string> {
  const keys = new Set(ROOT_DOCUMENTS);
  for (const dir of DIRECTORIES) {
    const path = join(home, dir);
    const stat = statAt(path);
    if (!stat?.isDirectory()) continue;
    for (const name of readdirSync(path).sort()) {
      const key = `${dir}/${name}`;
      if (classifyDocumentKey(key)) keys.add(key);
    }
  }
  return keys;
}
export function scanDocuments(input: { home: string; cache?: DocumentCache; maxDocumentBytes?: number }) {
  const documents: LocalDocument[] = [];
  const skipped: SkippedDocument[] = [];
  for (const key of documentKeys(input.home)) {
    const item = inspectDocument(input.home, key, input.cache?.[key], input.maxDocumentBytes);
    if (!item) continue;
    if ('reason' in item) skipped.push(item);
    else {
      const { bytes: _bytes, ...meta } = item;
      documents.push(meta);
    }
  }
  return { documents, skipped };
}

/** Watch directory entries (writers usually rename). Periodically audit fingerprints to cover lost OS events. */
export function createDocumentTracker(home: string) {
  const watchers = new Map<string, { watcher: FSWatcher; inode: bigint }>();
  const changed = new Set<string>();
  let auditAfter = 0;
  function invalidate() {
    auditAfter = 0;
  }
  function refresh() {
    for (const dir of ['', ...DIRECTORIES]) {
      const path = join(home, dir);
      const stat = dir ? statAt(path) : statSync(path, { bigint: true });
      const previous = watchers.get(dir);
      if (previous && stat?.ino === previous.inode) continue;
      previous?.watcher.close();
      watchers.delete(dir);
      if (previous) invalidate();
      if (!stat?.isDirectory()) continue;
      invalidate();
      const watcher = watch(path, { persistent: false }, (_, name) => {
        if (!name || (!dir && DIRECTORIES.includes(name))) return invalidate();
        const key = dir ? `${dir}/${name}` : name;
        if (classifyDocumentKey(key)) changed.add(key);
      });
      watchers.set(dir, { watcher, inode: stat.ino });
      watcher.on('error', () => {
        watcher.close();
        if (watchers.get(dir)?.watcher === watcher) watchers.delete(dir);
        invalidate();
      });
    }
  }
  return {
    take(): string[] | null {
      try {
        refresh();
      } catch {
        invalidate();
        return null;
      }
      const keys = Date.now() >= auditAfter || !watchers.has('') ? null : [...changed];
      if (!keys) auditAfter = Date.now() + 10 * 60_000;
      changed.clear();
      return keys;
    },
    retry(key: string) {
      changed.add(key);
    },
    invalidate,
    close() {
      for (const { watcher } of watchers.values()) watcher.close();
      watchers.clear();
      invalidate();
    },
  };
}

/** Return the fingerprint of the descriptor we wrote, even if another writer subsequently replaces the path. */
export function writeDocument(home: string, key: string, content: Buffer, expected = fileIdentity(home, key)) {
  const target = resolveDocumentPath(home, key);
  mkdirSync(dirname(target), { recursive: true });
  const local =
    key === PLUGIN_STATE_FILE && expected ? disabledPlugins(readStable(home, key, expected)).filter(localPlugin) : [];
  const bytes = key === PLUGIN_STATE_FILE ? sharedPluginState(content, local) : content;
  const temp = join(dirname(target), `.${basename(target)}.${randomUUID()}.tmp`);
  const fd = openSync(temp, 'wx', 0o600);
  try {
    writeFileSync(fd, bytes);
    const before = fstatSync(fd, { bigint: true });
    assertIdentity(home, key, expected);
    renameSync(temp, target);
    const stat = fstatSync(fd, { bigint: true });
    if (stat.size !== before.size || stat.mtimeNs !== before.mtimeNs) throw new DocumentChanged(key);
    return { signature: signature(stat), mtimeMs: Number(stat.mtimeNs) / 1e6 };
  } finally {
    closeSync(fd);
    try {
      unlinkSync(temp);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}
export function removeDocument(home: string, key: string, expected = fileIdentity(home, key)): boolean {
  if (!expected) return false;
  const target = resolveDocumentPath(home, key);
  if (key === PLUGIN_STATE_FILE && disabledPlugins(readStable(home, key, expected)).some(localPlugin)) {
    writeDocument(home, key, Buffer.from('{"disabled":[]}'), expected);
  } else {
    assertIdentity(home, key, expected);
    unlinkSync(target);
  }
  return true;
}
export function documentExists(home: string, key: string): boolean {
  return fileIdentity(home, key) !== null;
}
