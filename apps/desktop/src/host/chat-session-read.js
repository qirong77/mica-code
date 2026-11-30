/**
 * 会话文件的读取层：路径约定、配置快照、历史与元信息。
 *
 * 桌面运行时（chat.js）与同端口 HTTP 服务（server/index.js）都从这里读会话，不各自拼
 * 路径或解析 JSON。这里只读，不持有 run 状态；写入、fork 与租约判定留在调用方。
 */
import { existsSync, readFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { resolveDefaultChatMeta } from './chat-meta'
import { resolveModelProtocol, resolveProviderProtocol } from './chat-protocol'
import { readTopLevelCwd } from './session-file-head'
import { projectSession } from './session-projection.js'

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

/**
 * 会话文件是否存在。分享链接的有效性用它判定（链接就是凭据，指向的会话不在就当没这条
 * 链接），所以这里只认「文件名合法 + 文件在」：id 里的 `/`、`..` 一律不成立。
 */
export function sessionExists(sessionId) {
  const id = String(sessionId ?? '').trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) return false
  return existsSync(join(sessionsDir(), `${id}.json`))
}

export function readMicaConfig() {
  try {
    const file = join(micaHomeDir(), 'config.json')
    if (!existsSync(file)) return { providers: [], defaultModel: null }
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    return {
      providers: Array.isArray(raw?.providers) ? raw.providers : [],
      defaultModel: raw?.defaultModel || null
    }
  } catch {
    return { providers: [], defaultModel: null }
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
