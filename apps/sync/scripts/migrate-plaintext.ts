/**
 * Run from the repo with BOTH namespaces offline and a single migration writer.
 * Configure MICA_SYNC_STORE_URL, MICA_SYNC_STORE_TOKEN and MICA_SYNC_STORE_NAMESPACE (the source).
 *   bun run apps/sync/scripts/migrate-plaintext.ts --account <id> --shadow <namespace> [--space default] < /private/password-file
 * Repeat with --verify-only for a read-only audit. On interruption use its last
 * --resume-verification token with --verify-only while both stores remain frozen.
 * Normal migration always verifies every record before publishing meta.json.
 */
import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { deriveSpaceKeys, openDocument, sha256Hex, type SealedDocument } from '../../../packages/mica-sync/crypto.js';
import { classifyDocumentKey } from '../../../packages/mica-sync/documents.js';
import type { SyncChange } from '../../../packages/mica-sync/types.js';
import { PAGE_SIZE, checkChange } from '../server/src/object-store.js';
import { DEFAULT_MAX_DOCUMENT_BYTES, documentId, makeChange, type DocumentHeader } from '../server/src/store.js';
import { createStoreClient, readStoreConfig, type StoreClient } from '../server/src/store-client.js';

type Reader = Pick<StoreClient, 'read' | 'list'>;
type Shadow = Reader & Pick<StoreClient, 'write'>;
type Options = {
  account: string;
  space: string;
  password: string;
  sourceNamespace: string;
  shadowNamespace: string;
  verifyOnly?: boolean;
  resumeVerification?: string;
  onVerified?: (token: string) => void;
};
const machineId = /^[a-f0-9-]{36}$/i;
const hashPattern = /^[a-f0-9]{64}$/;
const namespace = /^[a-z0-9][a-z0-9-]{0,31}$/;
const integer = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
const date = (s: unknown) => typeof s === 'string' && Number.isFinite(Date.parse(s));
const encode = (object: unknown) => Buffer.from(`${JSON.stringify(object)}\n`);
class MigrationError extends Error {}
function requireValue(condition: unknown, message: string): asserts condition {
  if (!condition) throw new MigrationError(message);
}
function parse(bytes: Buffer, path: string) {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new MigrationError(`Invalid JSON at ${path}`);
  }
}
async function read(store: Reader, path: string) {
  const bytes = await store.read(path);
  requireValue(bytes !== null, `Missing ${path}`);
  return bytes;
}
function sameKeys(actual: string[], expected: Set<string>) {
  return (
    actual.length === expected.size && new Set(actual).size === expected.size && actual.every((k) => expected.has(k))
  );
}
function readRecord(raw: Buffer, path: string, change: SyncChange, encryptionKey: Buffer) {
  const value = parse(raw, path);
  requireValue(
    value &&
      integer(value.size) &&
      value.size <= DEFAULT_MAX_DOCUMENT_BYTES &&
      (value.deleted === undefined || typeof value.deleted === 'boolean'),
    `Invalid header at ${path}`,
  );
  const { sealed, ...header } = value as DocumentHeader & { sealed?: SealedDocument };
  requireValue(
    Object.keys(header).every((k) =>
      ['key', 'kind', 'hash', 'size', 'updatedAt', 'version', 'machineId', 'deleted'].includes(k),
    ) && isDeepStrictEqual(makeChange(change.cursor, header), change),
    `Header differs from index at ${path}`,
  );
  if (change.deleted) {
    requireValue(!('sealed' in value) && header.size === 0, `Invalid tombstone at ${path}`);
    return { header };
  }
  let bytes: Buffer;
  try {
    requireValue(
      sealed?.algorithm === 'aes-256-gcm' &&
        typeof sealed.ciphertext === 'string' &&
        sealed.ciphertext.length <= 4 * Math.ceil(DEFAULT_MAX_DOCUMENT_BYTES / 3) &&
        typeof sealed.iv === 'string' &&
        typeof sealed.tag === 'string' &&
        Buffer.from(sealed.tag, 'base64').length === 16,
      'Invalid envelope',
    );
    bytes = openDocument(sealed, encryptionKey, change.key);
    if (sha256Hex(bytes) !== change.hash) {
      bytes = gunzipSync(bytes, { maxOutputLength: Math.max(1, header.size) });
      requireValue(sha256Hex(bytes) === change.hash, 'Invalid digest');
    }
  } catch {
    throw new MigrationError(`Decryption or hash verification failed at ${path}`);
  }
  requireValue(bytes.length === header.size, `Invalid plaintext size at ${path}`);
  if (header.kind === 'session') {
    const id = parse(bytes, path)?.id;
    requireValue(typeof id === 'string' && `sessions/${id}.json` === header.key, `Invalid session id at ${path}`);
  }
  return { header, bytes };
}

export async function migrateAccount(source: Reader, shadow: Shadow, options: Options) {
  const { account, sourceNamespace, shadowNamespace, verifyOnly, resumeVerification } = options;
  requireValue(
    [sourceNamespace, shadowNamespace].every((n) => namespace.test(n) && !n.endsWith('-')) &&
      sourceNamespace !== shadowNamespace &&
      source !== shadow,
    'Choose distinct valid source and shadow namespaces',
  );
  requireValue(!resumeVerification || verifyOnly, 'Resume tokens require --verify-only');
  requireValue(/^[a-f0-9]{32}$/.test(account), 'Invalid account id');
  const keys = deriveSpaceKeys(options.password, options.space);
  requireValue(account === keys.accountId, 'Password and space do not match the requested account');
  const root = `accounts/${account}/`;
  const metaPath = `${root}meta.json`;
  const original = await read(source, metaPath);
  const meta = parse(original, metaPath);
  requireValue(
    meta?.version === 2 &&
      date(meta.createdAt) &&
      integer(meta.cursor) &&
      integer(meta.documents) &&
      meta.documents <= meta.cursor &&
      !('pending' in meta),
    'Expected committed v2 source metadata',
  );
  const finalMeta = encode({ version: 3, createdAt: meta.createdAt, cursor: meta.cursor, documents: meta.documents });
  const published = await shadow.read(metaPath);
  requireValue(!published || published.equals(finalMeta), 'Published shadow metadata differs from source');
  requireValue(!verifyOnly || published, 'Verification requires a published shadow account');
  let written = 0;
  async function place(path: string, bytes: Buffer) {
    const existing = await shadow.read(path);
    if (existing?.equals(bytes)) return;
    requireValue(existing === null && !published && !verifyOnly, `Shadow mismatch at ${path}`);
    await shadow.write(path, bytes);
    requireValue((await shadow.read(path))?.equals(bytes), `Read-back verification failed at ${path}`);
    written++;
  }

  const inventory = await source.list(root);
  const sourceKeys = new Set([metaPath]);
  // v1 import retained this archival log. Later v2 writes update only the pages.
  if (inventory.includes(`${root}changes.jsonl`)) sourceKeys.add(`${root}changes.jsonl`);
  const shadowKeys = new Set([metaPath]);
  const machinePath = `${root}machines.json`;
  const machines = await source.read(machinePath);
  let machineCount = 0;
  if (machines) {
    const records = parse(machines, machinePath);
    requireValue(records && typeof records === 'object' && !Array.isArray(records), 'Invalid machine registry');
    for (const [id, m] of Object.entries(records) as [string, Record<string, unknown>][]) {
      requireValue(
        machineId.test(id) &&
          m?.id === id &&
          typeof m.name === 'string' &&
          typeof m.platform === 'string' &&
          date(m.firstSeenAt) &&
          date(m.lastSeenAt),
        'Invalid machine registration',
      );
      machineCount++;
    }
    sourceKeys.add(machinePath);
    shadowKeys.add(machinePath);
  }
  const snapshot = createHash('sha256').update(
    encode([account, sourceNamespace, shadowNamespace, sha256Hex(original), machines && sha256Hex(machines)]),
  );
  const latest = new Map<string, SyncChange>();
  const conflicts = new Map<string, SyncChange | null>();
  for (const path of inventory.filter((path) => path.startsWith(`${root}conflicts/`)).sort()) {
    requireValue(
      /^conflicts\/[0-9a-f]{32}\/[1-9][0-9]*-[a-f0-9-]{36}\.json$/i.test(path.slice(root.length)),
      'Invalid conflict object path',
    );
    conflicts.set(path, null);
    snapshot.update(encode(path));
  }
  const pages = Math.ceil(meta.cursor / PAGE_SIZE);
  const pageHashes = new Map<string, string>();
  for (let page = 0; page < pages; page++) {
    const path = `${root}changes/${page}.json`;
    const raw = await read(source, path);
    const entries = parse(raw, path);
    requireValue(
      Array.isArray(entries) && entries.length === Math.min(PAGE_SIZE, meta.cursor - page * PAGE_SIZE),
      `Invalid page length at ${path}`,
    );
    for (const [i, entry] of (entries as SyncChange[]).entries()) {
      try {
        checkChange(entry, path);
      } catch {
        throw new MigrationError(`Invalid change at ${path}`);
      }
      const id = documentId(entry.key);
      const previous = latest.get(id);
      requireValue(
        entry.cursor === page * PAGE_SIZE + i + 1 &&
          entry.version === (previous?.version ?? 0) + 1 &&
          (!previous || previous.key === entry.key) &&
          classifyDocumentKey(entry.key) === entry.kind &&
          machineId.test(entry.machineId) &&
          (entry.deleted ? entry.hash === '' : hashPattern.test(entry.hash)) &&
          Object.keys(entry).length === 8,
        `Invalid index at cursor ${page * PAGE_SIZE + i + 1}`,
      );
      latest.set(id, entry);
      const history = `${root}conflicts/${id}/${entry.version}-${entry.machineId}.json`;
      if (conflicts.has(history)) conflicts.set(history, entry);
    }
    sourceKeys.add(path);
    shadowKeys.add(path);
    const hash = sha256Hex(raw);
    snapshot.update(hash);
    pageHashes.set(path, hash);
  }
  requireValue(latest.size === meta.documents, 'Source document count differs from index');
  const records: { path: string; bodyPath: string; change: SyncChange }[] = [];
  function addRecord(path: string, bodyPath: string, change: SyncChange) {
    sourceKeys.add(path);
    shadowKeys.add(path);
    if (!change.deleted) shadowKeys.add(bodyPath);
    records.push({ path, bodyPath, change });
  }
  for (const [id, change] of latest) {
    addRecord(`${root}documents/${id}.json`, `${root}content/${id}/${change.hash}`, change);
  }
  for (const [path, change] of conflicts) {
    // A v2 force-write could persist its conflict copy before the new version's
    // intent. Such a snapshot can still be the current committed version.
    requireValue(change && !change.deleted, `Conflict does not match a committed index entry at ${path}`);
    addRecord(path, `${path.slice(0, -5)}.bin`, change);
  }
  requireValue(
    sameKeys(inventory, sourceKeys),
    'Source object inventory differs from index or contains unfinished writes',
  );
  const existing = await shadow.list(root);
  requireValue(
    existing.every(
      (path) =>
        shadowKeys.has(path) ||
        (!published && path.endsWith('.partial') && shadowKeys.has(path.slice(0, -'.partial'.length))),
    ),
    'Unexpected objects in shadow account',
  );
  if (machines) await place(machinePath, machines);
  for (const [path, hash] of pageHashes) {
    const raw = await read(source, path);
    requireValue(sha256Hex(raw) === hash, `Source index changed at ${path}`);
    await place(path, raw);
  }
  const fingerprint = snapshot.digest('hex');
  const checkpoint = (n: number) =>
    `${createHmac('sha256', keys.encryptionKey)
      .update(`mica-sync-migration-audit-v1:${fingerprint}:${n}`)
      .digest('hex')}:${n}`;
  let resumeAt = 0;
  if (resumeVerification) {
    const match = /^([a-f0-9]{64}):([0-9]+)$/.exec(resumeVerification);
    requireValue(
      match &&
        integer(Number(match[2])) &&
        Number(match[2]) <= records.length &&
        checkpoint(Number(match[2])) === resumeVerification,
      'Verification checkpoint does not match this snapshot',
    );
    resumeAt = Number(match[2]);
  }
  for (let i = resumeAt; i < records.length; i++) {
    const { path, bodyPath, change } = records[i]!;
    const record = readRecord(await read(source, path), path, change, keys.encryptionKey);
    if (record.bytes) await place(bodyPath, record.bytes);
    await place(path, encode(record.header));
    if (verifyOnly) options.onVerified?.(checkpoint(i + 1));
  }
  if (!published) shadowKeys.delete(metaPath);
  requireValue(sameKeys(await shadow.list(root), shadowKeys), 'Shadow object inventory differs from source');
  requireValue(
    sameKeys(await source.list(root), sourceKeys) &&
      (await read(source, metaPath)).equals(original) &&
      isDeepStrictEqual(await source.read(machinePath), machines),
    'Source changed during migration',
  );
  requireValue(isDeepStrictEqual(await shadow.read(metaPath), published), 'Shadow metadata changed during migration');
  if (!published) await place(metaPath, finalMeta);
  return {
    account,
    cursor: meta.cursor as number,
    documents: latest.size,
    pages,
    conflicts: conflicts.size,
    machines: machineCount,
    verifiedRecords: records.length - resumeAt,
    resumedRecords: resumeAt,
    written,
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      account: { type: 'string' },
      space: { type: 'string', default: 'default' },
      shadow: { type: 'string' },
      'verify-only': { type: 'boolean' },
      'resume-verification': { type: 'string' },
    },
  });
  requireValue(
    values.account && values.shadow,
    'Supply --account <id> --shadow <namespace> [--space <name>] [--verify-only]',
  );
  requireValue(!process.stdin.isTTY, 'Supply the sync password on private piped stdin');
  const config = readStoreConfig(process.env);
  requireValue(config, 'Configure the source Store URL, token and namespace');
  const password = readFileSync(0, 'utf8').replace(/\r?\n$/, '');
  requireValue(!/[\r\n]/.test(password), 'Supply one sync password on stdin');
  const result = await migrateAccount(
    createStoreClient(config),
    createStoreClient({ ...config, namespace: values.shadow }),
    {
      account: values.account,
      sourceNamespace: config.namespace,
      shadowNamespace: values.shadow,
      space: values.space,
      password,
      verifyOnly: values['verify-only'],
      resumeVerification: values['resume-verification'],
      onVerified(token) {
        if (Number(token.split(':')[1]) % 25 === 0) console.error(`--resume-verification ${token}`);
      },
    },
  );
  console.log(JSON.stringify(result));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(
      error instanceof MigrationError
        ? error.message
        : 'Migration failed. Check arguments, private stdin and Store availability.',
    );
    process.exitCode = 1;
  });
}
