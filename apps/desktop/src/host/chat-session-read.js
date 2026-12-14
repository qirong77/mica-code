/**
 * 会话存储的读取层：配置快照、历史与元信息。
 *
 * 桌面运行时（chat.js）与同端口 HTTP 服务（server/index.js）都从这里读会话，不各自拼
 * 路径或解析 JSON。这里只读，不持有 run 状态；写入、fork 与租约判定留在调用方。
 */
import { configDocument, readDefaultRole } from '@packages/mica-config/configStore.js'
import { sessionServiceConnection, sessionServiceEnabled } from '@packages/mica-config/sessionServiceConfig.js'
import { resolveDefaultChatMeta } from './chat-meta'
import { resolveModelProtocol, resolveProviderProtocol } from './chat-protocol'
import { projectSession, unavailableSession } from './session-projection.js'
import { createCloudSessionClient } from './cloud-session-client.js'
import { localSessionStore } from './local-session.js'
import { isValidSessionId } from './session-delete.js'
import { decodeCloudSession } from '@packages/mica-session/cloud-codec.js'

/**
 * The storage choice is shared by CLI, settings and the desktop host.  Do not
 * infer it from the environment here: mica-server can select the cloud store
 * through its persisted plugin settings.
 */
export function cloudSessionsEnabled() {
  return sessionServiceEnabled()
}

export function cloudSessionClient() {
  const connection = sessionServiceConnection()
  const key = JSON.stringify([connection.url, connection.machineName, connection.token])
  if (!cachedCloudClient || cachedCloudClientKey !== key) {
    cachedCloudClient = createCloudSessionClient()
    cachedCloudClientKey = key
  }
  return cachedCloudClient
}

let cachedCloudClient
let cachedCloudClientKey

function decodeCloudDetail(detail, getObject, options) {
  return decodeCloudSession(detail, getObject, options)
}

export async function readCloudSnapshot(sessionId, client = cloudSessionClient(), decode = decodeCloudDetail) {
  const detail = await client.detail(sessionId)
  const raw = await decode(detail, (hash) => client.objectGet(hash), { historyOnly: true })
  if (raw?.id !== sessionId) throw new Error('云会话服务返回了不匹配的会话')
  return raw
}

export function mergeServiceMeta(meta, serviceMeta, { preferProjectedContext = false } = {}) {
  if (!meta || !serviceMeta || typeof serviceMeta !== 'object') return meta
  const lastUsage = serviceMeta.lastUsage && typeof serviceMeta.lastUsage === 'object'
    ? serviceMeta.lastUsage
    : meta.lastUsage
  // 完整解码的快照带全部 provider 消息，能算出压缩之后新增的尾部；服务端的 meta
  // 只是近似值。轻量 history 只有 UI 行，不能拿它的空消息投影去盖服务端结果。
  const keepProjectedContext = Boolean(meta.contextUsage && preferProjectedContext)
  const projectedContext = keepProjectedContext
    ? {
        contextUsage: meta.contextUsage,
        ...(meta.contextWindowSize !== undefined
          ? { contextWindowSize: meta.contextWindowSize }
          : {}),
        ...(meta.lastUsage !== undefined ? { lastUsage: meta.lastUsage } : {}),
        ...(meta.cachedRate !== undefined ? { cachedRate: meta.cachedRate } : {})
      }
    : {}
  return {
    ...meta,
    ...projectedContext,
    ...(serviceMeta.providerId !== undefined ? { providerId: serviceMeta.providerId } : {}),
    ...(serviceMeta.model !== undefined ? { model: serviceMeta.model } : {}),
    ...(serviceMeta.effort !== undefined ? { effort: serviceMeta.effort } : {}),
    ...(serviceMeta.role !== undefined ? { role: serviceMeta.role } : {}),
    ...(serviceMeta.cwd !== undefined ? { cwd: serviceMeta.cwd } : {}),
    ...(serviceMeta.revision !== undefined ? { revision: serviceMeta.revision } : {}),
    ...(serviceMeta.turnState !== undefined ? { turnState: serviceMeta.turnState } : {}),
    ...(serviceMeta.updatedAt !== undefined ? { updatedAt: serviceMeta.updatedAt } : {}),
    ...(serviceMeta.awaitingInput !== undefined ? { awaitingInput: serviceMeta.awaitingInput } : {}),
    ...(serviceMeta.todoInput !== undefined ? { todoInput: serviceMeta.todoInput } : {}),
    ...(serviceMeta.contextUsage !== undefined && !keepProjectedContext
      ? { contextUsage: serviceMeta.contextUsage }
      : {}),
    ...(serviceMeta.contextWindowSize !== undefined && !keepProjectedContext
      ? { contextWindowSize: serviceMeta.contextWindowSize }
      : {}),
    ...(lastUsage !== undefined && !keepProjectedContext ? { lastUsage } : {}),
    ...(serviceMeta.messageCount !== undefined ? { messageCount: serviceMeta.messageCount } : {}),
    ...(lastUsage?.inputTokens > 0 && Number.isFinite(lastUsage.cachedInputTokens) && !keepProjectedContext
      ? { cachedRate: lastUsage.cachedInputTokens / lastUsage.inputTokens }
      : {})
  }
}

/**
 * Desktop first paint uses the service's conversation projection: it contains
 * visible rows and text parts with matching context accounting. Use the meta
 * endpoint separately if the server did not attach a consistent projection.
 */
export async function readCloudHistory(sessionId, client = cloudSessionClient(), decode = decodeCloudDetail) {
  const detail = client.history(sessionId).catch((error) => {
    if (error?.code !== 'not_found' || error?.message !== '云会话服务未实现该接口') throw error
    return client.detail(sessionId)
  })
  const [raw, serviceMeta] = await Promise.all([
    detail.then((row) => decode(row, (hash) => client.objectGet(hash), { historyOnly: true })),
    client.historyWithMeta
      ? detail.then((row) => row.serviceMeta?.id === sessionId && row.serviceMeta.revision === row.revision
        ? row.serviceMeta : client.meta(sessionId))
      : client.meta(sessionId)
  ])
  if (raw?.id !== sessionId) throw new Error('云会话服务返回了不匹配的会话')
  // 两个请求之间可能恰逢一次 checkpoint。正文只能与它自己的 revision 拼接实时尾部。
  raw.serviceMeta = Number.isSafeInteger(raw.revision)
    ? { ...serviceMeta, revision: raw.revision }
    : serviceMeta
  return raw
}

/** Select exactly one store; a cloud outage never falls through to disk. */
export function createChatSessionRead({
  localRead,
  cloudClient,
  decode = decodeCloudDetail,
  cacheTtlMs = 3_000
} = {}) {
  const readLocal = localRead ?? createLocalSessionReader()
  const inflight = new Map()
  const recent = new Map()
  const generations = new Map()
  function read(sessionId, revision) {
    if (!cloudClient && !cloudSessionsEnabled()) return readLocal(sessionId)
    if (inflight.has(sessionId)) return inflight.get(sessionId)
    const cached = recent.get(sessionId)
    if (
      cached && cached.expiresAt > Date.now() &&
      (revision === undefined || revision === cached.value.meta?.revision)
    ) return Promise.resolve(cached.value)
    recent.delete(sessionId)
    const generation = generations.get(sessionId) ?? 0
    let pending
    pending = Promise.resolve().then(async () => {
      const client = cloudClient ?? cloudSessionClient()
      const fullSnapshot = typeof client.history !== 'function'
      const snapshot = !fullSnapshot
        ? await readCloudHistory(sessionId, client, decode)
        : await readCloudSnapshot(sessionId, client, decode)
      const value = projectSession(snapshot)
      // 完整详情的本地投影带全部 provider 消息，能算出压缩之后新增的尾部；轻量
      // history 只有 UI 行，占用仍以服务端 meta 为准。
      value.meta = mergeServiceMeta(value.meta, snapshot.serviceMeta, {
        preferProjectedContext: fullSnapshot
      })
      if ((generations.get(sessionId) ?? 0) === generation && cacheTtlMs > 0 && !value.error) {
        recent.delete(sessionId)
        recent.set(sessionId, { expiresAt: Date.now() + cacheTtlMs, value })
        while (recent.size > 8) recent.delete(recent.keys().next().value)
      }
      return value
    }).finally(() => {
      if (inflight.get(sessionId) === pending) inflight.delete(sessionId)
    })
    inflight.set(sessionId, pending)
    return pending
  }
  read.invalidate = (sessionId) => {
    generations.set(sessionId, (generations.get(sessionId) ?? 0) + 1)
    recent.delete(sessionId)
    inflight.delete(sessionId)
  }
  return read
}

/** Local share existence check. Cloud mode requires full workspace access. */
export function sessionExists(sessionId) {
  if (cloudSessionsEnabled()) return false
  const id = String(sessionId ?? '').trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) return false
  return !!localSessionStore().statSignature(id)
}

export function readMicaConfig() {
  // providers / defaultModel 来自账号文档；默认 Role 是机器本地偏好，不能随云端配置同步。
  const document = configDocument()
  return {
    providers: Array.isArray(document.providers) ? document.providers : [],
    defaultModel: document.defaultModel || null,
    defaultRole: readDefaultRole()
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
