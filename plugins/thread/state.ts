import { createHash } from 'node:crypto';
import { handoffSnapshot } from './handoff.js';
import { clip, type Thread } from './store.js';

/**
 * 会话里保存的 Thread 绑定（`pluginState.thread`）。
 *
 * `snapshot` 是注入提示词的 thread.md 快照：默认在绑定那一刻拍下、之后保持不变（prompt
 * 前缀稳定，也不受其它会话改文件的影响）；thread.md 闲置超过 1 小时（`SNAPSHOT_REFRESH_MS`）
 * 后，下一轮开始前会用最新的 thread.md 替换它，让手动改过的内容也能进提示词。
 * `snapshotHash` 用来比较两份快照是否不同。
 */
export type ThreadBinding = {
  version: 1;
  threadId: string;
  name: string;
  boundAt: string;
  snapshot: string;
  snapshotHash: string;
  /**
   * 最近一次看到的 thread.md 更新时间（meta.updatedAt）。快照 1 小时内本来就不会被替换，
   * 记着它，`turn:before` 就不用每一轮都为确认「是否还新鲜」去读一次云端文档。
   */
  threadUpdatedAt?: string;
};

export const MAX_SNAPSHOT_CHARS = 6000;
/** thread.md 最近更新时间超过这个时长（1 小时），下一轮就用最新的 thread.md 替换注入快照。 */
export const SNAPSHOT_REFRESH_MS = 60 * 60 * 1000;

export function makeBinding(thread: Thread, now = new Date()): ThreadBinding {
  const snapshot = clip(handoffSnapshot(thread), MAX_SNAPSHOT_CHARS);
  const snapshotHash = createHash('sha256').update(snapshot).digest('hex').slice(0, 12);
  return {
    version: 1,
    threadId: thread.id,
    name: thread.name,
    boundAt: now.toISOString(),
    snapshot,
    snapshotHash,
    ...(thread.meta?.updatedAt ? { threadUpdatedAt: thread.meta.updatedAt } : {}),
  };
}

/** 用最新的 thread.md 重建绑定里的快照（`boundAt` 保留第一次绑定的时间）。 */
export function refreshBinding(binding: ThreadBinding, thread: Thread): ThreadBinding {
  const bound = Date.parse(binding.boundAt);
  return makeBinding(thread, Number.isFinite(bound) ? new Date(bound) : new Date());
}

export function restoreBinding(raw: unknown): ThreadBinding | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  if (
    value.version !== 1 ||
    typeof value.threadId !== 'string' ||
    !value.threadId ||
    typeof value.name !== 'string' ||
    typeof value.snapshot !== 'string' ||
    typeof value.boundAt !== 'string' ||
    typeof value.snapshotHash !== 'string'
  ) {
    return undefined;
  }
  return {
    version: 1,
    threadId: value.threadId,
    name: value.name,
    boundAt: value.boundAt,
    snapshot: value.snapshot,
    snapshotHash: value.snapshotHash,
    ...(typeof value.threadUpdatedAt === 'string' && value.threadUpdatedAt
      ? { threadUpdatedAt: value.threadUpdatedAt }
      : {}),
  };
}

export type ParsedThreadArgs =
  | { action: 'status' }
  | { action: 'list' }
  | { action: 'off' }
  | { action: 'bind'; threadId: string; request: string }
  | { action: 'unknown'; text: string };

/**
 * 解析 `/thread` 后面的参数：
 *   （空）→ 查看当前状态；list → 列出全部；off → 退出模式；
 *   `<名字或 id> [本轮要求]` → 绑定（并发送要求）。
 * 名字可以含空格：按名字从长到短匹配「整段等于名字」或「名字 + 空白 + 要求」。
 */
export function parseThreadArgs(args: string, threads: Pick<Thread, 'id' | 'name'>[]): ParsedThreadArgs {
  const raw = String(args ?? '').trim();
  if (!raw) return { action: 'status' };
  if (/^(off|exit)$/i.test(raw)) return { action: 'off' };
  if (/^list$/i.test(raw)) return { action: 'list' };
  const candidates = [...threads].sort((a, b) => b.name.length - a.name.length || b.id.length - a.id.length);
  for (const thread of candidates) {
    for (const token of [thread.name, thread.id]) {
      if (raw === token) return { action: 'bind', threadId: thread.id, request: '' };
      if (raw.startsWith(token) && /\s/.test(raw[token.length] ?? '')) {
        return { action: 'bind', threadId: thread.id, request: raw.slice(token.length).trim() };
      }
    }
  }
  return { action: 'unknown', text: raw };
}

/** `/thread list` 与 `unknown` 时给用户看的清单。 */
export function describeThreadList(threads: Thread[], boundId?: string): string {
  if (!threads.length) return '暂无 Thread。可在 $MICA_HOME/threads/ 下放置一个 thread 目录（格式见 plugins/thread/README.md）。';
  return threads
    .map((thread) => `- ${thread.id === boundId ? '● ' : ''}${thread.name}（${thread.id}）`)
    .join('\n');
}
