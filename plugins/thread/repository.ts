import { sessionServiceEnabled } from '@packages/mica-config/sessionServiceConfig.js';
import { getCloudThread, listCloudThreads, putCloudThread, ThreadServiceError } from './cloudClient.js';
import {
  appendRecord,
  clip,
  isValidThreadId,
  listThreads,
  loadThread,
  MAX_READ_CHARS,
  planRecord,
  readThreadPath,
  threadFromFiles,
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

export class CloudThreadRepository implements ThreadRepository {
  readonly kind = 'cloud' as const;

  async list(): Promise<Thread[]> {
    const records = await listCloudThreads();
    const threads: Thread[] = [];
    for (const record of records) {
      const thread = threadFromFiles(record.id, record.document?.files ?? {});
      if (thread) threads.push(thread);
    }
    return sortByUpdatedAt(threads);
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
}

/** 当前进程对应云模式就云端存储，否则本地 $MICA_HOME/threads 目录。 */
export function createThreadRepository(home: string): ThreadRepository {
  return sessionServiceEnabled() ? new CloudThreadRepository() : new LocalThreadRepository(home);
}
