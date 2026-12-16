import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bypassProxyHost,
  micaFetch,
  normalizeNetworkProxySettings,
  normalizeNetworkProxyUrl,
  parseScutilProxyOutput,
  readEnvironmentProxyUrl,
  resolveNetworkProxyForUrl,
  setNetworkProxySettings,
  setNodeNetworkProxyFetch,
  setSystemProxyDetector,
} from './networkProxy.js';

afterEach(() => {
  setNetworkProxySettings({ mode: 'off' });
  setNodeNetworkProxyFetch(undefined);
  setSystemProxyDetector(undefined);
  vi.restoreAllMocks();
});

describe('network proxy settings', () => {
  it('defaults to off and drops url outside manual mode', () => {
    expect(normalizeNetworkProxySettings(undefined)).toEqual({ mode: 'off' });
    expect(normalizeNetworkProxySettings({ mode: 'system', url: 'http://127.0.0.1:17890' })).toEqual({
      mode: 'system',
    });
    expect(normalizeNetworkProxySettings({ mode: 'nope' })).toEqual({ mode: 'off' });
  });

  it('normalizes manual addresses to http(s) host:port and rejects socks', () => {
    expect(normalizeNetworkProxyUrl('http://127.0.0.1:17890/')).toBe('http://127.0.0.1:17890');
    expect(normalizeNetworkProxyUrl('127.0.0.1:17890')).toBe('http://127.0.0.1:17890');
    expect(normalizeNetworkProxyUrl('https://proxy.example.com:8443/path')).toBe('https://proxy.example.com:8443');
    expect(() => normalizeNetworkProxyUrl('socks5://127.0.0.1:17890')).toThrow();
    expect(() => normalizeNetworkProxyUrl('')).toThrow();
    expect(() => normalizeNetworkProxySettings({ mode: 'manual' })).toThrow();
  });

  it('bypasses local and private hosts only', () => {
    for (const host of [
      'localhost',
      '127.0.0.1',
      '127.0.0.2',
      '::1',
      '10.1.2.3',
      '192.168.1.5',
      '172.16.0.1',
      '172.31.255.255',
      'printer.local',
      'api.localhost',
    ]) {
      expect(bypassProxyHost(host)).toBe(true);
    }
    for (const host of ['example.com', '172.32.0.1', '8.8.8.8', 'qirong77.com']) {
      expect(bypassProxyHost(host)).toBe(false);
    }
  });
});

describe('system proxy discovery', () => {
  const scutil = `<dictionary> {
  HTTPEnable : 1
  HTTPPort : 17890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 17890
  HTTPSProxy : 127.0.0.1
  ProxyAutoConfigEnable : 0
  SOCKSEnable : 0
}`;

  it('parses scutil --proxy into an HTTP proxy url, ignoring socks-only setups', () => {
    expect(parseScutilProxyOutput(scutil)).toBe('http://127.0.0.1:17890');
    expect(
      parseScutilProxyOutput(
        '<dictionary> {\n  HTTPEnable : 0\n  HTTPSEnable : 0\n  SOCKSEnable : 1\n  SOCKSProxy : 127.0.0.1\n  SOCKSPort : 17890\n}',
      ),
    ).toBeNull();
    expect(parseScutilProxyOutput('<dictionary> {\n  HTTPEnable : 0\n}')).toBeNull();
  });

  it('reads HTTP(S)_PROXY from the environment and rejects socks', () => {
    expect(readEnvironmentProxyUrl({ HTTPS_PROXY: 'http://127.0.0.1:17890' })).toBe('http://127.0.0.1:17890');
    expect(readEnvironmentProxyUrl({ http_proxy: '127.0.0.1:7890' })).toBe('http://127.0.0.1:7890');
    expect(readEnvironmentProxyUrl({ ALL_PROXY: 'socks5://127.0.0.1:17890' })).toBeNull();
    expect(readEnvironmentProxyUrl({})).toBeNull();
  });
});

describe('resolveNetworkProxyForUrl', () => {
  it('returns null when proxy is off', () => {
    expect(resolveNetworkProxyForUrl('https://qirong77.com/sessions/')).toBeNull();
  });

  it('uses the manual url for remote targets and never for local ones', () => {
    setNetworkProxySettings({ mode: 'manual', url: 'http://127.0.0.1:17890' });
    expect(resolveNetworkProxyForUrl('https://qirong77.com/sessions/')).toBe('http://127.0.0.1:17890');
    expect(resolveNetworkProxyForUrl('http://127.0.0.1:8787/api/health')).toBeNull();
    expect(resolveNetworkProxyForUrl('http://192.168.1.5:8787/')).toBeNull();
    expect(resolveNetworkProxyForUrl('not a url')).toBeNull();
  });

  it('follows the detected system proxy in system mode', () => {
    setNetworkProxySettings({ mode: 'system' });
    setSystemProxyDetector(() => 'http://127.0.0.1:17890');
    expect(resolveNetworkProxyForUrl('https://qirong77.com/sessions/')).toBe('http://127.0.0.1:17890');
    setSystemProxyDetector(() => null);
    expect(resolveNetworkProxyForUrl('https://qirong77.com/sessions/')).toBeNull();
  });
});

describe('micaFetch', () => {
  it('is the plain global fetch when proxy is off', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok'));
    const nodeProxy = vi.fn();
    setNodeNetworkProxyFetch(nodeProxy);
    const response = await micaFetch('https://example.com/path');
    expect(await response.text()).toBe('ok');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(nodeProxy).not.toHaveBeenCalled();
  });

  it('routes remote targets through the registered node proxy implementation in manual mode', async () => {
    setNetworkProxySettings({ mode: 'manual', url: 'http://127.0.0.1:17890' });
    const globalSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('direct'));
    const nodeProxy = vi.fn(
      async (_input: Parameters<typeof fetch>[0], _init: Parameters<typeof fetch>[1], _proxy: string) =>
        new Response('proxied'),
    );
    setNodeNetworkProxyFetch(nodeProxy);
    const response = await micaFetch('https://example.com/stream', { method: 'POST' });
    expect(await response.text()).toBe('proxied');
    expect(nodeProxy).toHaveBeenCalledTimes(1);
    expect(nodeProxy.mock.calls[0]?.[2]).toBe('http://127.0.0.1:17890');
    expect(globalSpy).not.toHaveBeenCalled();
  });

  it('still connects directly for loopback targets in manual mode', async () => {
    setNetworkProxySettings({ mode: 'manual', url: 'http://127.0.0.1:17890' });
    const globalSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('local'));
    const nodeProxy = vi.fn();
    setNodeNetworkProxyFetch(nodeProxy);
    const response = await micaFetch('http://127.0.0.1:8787/api/health');
    expect(await response.text()).toBe('local');
    expect(globalSpy).toHaveBeenCalledTimes(1);
    expect(nodeProxy).not.toHaveBeenCalled();
  });
});
