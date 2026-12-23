import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSessionServer, type HttpServerOptions } from './server.js';
import { MICA_WIRE_HEADER, MICA_WIRE_VERSION, readSessionServiceJson } from './wireObfuscation.js';
import { openUserDatabase } from '../storage/connection.js';
import type { SessionRepository } from '../application/ports.js';

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));
const servers: ReturnType<typeof createSessionServer>[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

async function start(token = ''): Promise<{ base: string; database: Awaited<ReturnType<typeof openUserDatabase>> }> {
  const root = await mkdtemp(join(tmpdir(), 'mica-threads-http-'));
  roots.push(root);
  const database = await openUserDatabase(root, 'u');
  const options: HttpServerOptions = { threads: database.threads, token };
  const server = createSessionServer(
    { repository: database.sessions as unknown as SessionRepository, objects: { put: async () => ({ hash: '0'.repeat(64), size: 0 }), get: async () => null } },
    options,
  );
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('server did not bind');
  return { base: `http://127.0.0.1:${address.port}`, database };
}

const document = {
  version: 1,
  files: { 'thread.md': '# 云服务端数据性能优化\n\n## 要干什么\n优化\n', 'meta.json': '{"version":1}\n' },
};

function json(method: string, body: unknown): RequestInit {
  return { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
}

describe('thread documents HTTP API', () => {
  it('revalidates the complete list before wire encoding, even when id, revision and time repeat', async () => {
    const { base, database } = await start('test-token');
    const files = { ...document.files, 'records/a.md': 'a'.repeat(4096) };
    database.threads.listThreads = () => [{ id: 'demo', revision: 1, updatedAt: 42, document: { version: 1, files } }];
    const url = `${base}/v1/threads`;
    const headers = { authorization: 'Bearer test-token', [MICA_WIRE_HEADER]: MICA_WIRE_VERSION };
    const first = await fetch(url, { headers });
    const etag = first.headers.get('etag')!;
    expect(etag).toMatch(/^".+"$/);
    expect(first.headers.get('cache-control')).toBe('private, no-cache');
    expect(first.headers.get('x-mica-wire-encoding')).toBe('br');
    expect(await readSessionServiceJson(first)).toMatchObject({ data: { threads: [{ document: { files } }] } });

    const match = await fetch(url, { headers: { ...headers, 'if-none-match': `"other", W/${etag}` } });
    expect(match.status).toBe(304);
    expect(match.headers.get('etag')).toBe(etag);
    expect(match.headers.get('vary')).toBe(first.headers.get('vary'));
    expect(match.headers.get('cache-control')).toBe(first.headers.get('cache-control'));
    expect(match.headers.has('x-mica-wire-encoding')).toBe(false);
    expect(await match.text()).toBe('');
    expect((await fetch(url, { headers: { 'if-none-match': '*' } })).status).toBe(401);

    const plain = await fetch(url, { headers: { authorization: headers.authorization, 'if-none-match': etag } });
    expect(plain.status).toBe(200);
    expect(plain.headers.get('etag')).not.toBe(etag);
    expect(await plain.json()).toMatchObject({ data: { threads: [{ document: { files } }] } });

    files['records/a.md'] = 'b'.repeat(4096);
    const changed = await fetch(url, { headers: { ...headers, 'if-none-match': etag } });
    expect(changed.status).toBe(200);
    expect(changed.headers.get('etag')).not.toBe(etag);
    expect(await readSessionServiceJson(changed)).toMatchObject({ data: { threads: [{ document: { files } }] } });
  });

  it('lists, gets, creates, updates with expectedRevision and deletes thread documents', async () => {
    const { base } = await start();
    const empty = await fetch(`${base}/v1/threads`);
    expect(await empty.json()).toEqual({ ok: true, data: { threads: [] } });
    const headers = { 'if-none-match': empty.headers.get('etag')! };
    expect((await fetch(`${base}/v1/threads`, { headers })).status).toBe(304);

    const created = await fetch(`${base}/v1/threads/cloud-data-perf`, json('PUT', { document, expectedRevision: 0 }));
    expect(created.status).toBe(200);
    const createdBody = await created.json();
    expect(createdBody.data.revision).toBe(1);
    expect(createdBody.data.document).toEqual(document);

    const listed = await (await fetch(`${base}/v1/threads`, { headers })).json();
    expect(listed.data.threads.map((thread: { id: string }) => thread.id)).toEqual(['cloud-data-perf']);

    const fetched = await (await fetch(`${base}/v1/threads/cloud-data-perf`)).json();
    expect(fetched.data.thread.document.files['thread.md']).toContain('云服务端数据性能优化');

    const stale = await fetch(`${base}/v1/threads/cloud-data-perf`, json('PUT', { document, expectedRevision: 0 }));
    expect(stale.status).toBe(409);
    const conflict = await stale.json();
    expect(conflict.error.code).toBe('revision_conflict');
    expect(conflict.error.details).toEqual({ revision: 1 });

    const nextDocument = {
      version: 1,
      files: { ...document.files, 'records/2026-12-19-0915-abc123.md': '# 记录\n' },
    };
    const updated = await fetch(
      `${base}/v1/threads/cloud-data-perf`,
      json('PUT', { document: nextDocument, expectedRevision: 1 }),
    );
    expect((await updated.json()).data.revision).toBe(2);

    const badDelete = await fetch(`${base}/v1/threads/cloud-data-perf?expectedRevision=1`, { method: 'DELETE' });
    expect(badDelete.status).toBe(409);
    const deleted = await fetch(`${base}/v1/threads/cloud-data-perf?expectedRevision=2`, { method: 'DELETE' });
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ ok: true, data: { id: 'cloud-data-perf', deleted: true } });
    expect((await fetch(`${base}/v1/threads`, { headers })).status).toBe(304);
    const missing = await fetch(`${base}/v1/threads/cloud-data-perf`);
    expect(missing.status).toBe(404);
  });

  it('rejects malformed ids, documents and file paths', async () => {
    const { base } = await start();
    expect((await fetch(`${base}/v1/threads/Bad%20Id`)).status).toBe(422);
    expect((await fetch(`${base}/v1/threads/demo`, json('PUT', { document: { version: 2, files: {} } }))).status).toBe(422);
    expect(
      (await fetch(`${base}/v1/threads/demo`, json('PUT', { document: { version: 1, files: { '../x': 'a' } } }))).status,
    ).toBe(422);
    expect(
      (await fetch(`${base}/v1/threads/demo`, json('PUT', { document: { version: 1, files: { 'thread.md': 42 } } }))).status,
    ).toBe(422);
    expect((await fetch(`${base}/v1/threads/demo`, json('PUT', { document }))).status).toBe(200);
    expect((await fetch(`${base}/v1/threads/demo?expectedRevision=ok`, { method: 'DELETE' })).status).toBe(422);
  });
});
