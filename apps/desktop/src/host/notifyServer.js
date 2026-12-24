import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'

const MAX_BODY_BYTES = 64 * 1024

/**
 * Local-only notify server for mica plugins running inside app terminals.
 * Binds 127.0.0.1 only; auth via bearer token injected into pty env.
 */
export async function createNotifyServer() {
  const token = randomBytes(16).toString('hex')
  const states = new Map()
  const bus = new EventEmitter()
  bus.setMaxListeners(20)

  const server = createServer(async (req, res) => {
    try {
      await handleRequest(req, res, { token, states, bus })
    } catch (error) {
      writeJson(res, 500, {
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      })
    }
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve()
    })
  })

  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('notify server failed to bind local port')
  }

  const baseUrl = `http://127.0.0.1:${address.port}`

  return {
    baseUrl,
    token,
    getTerminalEnv(terminalId) {
      return {
        MICA_HOST: 'mica-code-app',
        MICA_TERMINAL_ID: String(terminalId),
        MICA_APP_NOTIFY_URL: baseUrl,
        MICA_APP_TOKEN: token
      }
    },
    list() {
      return serializeStates(states)
    },
    get(terminalId) {
      return states.get(terminalId) ?? null
    },
    markRead(terminalId) {
      return markRead(states, bus, terminalId)
    },
    setProcessRunning(terminalId, running) {
      return setProcessRunning(states, bus, terminalId, running)
    },
    clear(terminalId) {
      if (!states.has(terminalId)) return false
      states.delete(terminalId)
      bus.emit('change', { type: 'cleared', terminalId, states: serializeStates(states) })
      return true
    },
    onChange(listener) {
      bus.on('change', listener)
      return () => bus.off('change', listener)
    },
    close() {
      return new Promise((resolve) => {
        server.close(() => resolve())
      })
    }
  }
}

async function handleRequest(req, res, ctx) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders())
    res.end()
    return
  }

  if (!authorize(req, ctx.token)) {
    writeJson(res, 401, { ok: false, error: 'unauthorized' })
    return
  }

  const url = new URL(req.url || '/', 'http://127.0.0.1')
  const path = url.pathname.replace(/\/+$/, '') || '/'

  if (req.method === 'GET' && (path === '/v1/terminals' || path === '/terminals')) {
    writeJson(res, 200, { ok: true, terminals: serializeStates(ctx.states) })
    return
  }

  const eventMatch = path.match(/^\/(?:v1\/)?terminals\/([^/]+)\/events$/)
  if (req.method === 'POST' && eventMatch) {
    const terminalId = decodeURIComponent(eventMatch[1])
    const body = await readJsonBody(req)
    const type = normalizeEventType(body?.type)
    if (!type) {
      writeJson(res, 400, { ok: false, error: 'invalid event type' })
      return
    }

    const isSessionEvent = type === 'session.active'
    const isRunningEvent = type === 'turn.started'
    const previous = ctx.states.get(terminalId)
    const eventAt = Number(body?.ts) > 0 ? Number(body.ts) : Date.now()
    // 事件是 fire-and-forget 发出的（chat host 与 PTY 里的通知插件都不等响应）：
    // 排队连发时 completed 与紧随其后的 started 在路上可能换序，迟到的旧事件收下只会
    // 把正在跑的那条压成未读（状态从此对不上）。ts 早于已记状态的按旧闻丢弃，
    // 只回当前状态让发送方知道而已。
    if (previous && Number(previous.lastEventAt) > 0 && eventAt < Number(previous.lastEventAt)) {
      writeJson(res, 200, { ok: true, state: previous, stale: true })
      return
    }
    const state = {
      terminalId,
      // silent：完成但不亮未读（子代理那类「模型派出去的活」，完成一条不该在 dock 上留个找不到对象的 1）
      unread: isSessionEvent ? !!previous?.unread : !isRunningEvent && body?.silent !== true,
      agentRunning: isSessionEvent ? !!previous?.agentRunning : isRunningEvent,
      processRunning: !!previous?.processRunning,
      lastType: type,
      lastEventAt: eventAt,
      summary: typeof body?.summary === 'string' ? body.summary.slice(0, 200) : undefined,
      sessionId: normalizeSessionId(body?.sessionId)
    }
    state.running = state.agentRunning || state.processRunning
    ctx.states.set(terminalId, state)
    ctx.bus.emit('change', {
      type: 'event',
      terminalId,
      state,
      states: serializeStates(ctx.states)
    })
    writeJson(res, 200, { ok: true, state })
    return
  }

  const readMatch = path.match(/^\/(?:v1\/)?terminals\/([^/]+)\/read$/)
  if (req.method === 'POST' && readMatch) {
    const terminalId = decodeURIComponent(readMatch[1])
    const state = markRead(ctx.states, ctx.bus, terminalId)
    writeJson(res, 200, { ok: true, state })
    return
  }

  writeJson(res, 404, { ok: false, error: 'not found' })
}

function setProcessRunning(states, bus, terminalId, running) {
  const previous = states.get(terminalId)
  if (!!previous?.processRunning === running) return previous ?? null
  const completed = !!previous?.processRunning && !running
  const now = Date.now()

  const state = {
    terminalId,
    // Foreground shell commands only drive the green activity indicator. Their
    // completion is not a Mica session completion and must not leave unread UI.
    unread: !!previous?.unread,
    agentRunning: !!previous?.agentRunning,
    processRunning: running,
    running: !!previous?.agentRunning || running,
    lastType: completed ? 'terminal.completed' : 'terminal.started',
    lastEventAt: now,
    summary: previous?.summary,
    sessionId: previous?.sessionId,
    readAt: previous?.readAt ?? null
  }
  states.set(terminalId, state)
  bus.emit('change', {
    type: 'process',
    terminalId,
    state,
    states: serializeStates(states)
  })
  return state
}

function markRead(states, bus, terminalId) {
  const current = states.get(terminalId)
  if (!current) {
    return { terminalId, unread: false, running: false, lastType: null, lastEventAt: null }
  }
  if (!current.unread) return current

  const next = {
    ...current,
    unread: false,
    readAt: Date.now()
  }
  states.set(terminalId, next)
  bus.emit('change', {
    type: 'read',
    terminalId,
    state: next,
    states: serializeStates(states)
  })
  return next
}

function authorize(req, token) {
  const header = req.headers.authorization || ''
  if (header === `Bearer ${token}`) return true
  const raw = req.headers['x-mica-token']
  return raw === token
}

function normalizeEventType(value) {
  if (typeof value !== 'string') return null
  const type = value.trim()
  if (type === 'session.active') return type
  if (type === 'turn.started') return type
  if (type === 'turn.completed' || type === 'turn.error' || type === 'turn.aborted') return type
  if (type === 'started') return 'turn.started'
  if (type === 'completed' || type === 'error' || type === 'aborted') return `turn.${type}`
  return null
}

function normalizeSessionId(value) {
  if (typeof value !== 'string') return undefined
  const sessionId = value.trim()
  if (!sessionId || sessionId.length > 200) return undefined
  return sessionId
}

function serializeStates(states) {
  return [...states.values()].map((item) => ({
    terminalId: item.terminalId,
    unread: !!item.unread,
    running: !!item.running,
    // 分项保留：会话树用 processRunning 单独标出「这个会话的终端在跑」，
    // running 是二者的合并值，无法区分是 Mica turn 还是终端前台进程。
    agentRunning: !!item.agentRunning,
    processRunning: !!item.processRunning,
    lastType: item.lastType ?? null,
    lastEventAt: item.lastEventAt ?? null,
    summary: item.summary,
    sessionId: item.sessionId,
    readAt: item.readAt ?? null
  }))
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        reject(new Error('invalid json'))
      }
    })
    req.on('error', reject)
  })
}

function writeJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    ...corsHeaders(),
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  })
  res.end(body)
}

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Mica-Token'
  }
}
