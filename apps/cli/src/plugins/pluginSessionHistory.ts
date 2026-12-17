import type { MicaUiConversationMessage } from '@packages/mica-ui/index.js';
import type {
  PluginHistoricalSession,
  PluginHistoricalSessionInfo,
  PluginHistoricalSessionOptions,
  PluginHistoricalToolCall,
} from '@packages/mica-plugin/index.js';
import {
  isCloudSessionStore,
  type PersistedSession,
  type SessionStoreLike,
  type SessionSummary,
} from '@packages/mica-session/index.js';

/**
 * Project the persisted session store into the small read-only view exposed to
 * plugins. Plugins never receive a storage path and cannot bypass the protocol
 * layer to inspect local or cloud persistence directly.
 */
export async function listPluginHistoricalSessions(
  store: SessionStoreLike,
  options: PluginHistoricalSessionOptions = {},
): Promise<PluginHistoricalSession[]> {
  const limit = clampLimit(options.limit);
  const after = finiteTimestamp(options.updatedAfter);
  const before = finiteTimestamp(options.updatedBefore);
  if (isCloudSessionStore(store)) await store.readList(CLOUD_CATALOG_LIMIT);
  const candidates = store
    .list(Math.max(limit * 2, limit))
    .filter((summary) => within(summary.updatedAt, after, before))
    .slice(0, limit);
  // A list read must not pull every session's model detail: for cloud stores that is one
  // full snapshot (megabytes) per candidate, all in parallel. Use the light history
  // projection when the store offers it and cap how many downloads run at once.
  const sessions = await mapLimit(candidates, LIST_READ_CONCURRENCY, (summary) =>
    readProjected(store, summary.id, { forList: true }),
  );
  return sessions.filter((session): session is PluginHistoricalSession => session !== null);
}

export async function getPluginHistoricalSession(
  store: SessionStoreLike,
  id: string,
): Promise<PluginHistoricalSession | null> {
  return readProjected(store, id);
}

export async function listPluginHistoricalChildren(
  store: SessionStoreLike,
  parentSessionId: string,
  options: Pick<PluginHistoricalSessionOptions, 'limit'> = {},
): Promise<PluginHistoricalSessionInfo[]> {
  const parent = parentSessionId.trim();
  if (!parent) return [];
  const limit = clampChildLimit(options.limit);
  if (isCloudSessionStore(store)) await store.readList(CLOUD_CATALOG_LIMIT);
  const summaries = store.listChildren
    ? store.listChildren(parent, limit)
    : store
        .list(CLOUD_CATALOG_LIMIT)
        .filter((summary) => summary.parentSessionId === parent)
        .slice(0, limit);
  return summaries.map(info).filter((child): child is PluginHistoricalSessionInfo => child !== null);
}

async function readProjected(
  store: SessionStoreLike,
  id: string,
  { forList = false }: { forList?: boolean } = {},
): Promise<PluginHistoricalSession | null> {
  const session = isCloudSessionStore(store)
    ? forList
      ? await store.readForList(id)
      : await store.read(id)
    : store.load(id);
  return session ? project(session) : null;
}

/** Keep list-time downloads from flooding the tunnel; order of results is preserved. */
const LIST_READ_CONCURRENCY = 4;
async function mapLimit<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

function project(session: PersistedSession): PluginHistoricalSession | null {
  const summary = infoFromSession(session);
  if (!summary) return null;
  const toolCalls = toolCallsOf(session.snapshot.messages);
  return {
    ...summary,
    messages: conversationMessages(session.snapshot.conversationMessages),
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
  };
}

function info(summary: SessionSummary): PluginHistoricalSessionInfo | null {
  if (!summary.id || !summary.updatedAt || !summary.createdAt) return null;
  return {
    id: summary.id,
    title: summary.title,
    cwd: summary.cwd,
    ...(summary.role ? { role: summary.role } : {}),
    ...(summary.parentSessionId ? { parentSessionId: summary.parentSessionId } : {}),
    ...(summary.providerId ? { provider: summary.providerId } : {}),
    ...(summary.model ? { model: summary.model } : {}),
    createdAt: summary.createdAt,
    updatedAt: summary.updatedAt,
    turnState: summary.turnState ?? 'completed',
  };
}

function infoFromSession(session: PersistedSession): PluginHistoricalSessionInfo | null {
  if (!session.id || !session.updatedAt || !session.createdAt) return null;
  return {
    id: session.id,
    title: session.title,
    ...(session.titleSource ? { titleSource: session.titleSource } : {}),
    cwd: session.cwd,
    ...(session.snapshot.role ? { role: session.snapshot.role } : {}),
    ...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
    ...(session.snapshot.providerId ? { provider: session.snapshot.providerId } : {}),
    ...(session.snapshot.model ? { model: session.snapshot.model } : {}),
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    turnState: session.turnState,
  };
}

function conversationMessages(value: unknown): MicaUiConversationMessage[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== 'object') return [];
    const record = item as Record<string, unknown>;
    if (record.role !== 'user' && record.role !== 'assistant') return [];
    const content = record.content;
    if (typeof content === 'string') {
      return [{ role: record.role, content } as MicaUiConversationMessage];
    }
    if (!Array.isArray(content)) return [];
    const text = content
      .flatMap((block) => {
        if (!block || typeof block !== 'object') return [];
        const candidate = block as Record<string, unknown>;
        return candidate.type === 'text' && typeof candidate.text === 'string' ? [candidate.text] : [];
      })
      .join('\n');
    return text ? [{ role: record.role, content: text } as MicaUiConversationMessage] : [];
  });
}

/**
 * 工具调用：从**provider 消息**里取，而不是从 UI 投影里取。
 *
 * UI 投影只留「用户说了什么、助手回了什么」，工具调用的参数与结果从来没进过它；provider
 * 消息里才有 `toolCall` 分片与配对的 `toolResult` 消息。两处都按预算截断：这是给阅读用的
 * 投影，一次 `read_file` 的结果可能有一兆，原样搬进插件上下文没有意义。
 */
function toolCallsOf(value: unknown): PluginHistoricalToolCall[] {
  if (!Array.isArray(value)) return [];
  const calls: PluginHistoricalToolCall[] = [];
  /** callId → 采集中的那一条：结果消息可能隔一条助手消息才到。 */
  const pending = new Map<string, PluginHistoricalToolCall>();
  let userMessages = 0;
  for (const item of value) {
    const message = asRecord(item);
    if (!message) continue;
    if (message.role === 'user') {
      userMessages += 1;
      continue;
    }
    if (message.role === 'assistant') {
      for (const block of Array.isArray(message.content) ? message.content : []) {
        const call = asRecord(block);
        if (!call || call.type !== 'toolCall') continue;
        const name = typeof call.name === 'string' ? call.name.trim() : '';
        if (!name) continue;
        const input = call.arguments === undefined ? '' : clipJson(call.arguments, TOOL_INPUT_CHARS);
        const record: PluginHistoricalToolCall = {
          afterUserMessages: userMessages,
          name,
          ...(input ? { input } : {}),
        };
        const id = typeof call.id === 'string' ? call.id : '';
        if (id) pending.set(id, record);
        calls.push(record);
      }
      continue;
    }
    if (message.role !== 'toolResult') continue;
    const id = typeof message.toolCallId === 'string' ? message.toolCallId : '';
    const record = id ? pending.get(id) : undefined;
    if (id) pending.delete(id);
    if (!record) continue;
    const result = clipText(resultText(message.content), TOOL_RESULT_CHARS);
    if (result) record.result = result;
    if (message.isError === true) record.isError = true;
    if (typeof message.durationMs === 'number' && Number.isFinite(message.durationMs) && message.durationMs >= 0) {
      record.durationMs = Math.round(message.durationMs);
    }
  }
  return calls;
}

/** 工具结果里的正文；图片块只留一句占位，别把 base64 搬进上下文。 */
function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .flatMap((block) => {
      const record = asRecord(block);
      if (!record) return [];
      if (record.type === 'text' && typeof record.text === 'string') return [record.text];
      if (record.type === 'image') return ['[image]'];
      return [];
    })
    .join('\n');
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function clipJson(value: unknown, max: number): string {
  try {
    return clipText(JSON.stringify(value), max);
  } catch {
    return '';
  }
}

function clipText(value: string, max: number): string {
  const text = value.trim();
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function clampLimit(value: number | undefined): number {
  if (!Number.isFinite(value)) return 10;
  return Math.min(20, Math.max(1, Math.floor(value!)));
}

function clampChildLimit(value: number | undefined): number {
  if (!Number.isFinite(value)) return 20;
  return Math.min(100, Math.max(1, Math.floor(value!)));
}

function finiteTimestamp(value: number | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function within(value: string, after: number | null, before: number | null): boolean {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return false;
  return (after === null || timestamp >= after) && (before === null || timestamp < before);
}

const CLOUD_CATALOG_LIMIT = 5_000;

/**
 * 单次工具调用的阅读预算：参数与结果各自截断。
 *
 * 投影会被一次读几条会话的调用反复消费，所以额度要小到「一眼看得出这次调用干了什么」，
 * 又要大到不用回头翻原文（路径、命令、报错首行都在这几百字里）。
 */
const TOOL_INPUT_CHARS = 1_200;
const TOOL_RESULT_CHARS = 4_000;
