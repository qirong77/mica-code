import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { networkProxySettings, setNetworkProxySettings } from '@packages/mica-common/networkProxy.js';
import { localSettingsPath, writeLocalSetting } from './localSettings.js';
import { NETWORK_PROXY_SETTING_KEY, readNetworkProxySettings, writeNetworkProxySettings } from './networkProxyStore.js';

let home: string;
let previousMicaHome: string | undefined;

beforeEach(() => {
  previousMicaHome = process.env.MICA_HOME;
  home = mkdtempSync(join(tmpdir(), 'mica-network-proxy-'));
  process.env.MICA_HOME = home;
  setNetworkProxySettings({ mode: 'off' });
});

afterEach(() => {
  setNetworkProxySettings({ mode: 'off' });
  if (previousMicaHome === undefined) delete process.env.MICA_HOME;
  else process.env.MICA_HOME = previousMicaHome;
  rmSync(home, { recursive: true, force: true });
});

describe('network proxy store', () => {
  it('defaults to off without creating a settings database', () => {
    expect(readNetworkProxySettings()).toEqual({ mode: 'off' });
    expect(networkProxySettings()).toEqual({ mode: 'off' });
  });

  it('persists manual and system settings locally and applies them immediately', () => {
    expect(writeNetworkProxySettings({ mode: 'manual', url: '127.0.0.1:17890' })).toEqual({
      mode: 'manual',
      url: 'http://127.0.0.1:17890',
    });
    expect(networkProxySettings()).toEqual({ mode: 'manual', url: 'http://127.0.0.1:17890' });

    setNetworkProxySettings({ mode: 'off' });
    expect(readNetworkProxySettings()).toEqual({ mode: 'manual', url: 'http://127.0.0.1:17890' });

    expect(writeNetworkProxySettings({ mode: 'system' })).toEqual({ mode: 'system' });
    expect(readNetworkProxySettings()).toEqual({ mode: 'system' });

    expect(writeNetworkProxySettings({ mode: 'off' })).toEqual({ mode: 'off' });
    expect(readNetworkProxySettings()).toEqual({ mode: 'off' });
  });

  it('rejects an invalid manual address without touching the stored setting', () => {
    writeNetworkProxySettings({ mode: 'manual', url: 'http://127.0.0.1:17890' });
    expect(() => writeNetworkProxySettings({ mode: 'manual', url: 'socks5://127.0.0.1:17890' })).toThrow();
    expect(readNetworkProxySettings()).toEqual({ mode: 'manual', url: 'http://127.0.0.1:17890' });
  });

  it('picks up a change written by another process', async () => {
    writeNetworkProxySettings({ mode: 'off' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    writeLocalSetting(NETWORK_PROXY_SETTING_KEY, { mode: 'system' }, undefined, localSettingsPath());
    expect(readNetworkProxySettings()).toEqual({ mode: 'system' });
  });
});
