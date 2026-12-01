import { randomUUID } from 'node:crypto'

const REGISTRATION_REFRESH_MS = 15_000

/** Maintains only this machine's registry entry; it does not open a session channel. */
export function createDeviceRegistry({ machineId, name, client, verifyPassword, isCurrent = () => true }) {
  const registrationId = randomUUID()
  const stop = new AbortController()
  let registration = null
  let registeredAt = -Infinity
  let attemptedRegistration = false

  function assertActive(signal) {
    stop.signal.throwIfAborted()
    signal?.throwIfAborted()
    if (!isCurrent()) throw new Error('设备注册设置已变更')
  }

  async function register(signal, force = false) {
    assertActive(signal)
    if (!force && Date.now() - registeredAt < REGISTRATION_REFRESH_MS) return
    registration ??= (async () => {
      await verifyPassword(stop.signal)
      assertActive(signal)
      attemptedRegistration = true
      const record = await client.registerDevice({
        machineId,
        name: String(name() || machineId),
        platform: process.platform,
        registrationId
      }, stop.signal)
      assertActive(signal)
      if (record?.deviceId !== machineId) throw new Error('服务未确认本机设备注册')
      registeredAt = Date.now()
    })().catch((error) => {
      registeredAt = -Infinity
      throw error
    }).finally(() => {
      registration = null
    })
    return registration
  }

  return {
    async tick(signal) {
      await register(signal)
    },
    async list(signal) {
      await register(signal)
      assertActive(signal)
      const devices = await client.listDevices(signal)
      return devices.filter((device) => device?.deviceId !== machineId)
    },
    async dispose({ unregister = false } = {}) {
      if (stop.signal.aborted) return
      stop.abort()
      await Promise.resolve(registration).catch(() => {})
      if (unregister && attemptedRegistration) await client.unregisterDevice(machineId, registrationId).catch(() => {})
    }
  }
}
