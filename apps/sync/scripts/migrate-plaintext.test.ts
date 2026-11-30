import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import { expect, it, vi } from 'vitest';
import { deriveSpaceKeys, sealDocument, sha256Hex } from '../../../packages/mica-sync/crypto.js';
import { PAGE_SIZE, createObjectSyncStore } from '../server/src/object-store.js';
import { documentId, makeChange, type DocumentHeader } from '../server/src/store.js';
import { migrateAccount } from './migrate-plaintext.js';

const password = 'synthetic password only';
const space = 'synthetic';
const { encryptionKey, accountId: account, token: syncToken } = deriveSpaceKeys(password, space);
const options = { account, password, space, sourceNamespace: 'test-v2', shadowNamespace: 'test-v3' };
const root = `accounts/${account}/`;
const machineId = '11111111-1111-1111-1111-111111111111';
const updatedAt = '2026-04-01T09:00:00.000Z';
const encode = (value: unknown) => Buffer.from(`${JSON.stringify(value)}\n`);
const doc = (key: string) => `${root}documents/${documentId(key)}.json`;
const content = (key: string, bytes: Buffer) => `${root}content/${documentId(key)}/${sha256Hex(bytes)}`;
const sessionKey = 'sessions/demo.json';
const history = `${root}conflicts/${documentId(sessionKey)}/1-${machineId}.json`;
const current = Buffer.from('{"id":"demo", "title":"new"}\r\n');
const previous = encode({ id: 'demo', title: 'old' });
const asset = gzipSync(Buffer.from([0, 255, 1]));
const meta = `${root}meta.json`,
  page = `${root}changes/0.json`,
  machines = `${root}machines.json`;

function memoryStore() {
  const files = new Map<string, Buffer>();
  return {
    files,
    read: vi.fn(async (k: string) => files.get(k) ?? null),
    write: vi.fn(async (k: string, v: Buffer) => {
      expect(k.length).toBeLessThanOrEqual(512);
      for (const segment of k.split('/')) expect(segment).toMatch(/^(?!\.{1,2}$)[a-zA-Z0-9._-]{1,200}$/);
      files.set(k, Buffer.from(v));
    }),
    list: vi.fn(async (prefix: string) => [...files.keys()].filter((k) => k.startsWith(prefix)).sort()),
    remove: vi.fn(async (k: string) => {
      files.delete(k);
    }),
  };
}
function fixture() {
  const source = memoryStore(),
    shadow = memoryStore();
  const changes = [] as ReturnType<typeof makeChange>[];
  function record(
    key: string,
    kind: DocumentHeader['kind'],
    bytes: Buffer,
    version = 1,
    compressed = false,
    deleted = false,
  ) {
    const header = {
      key,
      kind,
      size: deleted ? 0 : bytes.length,
      hash: deleted ? '' : sha256Hex(bytes),
      updatedAt,
      version,
      machineId,
      ...(deleted ? { deleted: true } : {}),
    };
    const value = {
      ...header,
      ...(deleted ? {} : { sealed: sealDocument(compressed ? gzipSync(bytes) : bytes, encryptionKey, key) }),
    };
    changes.push(makeChange(changes.length + 1, header));
    source.files.set(doc(key), encode(value));
  }
  record(sessionKey, 'session', previous);
  source.files.set(history, source.files.get(doc(sessionKey))!);
  record('images/empty', 'asset', Buffer.alloc(0));
  record('images/demo.gz', 'asset', asset);
  record('config.json', 'config', Buffer.alloc(0), 1, false, true);
  record(sessionKey, 'session', current, 2, true);
  // Cross a page boundary by repeatedly editing one key.
  for (let i = 0; i < PAGE_SIZE; i++) record('storage.json', 'config', encode(i), i + 1);
  source.files.set(
    machines,
    encode({
      [machineId]: { id: machineId, name: 'test', platform: 'linux', firstSeenAt: updatedAt, lastSeenAt: updatedAt },
    }),
  );
  source.files.set(meta, encode({ version: 2, createdAt: updatedAt, cursor: changes.length, documents: 5 }));
  for (let p = 0; p * PAGE_SIZE < changes.length; p++) {
    source.files.set(
      `${root}changes/${p}.json`,
      Buffer.from(JSON.stringify(changes.slice(p * PAGE_SIZE, (p + 1) * PAGE_SIZE), null, 1) + '\r\n'),
    );
  }
  source.files.set(`${root}changes.jsonl`, encode(changes[0]));
  return { source, shadow };
}
function edit(store: ReturnType<typeof memoryStore>, path: string, fn: (obj: any) => void) {
  const value = JSON.parse(store.files.get(path)!.toString());
  fn(value);
  store.files.set(path, encode(value));
}

it('preserves exact files, original index bytes, tombstones and archived conflict bodies in a v3-readable account', async () => {
  const { source, shadow } = fixture();
  const original = new Map(source.files);
  const result = await migrateAccount(source, shadow, options);
  expect(result).toMatchObject({
    cursor: PAGE_SIZE + 5,
    documents: 5,
    pages: 2,
    machines: 1,
    conflicts: 1,
    verifiedRecords: 6,
  });
  expect(shadow.write.mock.calls.at(-1)?.[0]).toBe(meta);
  expect(shadow.files.get(page)).toEqual(source.files.get(page));
  expect(shadow.files.get(machines)).toEqual(source.files.get(machines));
  expect(shadow.files.get(content('images/empty', Buffer.alloc(0)))).toEqual(Buffer.alloc(0));
  expect(shadow.files.get(content('images/demo.gz', asset))).toEqual(asset);
  expect(shadow.files.get(history.replace('.json', '.bin'))).toEqual(previous);
  for (const k of [history, doc(sessionKey)]) {
    expect(Object.keys(JSON.parse(shadow.files.get(k)!.toString())).sort()).toEqual([
      'hash',
      'key',
      'kind',
      'machineId',
      'size',
      'updatedAt',
      'version',
    ]);
  }
  const api = createObjectSyncStore(shadow);
  expect(await api.getDocument(account, sessionKey)).toMatchObject({ bytes: current, header: { version: 2 } });
  expect(await api.getDocument(account, 'config.json')).toMatchObject({
    bytes: Buffer.alloc(0),
    header: { deleted: true },
  });
  expect(await api.status(account)).toEqual({ cursor: PAGE_SIZE + 5, documents: 5, machines: 1 });
  expect(await api.listChanges(account, PAGE_SIZE - 1, 2)).toMatchObject({ nextCursor: PAGE_SIZE + 1 });
  expect(source.files).toEqual(original);
  expect(source.write).not.toHaveBeenCalled();
  shadow.write.mockClear();
  expect(await migrateAccount(source, shadow, options)).toMatchObject({ written: 0 });
  expect(shadow.write).not.toHaveBeenCalled();
});

it('resumes an interrupted migration and a read-only verification, refuses stale checkpoint or published drift', async () => {
  const { source, shadow } = fixture();
  const write = shadow.write.getMockImplementation()!;
  shadow.write.mockImplementation(async (k, v) => {
    if (k === doc('images/empty')) throw new Error('interrupted');
    await write(k, v);
  });
  await expect(migrateAccount(source, shadow, options)).rejects.toThrow(/interrupted/);
  expect(shadow.files.has(meta)).toBe(false);
  const existing = new Set(shadow.files.keys());
  shadow.write.mockClear().mockImplementation(write);
  await migrateAccount(source, shadow, options);
  expect(shadow.write.mock.calls.every(([k]) => !existing.has(k))).toBe(true);
  shadow.write.mockClear();
  let token = '';
  await expect(
    migrateAccount(source, shadow, {
      ...options,
      verifyOnly: true,
      onVerified(t) {
        token = t;
        throw new Error('stop');
      },
    }),
  ).rejects.toThrow('stop');
  source.read.mockClear();
  await expect(
    migrateAccount(source, shadow, { ...options, verifyOnly: true, resumeVerification: token }),
  ).resolves.toMatchObject({ verifiedRecords: 5, resumedRecords: 1, written: 0 });
  expect(source.read).not.toHaveBeenCalledWith(doc(sessionKey));
  await expect(
    migrateAccount(source, shadow, { ...options, verifyOnly: true, resumeVerification: '0'.repeat(64) + ':1' }),
  ).rejects.toThrow(/checkpoint/);
  shadow.files.delete(content('images/empty', Buffer.alloc(0)));
  await expect(migrateAccount(source, shadow, options)).rejects.toThrow(/Shadow mismatch/);
  edit(shadow, meta, (v) => v.cursor++);
  await expect(migrateAccount(source, shadow, options)).rejects.toThrow(/metadata differs/);
  expect(shadow.write).not.toHaveBeenCalled();
});

it.each([
  'password',
  'same',
  'namespace',
  'pending',
  'cursor',
  'version',
  'kind',
  'hash',
  'size',
  'id',
  'machine',
  'orphan',
  'history',
  'tag',
  'extra-target',
  'read-back',
  'source-drift',
])('rejects %s before publication', async (problem) => {
  const { source, shadow } = fixture();
  const opts = { ...options };
  switch (problem) {
    case 'password':
      opts.password += 'x';
      break;
    case 'same':
      opts.shadowNamespace = opts.sourceNamespace;
      break;
    case 'namespace':
      opts.shadowNamespace = '../v2';
      break;
    case 'pending':
      edit(source, meta, (m) => (m.pending = {}));
      break;
    case 'cursor':
      edit(source, page, (a) => a[3].cursor++);
      break;
    case 'version':
      edit(source, page, (a) => a[3].version++);
      break;
    case 'kind':
      edit(source, page, (a) => (a[3].kind = 'session'));
      break;
    case 'hash':
      edit(source, doc(sessionKey), (d) => (d.hash = '0'.repeat(64)));
      break;
    case 'size':
      edit(source, doc(sessionKey), (d) => d.size++);
      break;
    case 'id': {
      const data = encode({ id: 'other' });
      edit(source, doc(sessionKey), (d) =>
        Object.assign(d, {
          sealed: sealDocument(data, encryptionKey, sessionKey),
          size: data.length,
          hash: sha256Hex(data),
        }),
      );
      edit(source, page, (a) => (a[4].hash = sha256Hex(data)));
      break;
    }
    case 'machine':
      edit(source, machines, (d) => (d[machineId].id = 'unknown'));
      break;
    case 'orphan':
      source.files.set(doc('images/extra'), encode({}));
      break;
    case 'history':
      edit(source, history, (d) => (d.version = 2));
      break;
    case 'tag':
      edit(source, history, (d) => (d.sealed.tag = Buffer.alloc(8).toString('base64')));
      break;
    case 'extra-target':
      shadow.files.set(`${root}unexpected`, Buffer.alloc(0));
      break;
    case 'read-back':
      shadow.write.mockImplementationOnce(async (k) => {
        shadow.files.set(k, Buffer.from('torn'));
      });
      break;
    case 'source-drift': {
      const write = shadow.write.getMockImplementation()!;
      shadow.write.mockImplementationOnce(async (k, v) => {
        await write(k, v);
        edit(source, machines, (d) => (d[machineId].name += 'x'));
      });
      break;
    }
  }
  await expect(migrateAccount(source, shadow, opts)).rejects.toThrow();
  expect(shadow.files.has(meta)).toBe(false);
  expect(source.write).not.toHaveBeenCalled();
});

it('accepts an empty committed account without a machine registry', async () => {
  const source = memoryStore(),
    shadow = memoryStore();
  source.files.set(meta, encode({ createdAt: updatedAt, version: 2, cursor: 0, documents: 0 }));
  expect(await migrateAccount(source, shadow, options)).toMatchObject({ written: 1, documents: 0, verifiedRecords: 0 });
});

it('keeps a v2 conflict copy saved before an interrupted overwrite and detects newer source metadata', async () => {
  const { source, shadow } = fixture();
  const path = history.replace('/1-', '/2-');
  source.files.set(path, source.files.get(doc(sessionKey))!);
  await migrateAccount(source, shadow, options);
  expect(shadow.files.get(path.replace('.json', '.bin'))).toEqual(current);
  shadow.write.mockClear();
  edit(source, meta, (m) => m.cursor++);
  await expect(migrateAccount(source, shadow, options)).rejects.toThrow(/metadata differs/);
  expect(shadow.write).not.toHaveBeenCalled();
});

it('verifies v2 chunked bytes, an empty file and a tombstone against local fixtures via loopback', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mica-verify-'));
  const files = new Map([
    ['large', Buffer.alloc(300_003, 193)],
    ['empty', Buffer.alloc(0)],
  ]);
  const offsets: number[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    if (url.pathname !== '/v2/documents/chunk' || req.headers['x-mica-sync-token'] !== syncToken) {
      res.writeHead(401).end();
      return;
    }
    const key = url.searchParams.get('key')!,
      offset = Number(url.searchParams.get('offset'));
    const bytes = files.get(key);
    offsets.push(offset);
    res.end(
      JSON.stringify({
        key,
        offset,
        deleted: !bytes,
        version: 4,
        hash: bytes ? sha256Hex(bytes) : '',
        size: bytes?.length ?? 0,
        data: bytes?.subarray(offset, offset + Number(url.searchParams.get('length'))).toString('base64') ?? '',
      }),
    );
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    for (const [k, v] of files) await writeFile(join(directory, k), v);
    const keyFile = join(directory, 'keys');
    await writeFile(keyFile, 'large\nempty\ndeleted\n');
    const { port } = server.address() as { port: number };
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [fileURLToPath(new URL('./mica-verify.mjs', import.meta.url)), '--keys-file', keyFile, '--retries', '1'],
      {
        env: {
          MICA_HOME: directory,
          MICA_SYNC_SERVER: `http://127.0.0.1:${port}`,
          MICA_SYNC_TOKEN: password,
          MICA_SYNC_SPACE: space,
        },
      },
    );
    expect(stdout).toMatch(/一致 3，/);
    expect(offsets).toContain(256 * 1024);
  } finally {
    server.closeAllConnections();
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
});
