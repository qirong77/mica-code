import { Worker } from 'node:worker_threads'
import { readFile } from 'node:fs/promises'
import { statSync } from 'node:fs'
import { projectSession, unavailableSession } from './session-projection.js'

function startSessionWorker(file) {
  const options = { workerData: file, execArgv: [] }
  if (typeof __MICA_SESSION_READER_WORKER__ !== 'undefined') {
    return new Worker(__MICA_SESSION_READER_WORKER__, { ...options, eval: true })
  }
  return new Worker(new URL(/* @vite-ignore */ './session-reader-worker.mjs', import.meta.url), options)
}

/** Drop display checkpoints tied to an older endpoint or protocol. */
export function filterCurrentThinking(history, provider) {
  if (!provider) return history
  return history.filter((row) => row.kind !== 'reasoning' || (
    row.providerId === provider.id && row.protocol === provider.protocol &&
    row.apiBase === (provider.api_base ?? '')
  ))
}

export function createSessionReader({ startWorker = startSessionWorker, inlineBytes = 512 * 1024 } = {}) {
  const pending = new Map()
  // 打开一条正在跑的会话会连着读两三次同一个文件（history / meta / 恢复后再读一次）。
  // 每次都是一整份 JSON.parse，几百 MB 的会话上就是秒级空转；按文件签名缓存几秒，
  // 文件一变（本轮 checkpoint）签名就失配，读到的仍是新鲜数据。
  const cached = new Map()
  const CACHE_TTL_MS = 3000
  const CACHE_MAX_ENTRIES = 3
  const CACHE_MAX_BYTES = 48 * 1024 * 1024
  let cachedBytes = 0

  function fileSignature(file) {
    try {
      const stat = statSync(file)
      return { key: `${stat.mtimeMs}:${stat.size}:${stat.ino}`, size: stat.size }
    } catch {
      return null
    }
  }

  function remember(file, signature, value) {
    if (!signature || signature.size > CACHE_MAX_BYTES) return
    const previous = cached.get(file)
    if (previous) {
      cached.delete(file)
      cachedBytes -= previous.size
    }
    cached.set(file, { ...signature, value, at: Date.now() })
    cachedBytes += signature.size
    while (cached.size > CACHE_MAX_ENTRIES || cachedBytes > CACHE_MAX_BYTES) {
      const oldest = cached.keys().next().value
      if (oldest === undefined) break
      cachedBytes -= cached.get(oldest).size
      cached.delete(oldest)
    }
  }

  return function readSession(file) {
    if (!file) return Promise.resolve(unavailableSession())
    const signature = fileSignature(file)
    const inFlight = pending.get(file)
    if (inFlight && inFlight.signature?.key === signature?.key) return inFlight.promise
    const hit = cached.get(file)
    if (hit && Date.now() - hit.at >= CACHE_TTL_MS) {
      cachedBytes -= hit.size
      cached.delete(file)
    } else if (hit && signature && hit.key === signature.key) {
      return Promise.resolve(hit.value)
    } else if (hit && signature) {
      cachedBytes -= hit.size
      cached.delete(file)
    }
    let usedFallback = false
    async function readInProcess(checkSize) {
      try {
        const bytes = await readFile(file)
        // A checkpoint may replace the small file between stat and read.
        if (checkSize && bytes.length > inlineBytes) return readInWorker()
        return projectSession(JSON.parse(bytes.toString('utf8')))
      } catch (error) {
        return unavailableSession(error)
      }
    }
    function readInWorker() {
      return new Promise((resolve, reject) => {
        const worker = startWorker(file)
        worker.once('message', resolve)
        worker.once('error', reject)
        worker.once('exit', (code) => reject(new Error(`Worker exited before returning a session (code ${code})`)))
      }).catch((error) => {
        usedFallback = true
        console.warn('[session-reader] Worker failed; reading session in process:', error?.message || error)
        return readInProcess(false)
      })
    }
    const load = signature && signature.size > inlineBytes ? readInWorker() : readInProcess(true)
    const task = load.then((value) => {
      if (!usedFallback && !value.error && pending.get(file)?.promise === task &&
          signature?.key === fileSignature(file)?.key) remember(file, signature, value)
      return value
    })
    pending.set(file, { signature, promise: task })
    task.finally(() => {
      if (pending.get(file)?.promise === task) pending.delete(file)
    })
    return task
  }
}
