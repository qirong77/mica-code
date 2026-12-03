import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCloudCompact } from './runCloudCompact.js';

const homes: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

describe('runCloudCompact', () => {
  it('uses detail, lease, compact without messageIds, then releases', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      const data = calls.length === 1 ? { revision: 7 } : calls.length === 2 ? { id: 'lease-1' } : { revision: 8 };
      return new Response(JSON.stringify({ ok: true, data }), { status: 200 });
    }) as unknown as typeof fetch;
    const result = await runCloudCompact({
      sessionId: 's-1',
      serviceUrl: 'https://cloud.example/',
      token: 'secret',
      fetchImpl,
    });
    expect(result).toMatchObject({ ok: true, sessionId: 's-1', mode: 'cloud' });
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
      '/v1/sessions/s-1',
      '/v1/sessions/s-1/lease',
      '/v1/sessions/s-1/compact',
      '/v1/sessions/s-1/lease',
    ]);
    expect(JSON.parse(String(calls[1]!.init?.body))).toEqual({ ownerId: expect.any(String) });
    expect(JSON.parse(String(calls[2]!.init?.body))).toEqual({ leaseId: 'lease-1', expectedRevision: 7 });
    expect(JSON.parse(String(calls[3]!.init?.body))).toEqual({ action: 'release', leaseId: 'lease-1' });
    expect(calls[2]!.init?.headers).toMatchObject({ authorization: 'Bearer secret' });
  });

  it('still rejects non-loopback HTTP for an explicit URL', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    await expect(runCloudCompact({ sessionId: 's', serviceUrl: 'http://cloud.example', fetchImpl })).rejects.toThrow(
      /HTTPS or loopback HTTP/,
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('uses a public HTTP mica-server URL directly and never sends plugin credentials', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mica-cloud-compact-'));
    homes.push(home);
    mkdirSync(join(home, 'plugin-settings'));
    writeFileSync(join(home, 'plugin-settings', 'mica-server.json'), JSON.stringify({
      serverUrl: 'http://sessions.example/install', machineName: 'My Mac', token: 'must-ignore'
    }));
    vi.stubEnv('MICA_HOME', home);
    vi.stubEnv('MICA_SESSION_SERVICE_URL', undefined);
    vi.stubEnv('MICA_SESSION_SERVICE_TOKEN', 'stale-env-token');
    const fetchImpl = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      const data = body.machineId ? body : body.ownerId ? { id: 'lease-1' } : { revision: body.expectedRevision ? 8 : 7 };
      return Response.json({ ok: true, data });
    });
    const result = await runCloudCompact({ sessionId: 's-1', fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(result).toMatchObject({ ok: true, sessionId: 's-1', mode: 'cloud', revision: 8 });
    expect(fetchImpl.mock.calls.map(([url, init]) => [String(url), init?.method])).toEqual([
      ['http://sessions.example/install/v1/machines/register', 'POST'],
      ['http://sessions.example/install/v1/sessions/s-1', 'GET'],
      ['http://sessions.example/install/v1/sessions/s-1/lease', 'POST'],
      ['http://sessions.example/install/v1/sessions/s-1/compact', 'POST'],
      ['http://sessions.example/install/v1/sessions/s-1/lease', 'POST'],
    ]);
    for (const [, init] of fetchImpl.mock.calls) expect(new Headers(init?.headers).has('authorization')).toBe(false);
  });
});
