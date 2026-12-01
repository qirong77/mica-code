export type RegisteredDevice = {
  deviceId: string;
  machineId: string;
  name: string;
  platform: string;
  lastSeenAt: number;
};

export type DeviceRegistryOptions = {
  deviceOfflineMs?: number;
  now?: () => number;
};

const badRequest = (message: string) => Object.assign(new Error(message), { status: 400 });

export function createDeviceRegistry(options: DeviceRegistryOptions = {}) {
  const now = options.now ?? Date.now;
  const offlineMs = options.deviceOfflineMs ?? 45_000;
  type StoredDevice = RegisteredDevice & { registrationId?: string };
  const devices = new Map<string, Map<string, StoredDevice>>();

  function deviceMap(accountId: string) {
    let map = devices.get(accountId);
    if (!map) {
      map = new Map();
      devices.set(accountId, map);
    }
    return map;
  }

  function publicDevice(device: StoredDevice) {
    const { registrationId: _registrationId, ...record } = device;
    return { ...record, online: now() - record.lastSeenAt <= offlineMs };
  }

  return {
    registerDevice(accountId: string, input: { machineId: string; name: string; platform: string; registrationId?: string }) {
      const machineId = String(input.machineId ?? '').trim();
      if (!machineId) throw badRequest('missing machineId');
      const id = machineId.slice(0, 128);
      const registrationId = input.registrationId;
      if (registrationId !== undefined && (!registrationId.trim() || registrationId.length > 128))
        throw badRequest('invalid registrationId');
      const map = deviceMap(accountId);
      const previous = map.get(id);
      if (previous?.registrationId && !registrationId)
        throw Object.assign(new Error('registrationId required for this device'), { status: 409 });
      const record: StoredDevice = {
        registrationId,
        deviceId: id,
        machineId: id,
        name: String(input.name ?? '').slice(0, 120) || id,
        platform: String(input.platform ?? '').slice(0, 40),
        lastSeenAt: now(),
      };
      map.set(id, record);
      return publicDevice(record);
    },
    touchDevice(accountId: string, deviceId: string) {
      const device = deviceMap(accountId).get(deviceId);
      if (!device) return false;
      device.lastSeenAt = now();
      return true;
    },
    unregisterDevice(accountId: string, machineId: string, registrationId?: string) {
      const map = deviceMap(accountId);
      if (map.get(machineId)?.registrationId !== registrationId) return;
      map.delete(machineId);
    },
    listDevices(accountId: string) {
      return [...deviceMap(accountId).values()]
        .map(publicDevice)
        .sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
    },
    sweep(at = now()) {
      let removed = 0;
      for (const map of devices.values()) {
        for (const [id, device] of map) {
          if (at - device.lastSeenAt > 7 * 24 * 60 * 60 * 1000) {
            map.delete(id);
            removed += 1;
          }
        }
      }
      return removed;
    },
  };
}

export type DeviceRegistry = ReturnType<typeof createDeviceRegistry>;
