import type { MicaUiConversationMessage } from '@packages/mica-ui/index.js';
import type {
  PluginHistoricalSession,
  PluginHistoricalSessionInfo,
  PluginHistoricalSessionOptions,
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
  const sessions = await Promise.all(candidates.map((summary) => readProjected(store, summary.id)));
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
): Promise<PluginHistoricalSession | null> {
  const session = isCloudSessionStore(store) ? await store.read(id) : store.load(id);
  return session ? project(session) : null;
}

function project(session: PersistedSession): PluginHistoricalSession | null {
  const summary = infoFromSession(session);
  return summary ? { ...summary, messages: conversationMessages(session.snapshot.conversationMessages) } : null;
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
