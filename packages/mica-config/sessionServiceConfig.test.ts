import { micaWireJsonResponse, readMicaWireRequestJson } from '../../apps/session-service/src/http/wireObfuscation.test-helper.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getSetting, resetSettingsTransport, setSettingsTransport } from './settingsClient.js';
import { seedLocalSettings } from './localSettings.js';
import {
  ensureSessionServiceRegistered,
  readSessionServiceSetting,
  resolveSessionServiceConfig,
  sessionServiceAuthHeaders,
  sessionServiceBaseUrl,
  sessionServiceChildEnv,
  writeSessionServiceSetting,
} from './sessionServiceConfig.js';
import { ensureMachineIdentity } from './machineIdentity.js';

const homes: string[] = [];

afterEach(() => {
  resetSettingsTransport();
  vi.unstubAllEnvs();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function configuredHome(values: Record<string, string>): string {
  const home = mkdtempSync(join(tmpdir(), 'mica-server-config-'));
  homes.push(home);
  mkdirSync(join(home, 'plugin-settings'));
  writeFileSync(join(home, 'plugin-settings', 'mica-server.json'), JSON.stringify(values));
  return home;
}

describe('Session Service selector', () => {
  it('sends the client build identity without changing authentication semantics', () => {
    const home = mkdtempSync(join(tmpdir(), 'mica-machine-headers-'));
    homes.push(home);
    vi.stubEnv('MICA_HOME', home);
    const machine = ensureMachineIdentity();
    vi.stubEnv('MICA_CLIENT_VERSION', 'mica-code/0.1.0+abc123');
    expect(sessionServiceAuthHeaders({ url: 'https://sessions.example', machineName: 'Mac' })).toEqual({
      'x-mica-client-version': 'mica-code/0.1.0+abc123',
      'x-mica-machine-id': machine.id,
    });
    expect(sessionServiceAuthHeaders({ url: 'https://sessions.example', token: 'secret' })).toEqual({
      authorization: 'Bearer secret',
      'x-mica-client-version': 'mica-code/0.1.0+abc123',
      'x-mica-machine-id': machine.id,
    });
  });

  it('prefers explicit URL and token, while plugin settings never provide credentials', () => {
    const home = configuredHome({ serverUrl: 'https://from-plugin.example', machineName: 'Mac', token: 'legacy' });
    vi.stubEnv('MICA_HOME', home);
    vi.stubEnv('MICA_SESSION_SERVICE_URL', 'https://explicit.example');
    vi.stubEnv('MICA_SESSION_SERVICE_TOKEN', 'explicit-token');
    expect(resolveSessionServiceConfig()).toEqual({ url: 'https://explicit.example', token: 'explicit-token' });

    vi.stubEnv('MICA_SESSION_SERVICE_URL', undefined);
    vi.stubEnv('MICA_SESSION_SERVICE_TOKEN', 'old-token');
    expect(resolveSessionServiceConfig()).toEqual({ url: 'https://from-plugin.example', machineName: 'Mac' });
    const childEnv = sessionServiceChildEnv();
    expect(childEnv.MICA_SESSION_SERVICE_URL).toBeUndefined();
    expect(childEnv.MICA_SESSION_SERVICE_TOKEN).toBeUndefined();
  });

  it.each([
    ['file:///tmp/sessions', /requires HTTPS or HTTP/],
    ['http://user:pass@sessions.example', /cannot contain credentials/],
    ['http://sessions.example?', /cannot contain credentials/],
    ['http://sessions.example#', /cannot contain credentials/],
  ] as const)('rejects an invalid plugin URL %s', (url, error) => {
    expect(() => sessionServiceBaseUrl({ url, machineName: 'Mac' })).toThrow(error);
  });

  it('treats an empty URL as local mode', () => {
    vi.stubEnv('MICA_SESSION_SERVICE_URL', undefined);
    const home = configuredHome({ serverUrl: '', machineName: 'Mac' });
    vi.stubEnv('MICA_HOME', home);
    expect(resolveSessionServiceConfig()).toEqual({ url: '', token: '' });
  });

  it('registers once before use, shares concurrent handshakes, and sends no bearer token', async () => {
    const home = configuredHome({
      serverUrl: 'https://sessions.example',
      machineName: 'My Mac',
    });
    vi.stubEnv('MICA_HOME', home);
    vi.stubEnv('MICA_SESSION_SERVICE_URL', undefined);
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = vi.fn(async (url: URL, init: RequestInit) => {
      calls.push({ url: String(url), init });
      return micaWireJsonResponse({ ok: true, data: { machineId: (await readMicaWireRequestJson(new Request(url, init))).machineId, machineName: 'My Mac' } });
    });
    const config = resolveSessionServiceConfig();
    await Promise.all([
      ensureSessionServiceRegistered(config, fetchImpl),
      ensureSessionServiceRegistered(config, fetchImpl),
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(calls[0]?.url).toBe('https://sessions.example/v1/machines/register');
    expect(new Headers(calls[0]?.init.headers).has('authorization')).toBe(false);
    expect(await readMicaWireRequestJson(new Request(calls[0]!.url, calls[0]!.init))).toMatchObject({
      machineName: 'My Mac',
    });
  });

  it('retries the idempotent machine registration after a transient failure', async () => {
    const home = configuredHome({ serverUrl: 'https://retry-register.example', machineName: 'Retry Register Mac' });
    vi.stubEnv('MICA_HOME', home);
    vi.stubEnv('MICA_SESSION_SERVICE_URL', undefined);
    let attempts = 0;
    const fetchImpl = vi.fn(async (url: URL, init: RequestInit) => {
      attempts += 1;
      if (attempts === 1) throw new TypeError('temporary network failure');
      const data = await readMicaWireRequestJson(new Request(url, init));
      return micaWireJsonResponse({ ok: true, data });
    });
    await expect(ensureSessionServiceRegistered(resolveSessionServiceConfig(), fetchImpl)).resolves.toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('does not select local storage when only machine registration transport fails', async () => {
    const home = configuredHome({ serverUrl: 'https://registration-outage.example', machineName: 'Outage Mac' });
    vi.stubEnv('MICA_HOME', home);
    vi.stubEnv('MICA_SESSION_SERVICE_URL', undefined);
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('temporary network failure');
    });
    await expect(ensureSessionServiceRegistered(resolveSessionServiceConfig(), fetchImpl)).resolves.toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('uses the last-known settings cache across a transient remote read failure', async () => {
    const home = configuredHome({ serverUrl: 'https://settings-cache.example', machineName: 'Cache Mac' });
    vi.stubEnv('MICA_HOME', home);
    vi.stubEnv('MICA_SESSION_SERVICE_URL', undefined);
    seedLocalSettings(home, { config: { providers: [], marker: 'cached' } });
    const fetchImpl = vi.fn(async (url: URL, init: RequestInit) => {
      if (url.pathname.endsWith('/machines/register')) {
        const data = await readMicaWireRequestJson(new Request(url, init));
        return micaWireJsonResponse({ ok: true, data });
      }
      throw new TypeError('temporary TLS failure');
    });
    setSettingsTransport(fetchImpl);
    await expect(getSetting('config')).resolves.toMatchObject({
      revision: 1,
      value: { providers: [], marker: 'cached' },
    });
    await expect(getSetting('prompt-controls')).resolves.toBeNull();
  });

  it('does not swallow a machine-name conflict or fall back to local mode', async () => {
    const home = configuredHome({ serverUrl: 'https://sessions.example', machineName: 'Taken' });
    vi.stubEnv('MICA_HOME', home);
    vi.stubEnv('MICA_SESSION_SERVICE_URL', undefined);
    const fetchImpl = vi.fn(async (_url: URL) => micaWireJsonResponse({ ok: false, error: { code: 'machine_name_conflict' } }, { status: 409 }));
    setSettingsTransport(fetchImpl);
    await expect(getSetting('config')).rejects.toThrow(/already in use/);
    expect(fetchImpl.mock.calls.map(([url]) => url.pathname)).toEqual(['/v1/machines/register']);
  });

  it('registers before settings requests and omits legacy auth on both routes', async () => {
    const home = configuredHome({ serverUrl: 'http://sessions.example/install', machineName: 'Mac', token: 'old' });
    vi.stubEnv('MICA_HOME', home);
    vi.stubEnv('MICA_SESSION_SERVICE_URL', undefined);
    vi.stubEnv('MICA_SESSION_SERVICE_TOKEN', 'stray-env-token');
    const transport = vi.fn(async (url: URL, init: RequestInit) => {
      expect(new Headers(init.headers).has('authorization')).toBe(false);
      const data = url.pathname.endsWith('/register')
        ? await readMicaWireRequestJson(new Request(url, init))
        : { key: url.pathname.split('/').at(-1), revision: 0, value: null };
      return micaWireJsonResponse({ ok: true, data });
    });
    setSettingsTransport(transport);
    await expect(Promise.all([getSetting('config'), getSetting('prompt-controls')])).resolves.toEqual([null, null]);
    expect(transport.mock.calls.map(([url]) => url.href)).toEqual([
      'http://sessions.example/install/v1/machines/register',
      'http://sessions.example/install/v1/settings/config',
      'http://sessions.example/install/v1/settings/prompt-controls',
    ]);
  });

  it('retries a transient settings read without replaying a write', async () => {
    const home = configuredHome({ serverUrl: 'https://retry-settings.example', machineName: 'Retry Mac' });
    vi.stubEnv('MICA_HOME', home);
    vi.stubEnv('MICA_SESSION_SERVICE_URL', undefined);
    let settingReads = 0;
    const transport = vi.fn(async (url: URL, init: RequestInit) => {
      if (url.pathname.endsWith('/register')) {
        const data = await readMicaWireRequestJson(new Request(url, init));
        return micaWireJsonResponse({ ok: true, data });
      }
      settingReads += 1;
      if (settingReads === 1) throw new TypeError('temporary network failure');
      return micaWireJsonResponse({
        ok: true,
        data: { key: 'config', revision: 0, value: null },
      });
    });
    setSettingsTransport(transport);

    await expect(getSetting('config')).resolves.toBeNull();
    expect(transport.mock.calls.map(([url]) => url.pathname)).toEqual([
      '/v1/machines/register',
      '/v1/settings/config',
      '/v1/settings/config',
    ]);
  });

  it('keeps the original target after a settings edit and rejects a child opening the new target', async () => {
    const home = configuredHome({ serverUrl: 'https://one.example', machineName: 'Mac' });
    vi.stubEnv('MICA_HOME', home);
    vi.stubEnv('MICA_SESSION_SERVICE_URL', undefined);
    vi.stubEnv('MICA_SESSION_SERVICE_EXPECTED_TARGET', undefined);
    vi.resetModules();
    const parent = await import('./sessionServiceConfig.js');
    parent.initializeSessionServiceConfig();
    writeFileSync(join(home, 'plugin-settings', 'mica-server.json'), JSON.stringify({ serverUrl: 'https://two.example', machineName: 'Mac' }));
    expect(parent.sessionServiceConfig().url).toBe('https://one.example');
    vi.stubEnv('MICA_SESSION_SERVICE_EXPECTED_TARGET', parent.sessionServiceChildEnv().MICA_SESSION_SERVICE_EXPECTED_TARGET);
    vi.resetModules();
    const child = await import('./sessionServiceConfig.js');
    expect(() => child.initializeSessionServiceConfig()).toThrow(/settings changed/);
  });

  it('detects a mica-server target edit without hot-switching the pinned backend', async () => {
    const home = configuredHome({ serverUrl: 'https://one.example', machineName: 'Mac' });
    vi.stubEnv('MICA_HOME', home);
    vi.stubEnv('MICA_SESSION_SERVICE_URL', undefined);
    vi.stubEnv('MICA_SESSION_SERVICE_EXPECTED_TARGET', JSON.stringify(['https://one.example', 'Mac']));
    vi.resetModules();
    const config = await import('./sessionServiceConfig.js');
    config.initializeSessionServiceConfig();
    expect(config.sessionServiceSettingsChanged()).toBe(false);

    writeFileSync(
      join(home, 'plugin-settings', 'mica-server.json'),
      JSON.stringify({ serverUrl: 'https://two.example', machineName: 'Mac' }),
    );
    expect(config.sessionServiceConfig().url).toBe('https://one.example');
    expect(config.sessionServiceSettingsChanged()).toBe(true);
  });

  it('does not treat a startup local fallback as a settings edit', async () => {
    const home = configuredHome({ serverUrl: 'https://unavailable.example', machineName: 'Mac' });
    vi.stubEnv('MICA_HOME', home);
    vi.stubEnv('MICA_SESSION_SERVICE_URL', undefined);
    vi.stubEnv('MICA_SESSION_SERVICE_EXPECTED_TARGET', undefined);
    vi.resetModules();
    const config = await import('./sessionServiceConfig.js');
    config.initializeSessionServiceConfig();
    config.fallbackSessionServiceToLocalForThisRun(new Error('offline'));

    expect(config.sessionServiceEnabled()).toBe(false);
    expect(config.sessionServiceSettingsChanged()).toBe(false);
  });

});

it('recognizes only the protocol rejection, including before wire negotiation', async () => {
  const url = 'https://example.test/';
  const error = { ok: false, error: { code: 'unsupported_wire_version' } };
  await expect(readSessionServiceSetting(url, 'projects', async () => Response.json(error, { status: 422 })))
    .rejects.toMatchObject(error.error);
  await expect(writeSessionServiceSetting(url, 'projects', {}, 1, async () => micaWireJsonResponse(error, { status: 422 })))
    .rejects.toMatchObject(error.error);
  await expect(readSessionServiceSetting(url, 'projects', async () => Response.json({ error: { code: 'invalid' } }, { status: 422 })))
    .rejects.toThrow('读取设置失败');
  await expect(readSessionServiceSetting(url, 'projects', async () => Response.json({ ok: true, data: { value: {} } })))
    .rejects.toThrow('连不上会话服务');
});
