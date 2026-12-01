import { budgetLabel } from './client.js';
import { normalizeSyncServerUrl } from './client.js';

export type DeviceRecord = {
  deviceId: string;
  machineId: string;
  name: string;
  platform: string;
  online: boolean;
  lastSeenAt: number;
};

export type DeviceClientOptions = {
  serverUrl: string;
  token: string;
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  timeoutMs?: number;
};

export class DeviceHttpError extends Error {
  constructor(readonly status: number, message: string, readonly payload?: unknown) {
    super(message);
    this.name = 'DeviceHttpError';
  }
}

export class DeviceTimeoutError extends DeviceHttpError {
  constructor(method: string, path: string, budget: number) {
    super(504, `中转服务器 ${budgetLabel(budget)}未响应（${method} ${path.split('?')[0]}）`);
    this.name = 'TimeoutError';
  }
}

export function createDeviceClient(options: DeviceClientOptions) {
  const base = normalizeSyncServerUrl(options.serverUrl);
  const doFetch = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 30_000;

  async function call<T>(path: string, init: RequestInit = {}, signal?: AbortSignal): Promise<T> {
    const controller = new AbortController();
    let expired = false;
    const timer = setTimeout(() => {
      expired = true;
      controller.abort();
    }, timeoutMs);
    const combined = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
    try {
      const response = await doFetch(`${base}${path}`, {
        ...init,
        redirect: 'error',
        signal: combined,
        headers: {
          accept: 'application/json',
          'x-mica-sync-token': options.token,
          ...(init.body ? { 'content-type': 'application/json' } : {}),
          ...init.headers,
        },
      });
      const text = await response.text();
      const payload = text ? (JSON.parse(text) as unknown) : {};
      if (!response.ok) {
        const message = typeof (payload as { error?: unknown }).error === 'string'
          ? (payload as { error: string }).error
          : `HTTP ${response.status}`;
        throw new DeviceHttpError(response.status, message, payload);
      }
      return payload as T;
    } catch (error) {
      if (expired && !signal?.aborted) throw new DeviceTimeoutError(init.method ?? 'GET', path, timeoutMs);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async registerDevice(input: {
      machineId: string;
      name: string;
      platform: string;
      registrationId?: string;
    }, signal?: AbortSignal): Promise<DeviceRecord> {
      const payload = await call<{ device: DeviceRecord }>('/v1/remote/devices', {
        method: 'POST',
        body: JSON.stringify(input),
      }, signal);
      return payload.device;
    },
    async unregisterDevice(machineId: string, registrationId: string): Promise<void> {
      const query = new URLSearchParams({ registrationId });
      await call(`/v1/remote/devices/${encodeURIComponent(machineId)}?${query}`, { method: 'DELETE' });
    },
    async listDevices(signal?: AbortSignal): Promise<DeviceRecord[]> {
      const payload = await call<{ devices: DeviceRecord[] }>('/v1/remote/devices', {}, signal);
      return payload.devices ?? [];
    },
  };
}

export type DeviceClient = ReturnType<typeof createDeviceClient>;
