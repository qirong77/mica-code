import { createLegacySyncClient as createSyncClient } from '@packages/mica-sync/client.js';
import { documentId } from './store.js';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { deriveSpaceKeys, sha256Hex } from '@packages/mica-sync/crypto.js';
import { createSyncServer } from './server.js';
import * as uploadModule from './uploads.js';
import { createStoreClient, readStoreConfig } from './store-client.js';

const config = { url: 'https://store.test', token: 'test-token', namespace: 'mica-sync' };
const chunk = 256 * 1024;
const rangeSize = 1024 * 1024;
afterEach(() => vi.unstubAllGlobals());

// Model the agent's .partial pwrite and final rename, including missing ACKs.
// Non-Store requests go to the real Mica HTTP server.
function gateway() {
  const realFetch = globalThis.fetch;
  const objects = new Map<string, Buffer>();
  const writes: { offset: number; length: number }[] = [];
  const ranges: number[] = [];
  const fault = { retryChunk: false, corruptCommit: false, loseReceipt: false, truncateRange: false, unknown: false };
  const mock = async (url: string, init?: RequestInit) => {
    if (!url.startsWith(config.url)) return realFetch(url, init);
    const path = new URL(url);
    const base = `/store-api/${config.namespace}`;
    expect(path.pathname.startsWith(base)).toBe(true);
    const key = path.pathname.slice(base.length + 1);
    const headers = new Headers(init?.headers);
    if (headers.get('authorization') !== `Bearer ${config.token}`)
      return Response.json({ code: 'unauthorized' }, { status: 401 });
    if (fault.unknown) return Response.json({ code: 'unknown_namespace' }, { status: 404 });
    if (init?.method === 'DELETE') {
      objects.delete(key);
      return new Response(null, { status: 204 });
    }
    if (init?.method === 'PUT') {
      const bytes = Buffer.from(init.body as Uint8Array);
      expect(bytes.length).toBeLessThanOrEqual(chunk);
      if (!headers.has('x-chunk-offset')) {
        objects.set(key, bytes);
        return Response.json({ key, size: bytes.length, etag: 'v' }, { status: 201 });
      }
      const offset = Number(headers.get('x-chunk-offset'));
      const total = Number(headers.get('x-total-size'));
      writes.push({ offset, length: bytes.length });
      if (fault.retryChunk && offset === chunk) {
        fault.retryChunk = false;
        return Response.json({ code: 'upstream_down' }, { status: 503 });
      }
      const partial = objects.get(`${key}.partial`) ?? Buffer.alloc(total);
      objects.set(`${key}.partial`, partial);
      bytes.copy(partial, offset);
      const received = offset + bytes.length;
      if (received < total) return Response.json({ key, complete: false, received, total }, { status: 202 });
      if (fault.corruptCommit) {
        fault.corruptCommit = false;
        partial[1] ^= 255;
      }
      objects.set(key, partial);
      objects.delete(`${key}.partial`);
      if (fault.loseReceipt) {
        fault.loseReceipt = false;
        throw new Error('lost final ACK');
      }
      return Response.json({ key, complete: true, size: total, etag: 'v' }, { status: 201 });
    }
    if (!key) {
      const prefix = path.searchParams.get('prefix') ?? '';
      return Response.json({
        objects: [...objects.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })),
        nextCursor: '',
      });
    }
    const bytes = objects.get(key);
    if (!bytes) return Response.json({ code: 'not_found' }, { status: 404 });
    if (!bytes.length) return new Response(null, { headers: { 'content-length': '0', etag: 'v' } });
    const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(headers.get('range') ?? '')!;
    const first = Number(start),
      last = Math.min(Number(end), bytes.length - 1);
    expect(last - first + 1).toBeLessThanOrEqual(rangeSize);
    ranges.push(first);
    let slice = bytes.subarray(first, last + 1);
    if (fault.truncateRange) {
      fault.truncateRange = false;
      slice = slice.subarray(0, slice.length - 1);
    }
    return new Response(new Uint8Array(slice), {
      status: 206,
      headers: { etag: 'v', 'content-range': `bytes ${first}-${last}/${bytes.length}` },
    });
  };
  vi.stubGlobal('fetch', mock);
  return { fault, objects, ranges, writes };
}

it('requires complete Store configuration even when credentials are empty, preserves explicit self-hosted files', () => {
  const env = {
    MICA_SYNC_STORE_URL: config.url,
    MICA_SYNC_STORE_TOKEN: config.token,
    MICA_SYNC_STORE_NAMESPACE: config.namespace,
  };
  expect(readStoreConfig({ NODE_ENV: 'production' })).toBeUndefined();
  expect(readStoreConfig({ MICA_SYNC_STORAGE: 'file' })).toBeUndefined();
  expect(readStoreConfig(env)).toEqual(config);
  for (const invalid of [
    { ...env, MICA_SYNC_STORE_URL: 'http://store.test' },
    { MICA_SYNC_STORAGE: 'store' },
    { MICA_SYNC_STORE_TOKEN: '' },
    { ...env, MICA_SYNC_STORE_TOKEN: '' },
    { ...env, MICA_SYNC_STORAGE: 'file' },
    { ...env, MICA_SYNC_STORE_URL: `${config.url}/store-api` },
    { ...env, MICA_SYNC_STORE_NAMESPACE: '../bad' },
  ]) {
    expect(() => readStoreConfig(invalid)).toThrow(/MICA_SYNC/);
  }
});

it('retries nonfinal slices and short ranges, verifies a lost final ACK without replaying the last slice', async () => {
  const { writes, ranges, fault, objects } = gateway();
  const store = createStoreClient(config);
  const bytes = randomBytes(2 * rangeSize + 123);
  objects.set('test.partial', Buffer.alloc(bytes.length + 10));
  Object.assign(fault, { retryChunk: true, truncateRange: true, loseReceipt: true });
  await store.write('test', bytes);
  expect(writes.filter((w) => w.offset === chunk)).toHaveLength(2);
  expect(writes.at(-1)).toEqual({ offset: 2 * rangeSize, length: 123 });
  expect(writes.filter((w) => w.offset === 2 * rangeSize)).toHaveLength(1);
  expect(ranges).toEqual([0, 0, rangeSize, 2 * rangeSize]);
  expect((await store.read('test'))?.equals(bytes)).toBe(true);
  fault.corruptCommit = true;
  writes.length = 0;
  await store.write('test', bytes);
  expect(writes.filter((w) => w.offset === 0)).toHaveLength(2);
  expect(objects.get('test')?.equals(bytes)).toBe(true);
});

it('combined writes metadata and raw bytes through Store, isolates accounts, and refuses Store errors', async () => {
  const { fault, objects } = gateway();
  const dataDirectory = mkdtempSync(join(tmpdir(), 'store-api-test-'));
  const keys = deriveSpaceKeys('test-store-persist', 'default');
  const other = deriveSpaceKeys('other-store-account', 'default');
  writeFileSync(join(dataDirectory, 'authorized-accounts'), `${keys.accountId}\n${other.accountId}\n`);
  const { server } = createSyncServer({ legacyV2: true, dataDirectory, storeConfig: config });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    const call = (path: string, method = 'GET', body?: unknown, token = keys.token) =>
      fetch(`http://127.0.0.1:${address.port}${path}`, {
        method,
        headers: {
          'x-mica-sync-token': token,
          ...(Buffer.isBuffer(body) ? { 'content-type': 'application/octet-stream' } : {}),
        },
        body: Buffer.isBuffer(body) ? new Uint8Array(body) : JSON.stringify(body),
      });
    expect(await (await call('/health')).json()).toEqual({ ok: true, service: 'combined', auth: 'password' });
    const machine = { id: '11111111-2222-4333-8444-555555555555', name: 'remote', platform: 'darwin' };
    expect((await call('/v2/handshake', 'POST', machine)).status).toBe(200);
    const bytes = randomBytes(rangeSize + 5);
    const upload = {
      key: 'config.json',
      kind: 'config',
      size: bytes.length,
      hash: sha256Hex(bytes),
      baseVersion: 0,
      machineId: machine.id,
      updatedAt: new Date().toISOString(),
      parts: 2,
      partBytes: rangeSize,
    };
    const { uploadId } = await (await call('/v2/uploads', 'POST', upload)).json();
    const commit = `/v2/uploads/${uploadId}/commit`;
    expect((await call(commit, 'POST')).status).toBe(409);
    for (const [index, data] of [bytes.subarray(0, rangeSize), bytes.subarray(rangeSize)].entries()) {
      expect((await call(`/v2/uploads/${uploadId}/parts?index=${index}`, 'PUT', data)).status).toBe(200);
    }
    expect((await call(commit, 'POST', {}, other.token)).status).toBe(404);
    expect((await call(commit, 'POST')).status).toBe(200);
    expect(await (await call(commit, 'POST')).json()).toMatchObject({ ok: true, version: 1 });
    const scope = documentId(`${config.url}/${config.namespace}`);
    expect(readdirSync(join(dataDirectory, 'uploads-v2', scope, keys.accountId, uploadId)).sort()).toEqual([
      'meta.json',
      'receipt.json',
    ]);
    expect(readdirSync(dataDirectory).sort()).toEqual(['authorized-accounts', 'uploads-v2']);
    const rawKey = `accounts/${keys.accountId}/content/${documentId(upload.key)}/${upload.hash}`;
    expect(objects.get(rawKey)?.equals(bytes)).toBe(true);
    expect([...objects.keys()].sort()).toEqual([
      `accounts/${keys.accountId}/changes/0.json`,
      rawKey,
      expect.stringMatching(/\/documents\/[a-f0-9]{32}\.json$/),
      `accounts/${keys.accountId}/machines.json`,
      `accounts/${keys.accountId}/meta.json`,
    ]);
    expect(await (await call('/v2/documents/chunk?key=config.json&offset=7&length=67')).json()).toMatchObject({
      size: bytes.length,
      offset: 7,
      data: bytes.subarray(7, 74).toString('base64'),
    });
    expect(await (await call('/v1/status', 'GET', undefined, other.token)).json()).toMatchObject({
      documents: 0,
      cursor: 0,
      machines: 0,
    });
    const updates = await Promise.all(
      ['left', 'right'].map((hash) =>
        call('/v2/documents', 'PUT', {
          ...upload,
          baseVersion: 1,
          hash: sha256Hex(hash),
          size: Buffer.byteLength(hash),
          content: Buffer.from(hash).toString('base64'),
        }),
      ),
    );
    expect(updates.map((r) => r.status).sort()).toEqual([200, 409]);
    fault.unknown = true;
    for (const path of ['/health', '/v1/status', '/v2/documents?key=config.json', '/v2/changes'])
      expect((await call(path)).status).toBe(503);
    expect(existsSync(join(dataDirectory, 'accounts'))).toBe(false);
    fault.unknown = false;
    expect(await (await call('/v1/status')).json()).toMatchObject({ documents: 1, cursor: 2, machines: 1 });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dataDirectory, { recursive: true, force: true });
  }
});

it.each(['file', 'store'])('%s shares the receipt for overlapping commits of one upload', async (backend) => {
  if (backend === 'store') gateway();
  const keys = deriveSpaceKeys('concurrent-upload-password', 'default');
  const other = deriveSpaceKeys('independent-upload-password', 'default');
  const directory = mkdtempSync(join(tmpdir(), 'mica-upload-retry-'));
  writeFileSync(join(directory, 'authorized-accounts'), `${keys.accountId}\n${other.accountId}\n`);
  const uploads = uploadModule.createUploadManager({ directory: join(directory, 'uploads-v2') });
  const collect = vi.spyOn(uploads, 'collect');
  const factory = vi.spyOn(uploadModule, 'createUploadManager').mockReturnValueOnce(uploads);
  const { server, store } = createSyncServer({ legacyV2: true,
    dataDirectory: directory,
    storeConfig: backend === 'store' ? config : undefined,
  });
  factory.mockRestore();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const publish = store.putDocument.bind(store);
  const calls = vi.spyOn(store, 'putDocument').mockImplementationOnce(async (id, input) => {
    entered.resolve();
    await release.promise;
    return publish(id, input);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    const call = async (path: string, method = 'GET', body?: unknown, token = keys.token) => {
      const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
        method,
        headers: {
          'x-mica-sync-token': token,
          ...(Buffer.isBuffer(body) ? { 'content-type': 'application/octet-stream' } : {}),
        },
        body: Buffer.isBuffer(body) ? new Uint8Array(body) : JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    };
    const {
      body: { uploadId },
    } = await call('/v2/uploads', 'POST', {
      key: 'config.json',
      kind: 'config',
      hash: sha256Hex('cipher'),
      size: 6,
      updatedAt: new Date().toISOString(),
      machineId: '11111111-2222-4333-8444-555555555555',
      baseVersion: 0,
      parts: 2,
      partBytes: 3,
    });
    for (const [index, data] of [Buffer.from('cip'), Buffer.from('her')].entries()) {
      expect((await call(`/v2/uploads/${uploadId}/parts?index=${index}`, 'PUT', data)).status).toBe(200);
    }
    const commit = () => call(`/v2/uploads/${uploadId}/commit`, 'POST');
    const first = commit();
    await entered.promise;
    const arrival = once(server, 'request');
    const duplicate = commit();
    await arrival;
    // The second HTTP handler has run while the first publication is blocked.
    expect((await call('/v1/status', 'GET', undefined, other.token)).status).toBe(200);
    expect((await call('/v1/remote/devices')).status).toBe(200);
    release.resolve();
    const receipt = { status: 200, body: { ok: true, version: 1, hash: sha256Hex('cipher') } };
    expect(await Promise.all([first, duplicate])).toEqual([receipt, receipt]);
    expect(await commit()).toEqual(receipt);
    expect(collect).toHaveBeenCalledTimes(1);
    expect(calls).toHaveBeenCalledTimes(1);
    expect((await call('/v1/status')).body).toMatchObject({ cursor: 1, documents: 1 });
    expect((await call('/v2/changes')).body.entries).toHaveLength(1);
  } finally {
    release.resolve();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  }
});

it.each(['file', 'store'])(
  '%s serves verified session and attachment bytes through the public v2 client',
  async (backend) => {
    const gatewayState = backend === 'store' ? gateway() : null;
    const directory = mkdtempSync(join(tmpdir(), 'mica-v2-roundtrip-'));
    const keys = deriveSpaceKeys('roundtrip-test-account', 'default');
    writeFileSync(join(directory, 'authorized-accounts'), `${keys.accountId}\n`);
    const { server } = createSyncServer({ legacyV2: true, dataDirectory: directory, storeConfig: gatewayState ? config : undefined });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('no port');
      const client = createSyncClient({ serverUrl: `http://127.0.0.1:${address.port}`, token: keys.token });
      await client.verifyPassword('combined');
      for (const [key, kind, bytes] of [
        ['sessions/a.json', 'session', Buffer.from('{ "name": "测试" }\r\n')],
        ['assets/file.bin', 'asset', randomBytes(775 * 1024 + 13)],
        ['assets/empty.bin', 'asset', Buffer.alloc(0)],
      ] as const) {
        const hash = sha256Hex(bytes);
        const upload = {
          key,
          kind,
          hash,
          size: bytes.length,
          updatedAt: '2026-01-01T00:00:00Z',
          baseVersion: 0,
          machineId: '11111111-2222-4333-8444-555555555555',
          content: bytes.toString('base64'),
        };
        expect(await client.pushDocument(upload)).toEqual({ ok: true, version: 1, hash });
        expect(await client.pushDocument(upload)).toEqual({ ok: true, version: 1, hash });
        expect(await client.getDocument(key)).toMatchObject({ hash, content: bytes.toString('base64'), version: 1 });
        const path = `accounts/${keys.accountId}/content/${documentId(key)}/${hash}`;
        const stored = gatewayState ? gatewayState.objects.get(path) : readFileSync(join(directory, path));
        expect(stored?.equals(bytes)).toBe(true);
        expect(
          await client.deleteDocument({
            ...upload,
            hash: '',
            size: 0,
            baseVersion: 1,
            content: undefined,
            deleted: true,
          }),
        ).toEqual({ ok: true, version: 2, hash: '' });
        expect(await client.getDocument(key)).toMatchObject({ version: 2, deleted: true });
      }
      expect((await client.listChanges(0)).entries).toHaveLength(6);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(directory, { recursive: true, force: true });
    }
  },
);
