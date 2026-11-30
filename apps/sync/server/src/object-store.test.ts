import { sha256Hex } from '@packages/mica-sync/crypto.js';
import { expect, it, vi } from 'vitest';
import { importAccount } from '../../scripts/import-store.js';
import { createObjectSyncStore } from './object-store.js';
import { documentId, makeChange, makeRecord, type PutInput } from './store.js';
import { StorageError } from './store-client.js';

const account = 'a'.repeat(32);
const root = `accounts/${account}`;
const input: PutInput = {
  key: 'sessions/1.json',
  kind: 'session',
  hash: sha256Hex('a'),
  size: 1,
  updatedAt: '2026-01-01T12:00:00Z',
  machineId: '11111111-2222-4333-8444-555555555555',
  baseVersion: 0,
  bytes: Buffer.from('a'),
};
const metaKey = `${root}/meta.json`;
const logKey = `${root}/changes.jsonl`;
const encode = (object: unknown) => Buffer.from(`${JSON.stringify(object)}\n`);
function memory() {
  const files = new Map<string, Buffer>();
  return {
    files,
    read: vi.fn(async (key: string) => files.get(key) ?? null),
    write: vi.fn(async (key: string, value: Buffer) => {
      files.set(key, value);
    }),
    remove: vi.fn(async (key: string) => {
      files.delete(key);
    }),
    list: vi.fn(async (prefix: string) => [...files.keys()].filter((key) => key.startsWith(prefix))),
    checkNamespace: vi.fn(async () => {}),
  };
}

it('offline import verifies all 2700 rows before publishing; reruns reuse pages; runtime never reads v1', async () => {
  const client = memory();
  const v1 = encode({ version: 1, createdAt: input.updatedAt, cursor: 0 });
  client.files.set(metaKey, v1);
  const lines: string[] = [];
  for (let i = 0; i < 2700; i++) {
    const record = makeRecord({ ...input, key: `sessions/${i}.json` }, 1);
    client.files.set(`${root}/documents/${documentId(record.key)}.json`, encode(record));
    lines.push(JSON.stringify(makeChange(i + 1, record)));
  }
  const original = Buffer.from(`${lines.join('\r\n')}\r\n`);
  client.files.set(logKey, original);
  const api = createObjectSyncStore(client);
  await expect(api.status(account)).rejects.toThrow(/Migrate/);
  expect(client.write).not.toHaveBeenCalled();
  await expect(importAccount(client, account, 2699)).rejects.toThrow(/Expected cursor/);
  client.write.mockImplementation(async (key, value) => {
    if (key.endsWith('/changes/5.json')) throw new Error('interrupted');
    client.files.set(key, value);
  });
  await expect(importAccount(client, account, 2700)).rejects.toThrow(/interrupted/);
  expect(client.files.get(metaKey)).toEqual(v1);
  client.write.mockImplementation(async (key, value) => {
    client.files.set(key, value);
  });
  expect(await importAccount(client, account, 2700)).toMatchObject({
    cursor: 2700,
    documents: 2700,
    pages: 22,
    lastPageEntries: 12,
  });
  client.write.mockClear();
  await importAccount(client, account, 2700);
  expect(client.write).not.toHaveBeenCalled();
  expect(client.files.get(logKey)).toEqual(original);
  await expect(api.status(account)).rejects.toThrow(/Migrate/);
  // Model the shadow namespace once migration has published the v3 marker.
  client.files.set(metaKey, encode({ version: 3, cursor: 2700, documents: 2700, createdAt: input.updatedAt }));
  client.read.mockClear();
  expect(await api.status(account)).toEqual({ cursor: 2700, documents: 2700, machines: 0 });
  expect(client.read).not.toHaveBeenCalledWith(logKey);
  client.read.mockClear();
  await api.status(account);
  expect(client.read.mock.calls.map(([key]) => key)).toEqual([metaKey, `${root}/machines.json`]);
  expect(await api.listChanges(account, 126, 3)).toMatchObject({ nextCursor: 129, hasMore: true });
  expect(await api.putDocument(account, { ...input, key: 'new' })).toMatchObject({ version: 1 });
  expect(await api.listChanges(account, 2700, 10)).toMatchObject({
    entries: [{ cursor: 2701, key: 'new' }],
    hasMore: false,
  });
});

it('rejects missing metadata or pages and a malformed imported log; reading a fresh account creates no keys', async () => {
  const client = memory();
  const api = createObjectSyncStore(client);
  expect(await api.status(account)).toEqual({ cursor: 0, documents: 0, machines: 0 });
  expect(client.files.size).toBe(0);
  const record = makeRecord(input, 1);
  client.files.set(`${root}/documents/${documentId(input.key)}.json`, encode(record));
  await expect(api.status(account)).rejects.toThrow(/meta.json/);
  client.files.set(metaKey, encode({ version: 3, createdAt: input.updatedAt, cursor: 1, documents: 1 }));
  await expect(api.status(account)).rejects.toThrow(/changes\/0/);
  client.files.set(metaKey, encode({ version: 1, createdAt: input.updatedAt, cursor: 0 }));
  client.files.set(logKey, encode(makeChange(2, record)));
  await expect(importAccount(client, account)).rejects.toThrow(/cursor/);
  client.files.set(logKey, encode(makeChange(1, record)));
  client.files.set(`${root}/changes/0.json`, Buffer.from('[]'));
  await expect(importAccount(client, account)).rejects.toThrow(/verification failed/);
  expect(client.write).not.toHaveBeenCalled();
});

it.each(['document', 'page', 'cleanup', 'commit', 'lost-reply'] as const)(
  'recovers a large staged publication after %s failure',
  async (point) => {
    const client = memory();
    const api = createObjectSyncStore(client);
    await api.putDocument(account, input);
    const bytes = Buffer.alloc(90_000, 7);
    const edited = {
      ...input,
      hash: sha256Hex(bytes),
      size: bytes.length,
      bytes,
      baseVersion: 1,
    };
    const failingKey = {
      document: `${root}/documents/${documentId(input.key)}.json`,
      page: `${root}/changes/0.json`,
      cleanup: `${root}/content/${documentId(input.key)}/${input.hash}`,
      commit: metaKey,
      'lost-reply': metaKey,
    }[point];
    const fail = () => {
      throw new StorageError('storage failure');
    };
    client.write.mockImplementation(async (key, value) => {
      const isTarget = key === failingKey && (key !== metaKey || JSON.parse(value.toString()).cursor === 2);
      if (isTarget && point !== 'lost-reply' && point !== 'cleanup') fail();
      client.files.set(key, value);
      if (isTarget && point === 'lost-reply') fail();
    });
    if (point === 'cleanup')
      client.remove.mockImplementation(async (key) => {
        if (key === failingKey) fail();
      });
    await expect(api.putDocument(account, edited)).rejects.toThrow(/storage failure/);
    if (point !== 'lost-reply') await expect(api.status(account)).rejects.toThrow(/storage failure/);
    client.write.mockImplementation(async (key, value) => {
      client.files.set(key, value);
    });
    client.remove.mockImplementation(async (key) => {
      client.files.delete(key);
    });
    const restarted = createObjectSyncStore(client);
    expect(await restarted.putDocument(account, edited)).toEqual({ ok: true, version: 2, hash: edited.hash });
    expect(await restarted.status(account)).toEqual({ documents: 1, machines: 0, cursor: 2 });
    expect(await restarted.getDocument(account, input.key)).toMatchObject({
      header: { version: 2, hash: edited.hash },
      bytes,
    });
    expect((await restarted.listChanges(account, 0, 10)).entries.map((change) => change.cursor)).toEqual([1, 2]);
    expect(client.files.has(`${root}/staged.json`)).toBe(false);
    expect(await client.list(`${root}/content/`)).toHaveLength(1);
    expect(await restarted.putDocument(account, { ...input, baseVersion: 1 })).toMatchObject({
      ok: false,
      conflict: true,
    });
    await restarted.putDocument(account, {
      ...input,
      baseVersion: 2,
      deleted: true,
      bytes: undefined,
      size: 0,
      hash: '',
    });
    expect(await restarted.listChanges(account, 2, 10)).toMatchObject({ entries: [{ cursor: 3, deleted: true }] });
  },
);

it('a failed raw upload before its final write preserves the prior header and cursor', async () => {
  const client = memory();
  const api = createObjectSyncStore(client);
  await api.putDocument(account, input);
  const bytes = Buffer.from('replacement');
  const edited = { ...input, baseVersion: 1, bytes, size: bytes.length, hash: sha256Hex(bytes) };
  const path = `${root}/content/${documentId(input.key)}/${edited.hash}`;
  client.write.mockImplementation(async (key, value) => {
    if (key === path) {
      client.files.set(`${path}.partial`, bytes.subarray(0, 1));
      throw new StorageError('incomplete write');
    }
    client.files.set(key, value);
  });
  await expect(api.putDocument(account, edited)).rejects.toThrow('incomplete write');
  const restarted = createObjectSyncStore(client);
  expect(await restarted.getDocument(account, input.key)).toMatchObject({ header: { version: 1 }, bytes: input.bytes });
  expect(client.files.has(`${path}.partial`)).toBe(false);
  expect(await restarted.status(account)).toMatchObject({ cursor: 1, documents: 1 });
  expect(JSON.parse(client.files.get(metaKey)!.toString())).not.toHaveProperty('pending');
});

it('refuses to create a new account alongside encrypted accounts', async () => {
  const client = memory();
  client.files.set(metaKey, encode({ version: 2, cursor: 1, documents: 1, createdAt: input.updatedAt }));
  await expect(createObjectSyncStore(client).putDocument('b'.repeat(32), input)).rejects.toThrow(/Migrate/);
  expect(client.write).not.toHaveBeenCalled();
});
