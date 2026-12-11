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
      const register = async (machineId: unknown, machineName: unknown, previousIds?: unknown) => {
        const response = await fetch(`http://127.0.0.1:${address.port}/v1/machines/register`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ machineId, machineName, previousIds }),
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
    previousIds?: unknown,
  ): Promise<{ status: number; body: unknown }>;
  list(): Promise<{ status: number; body: unknown }>;
};

it('persists unique names across SQLite connections; reconnect and failed rename are safe', async () => {
  await fixture(async (start) => {
    const register = await start();
    expect(await register('studio-id', '  Ｓtudio  ')).toEqual({
      status: 200,
      body: {
        ok: true,
        data: {
          machineId: 'studio-id',
          machineName: 'Ｓtudio',
          previousIds: [],
        },
      },
    });
    const otherConnection = await start();
    expect(await otherConnection('studio-id', 'Ｓtudio')).toEqual(await register('studio-id', 'Ｓtudio'));
    expect((await register('travel-id', 'Travel')).status).toBe(200);
    expect(await otherConnection('travel-id', 'STUDIO')).toMatchObject({
      status: 409,
      body: { ok: false, error: { code: 'machine_name_conflict' } },
    });
    expect((await register('third-id', 'travel')).status).toBe(409);
    expect((await register('travel-id', 'Laptop')).status).toBe(200);
    expect(
      await register('studio-id', 'Studio', [
        '11111111-1111-4111-8111-111111111111',
        '11111111-1111-4111-8111-111111111111',
      ]),
    ).toMatchObject({
      status: 200,
      body: {
        data: {
          machineId: 'studio-id',
          previousIds: ['11111111-1111-4111-8111-111111111111'],
        },
      },
    });
    expect((await otherConnection('third-id', 'travel')).status).toBe(200);
    const listed = await register.list();
    expect(
      (listed.body as { data: { machines: Array<Record<string, unknown>> } }).data.machines
        .find((machine) => machine.machineId === 'studio-id'),
    ).toMatchObject({ machineName: 'Studio' });

    const results = await Promise.all([register('race-a', 'Shared'), otherConnection('race-b', 'ＳＨＡＲＥＤ')]);
    expect(results.map(({ status }) => status).sort()).toEqual([200, 409]);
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
