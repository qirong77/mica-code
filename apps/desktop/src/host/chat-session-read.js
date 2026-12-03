/**
 * 会话文件的读取层：路径约定、配置快照、历史与元信息。
 *
 * 桌面运行时（chat.js）与同端口 HTTP 服务（server/index.js）都从这里读会话，不各自拼
 * 路径或解析 JSON。这里只读，不持有 run 状态；写入、fork 与租约判定留在调用方。
 */
import { existsSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { configDocument } from '@packages/mica-config/configStore.js'
import { resolveDefaultChatMeta } from './chat-meta'
import { resolveModelProtocol, resolveProviderProtocol } from './chat-protocol'
import { readTopLevelCwd } from './session-file-head'
import { projectSession } from './session-projection.js'
import { createCloudSessionClient, isCloudSessionMode } from './cloud-session-client.js'

export function micaHomeDir() {
  return process.env.MICA_HOME || join(homedir(), '.mica')
}

export function sessionsDir() {
  const micaHome = process.env.MICA_HOME
  return micaHome ? join(micaHome, 'sessions') : join(homedir(), '.mica', 'sessions')
}

export function sessionFile(sessionId) {
  if (typeof sessionId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(sessionId)) return null
  return join(sessionsDir(), `${sessionId}.json`)
}

export { isCloudSessionMode as cloudSessionsEnabled }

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
  const inflight = new Map()
  return function read(sessionId) {
    if (!cloudClient && !isCloudSessionMode()) return localRead(sessionFile(sessionId))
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
  if (isCloudSessionMode()) return false
  const id = String(sessionId ?? '').trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) return false
  return existsSync(join(sessionsDir(), `${id}.json`))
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

/** Keep history and occupancy on the same file revision. This notification precedes the queued turn. */
export function readCommittedSession(sessionId) {
  const file = sessionFile(sessionId)
  if (file) {
    try {
      return projectSession(JSON.parse(readFileSync(file, 'utf8')))
    } catch { /* The session may have been removed. */ }
  }
  return { history: [], meta: null }
}

/** 只取 cwd 时先读文件头，读不到才退回整份解析。 */
export function readSessionCwd(sessionId) {
  const file = sessionFile(sessionId)
  if (!file || !existsSync(file)) return null
  return readTopLevelCwd(file) ?? readCommittedSession(sessionId).meta?.cwd ?? null
}
