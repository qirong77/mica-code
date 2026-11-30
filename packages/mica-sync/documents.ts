import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { normalizePluginState, PLUGIN_STATE_FILE, readPluginState } from '@packages/mica-plugin/PluginState.js';
import type { SyncDocumentKind } from './types.js';

/**
 * 哪些文件参与同步。
 *
 * 这里刻意用**白名单**而不是「排除几个危险目录」：MICA_HOME 里混着机器身份、
 * 本机门禁、缓存、派生索引和键位映射，靠黑名单迟早漏一个。新增一类可同步数据
 * 时要求显式写进这张表，代价是一行配置，收益是这个文件永远不会被悄悄传上云。
 */
const ROOT_DOCUMENTS: Record<string, SyncDocumentKind> = {
  'config.json': 'config',
  'plugins-state.json': 'config',
  'conversation-workspace.json': 'config',
  'storage.json': 'config',
  'model-rules.json': 'config',
  'prompt-controls.json': 'config',
};

/** 目录前缀 → 类别。目录下的每个普通文件都参与同步，名字做单独校验。 */
const DIRECTORY_DOCUMENTS: Record<string, SyncDocumentKind> = {
  'plugin-settings': 'config',
  sessions: 'session',
  images: 'asset',
};

/**
 * 目录里必须跳过的文件：索引是派生数据，重建一次就有；它就是「同一批数据的另一份
 * 摘要」，同步它只会让两台机器互相覆盖对方的本地视图。
 */
const EXCLUDED_BY_DIRECTORY: Record<string, (name: string) => boolean> = {
  'plugin-settings': (name) => /^(cloud-sync|remote-workspace)\.json($|\.)/i.test(name),
  sessions: (name) => name === 'session-index.json' || name === 'index.json',
  images: (name) => name.startsWith('.'),
};

/** 同步插件自己的配置必须留在本机，否则第二台机器会覆盖掉它的口令与服务地址。 */
export const SELF_SETTINGS_KEY = 'plugin-settings/cloud-sync.json';

export const DEFAULT_MAX_DOCUMENT_BYTES = 64 * 1024 * 1024;

export type LocalDocument = {
  key: string;
  kind: SyncDocumentKind;
  hash: string;
  size: number;
  mtimeMs: number;
  updatedAt: string;
};

export type SkippedDocument = { key: string; reason: 'too_large' | 'unreadable' | 'running' };

export type DocumentCache = Record<string, { hash: string; size: number; mtimeMs: number }>;

/** 键必须是相对 MICA_HOME 的 posix 路径，且落在已知的可同步位置。 */
export function classifyDocumentKey(key: string): SyncDocumentKind | null {
  if (!key || key.includes('\\') || key.startsWith('/') || key.includes('\0')) return null;
  const parts = key.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return null;
  if (parts.length === 1) return ROOT_DOCUMENTS[key] ?? null;
  if (parts.length !== 2) return null;
  const kind = DIRECTORY_DOCUMENTS[parts[0]!];
  if (!kind) return null;
  const excluded = EXCLUDED_BY_DIRECTORY[parts[0]!];
  if (excluded?.(parts[1]!)) return null;
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,180}$/.test(parts[1]!) ? kind : null;
}

/** 把 key 解析成本机绝对路径；越界（`..`、符号链接目录逃逸不算）直接拒绝。 */
export function resolveDocumentPath(home: string, key: string): string {
  if (classifyDocumentKey(key) === null) throw new Error(`不可同步的路径：${key}`);
  const root = resolve(home);
  const target = resolve(root, ...key.split('/'));
  if (target !== root && !target.startsWith(root + sep)) throw new Error(`路径越界：${key}`);
  return target;
}

// Keep the retired ID local too: older installations can still have its password and enablement.
function localPlugin(id: string): boolean {
  return id === 'cloud-sync' || id === 'remote-workspace';
}

/** Other plugins' switches sync normally. Each machine controls its own network services. */
function pluginStateBytes(content: Buffer, local: string[] = []): Buffer {
  const value = JSON.parse(content.toString('utf8'));
  if (!Array.isArray(value?.disabled)) throw new Error('插件启停记录无效');
  const shared = normalizePluginState(value).disabled.filter((id) => !localPlugin(id));
  return Buffer.from(`${JSON.stringify({ disabled: [...shared, ...local].sort() }, null, 2)}\n`);
}

/**
 * 扫描本机可同步文件。
 *
 * `cache` 是上一次同步记录下来的 `size + mtimeMs → hash`：861MB 的会话目录每次
 * 全量重算哈希要一两秒，而 30 秒一轮的同步绝大多数文件根本没变。命中缓存是常态，
 * 只有真正改过的文件才读一遍。
 */
export function scanDocuments(input: {
  home: string;
  cache?: DocumentCache;
  maxDocumentBytes?: number;
}): { documents: LocalDocument[]; skipped: SkippedDocument[] } {
  const maxBytes = input.maxDocumentBytes ?? DEFAULT_MAX_DOCUMENT_BYTES;
  const cache = input.cache ?? {};
  const documents: LocalDocument[] = [];
  const skipped: SkippedDocument[] = [];

  const consider = (key: string, kind: SyncDocumentKind) => {
    let path: string;
    try {
      path = resolveDocumentPath(input.home, key);
    } catch {
      return;
    }
    let stat;
    try {
      stat = statSync(path);
    } catch {
      return;
    }
    if (!stat.isFile()) return;
    if (stat.size > maxBytes) {
      skipped.push({ key, reason: 'too_large' });
      return;
    }
    const cached = cache[key];
    let size = stat.size;
    let hash: string;
    if (key !== PLUGIN_STATE_FILE && cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
      hash = cached.hash;
    } else {
      try {
        const bytes = readDocument(input.home, key);
        size = bytes.length;
        hash = createHash('sha256').update(bytes).digest('hex');
      } catch {
        skipped.push({ key, reason: 'unreadable' });
        return;
      }
    }
    if (kind === 'session' && sessionFileIsRunning(path)) {
      skipped.push({ key, reason: 'running' });
      return;
    }
    documents.push({
      key,
      kind,
      hash,
      size,
      mtimeMs: stat.mtimeMs,
      updatedAt: new Date(stat.mtimeMs).toISOString(),
    });
  };

  for (const [name, kind] of Object.entries(ROOT_DOCUMENTS)) consider(name, kind);
  for (const [directory, kind] of Object.entries(DIRECTORY_DOCUMENTS)) {
    let names: string[];
    try {
      names = readdirSync(join(input.home, directory));
    } catch {
      continue;
    }
    for (const name of names.sort()) consider(`${directory}/${name}`, kind);
  }
  return { documents, skipped };
}

/**
 * 正在跑的会话不参与同步。
 *
 * 上传一半的会话对另一台机器没有意义（它会看到一轮永远结束不了的对话），而下游
 * 也没法判断那是不是「另一台电脑正在写」。等这一轮结束、文件落定之后再传。
 * 只读文件头：45MB 的会话为了看一个字段整份读进来不值得。
 */
function sessionFileIsRunning(path: string): boolean {
  const HEAD_BYTES = 8192;
  let fd: number | null = null;
  try {
    fd = openSync(path, 'r');
    const buffer = Buffer.alloc(HEAD_BYTES);
    const read = readSync(fd, buffer, 0, HEAD_BYTES, 0);
    const head = buffer.subarray(0, read).toString('utf8');
    return /"turnState"\s*:\s*"running"/.test(head);
  } catch {
    return false;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/**
 * 本机这份会话是不是正在跑。
 *
 * 写回远端版本前必须问一次：把另一台机器的「已完成」版本盖到本机正在写的会话上，
 * 会让正在进行的这一轮把结果写进一个已经被换掉的快照里——表现就是用户看到回答
 * 凭空消失。宁可这一轮跳过，等它跑完再说。
 */
export function sessionIsRunning(home: string, key: string): boolean {
  if (classifyDocumentKey(key) !== 'session') return false;
  try {
    return sessionFileIsRunning(resolveDocumentPath(home, key));
  } catch {
    return false;
  }
}

export function readDocument(home: string, key: string): Buffer {
  const content = readFileSync(resolveDocumentPath(home, key));
  return key === PLUGIN_STATE_FILE ? pluginStateBytes(content) : content;
}

/** 原子落盘：先写同目录临时文件再 rename，进程被杀不会留下半份会话。 */
export function writeDocument(home: string, key: string, content: Buffer): void {
  const target = resolveDocumentPath(home, key);
  mkdirSync(dirname(target), { recursive: true });
  const temp = `${target}.sync-${process.pid}-${Date.now()}.tmp`;
  try {
    const bytes = key === PLUGIN_STATE_FILE
      ? pluginStateBytes(content, readPluginState({ path: target }).disabled.filter(localPlugin)) : content;
    writeFileSync(temp, bytes, { mode: 0o600 });
    renameSync(temp, target);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

export function removeDocument(home: string, key: string): boolean {
  const target = resolveDocumentPath(home, key);
  if (!existsSync(target)) return false;
  if (key === PLUGIN_STATE_FILE && readPluginState({ path: target }).disabled.some(localPlugin)) {
    writeDocument(home, key, Buffer.from('{"disabled":[]}'));
    return true;
  }
  rmSync(target, { force: true });
  return true;
}

export function documentExists(home: string, key: string): boolean {
  try {
    return existsSync(resolveDocumentPath(home, key));
  } catch {
    return false;
  }
}
