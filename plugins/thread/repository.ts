import { sessionServiceEnabled } from '@packages/mica-config/sessionServiceConfig.js';
import { getCloudThread, listCloudThreads, putCloudThread, ThreadServiceError, type CloudThreadRecord } from './cloudClient.js';
import {
  appendRecord,
  buildNewThreadMeta,
  clip,
  createThread,
  isValidThreadId,
  listThreads,
  loadThread,
  MAX_READ_CHARS,
  parseNewThreadMd,
  planRecord,
  readThreadPath,
  threadFromFiles,
  threadIdBase,
  type AppendRecordResult,
  type Thread,
  type ThreadRecordInput,
} from './store.js';

/**
 * Thread 的存储后端：本地模式读写 `$MICA_HOME/threads/<id>/` 目录；配置了 Session Service
 * （云模式）时走服务端的 `/v1/threads` 文档（同一份文件形状、带 revision 的 CAS）。
 * 选中哪个由 session service 配置决定，与当前会话存在哪里是同一条规则。
 */
export interface ThreadRepository {
  readonly kind: 'local' | 'cloud';
  list(): Promise<Thread[]>;
  load(id: string): Promise<Thread | undefined>;
  appendRecord(
    id: string,
    input: ThreadRecordInput,
    options?: { now?: Date; sessionId?: string },
  ): Promise<AppendRecordResult>;
  readPath(id: string, relPath: string): Promise<string>;
  /** 由一份 thread.md 新建 Thread（第一行 `# 名字`）；不覆盖已有同 id 的 Thread。 */
  create(threadMd: string): Promise<Thread>;
}

function sortByUpdatedAt(threads: Thread[]): Thread[] {
  return threads.sort((a, b) =>
    a.meta.updatedAt < b.meta.updatedAt ? 1 : a.meta.updatedAt > b.meta.updatedAt ? -1 : 0,
  );
}

export class LocalThreadRepository implements ThreadRepository {
  readonly kind = 'local' as const;
  constructor(private readonly home: string) {}

  async list(): Promise<Thread[]> {
    return listThreads(this.home);
  }

  async load(id: string): Promise<Thread | undefined> {
    return loadThread(this.home, id);
  }

  async appendRecord(
    id: string,
    input: ThreadRecordInput,
    options: { now?: Date; sessionId?: string } = {},
  ): Promise<AppendRecordResult> {
    return appendRecord(this.home, id, input, options);
  }

  async readPath(id: string, relPath: string): Promise<string> {
    return readThreadPath(this.home, id, relPath);
  }

  async create(threadMd: string): Promise<Thread> {
    return createThread(this.home, threadMd);
  }
}

/** 在云端文档的 files 里读一份文件：与本地目录同一套路径语义（默认 thread.md，目录列条目）。 */
export function readFilesPath(id: string, files: Record<string, string>, relPath: string): string {
  const cleaned = String(relPath ?? '').trim().replace(/^\/+/, '') || 'thread.md';
  if (cleaned.split('/').includes('..')) return `路径越界：${cleaned} 不在 Thread 目录里。`;
  const direct = files[cleaned];
  if (typeof direct === 'string') return clip(direct, MAX_READ_CHARS);
  const prefix = cleaned.endsWith('/') ? cleaned : `${cleaned}/`;
  const entries = new Set<string>();
  for (const key of Object.keys(files)) {
    if (!key.startsWith(prefix)) continue;
    const rest = key.slice(prefix.length);
    const index = rest.indexOf('/');
    entries.add(index >= 0 ? `${rest.slice(0, index)}/` : rest);
  }
  if (entries.size) return [...entries].sort().join('\n');
  return `找不到文件：${cleaned}（云端 thread ${id}）。`;
}

// 并发读取和 304 复用同一份 records；快照淘汰时，其解析结果也能一起释放。
const parsedLists = new WeakMap<CloudThreadRecord[], Thread[]>();

export class CloudThreadRepository implements ThreadRepository {
  readonly kind = 'cloud' as const;

  async list(): Promise<Thread[]> {
    const records = await listCloudThreads();
    let threads = parsedLists.get(records);
    if (!threads) {
      threads = [];
      for (const record of records) {
        const thread = threadFromFiles(record.id, record.document?.files ?? {});
        if (thread) threads.push(thread);
      }
      parsedLists.set(records, sortByUpdatedAt(threads));
    }
    return threads.map((thread) => ({
      ...thread,
      meta: { ...thread.meta },
      recent: thread.recent.map((entry) => ({ ...entry })),
      records: { ...thread.records },
    }));
  }

  async load(id: string): Promise<Thread | undefined> {
    if (!isValidThreadId(id)) return undefined;
    const record = await getCloudThread(id);
    if (!record) return undefined;
    return threadFromFiles(id, record.document?.files ?? {});
  }

  async appendRecord(
    id: string,
    input: ThreadRecordInput,
    options: { now?: Date; sessionId?: string } = {},
  ): Promise<AppendRecordResult> {
    // 读取 → 计算 → 带 expectedRevision 写回；409 说明别的会话刚写过，重读后把本次记录重新算一遍。
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const record = await getCloudThread(id);
      if (!record) throw new Error(`Thread 不存在或文件损坏：${id}`);
      const files = record.document?.files ?? {};
      const thread = threadFromFiles(id, files);
      if (!thread) throw new Error(`Thread 不存在或文件损坏：${id}`);
      const plan = planRecord(thread, input, {
        ...options,
        taken: (file) => Object.hasOwn(files, file),
      });
      const nextFiles: Record<string, string> = {
        ...files,
        [plan.file]: plan.content,
        'thread.md': plan.threadMd,
        'meta.json': `${JSON.stringify(plan.meta, null, 2)}\n`,
      };
      try {
        await putCloudThread(id, nextFiles, record.revision);
        return { file: plan.file, time: plan.time, summary: plan.summary, threadMd: plan.threadMd };
      } catch (error) {
        if (error instanceof ThreadServiceError && error.status === 409 && attempt < 2) continue;
        throw error;
      }
    }
    throw new Error('更新 Thread 时发生并发冲突，请重试。');
  }

  async readPath(id: string, relPath: string): Promise<string> {
    let record;
    try {
      record = await getCloudThread(id);
    } catch (error) {
      return `读取 Thread 失败：${error instanceof Error ? error.message : String(error)}`;
    }
    if (!record) return `Thread 不存在或文件损坏：${id}`;
    return readFilesPath(id, record.document?.files ?? {}, relPath);
  }

  async create(threadMd: string): Promise<Thread> {
    const parsed = parseNewThreadMd(threadMd);
    const now = new Date();
    const base = threadIdBase(parsed.name, now);
    const existing = new Set((await listCloudThreads()).map((record) => record.id));
    let id = base;
    for (let suffix = 2; existing.has(id); suffix += 1) id = `${base}-${suffix}`;
    const meta = buildNewThreadMeta(id, parsed.name, now);
    const files: Record<string, string> = {
      'thread.md': parsed.threadMd,
      'meta.json': `${JSON.stringify(meta, null, 2)}\n`,
    };
    try {
      await putCloudThread(id, files, 0);
    } catch (error) {
      if (error instanceof ThreadServiceError && error.status === 409) {
        throw new Error('新建 Thread 时重名了，请再试一次。');
      }
      throw error;
    }
    const thread = threadFromFiles(id, files);
    if (!thread) throw new Error('新建 Thread 失败：文档校验未通过。');
    return thread;
  }
}

/** 当前进程对应云模式就云端存储，否则本地 $MICA_HOME/threads 目录。 */
export function createThreadRepository(home: string): ThreadRepository {
  return sessionServiceEnabled() ? new CloudThreadRepository() : new LocalThreadRepository(home);
}
