import { ensureMachineIdentity } from '@packages/mica-config/index.js'
import { createDeviceClient, createSyncClient, deriveSpaceKeys, normalizeSyncServerUrl } from '@packages/mica-sync/index.js'
import { createFileSync } from './file-sync.js'
import { applyMachineNickname } from './machine-name.js'
import { createDeviceRegistry } from './device-registry.js'

const DEVICE_TICK_MS = 15_000
const missing = '在插件设置里填写服务器地址和密码后自动注册设备'
const messageOf = (error) => error?.message || String(error)

/** Files sync and device registration share credentials, but have no session execution path. */
export default function createLauncher(ctx) {
  let active = null
  let invalid = null
  let published = null
  let writing = Promise.resolve()
  let cleanup = Promise.resolve()
  let cachedAccount = null
  let machineId
  let nickname
  let disposed = false

  function applyNickname() {
    const wanted = ctx.settings?.get?.()?.machineName ?? ''
    if (wanted === nickname) return
    nickname = wanted
    try { applyMachineNickname(wanted) } catch { /* Display-only metadata must not stop sync. */ }
  }

  const keyOf = (current) => `${current.serverUrl}\n${current.keys.accountId}`

  function publish(state) {
    const signature = JSON.stringify(state ?? null)
    if (signature === published) return
    published = signature
    if (typeof ctx.writeData !== 'function') return
    writing = writing.then(() => ctx.writeData({ connectionState: state })).catch((error) => {
      ctx.health?.report({ issueKey: 'connection-state', level: 'error', message: messageOf(error) })
    })
  }

  function account() {
    const raw = ctx.settings.get()
    const password = raw.password?.trim()
    if (!password || !raw.serverUrl?.trim()) {
      cachedAccount = null
      return null
    }
    const serverUrl = normalizeSyncServerUrl(raw.serverUrl)
    if (cachedAccount?.serverUrl !== serverUrl || cachedAccount.password !== password)
      cachedAccount = { serverUrl, password, keys: deriveSpaceKeys(password, 'default') }
    return cachedAccount
  }

  const fileSync = createFileSync(ctx, account)

  function stop() {
    if (!active) return
    const retiring = active
    active = null
    const removal = retiring.devices.dispose({ unregister: true })
    cleanup = Promise.all([cleanup, removal]).then(() => {
      if (ctx.health?.read?.('unregister')) ctx.health.clear('unregister')
    }, (error) => {
      ctx.health?.report({ issueKey: 'unregister', level: 'error', message: `设备注销未确认。${messageOf(error)}` })
    })
  }

  function invalidate(key, text) {
    if (invalid?.key === key) return
    invalid = { key, text }
    publish({ text, tone: 'error' })
  }

  function reconcile() {
    if (disposed) return { identity: null, error: 'mica-cloud 插件已停用' }
    let current
    try {
      current = account()
    } catch (error) {
      stop()
      publish({ text: messageOf(error), tone: 'error' })
      return { identity: null, error: messageOf(error) }
    }
    if (!current) {
      stop()
      invalid = null
      publish({ text: '待填写服务器地址和密码', tone: 'warn' })
      return { identity: null, error: missing }
    }
    const key = keyOf(current)
    let identity
    try {
      machineId ??= ensureMachineIdentity().id
      identity = { machineId, serverUrl: current.serverUrl, accountId: current.keys.accountId }
    } catch (error) {
      stop()
      publish({ text: messageOf(error), tone: 'error' })
      return { identity: null, error: messageOf(error) }
    }
    if (invalid?.key === key) {
      stop()
      return { identity, error: invalid.text, key }
    }
    if (active && active.key !== key) stop()
    if (active) return { devices: active.devices, identity, key }
    try {
      const options = {
        serverUrl: current.serverUrl,
        token: current.keys.token,
        fetchImpl: async (url, init) => {
          const response = await fetch(url, init)
          if ((response.status === 401 || response.status === 403) && active?.key === key) {
            invalidate(key, '服务器拒绝了密码，请在插件设置中核对')
            stop()
          }
          return response
        }
      }
      const priorCleanup = cleanup
      const devices = createDeviceRegistry({
        machineId,
        client: createDeviceClient(options),
        name: () => applyMachineNickname(ctx.settings.get().machineName),
        verifyPassword: async (signal) => {
          await priorCleanup
          signal.throwIfAborted()
          await createSyncClient({ ...options, signal }).verifyPassword('combined')
        },
        isCurrent: () => !disposed && active?.key === key && invalid?.key !== key && account() === current
      })
      active = { key, devices }
      return { devices, identity, key }
    } catch (error) {
      publish({ text: messageOf(error), tone: 'error' })
      return { identity, error: messageOf(error) }
    }
  }

  const settingsTask = ctx.background.register({
    id: 'connection', every: 500, immediate: true,
    run: ({ signal }) => {
      if (disposed || signal.aborted) return
      applyNickname()
      fileSync.cancelIfChanged()
      reconcile()
    }
  })
  const deviceTask = ctx.background.register({
    id: 'devices', every: DEVICE_TICK_MS, immediate: true,
    run: async ({ signal }) => {
      if (disposed || signal.aborted) return
      const { devices, key } = reconcile()
      if (!devices) return
      try {
        await devices.tick(signal)
        if (invalid?.key !== key) publish('已注册')
      } catch (error) {
        if (error?.name === 'AbortError' || signal.aborted) return
        if (invalid?.key !== key) publish({ text: `设备注册失败：${messageOf(error)}`, tone: 'error' })
        throw error
      }
    }
  })

  return {
    async request(action, input = {}, { signal } = {}) {
      if (disposed) throw new Error('mica-cloud 插件已停用')
      signal?.throwIfAborted()
      if (action === 'syncNow' || action === 'status' || action === 'testConnection') return fileSync.request(action)
      if (action !== 'devices') throw new Error(`未知设备动作：${action}`)
      if (input && (typeof input !== 'object' || Array.isArray(input))) throw new TypeError('设备动作参数必须是对象')
      const { devices, identity, error } = reconcile()
      if (!devices) return { devices: [], error, identity }
      try {
        return { devices: await devices.list(signal), error: '' }
      } catch (cause) {
        return { devices: [], error: messageOf(cause) }
      }
    },
    async dispose() {
      disposed = true
      settingsTask.dispose()
      deviceTask.dispose()
      stop()
      cachedAccount = null
      await Promise.all([fileSync.dispose(), cleanup, writing])
    }
  }
}
