import { randomUUID } from 'node:crypto'

export class CloudSessionServiceError extends Error {
  constructor(message, status = 0, code = 'request_failed') {
    super(message)
    this.name = 'CloudSessionServiceError'
    this.status = status
    this.code = code
  }
}

export function isCloudSessionMode(env = process.env) {
  return env.MICA_SESSION_SERVICE_URL !== undefined
}

function query(values) {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(values)) {
    if (value != null && value !== '') params.set(key, String(value))
  }
  return params.size ? `?${params}` : ''
}

function sessionPath(id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(id))
    throw new Error('无效的会话 ID')
  return `v1/sessions/${encodeURIComponent(id)}`
}

/** Host only. Do not send service credentials or raw provider errors to the renderer. */
export function createCloudSessionClient({
  url = process.env.MICA_SESSION_SERVICE_URL,
  token = process.env.MICA_SESSION_SERVICE_TOKEN || '',
  timeoutMs = 10_000,
  fetchImpl = globalThis.fetch
} = {}) {
  let base
  try { base = new URL(url) } catch { throw new Error('MICA_SESSION_SERVICE_URL 无效') }
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(base.hostname)
  if ((base.protocol !== 'https:' && !(base.protocol === 'http:' && loopback)) ||
      base.username || base.password || base.search || base.hash)
    throw new Error('MICA_SESSION_SERVICE_URL 必须使用 HTTPS 或回环 HTTP，且不能带凭据、查询参数或片段')
  if (!base.pathname.endsWith('/')) base.pathname += '/'

  async function request(path, { method = 'GET', body, bytes = false, signal } = {}) {
    const timeout = AbortSignal.timeout(timeoutMs)
    const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout
    try {
      const response = await fetchImpl(new URL(path, base), {
        method, signal: deadline, redirect: 'error',
        headers: {
          accept: bytes ? '*/*' : 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(body !== undefined ? { 'content-type': 'application/json' } : {})
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {})
      })
      if (response.ok && bytes) return new Uint8Array(await response.arrayBuffer())
      const value = await response.json().catch((error) => {
        if (deadline.aborted) throw error
        return null
      })
      if (!response.ok) {
        const code = value?.error?.code
        const message = code === 'not_found' && value?.error?.message === 'Route not found'
          ? '云会话服务未实现该接口'
          : ({ 401: '云会话认证失败', 404: '找不到这条会话或对象', 409: '云会话版本或租约冲突，请刷新后重试' })[response.status]
            || `云会话请求失败（HTTP ${response.status}）`
        throw new CloudSessionServiceError(message, response.status, code)
      }
      if (value?.ok !== true || (!Object.hasOwn(value, 'data') && path !== 'health'))
        throw new CloudSessionServiceError('云会话服务返回无效响应', response.status, 'invalid_response')
      return path === 'health' ? value : value.data
    } catch (error) {
      if (error instanceof CloudSessionServiceError) throw error
      if (timeout.aborted) throw new CloudSessionServiceError('云会话请求超时', 0, 'timeout')
      if (signal?.aborted) throw signal.reason
      throw new CloudSessionServiceError('无法连接云会话服务', 0, 'network_error')
    }
  }

  const detail = (id, options) => request(sessionPath(id), options)
  async function revisionOf(id) {
    const data = await detail(id)
    const revision = data?.revision
    if (!Number.isSafeInteger(revision) || revision < 0)
      throw new CloudSessionServiceError('云会话服务返回无效版本', 0, 'invalid_response')
    return revision
  }

  async function mutate(id, method, suffix, body = {}) {
    const path = sessionPath(id)
    const expectedRevision = await revisionOf(id)
    const lease = await request(`${path}/lease`, { method: 'POST', body: { ownerId: `desktop-${randomUUID()}` } })
    const leaseId = lease?.id
    if (typeof leaseId !== 'string' || !leaseId)
      throw new CloudSessionServiceError('云会话服务返回无效租约', 0, 'invalid_response')
    try {
      return await request(`${path}${suffix}`, { method, body: { ...body, expectedRevision, leaseId } })
    } finally {
      await request(`${path}/lease`, { method: 'POST', body: { action: 'release', leaseId } }).catch(() => {})
    }
  }

  return {
    health: () => request('health'),
    list: ({ cursor, limit } = {}) => request(`v1/sessions${query({ cursor, limit })}`),
    detail,
    usage: ({ cursor, limit, sessionId, standalone, source } = {}) =>
      request(`v1/usage${query({ cursor, limit, sessionId, standalone, source })}`),
    changes: ({ cursor, limit } = {}) => request(`v1/changes${query({ cursor, limit })}`),
    objectGet: (hash, { signal } = {}) => {
      if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw new Error('无效的云对象哈希')
      return request(`v1/objects/${hash}`, { bytes: true, signal })
    },
    update: (id, body) => mutate(id, 'PATCH', '', body),
    delete: (id) => mutate(id, 'DELETE', ''),
    fork: async (id) => request(`${sessionPath(id)}/fork`, {
      method: 'POST', body: { expectedRevision: await revisionOf(id) }
    }),
    compact: (id) => mutate(id, 'POST', '/compact')
  }
}

/** Sidebar and stats need a full index; never publish only the first page as the index. */
export async function readCloudPages(read, field, options = {}) {
  const rows = []
  const seen = new Set()
  let cursor
  do {
    const page = await read({ ...options, cursor, limit: 500 })
    if (!Array.isArray(page?.[field])) throw new Error('云会话服务返回无效分页')
    rows.push(...page[field])
    cursor = page.nextCursor
    if (cursor != null && (typeof cursor !== 'string' || !cursor || seen.has(cursor)))
      throw new Error('云会话服务返回无效分页游标')
    seen.add(cursor)
  } while (cursor != null)
  return rows
}
