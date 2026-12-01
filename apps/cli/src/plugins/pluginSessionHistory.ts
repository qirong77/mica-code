import type { MicaUiConversationMessage } from '@packages/mica-ui/index.js';
import type { PluginHistoricalSession, PluginHistoricalSessionOptions } from '@packages/mica-plugin/index.js';
import type { PersistedSession, SessionStoreLike } from '@packages/mica-session/index.js';

/**
 * Project the persisted session store into the small read-only view exposed to
 * plugins.  Keep this projection here rather than making plugins parse the
 * (large and versioned) session JSON files themselves.
 */
export function listPluginHistoricalSessions(
  store: SessionStoreLike,
  options: PluginHistoricalSessionOptions = {},
): PluginHistoricalSession[] {
  const limit = clampLimit(options.limit);
  const after = finiteTimestamp(options.updatedAfter);
  const before = finiteTimestamp(options.updatedBefore);

  return store
    .list(Math.max(limit * 2, limit))
    .filter((summary) => within(summary.updatedAt, after, before))
    .slice(0, limit)
    .flatMap((summary) => {
      const session = store.load(summary.id);
      const projected = session ? project(session) : null;
      return projected ? [projected] : [];
    });
}

function project(session: PersistedSession): PluginHistoricalSession | null {
  if (!session.id || !session.updatedAt || !session.createdAt) return null;
  const messages = conversationMessages(session.snapshot.conversationMessages);
  return {
    id: session.id,
    title: session.title,
    titleSource: session.titleSource,
    cwd: session.cwd,
    role: session.snapshot.role,
    ...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
    provider: session.snapshot.providerId,
    model: session.snapshot.model,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    turnState: session.turnState,
    messages,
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

function clampLimit(value: number | undefined): number {
  if (!Number.isFinite(value)) return 10;
  return Math.min(20, Math.max(1, Math.floor(value!)));
}

function finiteTimestamp(value: number | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function within(value: string, after: number | null, before: number | null): boolean {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return false;
  return (after === null || timestamp >= after) && (before === null || timestamp < before);
}
