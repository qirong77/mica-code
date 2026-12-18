import { createHash } from 'node:crypto';
import { clip, type Thread } from './store.js';

/**
 * 会话里保存的 Thread 绑定（`pluginState.thread`）。
 *
 * `snapshot` 是进入本次运行那一刻的 thread.md 快照：一次运行内注入内容不变（prompt 前缀
 * 稳定，也不受其它会话改文件的影响）；`snapshotHash` 用来给摘要卡做 revision。
 */
export type ThreadBinding = {
  version: 1;
  threadId: string;
  name: string;
  boundAt: string;
  snapshot: string;
  snapshotHash: string;
};

export const MAX_SNAPSHOT_CHARS = 6000;

export function makeBinding(thread: Thread, now = new Date()): ThreadBinding {
  const snapshot = clip(thread.threadMd, MAX_SNAPSHOT_CHARS);
  const snapshotHash = createHash('sha256').update(snapshot).digest('hex').slice(0, 12);
  return {
    version: 1,
    threadId: thread.id,
    name: thread.name,
    boundAt: now.toISOString(),
    snapshot,
    snapshotHash,
  };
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
