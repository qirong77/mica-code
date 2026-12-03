import { getAgentRole } from '@packages/mica-agent/prompt/roles.js';
import { applyBrandTemplate } from '@packages/mica-agent/prompt/brandTemplate.js';
import { wrapPromptXml } from '@packages/mica-common/promptXml.js';
import { CloudSessionClient, CloudSessionStore, micaSession, type PersistedSession } from '@packages/mica-session/index.js';
import type { ConfigWebConversationItem, ConfigWebSessionPrompt, ConfigWebSessionsDetails } from '../shared/types.js';
import {
  buildSessionHeader,
  conversationItemAt,
  sessionContextAnalysis,
  sessionConversationItems,
  sliceConversationPage,
} from './sessionView.js';

const SESSION_CACHE_BYTES_BUDGET = 64 * 1024 * 1024;
const ITEMS_CACHE_BYTES_BUDGET = 48 * 1024 * 1024;
const CONTENT_CACHE_ENTRIES = 2;

type CachedEntry<T> = { signature: string; size: number; value: T };
type LoadedSession = CachedEntry<PersistedSession> & { fileId: string };
const sessionCache = new Map<string, LoadedSession>();
const itemsCache = new Map<string, CachedEntry<ConfigWebConversationItem[]>>();
const contentCache = new Map<string, CachedEntry<string>>();

export function getSessionsDetails() {
  const store = new micaSession.SessionStore();
  return {
    root: store.databasePath,
    sessions: store.listMetadata().map(({ id, title, cwd, model, turnState, updatedAt, sizeBytes }) =>
      ({ id, title, cwd, model, turnState, updatedAt, sizeBytes })),
  };
}

export function getSessionDetails(id: string) {
  const { value, size } = loadSessionCached(id);
  return buildSessionHeader(value, size);
}

export function writeSessionDetails(id: string, content: string) {
  const store = new micaSession.SessionStore();
  const session = store.replaceValidated(id, content);
  const key = `${store.databasePath}:${session.id}`;
  sessionCache.delete(key);
  itemsCache.delete(key);
  contentCache.delete(key);
  return getSessionDetails(session.id);
}

export function getSessionConversationPage(id: string, offset: number, limit: number, tail = false) {
  const entry = loadSessionCached(id);
  return sliceConversationPage(entry.value.id, loadConversationItemsCached(entry), offset, limit, tail);
}

export function getSessionItem(id: string, sequence: number) {
  const item = conversationItemAt(loadConversationItemsCached(loadSessionCached(id)), sequence);
  if (!item) throw new Error(`Conversation item not found: sequence ${sequence}`);
  return item;
}

export function getSessionContextAnalysis(id: string) {
  return sessionContextAnalysis(loadSessionCached(id).value.snapshot, currentRolePrompt);
}

export function getSessionSystemPrompt(id: string): ConfigWebSessionPrompt {
  const { snapshot } = loadSessionCached(id).value;
  return { prompt: snapshot.systemPrompt ?? '', rolePrompt: currentRolePrompt(snapshot.role) };
}

function currentRolePrompt(name: string): string {
  const base = wrapPromptXml('system', getAgentRole('default')?.prompt ?? '');
  if (name === 'default') return base;
  const role = getAgentRole(name);
  return role && role.name !== 'default' && role.prompt.trim()
    ? `${base}\n\n${wrapPromptXml('role', applyBrandTemplate(role.prompt))}`
    : base;
}

export function getSessionContent(id: string): { content: string } {
  const { value: session, fileId, signature, size } = loadSessionCached(id);
  const cached = contentCache.get(fileId);
  if (cached?.signature === signature) return { content: cached.value };
  const content = JSON.stringify(session, null, 2);
  contentCache.set(fileId, { signature, size, value: content });
  if (contentCache.size > CONTENT_CACHE_ENTRIES) contentCache.delete(contentCache.keys().next().value!);
  return { content };
}

/** Cloud errors other than not-found are not a reason to open local SQLite. */
export async function getCloudSessionsDetails(): Promise<ConfigWebSessionsDetails> {
  const client = new CloudSessionClient();
  const sessions: ConfigWebSessionsDetails['sessions'] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await client.list(500, cursor);
    if (!Array.isArray(page?.sessions)) throw new Error('Invalid Session Service page');
    for (const value of page.sessions) {
      const row = value as { id: string; title?: string; cwd?: string; model?: string; turnState?: string; updatedAt: number };
      if (typeof row?.id !== 'string') throw new Error('Invalid Session Service summary');
      sessions.push({
        id: row.id, title: row.title || row.id, cwd: row.cwd, model: row.model, turnState: row.turnState,
        updatedAt: new Date(row.updatedAt).toISOString(),
      });
    }
    cursor = page.nextCursor ?? undefined;
    if (cursor !== undefined) {
      if (typeof cursor !== 'string' || !cursor || seen.has(cursor)) throw new Error('Invalid Session Service cursor');
      seen.add(cursor);
    }
  } while (cursor !== undefined);
  return { root: 'Session Service', sessions };
}

export async function readCloudSession<T>(id: string, project: (session: PersistedSession) => T): Promise<T> {
  const session = await new CloudSessionStore().read(id);
  if (!session) throw new Error('Session not found');
  return project(session);
}

export const cloudSessionViews = {
  details: (session: PersistedSession) => buildSessionHeader(session, 0),
  content: (session: PersistedSession) => ({ content: JSON.stringify(session, null, 2) }),
  conversation: (session: PersistedSession, offset: number, limit: number, tail: boolean) =>
    sliceConversationPage(session.id, sessionConversationItems(session.snapshot, currentRolePrompt), offset, limit, tail),
  item: (session: PersistedSession, sequence: number) => {
    const item = conversationItemAt(sessionConversationItems(session.snapshot, currentRolePrompt), sequence);
    if (!item) throw new Error(`Conversation item not found: sequence ${sequence}`);
    return item;
  },
  context: (session: PersistedSession) => sessionContextAnalysis(session.snapshot, currentRolePrompt),
  systemPrompt: ({ snapshot }: PersistedSession) =>
    ({ prompt: snapshot.systemPrompt ?? '', rolePrompt: currentRolePrompt(snapshot.role) }),
};

function loadSessionCached(id: string): LoadedSession {
  const safeId = id.trim().replace(/\.json$/, '');
  if (!/^[a-zA-Z0-9_.-]+$/.test(safeId)) throw new Error(`Session not found: ${id}`);
  const store = new micaSession.SessionStore();
  const metadata = store.metadata(safeId);
  if (!metadata) throw new Error(`Session not found: ${safeId}`);
  const { signature, sizeBytes: size } = metadata;
  const fileId = `${store.databasePath}:${safeId}`;
  const cached = sessionCache.get(fileId);
  if (cached?.signature === signature) return cached;
  const session = store.load(safeId);
  if (!session) throw new Error(`Session not found: ${id}`);
  const entry = { fileId, signature, size, value: session };
  // A different process can write between fetching the summary and loading the body.
  if (store.statSignature(safeId) === signature) sessionCache.set(fileId, entry);
  evictByBytes(sessionCache, SESSION_CACHE_BYTES_BUDGET);
  return entry;
}

function loadConversationItemsCached({ value: session, fileId, signature, size }: LoadedSession) {
  const cached = itemsCache.get(fileId);
  if (cached?.signature === signature) return cached.value;
  const items = sessionConversationItems(session.snapshot, currentRolePrompt);
  itemsCache.set(fileId, { signature, size, value: items });
  evictByBytes(itemsCache, ITEMS_CACHE_BYTES_BUDGET);
  return items;
}

function evictByBytes<T>(cache: Map<string, CachedEntry<T>>, budget: number): void {
  let total = 0;
  for (const entry of cache.values()) total += entry.size;
  for (const [key, entry] of cache) {
    if (total <= budget) break;
    total -= entry.size;
    cache.delete(key);
  }
}
