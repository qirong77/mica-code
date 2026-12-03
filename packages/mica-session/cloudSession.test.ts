import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CloudSessionClient } from './cloudSession.js';

const homes: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

describe('CloudSessionClient', () => {
  it('uses a public HTTP mica-server URL without an authorization header', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mica-cloud-session-'));
    homes.push(home);
    mkdirSync(join(home, 'plugin-settings'));
    writeFileSync(join(home, 'plugin-settings', 'mica-server.json'), JSON.stringify({
      serverUrl: 'http://sessions.example/install', machineName: 'My Mac', token: 'must-ignore'
    }));
    vi.stubEnv('MICA_HOME', home);
    vi.stubEnv('MICA_SESSION_SERVICE_URL', undefined);
    vi.stubEnv('MICA_SESSION_SERVICE_TOKEN', 'stale-env-token');
    const transport = vi.fn(async (url: URL, init: RequestInit) => {
      if (url.pathname.endsWith('/machines/register')) {
        return Response.json({ ok: true, data: JSON.parse(String(init.body)) });
      }
      return Response.json({ ok: true, data: { session: { id: 's', revision: 0 }, messages: [] } });
    });
    await new CloudSessionClient(undefined, undefined, transport as unknown as typeof fetch).detail('s');
    expect(transport.mock.calls.map(([url]) => url.href)).toEqual([
      'http://sessions.example/install/v1/machines/register',
      'http://sessions.example/install/v1/sessions/s',
    ]);
    for (const [, init] of transport.mock.calls) expect(new Headers(init.headers).has('authorization')).toBe(false);
  });
});
