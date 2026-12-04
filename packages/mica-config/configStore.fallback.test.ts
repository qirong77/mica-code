import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const homes: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function pluginHome(values: Record<string, string> | undefined): string {
  const home = mkdtempSync(join(tmpdir(), 'mica-session-fallback-'));
  homes.push(home);
  if (values) {
    mkdirSync(join(home, 'plugin-settings'));
    writeFileSync(join(home, 'plugin-settings', 'mica-server.json'), JSON.stringify(values));
  }
  vi.stubEnv('MICA_HOME', home);
  vi.stubEnv('MICA_SESSION_SERVICE_URL', undefined);
  vi.stubEnv('MICA_SESSION_SERVICE_TOKEN', undefined);
  vi.stubEnv('MICA_SESSION_SERVICE_EXPECTED_TARGET', undefined);
  vi.resetModules();
  return home;
}

/** 一台不认 wire 协议、也不登记的旧服务：注册直接回 422。 */
async function bootWithUnavailableService() {
  const sessionConfig = await import('./sessionServiceConfig.js');
  const settingsClient = await import('./settingsClient.js');
  const fetchImpl = vi.fn(async (_url: URL, _init: RequestInit) =>
    new Response(JSON.stringify({ ok: false, error: { code: 'invalid_request' } }), {
      status: 422,
      headers: { 'content-type': 'application/json' },
    }));
  settingsClient.setSettingsTransport(fetchImpl);
  sessionConfig.initializeSessionServiceConfig();
  return { sessionConfig, settingsClient, fetchImpl };
}

it('falls back to local settings and sessions when Session Service is unavailable at startup', async () => {
  pluginHome({ serverUrl: 'https://sessions.example', machineName: 'My Mac' });
  const { sessionConfig, settingsClient, fetchImpl } = await bootWithUnavailableService();

  const configStore = await import('./configStore.js');
  const loaded = await configStore.loadConfigWithSessionServiceFallback();

  expect(loaded.fallback).toMatchObject({
    remoteUrl: 'https://sessions.example',
    reason: expect.stringContaining('HTTP 422'),
  });
  expect(sessionConfig.sessionServiceConfig()).toEqual({ url: '', token: '' });
  expect(settingsClient.settingsServiceEnabled()).toBe(false);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(fetchImpl.mock.calls[0]?.[0]).toMatchObject({ pathname: '/v1/machines/register' });
  expect(sessionConfig.sessionServiceLocalFallback()).toMatchObject({ remoteUrl: 'https://sessions.example' });
});

it('hands child processes an explicit local target so agents still start after falling back', async () => {
  pluginHome({ serverUrl: 'https://sessions.example', machineName: 'My Mac' });
  const { sessionConfig } = await bootWithUnavailableService();
  const configStore = await import('./configStore.js');
  await configStore.loadConfigWithSessionServiceFallback();

  const childEnv = sessionConfig.sessionServiceChildEnv();
  // 只留 EXPECTED_TARGET 不够：子进程会从插件设置里重新读出远程地址，目标校验当场失败。
  expect(childEnv.MICA_SESSION_SERVICE_URL).toBe('');
  expect(childEnv.MICA_SESSION_SERVICE_EXPECTED_TARGET).toBe('["",null,false]');

  vi.stubEnv('MICA_SESSION_SERVICE_URL', childEnv.MICA_SESSION_SERVICE_URL);
  vi.stubEnv('MICA_SESSION_SERVICE_EXPECTED_TARGET', childEnv.MICA_SESSION_SERVICE_EXPECTED_TARGET);
  vi.resetModules();
  const child = await import('./sessionServiceConfig.js');
  expect(() => child.initializeSessionServiceConfig()).not.toThrow();
  expect(child.sessionServiceEnabled()).toBe(false);
});

it('keeps failing loudly when the URL comes from an explicit environment override', async () => {
  pluginHome(undefined);
  vi.stubEnv('MICA_SESSION_SERVICE_URL', 'https://explicit.example');
  const { settingsClient } = await bootWithUnavailableService();

  const configStore = await import('./configStore.js');
  await expect(configStore.loadConfigWithSessionServiceFallback()).rejects.toThrow(/HTTP 422/);
  expect(settingsClient.settingsServiceEnabled()).toBe(true);
});
