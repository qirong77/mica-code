/**
 * 会话存储的读取层：配置快照、历史与元信息。
 *
 * 桌面运行时（chat.js）与同端口 HTTP 服务（server/index.js）都从这里读会话，不各自拼
 * 路径或解析 JSON。这里只读，不持有 run 状态；写入、fork 与租约判定留在调用方。
 */
import { resolveMicaHome } from '@packages/mica-config/brand.js'
import { configDocument } from '@packages/mica-config/configStore.js'
import { sessionServiceEnabled } from '@packages/mica-config/sessionServiceConfig.js'
import { resolveDefaultChatMeta } from './chat-meta'
import { resolveModelProtocol, resolveProviderProtocol } from './chat-protocol'
import { projectSession, unavailableSession } from './session-projection.js'
import { createCloudSessionClient } from './cloud-session-client.js'
import { localSessionStore } from './local-session.js'
import { isValidSessionId } from './session-delete.js'

export { resolveMicaHome as micaHomeDir }
// Kept for cloud/legacy helper signatures; local session data is never read
// from this directory anymore.
export function sessionsDir() { return `${resolveMicaHome()}/sessions` }
export function sessionFile() { return null }

/**
 * The storage choice is shared by CLI, settings and the desktop host.  Do not
 * infer it from the environment here: mica-server can select the cloud store
 * through its persisted plugin settings.
 */
export function cloudSessionsEnabled() {
  return sessionServiceEnabled()
}

export function cloudSessionClient() {
  return createCloudSessionClient()
}

async function decodeCloudDetail(detail, getObject) {
  const { decodeCloudSession } = await import('@packages/mica-session/cloud-codec.js')
  return decodeCloudSession(detail, getObject)
}

export async function readCloudSnapshot(sessionId, client = cloudSessionClient(), decode = decodeCloudDetail) {
  const detail = await client.detail(sessionId)
  const raw = await decode(detail, (hash) => client.objectGet(hash))
  if (raw?.id !== sessionId) throw new Error('云会话服务返回了不匹配的会话')
  return raw
}

/** Select exactly one store; a cloud outage never falls through to disk. */
export function createChatSessionRead({ localRead, cloudClient, decode = decodeCloudDetail } = {}) {
  const readLocal = localRead ?? createLocalSessionReader()
  const inflight = new Map()
  return function read(sessionId) {
    if (!cloudClient && !cloudSessionsEnabled()) return readLocal(sessionId)
    if (inflight.has(sessionId)) return inflight.get(sessionId)
    const pending = Promise.resolve().then(async () => {
      const snapshot = await readCloudSnapshot(sessionId, cloudClient ?? cloudSessionClient(), decode)
      return projectSession(snapshot)
    }).finally(() => inflight.delete(sessionId))
    inflight.set(sessionId, pending)
    return pending
  }
}

/** Local share existence check. Cloud mode requires full workspace access. */
export function sessionExists(sessionId) {
  if (cloudSessionsEnabled()) return false
  const id = String(sessionId ?? '').trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) return false
  return !!localSessionStore().statSignature(id)
}

export function readMicaConfig() {
  // 配置是账号文档，不再是本机文件：宿主启动时已经 `loadConfig()`，这里读同一份内存快照。
  const document = configDocument()
  return {
    providers: Array.isArray(document.providers) ? document.providers : [],
    defaultModel: document.defaultModel || null
  }
}

export function readDefaultMeta() {
  return resolveDefaultChatMeta(readMicaConfig())
}

export function protocolForProviderId(providerId) {
  const { providers } = readMicaConfig()
  return resolveProviderProtocol(providers, providerId)
}

export function protocolForModelId(modelId) {
  const { providers } = readMicaConfig()
  return resolveModelProtocol(providers, modelId)
}

export function readSessionCwd(sessionId) {
  return isValidSessionId(sessionId) ? localSessionStore().metadata(sessionId)?.cwd ?? null : null
}

/** A history/meta/restore burst should project a given revision only once. */
export function createLocalSessionReader({ getStore = localSessionStore } = {}) {
  const cache = new Map()
  const maxBytes = 48 * 1024 * 1024
  return async function read(sessionId) {
    if (!isValidSessionId(sessionId)) return unavailableSession()
    try {
      const store = getStore()
      const metadata = store.metadata(sessionId)
      if (!metadata) return unavailableSession({ code: 'ENOENT' })
      const hit = cache.get(sessionId)
      if (hit?.signature === metadata.signature) return hit.value
      cache.delete(sessionId)
      const value = projectSession(store.load(sessionId))
      if (!value.error && metadata.sizeBytes <= maxBytes &&
          store.statSignature(sessionId) === metadata.signature) {
        cache.set(sessionId, { ...metadata, value })
        while (cache.size > 3 || [...cache.values()].reduce((sum, row) => sum + row.sizeBytes, 0) > maxBytes)
          cache.delete(cache.keys().next().value)
      }
      return value
    } catch (error) {
      return unavailableSession(error)
    }
  }
}
