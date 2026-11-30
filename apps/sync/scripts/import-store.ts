import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import type { SyncChange } from '@packages/mica-sync/types.js';
import { PAGE_SIZE, checkChange, type Meta } from '../server/src/object-store.js';
import { documentId } from '../server/src/store.js';
import { createStoreClient, readStoreConfig, type StoreClient } from '../server/src/store-client.js';

/** Run with the writer stopped, after importing accounts/ at its original keys. */
export async function importAccount(store: StoreClient, account: string, expectCursor?: number) {
  if (!/^[0-9a-f]{32}$/.test(account)) throw new Error('Invalid account ID');
  const root = `accounts/${account}/`;
  const metaPath = `${root}meta.json`;
  const originalMeta = await store.read(metaPath);
  if (!originalMeta) throw new Error(`Missing ${metaPath}`);
  const meta = JSON.parse(originalMeta.toString('utf8'));
  if (
    ![1, 2].includes(meta?.version) ||
    typeof meta.createdAt !== 'string' ||
    !Number.isSafeInteger(meta.cursor) ||
    meta.cursor < 0 ||
    'pending' in meta
  ) {
    throw new Error(`Invalid or pending ${metaPath}`);
  }
  const logPath = `${root}changes.jsonl`;
  const log = await store.read(logPath);
  const entries: SyncChange[] = [];
  const versions = new Map<string, number>();
  for (const line of (log?.toString('utf8') ?? '').split('\n')) {
    if (!line.trim()) continue;
    const change: SyncChange = JSON.parse(line);
    checkChange(change, logPath);
    if (change.cursor !== entries.length + 1 || change.version !== (versions.get(change.key) ?? 0) + 1) {
      throw new Error(`Non-contiguous cursor or document version at ${logPath} line ${entries.length + 1}`);
    }
    versions.set(change.key, change.version);
    entries.push(change);
  }
  const cursor = entries.length;
  if (expectCursor !== undefined && expectCursor !== cursor)
    throw new Error(`Expected cursor ${expectCursor}, found ${cursor}`);
  if (
    (meta.version === 1 && meta.cursor > cursor) ||
    (meta.version === 2 && (meta.cursor !== cursor || meta.documents !== versions.size))
  ) {
    throw new Error(`Metadata differs from source history. Refusing to replace ${metaPath}`);
  }
  const documents = new Set(Array.from(versions.keys(), (key) => `${root}documents/${documentId(key)}.json`));
  const imported = await store.list(`${root}documents/`);
  if (
    documents.size !== versions.size ||
    imported.length !== documents.size ||
    imported.some((key) => !documents.has(key))
  ) {
    throw new Error(`Imported document keys and ${logPath} disagree`);
  }
  const pages = Math.ceil(cursor / PAGE_SIZE);
  const remaining = new Set(await store.list(`${root}changes/`));
  for (let page = 0; page < pages; page++) remaining.delete(`${root}changes/${page}.json`);
  if (remaining.size) throw new Error(`Unexpected change page under ${root}changes/`);
  for (let page = 0; page < pages; page++) {
    const key = `${root}changes/${page}.json`;
    const expected = Buffer.from(`${JSON.stringify(entries.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE))}\n`);
    let saved = await store.read(key);
    if (!saved && meta.version === 1) {
      await store.write(key, expected);
      saved = await store.read(key);
    }
    if (!saved?.equals(expected)) throw new Error(`Change page verification failed at ${key}`);
  }
  if (meta.version === 1) {
    if (!(await store.read(metaPath))?.equals(originalMeta)) throw new Error(`Concurrent change at ${metaPath}`);
    const published: Meta = { version: 2, createdAt: meta.createdAt, cursor, documents: documents.size };
    const bytes = Buffer.from(`${JSON.stringify(published)}\n`);
    await store.write(metaPath, bytes);
    if (!(await store.read(metaPath))?.equals(bytes)) throw new Error(`Metadata verification failed at ${metaPath}`);
  }
  return {
    account,
    version: 2,
    cursor,
    documents: documents.size,
    pages,
    lastPageEntries: cursor ? ((cursor - 1) % PAGE_SIZE) + 1 : 0,
    sourceSha256: log ? createHash('sha256').update(log).digest('hex') : null,
  };
}

async function main() {
  const { values } = parseArgs({
    options: { account: { type: 'string' }, all: { type: 'boolean' }, 'expect-cursor': { type: 'string' } },
  });
  if (!!values.account === !!values.all) throw new Error('Use --account <id> or --all with the writer stopped');
  const expected = values['expect-cursor'];
  if (
    expected !== undefined &&
    (!values.account || !/^\d+$/.test(expected) || !Number.isSafeInteger(Number(expected)))
  ) {
    throw new Error('--expect-cursor requires --account and a nonnegative integer');
  }
  const config = readStoreConfig(process.env);
  if (!config) throw new Error('Configure MICA_SYNC_STORE_URL, MICA_SYNC_STORE_TOKEN and MICA_SYNC_STORE_NAMESPACE');
  const store = createStoreClient(config);
  const accounts = values.account
    ? [values.account]
    : [...new Set((await store.list('accounts/')).map((key) => key.split('/')[1]!))];
  if (!accounts.length) throw new Error('No imported accounts found');
  for (const account of accounts)
    console.log(
      JSON.stringify(await importAccount(store, account, expected === undefined ? undefined : Number(expected))),
    );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : 'Import failed');
    process.exitCode = 1;
  });
}
