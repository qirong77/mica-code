import { Worker } from 'node:worker_threads'
import { readFile } from 'node:fs/promises'
import { statSync } from 'node:fs'
// 这个文件也会被 Node 直接 `import`（没有打包器解析），所以显式写扩展名。
import { applyTurnDurations } from './chat-turn-durations.js'

// Inline worker source survives both Electron's packaged bundle and the web server
// bundle without relying on a separately emitted worker file or an asar path.
function projectSession(raw) {
  const normalizedTurnState = (value) =>
    value === 'running' || value === 'completed' || value === 'aborted' || value === 'error'
      ? value
      : 'completed'
  const snapshot = raw?.snapshot
  const messages = snapshot?.conversationMessages
  const text = (content) => typeof content === 'string' ? content : Array.isArray(content)
    ? content.map((block) => block?.type === 'text' ? block.text : block?.type === 'image' ? '[图片]' : '').join('')
    : ''
  // 行上的时刻只认会话文件记下的那份（Unix ms）。旧记录、provider 没计时的回复、
  // 合成行都没有这个字段，界面就不显示时间——绝不拿文件 mtime 或当前时钟补一个。
  const recordedMs = (value) =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : undefined
  let history = []
  try { history = Array.isArray(messages) ? messages.map((message) => {
    const sentAt = message.role === 'user' ? recordedMs(message.sentAt) : undefined
    const finishedAt = message.role === 'assistant' ? recordedMs(message.finishedAt) : undefined
    return {
      role: message.role, text: text(message.displayContent ?? message.content),
      ...(message.role === 'notice' && message.displayContent != null && text(message.displayContent) !== text(message.content)
        ? { fullText: text(message.content) } : {}),
      variant: message.variant ?? null, command: message.command ?? null,
      status: message.status ?? null, usage: message.usage ?? null,
      stop_reason: message.stop_reason ?? null,
      ...(sentAt !== undefined ? { sentAt } : {}),
      ...(finishedAt !== undefined ? { finishedAt } : {})
    }
  }) : [] } catch {
    // 历史里混进读不动的形状时不要连整条会话一起读坏：留空历史，元信息照常取。
  }
  // 每轮耗时来自已落盘的 `turnTimings`，只挂在本轮最后一条有完成时刻的正文行上。
  history = applyTurnDurations(history, snapshot?.turnTimings)
  for (const [thinking, active] of [
    [snapshot?.interruptedThinking, false],
    [snapshot?.activeThinking, true]
  ]) {
    if (
      thinking && thinking.protocol === snapshot?.protocol &&
      thinking.providerId === snapshot?.providerId && thinking.model === snapshot?.model &&
      typeof thinking.text === 'string' && thinking.text
    ) {
      history.push({
        role: 'assistant', kind: 'reasoning', text: thinking.text,
        providerId: thinking.providerId, protocol: thinking.protocol,
        model: thinking.model, apiBase: thinking.apiBase,
        ...(active ? { activeCheckpoint: true } : {})
      })
    }
  }
  let meta = null
  try { if (snapshot && typeof snapshot === 'object') {
    // Provider history contains tool calls omitted from conversationMessages.
    // pi-ai gives tool output its own toolResult role. Every user message starts
    // a new plan scope, including requests with images or other attachments.
    const calls = new Map()
    let todoInput = null
    const failed = (result, output) => {
      if (result?.is_error === true || result?.isError === true) return true
      const value = Array.isArray(output)
        ? output.map((block) => block?.text || '').join('\n')
        : output
      if (typeof value !== 'string' || !value.trim()) return false
      if (/^(?:工具执行失败[:：]|未知工具[:：]|工具\s+todo_write\s+(?:输入校验失败|不在当前 agent 的允许工具范围内))/i.test(value.trim())) return true
      try {
        const parsed = JSON.parse(value)
        return parsed?.ok === false || parsed?.success === false || parsed?.is_error === true ||
          ['error', 'failed', 'interrupted', 'aborted'].includes(parsed?.status)
      } catch { return false }
    }
    for (const message of Array.isArray(snapshot.messages) ? snapshot.messages : []) {
      const blocks = Array.isArray(message?.content) ? message.content : []
      if (message?.role === 'user') {
        calls.clear()
        todoInput = null
      }
      const remember = (id, name, input) => {
        if (!id || name !== 'todo_write') return
        try {
          const value = typeof input === 'string' ? JSON.parse(input) : input
          if (value && Array.isArray(value.todos)) calls.set(id, value)
        } catch {
          // 参数不是合法 JSON 就当这次 todo_write 没发生。
        }
      }
      for (const block of blocks) {
        if (block?.type === 'toolCall') remember(block.id, block.name, block.arguments)
      }
      const finish = (id, result, output) => { if (calls.has(id) && !failed(result, output)) todoInput = calls.get(id) }
      if (message?.role === 'toolResult') finish(message.toolCallId, message, message.content)
    }
    const usages = Array.isArray(snapshot.usageHistory) ? snapshot.usageHistory : []
    const input = usages.reduce((sum, usage) => sum + Math.max(0, Number(usage?.inputTokens) || 0), 0)
    const cached = usages.reduce((sum, usage) => sum + Math.max(0, Number(usage?.cachedInputTokens) || 0), 0)
    const display = Number(snapshot.displayUsage?.totalTokens) || 0
    meta = {
      providerId: snapshot.providerId || null, model: snapshot.model || null,
      effort: snapshot.effort || null, role: snapshot.role || 'default',
      cwd: typeof raw.cwd === 'string' && raw.cwd.trim() ? raw.cwd.trim() : null,
      contextWindowSize: Number(snapshot.contextWindowSize) || null,
      lastUsage: display > 0 ? { totalTokens: display, inputTokens: display, outputTokens: 0, cachedInputTokens: 0 }
        : snapshot.lastUsage || usages.at(-1) || null,
      cachedRate: input > 0 ? cached / input : 0,
      turnState: normalizedTurnState(raw.turnState), updatedAt: raw.updatedAt || null, todoInput
    }
  }
  } catch {
    // 快照读不出来就只交历史，元信息留空让页面按默认值渲染。
  }
  return { history, meta }
}

const WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require('node:worker_threads')
const { readFileSync } = require('node:fs')
// projectSession 在 worker 里没有模块作用域，它引用的纯函数要一起带过去。
const applyTurnDurations = ${applyTurnDurations.toString()}
const projectSession = ${projectSession.toString()}
try {
  parentPort.postMessage(projectSession(JSON.parse(readFileSync(workerData, 'utf8'))))
} catch {
  parentPort.postMessage({ history: [], meta: null })
}
`

const empty = () => ({ history: [], meta: null })

/** Drop display checkpoints tied to an older endpoint or protocol. */
export function filterCurrentThinking(history, provider) {
  if (!provider) return history
  return history.filter((row) => row.kind !== 'reasoning' || (
    row.providerId === provider.id && row.protocol === provider.protocol &&
    row.apiBase === (provider.api_base ?? '')
  ))
}

export function createSessionReader({
  startWorker = (file) => new Worker(WORKER_SOURCE, { eval: true, workerData: file, execArgv: [] })
} = {}) {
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
    if (!file) return Promise.resolve(empty())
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
    const fallback = async (error) => {
      usedFallback = true
      console.warn('[session-reader] Worker failed; reading session in process:', error?.message || error)
      try {
        return projectSession(JSON.parse(await readFile(file, 'utf8')))
      } catch {
        return empty()
      }
    }
    const task = new Promise((resolve, reject) => {
      try {
        const worker = startWorker(file)
        worker.once('message', resolve)
        worker.once('error', reject)
        worker.once('exit', (code) => reject(new Error(`Worker exited before returning a session (code ${code})`)))
      } catch (error) {
        reject(error)
      }
    })
      .catch(fallback)
      .then((value) => {
        // 走降级路径说明 Worker 这次坏了，不把它当成「这个文件已经读好」缓存起来：
        // 下一次调用应该重新试一次 Worker（缓存的是失败现场，不是文件内容）。
        if (
          !usedFallback &&
          pending.get(file)?.promise === task &&
          signature?.key === fileSignature(file)?.key
        )
          remember(file, signature, value)
        return value
      })
    pending.set(file, { signature, promise: task })
    task.finally(() => {
      if (pending.get(file)?.promise === task) pending.delete(file)
    })
    return task
  }
}
