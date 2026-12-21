import { micaSessionStore } from './sessionStore.js';
import { cloudSessionEnabled, createCloudSessionStore } from './cloudSession.js';
import { listSessionTurnLeases } from './liveSessions.js';
import { readSessionWrites, recordSessionWrite } from './sessionWrites.js';
import { listLocalAccountUsage, recordLocalAccountUsage } from './accountUsage.js';
import { listLocalSessionPresence, registerLocalSessionPresence } from './localPresence.js';

/** 会话持久化入口，负责保存、恢复、列出和删除 agent runtime 快照。 */
export const micaSession = {
  get dir() {
    return micaSessionStore.dir;
  },
  createStore: () => (cloudSessionEnabled() ? createCloudSessionStore() : micaSessionStore.createStore()),
  createId: micaSessionStore.createId,
  acquireTurnLease: micaSessionStore.acquireTurnLease,
  listTurnLeases: listSessionTurnLeases,
  recordWrite: recordSessionWrite,
  readWrites: readSessionWrites,
  recordAccountUsage: recordLocalAccountUsage,
  listAccountUsage: listLocalAccountUsage,
  registerPresence: registerLocalSessionPresence,
  listPresence: listLocalSessionPresence,
  SessionStore: micaSessionStore.SessionStore,
};

export { isProcessAlive, listRecentSessions, listSessionTurnLeases } from './liveSessions.js';
export { readSessionWrites, recordSessionWrite } from './sessionWrites.js';
export { listLocalAccountUsage, recordLocalAccountUsage } from './accountUsage.js';
export { listLocalSessionPresence, registerLocalSessionPresence } from './localPresence.js';
// 保存后紧接着算内容签名时用：省掉一次整份序列化（见 sessionStore 里的说明）。
export {
  localSessionDatabasePath,
  readLocalLiveTurn,
  readLocalTurnLease,
  takeLastSerializedSession,
} from './sessionStore.js';
export {
  cloudSessionEnabled,
  CloudSessionClient,
  CloudSessionError,
  CloudSessionStore,
  CloudTurnLease,
  createCloudSessionStore,
  isCloudSessionStore,
} from './cloudSession.js';
export type { LiveActivity, LiveTurnDisplay } from './liveTurn.js';

export type {
  PersistedRuntimeSnapshot,
  PersistedSnapshotDisplayUsage,
  PersistedSession,
  PersistedSessionTurnState,
  SessionMetadata,
  SessionStoreLike,
  SessionSummary,
  SessionTurnLease,
} from './sessionStore.js';

export type {
  ListRecentSessionsOptions,
  ListSessionTurnLeasesOptions,
  RecentSession,
  SessionTurnLeaseInfo,
} from './liveSessions.js';

export type { ReadSessionWritesOptions, RecordSessionWriteOptions, SessionWriteRecord } from './sessionWrites.js';
export type { ListAccountUsageOptions, LocalAccountUsageRecord, RecordAccountUsageOptions } from './accountUsage.js';
export type {
  ListLocalSessionPresenceOptions,
  LocalSessionPresence,
  RegisterLocalSessionPresenceInput,
} from './localPresence.js';
export {
  connectLocalHostControl,
  localHostControlPath,
  serveLocalHostControl,
} from './localHostControl.js';
export type {
  LocalHostControlConnection,
  LocalHostControlHandlers,
  LocalHostControlPeer,
  LocalHostControlServer,
} from './localHostControl.js';
