import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  ConfigConflictError, ConfigNotLoadedError, configDocument, configRevision, flushConfigWrites,
  getConfig, isConfigLoaded, loadConfig, onConfigWriteError, reloadConfig, saveConfigDocument, updateConfig,
} from './configStore.js';
import defaults from './default.json';
import { writePromptControls } from './promptControls.js';
import { getSetting, putSetting, resetSettingsTransport, settingsServiceEnabled } from './settingsClient.js';
import { fakeSettings } from './settingsTestFixture.js';
import { micaWireJsonResponse } from '../../apps/session-service/src/http/wireObfuscation.test-helper.js';

let service: ReturnType<typeof fakeSettings>;
beforeEach(() => { service = fakeSettings(); });
afterEach(() => { resetSettingsTransport(); vi.unstubAllEnvs(); });

it('requires startup, loads both keys once and only persists defaults on first save', async () => {
  expect(isConfigLoaded()).toBe(false);
  expect(getConfig).toThrow(ConfigNotLoadedError);
  await Promise.all([loadConfig(), loadConfig()]);
  await loadConfig();
  expect(service.transport).toHaveBeenCalledTimes(2);
  expect(configDocument()).toEqual(defaults);
  expect(configRevision()).toBe(0);
  expect(service.rows.size).toBe(0);
  await saveConfigDocument(configDocument());
  expect(configRevision()).toBe(1);
  expect(service.rows.get('config')).toEqual({ value: defaults, revision: 1 });
});

it('rejects a stale CAS without changing either memory snapshot', async () => {
  await reloadConfig();
  const original = getConfig();
  const remote = { providers: [], label: 'remote' };
  await putSetting('config', remote, 0);
  const attempt = saveConfigDocument({ providers: [], label: 'local' });
  await expect(attempt).rejects.toBeInstanceOf(ConfigConflictError);
  await expect(attempt).rejects.toMatchObject({ revision: 1 });
  expect(configRevision()).toBe(0);
  expect(getConfig()).toEqual(original);
  expect(configDocument()).toEqual(defaults);
  await reloadConfig();
  expect(configDocument()).toEqual(remote);
});

it('tracks independent config and prompt-controls revisions', async () => {
  await reloadConfig();
  await writePromptControls({ version: 1, disabledPlugins: [], sections: {} });
  await saveConfigDocument({ providers: [] });
  await writePromptControls({ version: 1, disabledPlugins: ['notes'], sections: {} });
  expect(configRevision()).toBe(1);
  expect(service.rows.get('prompt-controls')?.revision).toBe(2);
});

it('coalesces updates into the latest document and keeps runtime fields out', async () => {
  await reloadConfig();
  updateConfig((c) => ({ ...c, one: 1 }));
  updateConfig((c) => ({ ...c, two: 2, model: 'runtime' }));
  expect(getConfig()).toMatchObject({ one: 1, two: 2, model: 'runtime' });
  await flushConfigWrites();
  expect(configRevision()).toBe(1);
  expect(service.rows.get('config')?.value).toEqual({ ...defaults, one: 1, two: 2 });
});

it('reports background errors to the observer and flush, without blocking later writes', async () => {
  await reloadConfig();
  const listener = vi.fn();
  const dispose = onConfigWriteError(listener);
  try {
    service.failNextWrite();
    updateConfig((c) => ({ ...c, failed: true }));
    await expect(flushConfigWrites()).rejects.toMatchObject({ status: 503, code: 'unavailable' });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(configRevision()).toBe(0);
    updateConfig((c) => ({ ...c, recovered: true }));
    await flushConfigWrites();
    expect(service.rows.get('config')?.value).toMatchObject({ failed: true, recovered: true });
  } finally { dispose(); }
});

it('keeps the previous snapshot when the service returns a terminal error', async () => {
  await reloadConfig();
  const before = getConfig();
  service.transport.mockResolvedValue(
    micaWireJsonResponse(
      { ok: false, error: { code: 'internal_error', message: 'connection refused' } },
      { status: 500 },
    ),
  );
  await expect(reloadConfig()).rejects.toThrow(/HTTP 500/);
  expect(getConfig()).toEqual(before);
});

it('falls back to the local settings file without a URL, and refuses non-loopback HTTP', async () => {
  vi.stubEnv('MICA_SESSION_SERVICE_URL', undefined);
  expect(settingsServiceEnabled()).toBe(false);
  // 没有服务地址 = 本机模式：同一份 key/revision 语义，存 $MICA_HOME/settings.sqlite3。
  await expect(getSetting('unwritten-key')).resolves.toBeNull();
  vi.stubEnv('MICA_SESSION_SERVICE_URL', 'http://example.test');
  await expect(getSetting('config')).rejects.toThrow(/HTTPS or loopback HTTP/);
  vi.stubEnv('MICA_SESSION_SERVICE_URL', 'https://example.test/install');
  await expect(getSetting('config')).resolves.toBeNull();
  const [url, init] = service.transport.mock.calls[0]!;
  expect(url.href).toBe('https://example.test/install/v1/settings/config');
  expect(new Headers(init.headers).get('authorization')).toBe('Bearer test-token');
  expect(init.redirect).toBe('error');
  expect(init.signal).toBeInstanceOf(AbortSignal);
});
