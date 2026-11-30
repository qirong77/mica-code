export { deriveSpaceKeys, sha256Hex } from './crypto.js';
// Workspace frames and ordinary documents both use the authenticated envelope.
export { openDocument, sealDocument } from './crypto.js';
export type { SealedDocument, SyncSpaceKeys } from './crypto.js';
export {
  classifyDocumentKey,
  createDocumentTracker,
  documentExists,
  readDocument,
  removeDocument,
  resolveDocumentPath,
  scanDocuments,
  sessionIsRunning,
  writeDocument,
  DEFAULT_MAX_DOCUMENT_BYTES,
  SELF_SETTINGS_KEY,
} from './documents.js';
export type { DocumentCache, LocalDocument, SkippedDocument } from './documents.js';
export { createSyncClient, normalizeSyncServerUrl, SyncHttpError } from './client.js';
export { createSealedSyncClient } from './sealed-client.js';
export type { PushDocumentBody, PushResult, SyncClient, SyncClientOptions } from './client.js';
export {
  createRemoteClient,
  createRemoteInbox,
  openRemoteFrame,
  remoteFrameKey,
  sealRemoteFrame,
  RemoteHttpError,
  REMOTE_LIMITS,
  REMOTE_PROTOCOL_VERSION,
} from './remote.js';
export type {
  RemoteActionReceipt,
  RemoteActionRequest,
  RemoteChannelLink,
  RemoteChannelOpen,
  RemoteClient,
  RemoteClientOptions,
  RemoteDeviceRecord,
  RemoteFrame,
  RemoteIncoming,
  RemoteKeyMaterial,
  RemotePayload,
  RemotePollResult,
  RemoteRole,
  RemoteStoredFrame,
  RemoteWorkspaceAction,
} from './remote.js';
export { syncOnce } from './engine.js';
export type { SyncDeps, SyncOutcome } from './engine.js';
export { emptyReport, emptyState } from './types.js';
export type {
  ManagedSyncDocument,
  SyncChange,
  SyncDocumentKind,
  SyncDocumentMeta,
  SyncDocumentRecord,
  SyncReport,
  SyncState,
} from './types.js';
