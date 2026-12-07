import { expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountObjects } from '../application/account-objects.js';
import { StorageRepositoryAdapter } from '../application/storage-adapter.js';
import { ObjectStore, openUserDatabase } from '../storage/index.js';
import { createSessionServer } from './server.js';

async function fixture(run: (start: (token?: string) => Promise<ReturnTypeForRegistration>) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'mica-session-machines-'));
  const cleanup: Array<() => Promise<void>> = [];
  try {
    await run(async (token = '') => {
      const db = await openUserDatabase(root, 'test-user');
      const files = new AccountObjects(db.sessions, new ObjectStore(root, 'test-user'));
      const server = createSessionServer(
        { repository: new StorageRepositoryAdapter(db.sessions, files), objects: files },
        { machines: db.machines, token },
      );
      cleanup.push(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        db.close();
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Server did not bind');
      const register = async (machineId: unknown, machineName: unknown, runtimeUrl?: unknown) => {
        const response = await fetch(`http://127.0.0.1:${address.port}/v1/machines/register`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            machineId,
            machineName,
            ...(runtimeUrl === undefined ? {} : { runtimeUrl }),
          }),
        });
        return { status: response.status, body: await response.json() };
      };
      register.list = async () => {
        const response = await fetch(`http://127.0.0.1:${address.port}/v1/machines`);
        return { status: response.status, body: await response.json() };
      };
      return register;
    });
  } finally {
    await Promise.all(cleanup.map((close) => close()));
    await rm(root, { recursive: true, force: true });
  }
}

type ReturnTypeForRegistration = {
  (
    machineId: unknown,
    machineName: unknown,
    runtimeUrl?: unknown,
  ): Promise<{ status: number; body: unknown }>;
  list(): Promise<{ status: number; body: unknown }>;
};

it('persists unique names across SQLite connections; reconnect and failed rename are safe', async () => {
  await fixture(async (start) => {
    const register = await start();
    expect(await register('studio-id', '  Ｓtudio  ', 'http://127.0.0.1:8896')).toEqual({
      status: 200,
      body: {
        ok: true,
        data: {
          machineId: 'studio-id',
          machineName: 'Ｓtudio',
          runtimeUrl: 'http://127.0.0.1:8896',
        },
      },
    });
    const otherConnection = await start();
    // An idempotent reconnect without runtimeUrl keeps the known address.
    expect(await otherConnection('studio-id', 'Ｓtudio')).toEqual(await register('studio-id', 'Ｓtudio'));
    expect((await register('travel-id', 'Travel')).status).toBe(200);
    expect(await otherConnection('travel-id', 'STUDIO')).toMatchObject({
      status: 409,
      body: { ok: false, error: { code: 'machine_name_conflict' } },
    });
    expect((await register('third-id', 'travel')).status).toBe(409);
    expect((await register('travel-id', 'Laptop')).status).toBe(200);
    expect((await otherConnection('third-id', 'travel')).status).toBe(200);
    expect(await register.list()).toMatchObject({
      status: 200,
      body: {
        ok: true,
        data: {
          machines: expect.arrayContaining([
            expect.objectContaining({
              machineId: 'studio-id',
              machineName: 'Ｓtudio',
              runtimeUrl: 'http://127.0.0.1:8896',
            }),
          ]),
        },
      },
    });

    const results = await Promise.all([register('race-a', 'Shared'), otherConnection('race-b', 'ＳＨＡＲＥＤ')]);
    expect(results.map(({ status }) => status).sort()).toEqual([200, 409]);
  });
});

it('rejects invalid runtime URLs without replacing the registered address', async () => {
  await fixture(async (start) => {
    const register = await start();
    await register('studio-id', 'Studio', 'http://127.0.0.1:8896');
    for (const runtimeUrl of [
      'file:///tmp/runtime',
      'http://user:pass@127.0.0.1:8896',
      'http://127.0.0.1:8896/path',
      'http://127.0.0.1:8896/?query=1',
    ]) {
      expect(await register('studio-id', 'Studio', runtimeUrl)).toMatchObject({
        status: 422,
        body: { ok: false, error: { code: 'invalid_request' } },
      });
    }
    expect(await register('studio-id', 'Studio')).toMatchObject({
      status: 200,
      body: { ok: true, data: { runtimeUrl: 'http://127.0.0.1:8896' } },
    });
  });
});

it('rejects invalid names and IDs without changing the existing server access policy', async () => {
  await fixture(async (start) => {
    const register = await start();
    for (const [id, name] of [['bad id', 'Valid'], ['valid', '　 '], ['valid', 'a\0b'], ['valid', 'x'.repeat(101)]]) {
      expect(await register(id, name)).toMatchObject({
        status: 422,
        body: { ok: false, error: { code: 'invalid_request' } },
      });
    }
    expect(await (await start('existing-test-access-token'))('valid', 'Valid')).toMatchObject({
      status: 401,
      body: { ok: false, error: { code: 'unauthorized' } },
    });
  });
});
