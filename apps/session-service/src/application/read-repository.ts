import type { SessionRepository as Store } from '../storage/repository.js';
import type { UsagePageInput } from '../storage/usage.js';
import type { MachineRegistration, SettingRecord, ThreadRecord } from './ports.js';
import type { PluginDataRecord } from '../storage/plugin-data.js';

/**
 * The read-only portion of session storage that can live outside the HTTP
 * event loop. Writes remain on the primary connection so transactions,
 * leases, and object cleanup keep one authority.
 */
export interface SessionReadRepository {
  listSessions(options: { limit?: number; offset?: number }): Promise<ReturnType<Store['listSessions']>>;
  syncSessionList(since?: string): Promise<ReturnType<Store['syncSessionList']>>;
  liveLeaseSessions(at?: number): Promise<ReturnType<Store['liveLeaseSessions']>>;
  accountStats(range?: Parameters<Store['accountStats']>[0]): Promise<ReturnType<Store['accountStats']>>;
  getSessionMeta(
    sessionId: string,
    includeTurnTimings?: boolean,
    includeSystemPrompt?: boolean,
  ): Promise<ReturnType<Store['getSessionMeta']>>;
  getCheckpointReceipt?(sessionId: string, idempotencyKey: string): Promise<ReturnType<Store['getCheckpointReceipt']>>;
  getSessionDiagnostics?(sessionId: string): Promise<ReturnType<Store['getSessionDiagnostics']>>;
  getSessionContents(sessionId: string): Promise<ReturnType<Store['getSessionContents']>>;
  getSessionUsageContents(sessionId: string): Promise<ReturnType<Store['getSessionUsageContents']>>;
  getSessionHistoryContents(sessionId: string): Promise<ReturnType<Store['getSessionHistoryContents']>>;
  searchContents(query: string, limit: number): Promise<Awaited<ReturnType<Store['searchContents']>>>;
  listAccountUsage(input?: UsagePageInput): Promise<ReturnType<Store['listAccountUsage']>>;
  listChanges(options?: Parameters<Store['listChanges']>[0]): Promise<ReturnType<Store['listChanges']>>;
  objectState(hash: string): Promise<'live' | 'retired' | 'unlinked'>;
  getSetting?(key: string): Promise<SettingRecord>;
  listMachines?(): Promise<MachineRegistration[]>;
  listThreads?(): Promise<ThreadRecord[]>;
  getThread?(id: string): Promise<ThreadRecord | null>;
  getPluginData?(
    sessionId: string,
    pluginId: string,
    kind: 'state' | 'overrides',
  ): Promise<PluginDataRecord>;
  invalidateReadCaches?(): void;
  close?(): Promise<void>;
}

export function localSessionReads(repo: Store): SessionReadRepository {
  return {
    async listSessions(options) {
      return repo.listSessions(options);
    },
    async syncSessionList(since) {
      return repo.syncSessionList(since);
    },
    async liveLeaseSessions(at) {
      return repo.liveLeaseSessions(at);
    },
    async accountStats(range) {
      return repo.accountStats(range);
    },
    async getSessionMeta(sessionId, includeTurnTimings, includeSystemPrompt) {
      return repo.getSessionMeta(sessionId, includeTurnTimings, includeSystemPrompt);
    },
    async getCheckpointReceipt(sessionId, idempotencyKey) {
      return repo.getCheckpointReceipt(sessionId, idempotencyKey);
    },
    async getSessionDiagnostics(sessionId) {
      return repo.getSessionDiagnostics(sessionId);
    },
    async getSessionContents(sessionId) {
      return repo.getSessionContents(sessionId);
    },
    async getSessionUsageContents(sessionId) {
      return repo.getSessionUsageContents(sessionId);
    },
    async getSessionHistoryContents(sessionId) {
      return repo.getSessionHistoryContents(sessionId);
    },
    searchContents(query, limit) {
      return repo.searchContents(query, limit);
    },
    async listAccountUsage(input) {
      return repo.listAccountUsage(input);
    },
    async listChanges(options) {
      return repo.listChanges(options);
    },
    async objectState(hash) {
      return repo.objectState(hash);
    },
  };
}
