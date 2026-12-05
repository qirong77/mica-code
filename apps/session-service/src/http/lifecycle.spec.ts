import { it, expect } from 'bun:test';
import { mkdtemp, rm, stat, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openUserDatabase, ObjectStore } from '../storage/index.js';
import { AccountObjects } from '../application/account-objects.js';
import { StorageRepositoryAdapter } from '../application/storage-adapter.js';
import { createSessionServer } from './server.js';

it('real HTTP + SQLite + cloud CLI: delete last object only, keep ledger, plugin overrides and plain text', async () => {
  const root = await mkdtemp(join(tmpdir(), 'session-cut-'));
  const db = await openUserDatabase(root, 'account');
  const files = new AccountObjects(db.sessions, new ObjectStore(root, 'account'));
  const server = createSessionServer(
    { repository: new StorageRepositoryAdapter(db.sessions, files), objects: files },
    { pluginData: db.pluginData, token: '' },
  );
  try {
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw Error('no port');
    const base = `http://127.0.0.1:${addr.port}`;
    const post = async (path: string, value: unknown, method = 'POST') => {
      const res = await fetch(base + path, { method, body: JSON.stringify(value) });
      const data = await res.json();
      if (!res.ok) throw Error(`${path}: ${res.status} ${JSON.stringify(data)}`);
      return data.data;
    };
    const payload = Buffer.from('{"tool":"' + 'x'.repeat(80000) + '"}');
    const hash = (
      await (
        await fetch(base + '/v1/objects', {
          method: 'POST',
          headers: { 'content-type': 'text/plain' },
          body: payload,
        })
      ).json()
    ).data.hash;
    const objectFile = join(root, 'users', 'account', 'objects', hash.slice(0, 2), hash);
    expect(await readFile(objectFile)).toEqual(payload);
    for (const id of ['left', 'right']) {
      const path = '/v1/sessions/' + id;
      await post('/v1/sessions', { id });
      const leaseId = (await post(path + '/lease', { ownerId: id })).id;
      await post(path + '/append', { message: { id: `m-${id}`, role: 'assistant' }, leaseId, expectedRevision: 0 });
      await post(path + '/append', {
        messageId: `m-${id}`,
        part: { partType: 'text', inlinePayload: 'keep' },
        leaseId,
        expectedRevision: 1,
      });
      const part = await post(path + '/append', {
        messageId: `m-${id}`,
        part: { partType: 'tool_result', inlinePayload: payload.toString() },
        leaseId,
        expectedRevision: 2,
      });
      expect(part.objectHash).toBe(hash);
      expect(part.inlinePayload).toBeNull();
      await post(path + '/usage', { idempotencyKey: 'receipt', totalTokens: 123 });
      await post(path + '/usage', { idempotencyKey: 'receipt', totalTokens: 123 });
      await post(path + '/plugins/example/overrides', { expectedVersion: 0, value: { mode: 'brief' } }, 'PUT');
      const conflict = await fetch(base + path + '/compact', {
        method: 'POST',
        body: JSON.stringify({ expectedRevision: 2, leaseId }),
      });
      expect(conflict.status).toBe(409);
      await post(path + '/lease', { action: 'release', leaseId });
    }
    for (const [id, expected] of [
      ['left', 200],
      ['right', 404],
    ] as const) {
      const target = '/v1/sessions/' + id;
      const before = (await (await fetch(base + target)).json()).data;
      const lease = await post(target + '/lease', { ownerId: 'compact-test' });
      const compact = await post(target + '/compact', {
        leaseId: lease.id,
        expectedRevision: before.revision,
      });
      expect(compact.revision).toBeGreaterThan(before.revision);
      await post(target + '/lease', { action: 'release', leaseId: lease.id });
      const detail = (await (await fetch(base + target)).json()).data;
      expect(detail.messages[0].parts.map((p: { inlinePayload: string }) => p.inlinePayload)).toEqual(['keep']);
      expect(detail.usageEvents.map((u: { totalTokens: number }) => u.totalTokens)).toEqual([123]);
      expect((await db.pluginData.get(id, 'example', 'overrides')).value).toEqual({ mode: 'brief' });
      const read = await fetch(base + '/v1/objects/' + hash);
      expect(read.status).toBe(expected);
      if (expected === 200) expect(Buffer.from(await read.arrayBuffer())).toEqual(payload);
    }
    expect(
      await stat(objectFile).then(
        () => true,
        (err: NodeJS.ErrnoException) => err.code !== 'ENOENT',
      ),
    ).toBe(false);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});
