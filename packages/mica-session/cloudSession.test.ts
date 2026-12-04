import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CloudSessionClient, CloudSessionStore } from './cloudSession.js';

const homes: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

describe('CloudSessionClient', () => {
  it('uses a public HTTP mica-server URL without an authorization header', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mica-session-service-'));
    homes.push(home);
    mkdirSync(join(home, 'plugin-settings'));
    writeFileSync(
      join(home, 'plugin-settings', 'mica-server.json'),
      JSON.stringify({
        serverUrl: 'http://sessions.example/install',
        machineName: 'My Mac',
        token: 'must-ignore',
      }),
    );
    vi.stubEnv('MICA_HOME', home);
    vi.stubEnv('MICA_SESSION_SERVICE_URL', undefined);
    vi.stubEnv('MICA_SESSION_SERVICE_TOKEN', 'stale-env-token');
    const transport = vi.fn(async (url: URL, init: RequestInit) => {
      if (url.pathname.endsWith('/machines/register')) {
        return Response.json({ ok: true, data: JSON.parse(String(init.body)) });
      }
      if (init.method === 'DELETE') return Response.json({ ok: true, data: { deleted: true } });
      return Response.json({ ok: true, data: { session: { id: 's', revision: 0 }, messages: [] } });
    });
    const client = new CloudSessionClient(undefined, undefined, transport as unknown as typeof fetch);
    await client.detail('s');
    await client.delete('s', 4, 'lease-1');
    expect(transport.mock.calls.map(([url]) => url.href)).toEqual([
      'http://sessions.example/install/v1/machines/register',
      'http://sessions.example/install/v1/sessions/s',
      'http://sessions.example/install/v1/sessions/s',
    ]);
    expect(transport.mock.calls[2]?.[1]).toMatchObject({
      method: 'DELETE',
      body: JSON.stringify({ expectedRevision: 4, leaseId: 'lease-1' }),
    });
    for (const [, init] of transport.mock.calls) expect(new Headers(init.headers).has('authorization')).toBe(false);
  });

  it('deletes a discarded cloud draft before releasing its lease', async () => {
    const client = {
      create: vi.fn(async () => 1),
      lease: vi.fn(async () => 'lease-1'),
      delete: vi.fn(async () => {}),
      release: vi.fn(async () => {}),
    };
    const store = new CloudSessionStore(client as unknown as CloudSessionClient);
    const lease = await store.acquire('draft', {
      version: 1,
      id: 'draft',
      title: 'Untitled session',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      cwd: '/',
      turnState: 'completed',
      snapshot: {} as never,
    });
    expect(lease).not.toBeNull();
    expect(store.delete('draft')).toBe(true);
    await store.release(lease!);
    expect(client.delete).toHaveBeenCalledWith('draft', 1, 'lease-1');
    expect(client.release).toHaveBeenCalledWith('draft', 'lease-1');
  });

  it('retries a failed draft deletion on the next lease instead of losing the tombstone', async () => {
    const client = {
      create: vi.fn(async () => 1),
      lease: vi.fn().mockResolvedValueOnce('lease-1').mockResolvedValueOnce('lease-2'),
      delete: vi.fn().mockRejectedValueOnce(new Error('network')).mockResolvedValueOnce(undefined),
      release: vi.fn(async () => {}),
    };
    const store = new CloudSessionStore(client as unknown as CloudSessionClient);
    const draft = {
      version: 1 as const,
      id: 'draft',
      title: 'Untitled session',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      cwd: '/',
      turnState: 'completed' as const,
      snapshot: {} as never,
    };
    const first = await store.acquire('draft', draft);
    expect(first).not.toBeNull();
    expect(store.delete('draft')).toBe(true);
    await expect(store.release(first!)).rejects.toThrow('network');

    const second = await store.acquire('draft');
    expect(second).not.toBeNull();
    await store.release(second!);
    expect(client.delete).toHaveBeenCalledTimes(2);
    expect(client.delete).toHaveBeenLastCalledWith('draft', 1, 'lease-2');
  });
});
