import { afterEach, describe, expect, it, vi } from 'vitest';
import { micaWireJsonResponse } from '../../apps/session-service/src/http/wireObfuscation.test-helper.js';
import createWeb from './web.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

function context(values: Record<string, string>) {
  return {
    pluginId: 'mica-server',
    pluginVersion: '1.0.0',
    paths: { config: '/tmp/mica', data: '/tmp/mica/plugin-data/mica-server' },
    settings: { get: () => values },
    catalog: [],
  };
}

describe('mica-server composer machine catalog', () => {
  it('reads the account machine registry and exposes reachable runtime addresses', async () => {
    const fetchSpy = vi.fn(async () =>
      micaWireJsonResponse({
        ok: true,
        data: {
          machines: [
            { machineId: 'machine-a', machineName: 'Studio', runtimeUrl: 'http://127.0.0.1:8896' },
            { machineId: 'machine-b', machineName: 'Travel', runtimeUrl: 'http://127.0.0.1:8897' },
          ],
        },
      }),
    );
    vi.stubGlobal('fetch', fetchSpy);
    const handler = createWeb(
      context({
        serverUrl: 'http://127.0.0.1:9877',
        machineName: 'Studio',
        runtimeUrl: 'http://127.0.0.1:8896',
      }),
    );
    const result = await handler.queries.machines!({}, { signal: new AbortController().signal });
    expect(result).toEqual({
      configured: true,
      currentMachineName: 'Studio',
      currentRuntimeUrl: 'http://127.0.0.1:8896',
      machines: [
        { value: 'Studio', label: 'Studio', machineId: 'machine-a', runtimeUrl: 'http://127.0.0.1:8896' },
        { value: 'Travel', label: 'Travel', machineId: 'machine-b', runtimeUrl: 'http://127.0.0.1:8897' },
      ],
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('does not contact a service before an address is configured', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const handler = createWeb(context({ serverUrl: '', machineName: 'Studio' }));
    await expect(
      handler.queries.machines!({}, { signal: new AbortController().signal }),
    ).resolves.toEqual({
      configured: false,
      currentMachineName: 'Studio',
      currentRuntimeUrl: '',
      machines: [],
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
