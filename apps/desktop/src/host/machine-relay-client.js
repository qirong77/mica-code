import { randomUUID } from 'node:crypto'
import {
  ensureMachineIdentity,
  normalizeMachineIdentityId
} from '@packages/mica-config/machineIdentity.js'
import {
  sessionServiceAuthHeaders,
  sessionServiceBaseUrl,
  sessionServiceConfig
} from '@packages/mica-config/sessionServiceConfig.js'
import { fetchSessionService, readSessionServiceJson } from '@packages/mica-common/wireObfuscation.js'
import { micaFetch } from '@packages/mica-common/networkProxy.js'

const MAX_WAIT_MS = 25_000
// Leave room within the 12s online window for a 5s timeout and a retry.
const HEARTBEAT_MS = 4_000
const ACTIVE_CHECK_MS = 5_000
const MAX_CONCURRENT_COMMANDS = 64

function relayUrl(config, machineId, suffix) {
  return new URL(
    `v1/machines/${encodeURIComponent(machineId)}/relay/${suffix}`,
    sessionServiceBaseUrl(config)
  )
}

function headersOf(config, extra = {}) {
  return { ...sessionServiceAuthHeaders(config), ...extra }
}

async function relayJson(config, url, init = {}, timeoutMs = 30_000) {
  let response
  const timeout = AbortSignal.timeout(timeoutMs)
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout
  try {
    response = await fetchSessionService(fetch, url, {
      ...init,
      headers: headersOf(config, init.headers),
      redirect: 'error',
      signal
    })
  } catch (error) {
    if (init.signal?.aborted) throw init.signal.reason
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      throw new Error('Session machine relay timed out')
    }
    throw new Error(`Session machine relay unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }
  const body = await readSessionServiceJson(response).catch(() => null)
  if (!response.ok || body?.ok !== true) {
    const message = body?.error?.message || `Session machine relay failed (HTTP ${response.status})`
    const error = new Error(message)
    error.status = response.status
    error.code = body?.error?.code
    throw error
  }
  return body.data
}

export function createMachineRelayClient({
  config = sessionServiceConfig(),
  machineId: configuredMachineId
} = {}) {
  const enabled = Boolean(config.url && config.machineName)
  const machineId = enabled
    ? configuredMachineId || normalizeMachineIdentityId(ensureMachineIdentity().id)
    : null

  return {
    enabled,
    machineId,
    async submit(targetMachineId, request) {
      if (!enabled || !machineId) throw new Error('Session machine relay is not configured')
      const submitted = await relayJson(
        config,
        relayUrl(config, targetMachineId, 'requests'),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(request)
        },
        Math.max(30_000, Number(request.timeoutMs) || 0)
      )
      return submitted?.id
    },
    async response(targetMachineId, requestId, { signal } = {}) {
      if (!enabled || !machineId) throw new Error('Session machine relay is not configured')
      const deadline = Date.now() + 180_000
      while (!signal?.aborted && Date.now() < deadline) {
        const result = await relayJson(
          config,
          relayUrl(
            config,
            targetMachineId,
            `requests/${encodeURIComponent(requestId)}?wait=${MAX_WAIT_MS}`
          ),
          { method: 'GET', signal },
          MAX_WAIT_MS + 10_000
        )
        if (result) return result
      }
      if (signal?.aborted) throw signal.reason
      throw new Error('运算电脑响应超时，请确认那台电脑仍在运行')
    },
    async events(targetMachineId, requestId, after, { signal } = {}) {
      if (!enabled || !machineId) throw new Error('Session machine relay is not configured')
      return await relayJson(
        config,
        relayUrl(
          config,
          targetMachineId,
          `requests/${encodeURIComponent(requestId)}/events?after=${after}&wait=${MAX_WAIT_MS}`
        ),
        { method: 'GET', signal },
        MAX_WAIT_MS + 10_000
      )
    },
    async cancel(targetMachineId, requestId) {
      if (!enabled || !machineId) return
      await relayJson(
        config,
        relayUrl(
          config,
          targetMachineId,
          `requests/${encodeURIComponent(requestId)}/cancel`
        ),
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
        5000
      ).catch(() => undefined)
    },
    async nextCommand(token, waitMs, startedAt, signal) {
      if (!enabled || !machineId) return null
      const query = new URLSearchParams({
        token,
        wait: String(Math.max(0, Math.min(MAX_WAIT_MS, waitMs))),
        startedAt: String(startedAt)
      })
      return await relayJson(
        config,
        relayUrl(
          config,
          machineId,
          `commands?${query}`
        ),
        { method: 'GET', signal },
        MAX_WAIT_MS + 10_000
      )
    },
    async heartbeat(token, startedAt, signal) {
      if (!enabled || !machineId) return
      await relayJson(
        config,
        relayUrl(config, machineId, 'heartbeat'),
        {
          method: 'POST',
          signal,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token, startedAt })
        },
        5000
      )
    },
    async respond(requestId, response, token) {
      if (!enabled || !machineId) return
      await relayJson(
        config,
        relayUrl(
          config,
          machineId,
          `requests/${encodeURIComponent(requestId)}/response`
        ),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token, ...response })
        },
        30_000
      )
    },
    async pushEvent(requestId, data, token) {
      if (!enabled || !machineId) return
      await relayJson(
        config,
        relayUrl(
          config,
          machineId,
          `requests/${encodeURIComponent(requestId)}/events`
        ),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token, data })
        },
        30_000
      )
    },
    async requestActive(requestId, token) {
      if (!enabled || !machineId) return false
      const result = await relayJson(
        config,
        relayUrl(
          config,
          machineId,
          `requests/${encodeURIComponent(requestId)}/active`
        ),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token })
        },
        5000
      )
      return result?.active === true
    },
    async finishEvents(requestId, token, error) {
      if (!enabled || !machineId) return
      await relayJson(
        config,
        relayUrl(
          config,
          machineId,
          `requests/${encodeURIComponent(requestId)}/finish`
        ),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token, ...(error ? { error } : {}) })
        },
        10_000
      )
    }
  }
}

function forwardedHeaders(headers = {}) {
  const allowed = new Set([
    'accept',
    'content-type',
    'priority',
    'range',
    'if-none-match',
    'x-mica-wire'
  ])
  return Object.fromEntries(
    Object.entries(headers)
      .map(([key, value]) => [key.toLowerCase(), value])
      .filter(([key, value]) => allowed.has(key) && typeof value === 'string')
  )
}

function responseHeaders(headers) {
  const allowed = new Set([
    'content-type',
    'cache-control',
    'content-disposition',
    'etag',
    'last-modified'
  ])
  return Object.fromEntries(
    [...headers.entries()].filter(([key]) => allowed.has(key.toLowerCase()))
  )
}

async function executeCommand(relay, localOrigin, command, token) {
  const target = new URL(command.target, localOrigin)
  if (target.origin !== new URL(localOrigin).origin || !/^\/(?:api|plugins)\//.test(target.pathname)) {
    await relay.respond(
      command.id,
      { status: 403, headers: {}, body: '', error: 'Relay target is outside the runtime API' },
      token
    )
    return
  }
  const aborter = new AbortController()
  try {
    const response = await micaFetch(target, {
      method: command.method,
      headers: forwardedHeaders(command.headers),
      body:
        command.method === 'GET' || command.method === 'HEAD'
          ? undefined
          : Buffer.from(command.body || '', 'base64'),
      redirect: 'error',
      signal: aborter.signal
    })
    if (command.stream) {
      const reader = response.body?.getReader()
      if (!reader) throw new Error('Runtime event stream is unavailable')
      const activeCheck = setInterval(() => {
        void relay
          .requestActive(command.id, token)
          .then((active) => {
            if (!active) aborter.abort(new Error('Relay stream was cancelled'))
          })
          .catch(() => undefined)
      }, ACTIVE_CHECK_MS)
      activeCheck.unref?.()
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          await relay.pushEvent(command.id, Buffer.from(value).toString('base64'), token)
        }
        await relay.finishEvents(command.id, token)
      } catch (error) {
        aborter.abort()
        await relay.finishEvents(
          command.id,
          token,
          error instanceof Error ? error.message : String(error)
        ).catch(() => undefined)
      } finally {
        clearInterval(activeCheck)
      }
      return
    }
    const body = Buffer.from(await response.arrayBuffer()).toString('base64')
    await relay.respond(
      command.id,
      {
        status: response.status,
        headers: responseHeaders(response.headers),
        body
      },
      token
    )
  } catch (error) {
    await relay.respond(
      command.id,
      {
        status: 502,
        headers: {},
        body: '',
        error: error instanceof Error ? error.message : String(error)
      },
      token
    ).catch(() => undefined)
  }
}

export function startMachineRelayAgent(relay, localOrigin, { signal } = {}) {
  if (!relay.enabled || signal?.aborted) return () => {}
  const token = randomUUID()
  const startedAt = Date.now()
  let stopped = false
  const aborter = new AbortController()
  let heartbeat
  const stop = () => {
    stopped = true
    clearTimeout(heartbeat)
    aborter.abort()
  }
  signal?.addEventListener('abort', stop, { once: true })
  const scheduleHeartbeat = (delay) => {
    if (stopped) return
    heartbeat = setTimeout(async () => {
      const start = performance.now()
      try {
        await relay.heartbeat(token, startedAt, aborter.signal)
        scheduleHeartbeat(Math.max(250, HEARTBEAT_MS - (performance.now() - start)))
      } catch (error) {
        // Avoid a second heartbeat racing an unanswered first one. A superseded
        // runtime should not keep sending aggressive retries to the new owner.
        scheduleHeartbeat(error?.status === 409 ? HEARTBEAT_MS : 1000)
      }
    }, delay)
    heartbeat.unref?.()
  }
  scheduleHeartbeat(HEARTBEAT_MS)
  const running = new Set()
  const loop = async () => {
    while (!stopped && !aborter.signal.aborted) {
      try {
        const command = await relay.nextCommand(token, MAX_WAIT_MS, startedAt, aborter.signal)
        if (!command) continue
        if (running.size >= MAX_CONCURRENT_COMMANDS) {
          if (command.stream) {
            await relay.finishEvents(command.id, token, '运行电脑正忙，请稍后重试')
          } else {
            await relay.respond(
              command.id,
              { status: 503, headers: {}, body: '', error: '运行电脑正忙，请稍后重试' },
              token
            )
          }
          continue
        }
        running.add(command.id)
        void executeCommand(relay, localOrigin, command, token)
          .catch(() => undefined)
          .finally(() => {
            running.delete(command.id)
          })
      } catch (error) {
        if (stopped || aborter.signal.aborted) break
        // A restarted runtime can briefly overlap the old long-poll token.
        // Retry after the stale window instead of permanently disabling relay.
        await new Promise((resolve) => setTimeout(resolve, error?.status === 409 ? 13_000 : 1000))
      }
    }
  }
  void loop()
  return () => {
    stop()
    signal?.removeEventListener('abort', stop)
  }
}

export { forwardedHeaders, responseHeaders }
