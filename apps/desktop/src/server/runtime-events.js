const HEARTBEAT_MS = 15_000

// 每个运行时持有自己的响应。关闭时先停心跳再结束真正的 HTTP 流；不能只清订阅表，
// 否则 server.close() 会一直等仍在读 /api/events 的客户端（包括本进程的回环连接）。
export function createRuntimeEvents() {
  const clients = new Map()
  let closing = false

  function subscribe(res) {
    // 请求可能在鉴权期间遇到退出。不能让它在清理之后再加入。
    if (closing) {
      res.writeHead(503, { connection: 'close' })
      res.end()
      return
    }
    if (res.destroyed || res.writableEnded) return
    const cleanup = () => {
      clearInterval(heartbeat)
      clients.delete(res)
    }
    const write = (frame) => {
      try {
        res.write(frame)
      } catch {
        cleanup()
        res.destroy()
      }
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no'
    })
    const heartbeat = setInterval(() => write(': ping\n\n'), HEARTBEAT_MS)
    heartbeat.unref?.()
    clients.set(res, { write, cleanup })
    res.once('close', cleanup)
    res.once('error', cleanup)
    write(': connected\n\n')
  }

  function broadcast(channel, payload) {
    if (!clients.size) return
    // 所有订阅者收到同一帧，只序列化一次。
    let frame
    try {
      frame = `data: ${JSON.stringify({ channel, payload })}\n\n`
    } catch {
      return
    }
    for (const client of clients.values()) client.write(frame)
  }

  function close() {
    closing = true
    const count = clients.size
    for (const [res, client] of clients) {
      client.cleanup()
      try {
        res.end()
      } catch {
        res.destroy()
      }
    }
    return count
  }

  return {
    subscribe,
    broadcast,
    close,
    get size() {
      return clients.size
    }
  }
}

// 只限制 HTTP 排空时间，不截断插件清理、写盘或其余宿主的退出流程。
export async function drainRuntimeHttp(server, events, graceMs = 5000) {
  const started = performance.now()
  const sseClients = events.close()
  // Node 在 close() 当下回收空闲 keep-alive，所以先同步 end() 上面的流。
  const drained = new Promise((resolve) => server.close(() => resolve(false)))
  let timer
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve(true), graceMs)
  })
  const forced = await Promise.race([drained, deadline])
  clearTimeout(timer)
  if (forced) server.closeAllConnections()
  return { sseClients, forced, httpMs: Math.round(performance.now() - started) }
}
