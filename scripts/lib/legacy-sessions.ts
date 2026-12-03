/**
 * 旧会话（`~/.mica/sessions/*.json`）的读取与清洗，供导出/导入脚本共用。
 *
 * 老数据本身不干净：标题里混着图片占位、压缩标记、截断提示；有缺字段的老文件；
 * 有空壳会话；有跑了一半停在 `running` 的轮次。清洗规则集中在这里，两个脚本
 * 用同一份，避免各写一套慢慢跑偏。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parsePersistedSession, type PersistedSession } from '@packages/mica-session/sessionStore.js';

export type LegacyStats = {
  files: number;
  usable: number;
  empty: number;
  invalid: number;
  repaired: number;
  mergedDuplicates: number;
  abortedRunning: number;
};

/** 旧标题里的系统噪音前缀（压缩标记、截断提示、媒体占位）。 */
const NOISE_PREFIX = /^\[(Mica|truncated|Image|Video|Audio|File|Attachment)[^\]]*\]\s*/i;
/** 去掉噪音后还是一坨载荷（JSON / 分隔线 / 代码块），说明这不是人写的标题。 */
const looksLikePayload = (text: string) =>
  !text || text.startsWith('{') || text.startsWith('---') || text.startsWith('```') || text.startsWith('<');

function stripMarkup(text: string): string {
  return text
    // 旧标题常被截断成 `[Image](~/.mica/images/image-xxx…`（没有右括号），
    // 所以收尾括号必须可选，否则会漏掉半个 markdown 链接。
    .replace(/!?\[[^\]]*\]\([^)]*\)?/g, ' ')
    .replace(/\[(Image|Video|Audio|File|Attachment)\]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function textOf(message: { content?: unknown }): string {
  const content = message.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === 'object' && 'text' in part && typeof part.text === 'string' ? part.text : ''))
      .join(' ');
  }
  return '';
}

export function cleanTitle(session: PersistedSession): string {
  const direct = stripMarkup(session.title ?? '').replace(NOISE_PREFIX, '').trim();
  if (!looksLikePayload(direct)) return direct.slice(0, 120);
  // 兜底也要过滤压缩标记：压缩过的会话第一条 user 消息往往就是
  // `[Mica compact boundary] {…}` 本身，用它当标题一样是噪音。
  for (const message of session.snapshot.messages) {
    if (message.role !== 'user') continue;
    const candidate = stripMarkup(textOf(message)).replace(NOISE_PREFIX, '').trim();
    if (!looksLikePayload(candidate)) return candidate.slice(0, 60);
  }
  return '未命名会话';
}

export function cleanSession(session: PersistedSession, stats: LegacyStats): PersistedSession {
  const snapshot = session.snapshot as PersistedSession['snapshot'] & { conversationMessages?: unknown };
  const cleaned: PersistedSession = {
    ...session,
    title: cleanTitle(session),
    snapshot: {
      ...snapshot,
      conversationMessages: Array.isArray(snapshot.conversationMessages) ? snapshot.conversationMessages : [],
      // 只留「这次请求带了什么系统提示」这一张快照；工具 schema 动辄几十 KB，
      // 每个会话都存一份纯属浪费传输。
      lastToolSchemas: undefined,
    } as PersistedSession['snapshot'],
  };
  if (cleaned.turnState === 'running') {
    // 旧进程早就不在了：留着 running 会让侧栏一直转圈、还亮着一个不存在的问题。
    cleaned.turnState = 'aborted';
    cleaned.awaitingInput = undefined;
    cleaned.snapshot = { ...cleaned.snapshot, activeTurn: undefined, activeThinking: undefined } as PersistedSession['snapshot'];
    stats.abortedRunning++;
  }
  return cleaned;
}

/** 读一整个目录：解析 → 清洗 → 去空壳 → 按内容哈希去重（保留最新那份）。 */
export function loadLegacySessions(dir: string): { sessions: PersistedSession[]; stats: LegacyStats } {
  const stats: LegacyStats = {
    files: 0,
    usable: 0,
    empty: 0,
    invalid: 0,
    repaired: 0,
    mergedDuplicates: 0,
    abortedRunning: 0,
  };
  const byHash = new Map<string, PersistedSession>();
  const files = readdirSync(dir).filter((name) => name.endsWith('.json'));
  stats.files = files.length;
  for (const name of files) {
    let parsed: PersistedSession | null = null;
    let repaired = false;
    try {
      const raw = JSON.parse(readFileSync(join(dir, name), 'utf8')) as { snapshot?: { conversationMessages?: unknown } };
      parsed = parsePersistedSession(raw);
      if (!parsed && raw?.snapshot && !Array.isArray(raw.snapshot.conversationMessages)) {
        // 6 月那批老文件缺 conversationMessages，补空数组即可（正文在 messages 里）。
        raw.snapshot.conversationMessages = [];
        parsed = parsePersistedSession(raw);
        repaired = parsed !== null;
      }
    } catch {
      parsed = null;
    }
    if (!parsed) {
      stats.invalid++;
      continue;
    }
    if (repaired) stats.repaired++;
    if (Date.parse(parsed.updatedAt) <= 0) {
      stats.invalid++;
      continue;
    }
    if (parsed.snapshot.messages.length === 0 && parsed.snapshot.usageHistory.length === 0) {
      stats.empty++;
      continue;
    }
    const cleaned = cleanSession(parsed, stats);
    const hash = [
      JSON.stringify(cleaned.snapshot.messages),
      JSON.stringify(cleaned.snapshot.conversationMessages),
      JSON.stringify(cleaned.snapshot.usageHistory),
    ].join('|');
    const previous = byHash.get(hash);
    if (previous && previous.updatedAt >= cleaned.updatedAt) {
      stats.mergedDuplicates++;
      continue;
    }
    if (previous) stats.mergedDuplicates++;
    byHash.set(hash, cleaned);
  }
  const sessions = [...byHash.values()].sort((a, b) => (a.updatedAt < b.updatedAt ? -1 : 1));
  stats.usable = sessions.length;
  return { sessions, stats };
}
