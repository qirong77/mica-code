import { randomUUID } from 'node:crypto'
import { timeCloudRequest } from '@packages/mica-session/cloudRequestTiming.js'
import { createCloudDirectory } from '@packages/mica-session/cloudDirectory.js'
import { ensureSessionServiceRegistered, sessionServiceAuthHeaders, sessionServiceBaseUrl, sessionServiceConnection } from '@packages/mica-config/sessionServiceConfig.js'
import {
  fetchSessionService,
  isCertificateVerificationError,
  readSessionServiceBytes,
  readSessionServiceJson,
  SessionServiceBodyTimeoutError
} from '@packages/mica-common/wireObfuscation.js'

const READ_RETRY_DELAYS_MS = [200, 600]
// Running leases only drive a sidebar hint. A dead proxy must not occupy the
// client for the generic 30s request budget, especially while the renderer polls.
const RUNNING_TIMEOUT_MS = 8_000
// The renderer abandons a background read after 12s. Cap the whole retry chain
// (not just one attempt) below that: a disconnected proxy used to hold this
// promise for 8s + 200ms + 8s + 600ms + 8s ≈ 24.8s, long after the page gave up,
// and every poll in between joined the same doomed request.
const RUNNING_TOTAL_BUDGET_MS = 10_000
// A directory page already carries the same version's lease set (`running` on
// each row). The renderer polls leases every 2s and refreshes the directory
// every 10–15s, so the first poll after a directory read can be answered from
// it instead of paying a second round trip. A hint may lag by one poll at most.
const DIRECTORY_LEASE_FRESH_MS = 2_500
/** Idempotent writes (lease/release) get the same treatment as reads. */
const WRITE_RETRY_DELAYS_MS = [250, 750, 2000]
const HISTORY_CACHE_ENTRIES = 4
const HISTORY_CACHE_BYTES = 64 * 1024 * 1024

export class CloudSessionServiceError extends Error {
  constructor(message, status = 0, code = 'request_failed', details = undefined, trace = undefined) {
    super(message)
    this.name = 'CloudSessionServiceError'
    this.status = status
    this.code = code
    this.details = details
    this.trace = trace
  }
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

function estimatedBytes(value, limit = HISTORY_CACHE_BYTES) {
  let total = 0
  const pending = [value]
  while (pending.length > 0) {
    const current = pending.pop()
    if (typeof current === 'string') total += current.length * 2
    else if (Array.isArray(current)) pending.push(...current)
    else if (current && typeof current === 'object') pending.push(...Object.values(current))
    if (total > limit) return total
  }
  return total
}

/** Host only. Do not send service credentials or raw provider errors to the renderer. */
export function createCloudSessionClient({
  url,
  token,
  // 30s is the wait for response headers and the maximum silence while reading
  // a response body. A large session transferring steadily over the public
  // HTTPS endpoint must not be cut off just because its total time exceeds 30s.
  timeoutMs = 30_000,
  runningTimeoutMs = RUNNING_TIMEOUT_MS,
  runningBudgetMs = RUNNING_TOTAL_BUDGET_MS,
  directoryLeaseFreshMs = DIRECTORY_LEASE_FRESH_MS,
  fetchImpl = globalThis.fetch
} = {}) {
  const selected = sessionServiceConnection(url, token)
  const base = sessionServiceBaseUrl(selected)
  const historyCache = new Map()
  const historyInflight = new Map()
  let historyCacheBytes = 0
  let runningInflight
  let directoryLeases

  async function requestOnce(path, {
    method = 'GET',
    body,
    bytes = false,
    signal,
    ifNoneMatch,
    includeResponseMetadata = false,
    timeoutMs: requestTimeoutMs
  } = {}) {
    await ensureSessionServiceRegistered(selected, fetchImpl)
    const timing = timeCloudRequest(method, path)
    const attemptTimeoutMs = requestTimeoutMs ?? timeoutMs
    const controller = new AbortController()
    let headerTimedOut = false
    const headerTimer = setTimeout(() => {
      headerTimedOut = true
      controller.abort(new DOMException('response headers timed out', 'TimeoutError'))
    }, attemptTimeoutMs)
    const onExternalAbort = () => controller.abort(signal?.reason)
    if (signal) {
      if (signal.aborted) onExternalAbort()
      else signal.addEventListener('abort', onExternalAbort, { once: true })
    }
    let response
    try {
      response = await fetchSessionService(fetchImpl, new URL(path, base), {
        method, signal: controller.signal, redirect: 'error',
        headers: {
          accept: bytes ? '*/*' : 'application/json',
          'x-mica-trace': timing.trace,
          ...sessionServiceAuthHeaders(selected),
          ...(ifNoneMatch ? { 'if-none-match': ifNoneMatch } : {}),
          ...(body !== undefined ? { 'content-type': 'application/json' } : {})
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {})
      }, timing.sending)
      clearTimeout(headerTimer)
      timing.headers(response)
      const readOptions = {
        inactivityTimeoutMs: attemptTimeoutMs,
        onProgress: (bytes) => timing.progress(bytes),
        ...(signal ? { signal } : {})
      }
      if (response.ok && bytes) return new Uint8Array(await readSessionServiceBytes(response, readOptions))
      if (response.status === 304 && ifNoneMatch) {
        await response.body?.cancel()
        return {
          notModified: true,
          etag: response.headers.get('etag') || ifNoneMatch
        }
      }
      let value
      try {
        value = await readSessionServiceJson(response, readOptions)
      } catch (error) {
        if (response.ok || error instanceof SessionServiceBodyTimeoutError) throw error
        value = null
      }
      if (!response.ok) {
        const code = value?.error?.code
        // 404 要说清缺的是哪类对象：服务端的 details 里带着 entity/id（会话还是消息），
        // 不能一律压成「找不到这条会话或对象」——分叉失败时用户分不清该刷新列表还是换一条消息分叉。
        const missing = response.status === 404 ? value?.error?.details : undefined
        const message = code === 'not_found' && value?.error?.message === 'Route not found'
          ? '云会话服务未实现该接口'
          : missing?.entity === 'session'
            ? `找不到这条会话（${missing.id ?? ''}）：它可能已被删除`
            : missing?.entity === 'message'
              ? `找不到要分叉的这条消息（${missing.id ?? ''}）：它可能已被压缩删除，请从更晚的消息分叉`
              : missing?.entity
                ? `找不到${missing.entity}（${missing.id ?? ''}）`
                : ({ 401: '云会话认证失败', 404: '找不到这条会话或对象', 409: '云会话版本或租约冲突，请刷新后重试' })[response.status]
                  || `云会话请求失败（HTTP ${response.status}）`
        throw new CloudSessionServiceError(message, response.status, code, value?.error?.details)
      }
      if (value?.ok !== true || (!Object.hasOwn(value, 'data') && path !== 'health'))
        throw new CloudSessionServiceError('云会话服务返回无效响应', response.status, 'invalid_response')
      const data = path === 'health' ? value : value.data
      return includeResponseMetadata
        ? { data, etag: response.headers.get('etag') }
        : data
    } catch (error) {
      if (error instanceof CloudSessionServiceError) throw error
      if (isCertificateVerificationError(error))
        throw new CloudSessionServiceError(
          '云会话服务 TLS 证书校验失败，请检查系统时间、VPN/代理证书和受信任根证书',
          0,
          'tls_certificate',
          undefined,
          timing.trace
        )
      if (error instanceof SessionServiceBodyTimeoutError) {
        controller.abort()
        throw new CloudSessionServiceError(
          `云会话响应体读取超时（HTTP ${response?.status ?? 0}；trace=${timing.trace}）`,
          response?.status ?? 0,
          'timeout',
          undefined,
          timing.trace
        )
      }
      if (headerTimedOut)
        throw new CloudSessionServiceError(`云会话请求超时（trace=${timing.trace}）`, 0, 'timeout', undefined, timing.trace)
      if (signal?.aborted) throw signal.reason
      throw new CloudSessionServiceError(
        `无法连接云会话服务（trace=${timing.trace}）`,
        0,
        'network_error',
        undefined,
        timing.trace
      )
    } finally {
      clearTimeout(headerTimer)
      signal?.removeEventListener('abort', onExternalAbort)
      timing.finish()
    }
  }

  async function request(path, options = {}) {
    const read = (options.method ?? 'GET') === 'GET' && options.body === undefined
    const retries = read || options.idempotent === true
      ? (options.retryDelaysMs ?? (read ? READ_RETRY_DELAYS_MS : WRITE_RETRY_DELAYS_MS))
      : []
    const deadlineAt = options.deadlineAt
    let lastError
    for (let attempt = 0; ; attempt += 1) {
      const remainingMs = deadlineAt === undefined ? undefined : deadlineAt - Date.now()
      if (remainingMs !== undefined && remainingMs <= 0)
        throw lastError ?? new CloudSessionServiceError(
          '云会话后台请求已用尽等待预算',
          0,
          'timeout'
        )
      try {
        return await requestOnce(path, remainingMs === undefined ? options : {
          ...options,
          timeoutMs: Math.max(1, Math.min(options.timeoutMs ?? timeoutMs, remainingMs))
        })
      } catch (error) {
        lastError = error
        const transient =
          error instanceof CloudSessionServiceError &&
          (error.code === 'network_error' || error.code === 'timeout' || [502, 503, 504].includes(error.status))
        if (
          !transient ||
          attempt >= retries.length ||
          options.signal?.aborted
        )
          throw error
        // Only start another attempt when its wait fits inside the budget.
        if (deadlineAt !== undefined && Date.now() + retries[attempt] >= deadlineAt) throw error
        await retryDelay(retries[attempt])
      }
    }
  }

  const detailInflight = new Map()
  function detail(id, options) {
    if (options) return request(sessionPath(id), options)
    const current = detailInflight.get(id)
    if (current) return current
    const pending = request(sessionPath(id)).finally(() => {
      if (detailInflight.get(id) === pending) detailInflight.delete(id)
    })
    detailInflight.set(id, pending)
    return pending
  }
  const sessionUsage = (id) => request(`${sessionPath(id)}/usage`)
  const directory = createCloudDirectory((since) => request(`v1/sessions${query({ limit: 5000, sync: 1, since })}`))
  /**
   * 完整目录的每一行都带着同一版本的租约状态（增量响应里的 `runningIds` 已被
   * `createCloudDirectory` 合进各行）。分页未取完时只是一部分，不能当作全集。
   */
  function rememberDirectoryLeases(page) {
    if (!page || page.nextCursor != null) return
    if (!Array.isArray(page.sessions) || page.sessions.length >= 5000) return
    directoryLeases = {
      at: Date.now(),
      ids: page.sessions.filter((row) => row?.running === true).map((row) => row.id),
      awaitingIds: page.sessions
        .filter((row) => row?.running === true && row?.awaiting === true)
        .map((row) => row.id)
    }
  }
  function listDirectory() {
    return directory().then((page) => {
      rememberDirectoryLeases(page)
      return page
    })
  }
  const metaInflight = new Map()
  function meta(id) {
    const current = metaInflight.get(id)
    if (current) return current
    const pending = request(`${sessionPath(id)}/meta`).finally(() => {
      if (metaInflight.get(id) === pending) metaInflight.delete(id)
    })
    metaInflight.set(id, pending)
    return pending
  }
  function history(id) {
    if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(id))
      throw new Error('无效的会话 ID')
    const existing = historyInflight.get(id)
    if (existing) return existing
    const cached = historyCache.get(id)
    const pending = request(`${sessionPath(id)}/history?meta=1`, {
      ifNoneMatch: cached?.etag,
      includeResponseMetadata: true
    }).then((result) => {
      if (historyInflight.get(id) !== pending) return result.notModified ? cached?.value : result.data
      if (result?.notModified) {
        if (!cached) throw new CloudSessionServiceError('云会话服务返回无效的未修改响应', 304, 'invalid_response')
        historyCache.delete(id)
        historyCache.set(id, cached)
        return cached.value
      }
      if (!result || !Object.hasOwn(result, 'data'))
        throw new CloudSessionServiceError('云会话服务返回无效历史', 0, 'invalid_response')
      const etag = typeof result.etag === 'string' && result.etag ? result.etag : null
      const previous = historyCache.get(id)
      if (previous) {
        historyCache.delete(id)
        historyCacheBytes -= previous.bytes
      }
      if (etag) {
        const bytes = Math.max(1, estimatedBytes(result.data))
        if (bytes <= HISTORY_CACHE_BYTES) {
          historyCache.set(id, { etag, bytes, value: result.data })
          historyCacheBytes += bytes
        }
      }
      while (historyCache.size > HISTORY_CACHE_ENTRIES || historyCacheBytes > HISTORY_CACHE_BYTES) {
        const oldest = historyCache.keys().next().value
        if (oldest === undefined) break
        const removed = historyCache.get(oldest)
        historyCache.delete(oldest)
        if (removed) historyCacheBytes -= removed.bytes
      }
      return result.data
    }).finally(() => {
      if (historyInflight.get(id) === pending) historyInflight.delete(id)
    })
    historyInflight.set(id, pending)
    return pending
  }
  function checkedRevision(revision) {
    if (!Number.isSafeInteger(revision) || revision < 0)
      throw new CloudSessionServiceError('云会话服务返回无效版本', 0, 'invalid_response')
    return revision
  }

  async function mutate(id, method, suffix, body = {}) {
    const path = sessionPath(id)
    // Acquiring a lease is idempotent for one owner, and a dropped socket here
    // used to fail the whole save. Retry it like a read.
    // 改名 / 删除 / fork / 压缩这类元数据操作不是一轮对话：租约带 `idle: true`（服务端
    // owner 记成 `idle:` 前缀），仍是排他的写锁，但不进 running 投影，不会在回答结束
    // 之后把侧栏的呼吸灯点亮。
    const lease = await request(`${path}/lease`, {
      method: 'POST',
      body: { ownerId: `desktop-${randomUUID()}`, idle: true },
      idempotent: true
    })
    const leaseId = lease?.id
    if (typeof leaseId !== 'string' || !leaseId)
      throw new CloudSessionServiceError('云会话服务返回无效租约', 0, 'invalid_response')
    try {
      const expectedRevision = checkedRevision(lease.revision ?? (await meta(id))?.revision)
      const result = await request(`${path}${suffix}`, { method, body: { ...body, expectedRevision, leaseId } })
      metaInflight.delete(id)
      historyInflight.delete(id)
      return result
    } finally {
      // The lease is already released as soon as the mutation answered; waiting
      // for the release round-trip here just added a full RTT to every rename
      // or move. Let it settle in the background (leases expire on their own
      // after 30s if the release never lands).
      void request(`${path}/lease`, {
        method: 'POST',
        body: { action: 'release', leaseId },
        idempotent: true
      }).catch(() => {})
    }
  }

  return {
    health: () => request('health'),
    list: ({ cursor, limit } = {}) => limit === 5000 && cursor === undefined
      ? listDirectory()
      : request(`v1/sessions${query({ cursor, limit })}`),
    running: () => {
      if (runningInflight) return runningInflight
      if (directoryLeases && Date.now() - directoryLeases.at < directoryLeaseFreshMs)
        return Promise.resolve({
          sessionIds: [...directoryLeases.ids],
          awaitingSessionIds: [...(directoryLeases.awaitingIds || [])]
        })
      const pending = request('v1/sessions/running', {
        timeoutMs: runningTimeoutMs,
        retryDelaysMs: READ_RETRY_DELAYS_MS,
        deadlineAt: Date.now() + runningBudgetMs
      }).finally(() => {
        if (runningInflight === pending) runningInflight = undefined
      })
      runningInflight = pending
      return pending
    },
    search: (q, limit) => request(`v1/sessions/search${query({ q, limit })}`),
    stats: ({ from, to } = {}) => request(`v1/stats${query({ from, to })}`),
    meta,
    history,
    historyWithMeta: true,
    detail,
    sessionUsage,
    usage: ({ cursor, limit, sessionId, standalone, source } = {}) =>
      request(`v1/usage${query({ cursor, limit, sessionId, standalone, source })}`),
    changes: ({ cursor, limit } = {}) => request(`v1/changes${query({ cursor, limit })}`),
    objectGet: (hash, { signal } = {}) => {
      if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw new Error('无效的云对象哈希')
      return request(`v1/objects/${hash}`, { bytes: true, signal })
    },
    update: (id, body) => mutate(id, 'PATCH', '', body),
    delete: (id) => mutate(id, 'DELETE', ''),
    // Fork 是只读复制：服务端在写事务里按当前已落盘状态复制，不要求 revision 配对。
    // 此前先取 meta 再带 expectedRevision 提交，源会话运行中（检查点不断推进）时
    // revision 一递增就撞冲突——分叉本不该被运行中的写入挡住，更不该影响它。
    fork: async (id, options = {}) => request(`${sessionPath(id)}/fork`, {
      method: 'POST', body: {
        ...(typeof options.fromMessageId === 'string' && options.fromMessageId.trim()
          ? { fromMessageId: options.fromMessageId.trim() }
          : {}),
        ...(Number.isSafeInteger(options.fromSeq) && options.fromSeq > 0
          ? { fromSeq: options.fromSeq }
          : {})
      }
    }),
    compact: (id) => mutate(id, 'POST', '/compact')
  }
}

function retryDelay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Sidebar and stats need a full index; never publish only the first page as the index. */
export async function readCloudPages(read, field, options = {}) {
  const rows = []
  const seen = new Set()
  let cursor
  do {
    // The list row is already a light projection. One 5000-row request is
    // roughly the same transfer time as 2000 rows and avoids a second HTTPS
    // round trip for accounts with a few thousand sessions.
    const page = await read({ ...options, cursor, limit: 5000 })
    if (!Array.isArray(page?.[field])) throw new Error('云会话服务返回无效分页')
    if (!cursor && page.nextCursor == null) return page[field]
    rows.push(...page[field])
    cursor = page.nextCursor
    if (cursor != null && (typeof cursor !== 'string' || !cursor || seen.has(cursor)))
      throw new Error('云会话服务返回无效分页游标')
    seen.add(cursor)
  } while (cursor != null)
  return rows
}
