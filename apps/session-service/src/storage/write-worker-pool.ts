import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { timings } from '../request-timing.js'
import { NotFoundError } from './types.js'

type Pending = {
  resolve(value: unknown): void
  reject(error: unknown): void
  timer: ReturnType<typeof setTimeout>
  method: string
  args: unknown[]
  priority: number
  trace?: string
}

type Reply = {
  id?: number
  ready?: boolean
  ok?: boolean
  result?: unknown
  error?: {
    name?: string
    message?: string
    status?: number
    code?: string
    details?: unknown
    entity?: string
    entityId?: string
    expected?: number
    actual?: number
    expectedRevision?: number
    actualRevision?: number
  }
}

function remoteError(value: NonNullable<Reply['error']>): Error {
  if (value.name === 'NotFoundError' && value.entity && value.entityId)
    return new NotFoundError(value.entity, value.entityId)
  const error = new Error(value.message || 'Session write worker request failed') as Error & {
    status?: number
    code?: string
    details?: unknown
    expected?: number
    actual?: number
    expectedRevision?: number
    actualRevision?: number
  }
  error.name = value.name || 'Error'
  error.status = value.status
  error.code = value.code
  error.details = value.details
  error.expected = value.expected
  error.actual = value.actual
  error.expectedRevision = value.expectedRevision
  error.actualRevision = value.actualRevision
  return error
}

/**
 * SQLite writes are synchronous in Bun. Keep the only writable connection in
 * this process so a large checkpoint can never stop the HTTP event loop.
 */
export class SessionWriteWorker {
  private sequence = 0
  private readonly pending = new Map<number, Pending>()
  private readonly queued: number[] = []
  private activeId: number | undefined
  private exited = false
  private closing = false
  private stderr = ''

  private constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly onFatal?: (error: Error) => void,
  ) {}

  static open(
    dataRoot: string,
    userId: string,
    options: { onFatal?: (error: Error) => void } = {},
  ): Promise<SessionWriteWorker> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [fileURLToPath(new URL('./write-worker.ts', import.meta.url))], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, DATA_ROOT: dataRoot, USER_ID: userId },
      })
      const worker = new SessionWriteWorker(child, options.onFatal)
      let settled = false
      const timeout = setTimeout(() => {
        if (settled) return
        settled = true
        child.kill('SIGKILL')
        reject(new Error(`Session write worker startup timed out: ${worker.stderr.slice(-1000)}`))
      }, 30_000)
      timeout.unref?.()

      createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
        let reply: Reply
        try {
          reply = JSON.parse(line) as Reply
        } catch {
          return
        }
        if (reply.ready) {
          if (settled) return
          settled = true
          clearTimeout(timeout)
          resolve(worker)
          return
        }
        if (reply.id === undefined) return
        const pending = worker.pending.get(reply.id)
        if (!pending) return
        worker.pending.delete(reply.id)
        clearTimeout(pending.timer)
        if (worker.activeId === reply.id) worker.activeId = undefined
        if (reply.ok) pending.resolve(reply.result)
        else pending.reject(remoteError(reply.error ?? {}))
        worker.drain()
      })
      child.stderr.on('data', (chunk) => {
        worker.stderr = `${worker.stderr}${chunk}`.slice(-4000)
        process.stderr.write(chunk)
      })
      child.once('error', (error) => {
        worker.exited = true
        worker.failPending(error)
        if (!settled) {
          settled = true
          clearTimeout(timeout)
          reject(error)
        }
      })
      child.once('exit', (code, signal) => {
        worker.exited = true
        const error = new Error(
          `Session write worker exited (code=${code ?? '-'} signal=${signal ?? '-'}): ${worker.stderr.slice(-1000)}`,
        )
        worker.failPending(error)
        if (!settled) {
          settled = true
          clearTimeout(timeout)
          reject(error)
        } else if (!worker.closing && code !== 0) {
          worker.onFatal?.(error)
        }
      })
    })
  }

  request(method: string, ...args: unknown[]): Promise<unknown> {
    if (this.exited || (this.closing && method !== 'close')) return Promise.reject(new Error('Session write worker is unavailable'))
    return this.send(method, args)
  }

  private send(method: string, args: unknown[]): Promise<unknown> {
    const id = ++this.sequence
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return
        const error = new Error(
          `Session write worker ${method} exceeded ${writeTimeoutMs()}ms; restarting the service`,
        )
        // Fence the worker before SIGKILL is delivered. Otherwise the event
        // loop can enqueue another request into a process already known to be
        // unusable and turn one failure into a cascade of timeouts.
        this.exited = true
        if (this.activeId === id) this.activeId = undefined
        this.failPending(error)
        this.queued.length = 0
        this.child.kill('SIGKILL')
        reject(error)
      }, writeTimeoutMs())
      timer.unref?.()
      this.pending.set(id, {
        resolve,
        reject,
        timer,
        method,
        args,
        priority: writePriority(method, args),
        trace: timings.getStore()?.trace,
      })
      this.queued.push(id)
      this.drain()
    })
  }

  /**
   * SQLite writes are synchronous in the child. A queued multi-megabyte
   * checkpoint must not make a lease renewal wait behind every earlier
   * checkpoint. Only queued work is reordered; an already-running transaction
   * is never preempted. Lease release stays normal priority so it cannot jump
   * ahead of a checkpoint from the same owner.
   */
  private drain(): void {
    if (this.activeId !== undefined || this.exited) return
    let selectedIndex = -1
    let selectedId: number | undefined
    let selectedPriority = -Infinity
    for (let index = 0; index < this.queued.length; index += 1) {
      const id = this.queued[index]!
      const pending = this.pending.get(id)
      if (!pending) continue
      if (pending.priority > selectedPriority) {
        selectedIndex = index
        selectedId = id
        selectedPriority = pending.priority
      }
    }
    if (selectedIndex < 0 || selectedId === undefined) {
      this.queued.length = 0
      return
    }
    this.queued.splice(selectedIndex, 1)
    const pending = this.pending.get(selectedId)
    if (!pending) return this.drain()
    this.activeId = selectedId
    try {
      this.child.stdin.write(`${JSON.stringify({
        id: selectedId,
        method: pending.method,
        args: pending.args,
        sentAt: Date.now(),
        trace: pending.trace,
      })}\n`)
    } catch (error) {
      clearTimeout(pending.timer)
      this.pending.delete(selectedId)
      this.exited = true
      this.activeId = undefined
      pending.reject(error)
      this.failPending(error)
      this.drain()
    }
  }

  private failPending(error: unknown): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
    this.activeId = undefined
    this.queued.length = 0
  }

  async close(): Promise<void> {
    if (this.closing) return
    if (this.exited) return
    this.closing = true
    try {
      await this.send('close', [])
    } catch {
      // The connection may already be gone.
    }
    if (!this.exited) {
      await new Promise<void>((resolve) => {
        const timeout = setTimeout(() => {
          this.child.kill('SIGKILL')
          resolve()
        }, 10_000)
        timeout.unref?.()
        this.child.once('exit', () => {
          clearTimeout(timeout)
          resolve()
        })
      })
    }
  }
}

function writePriority(method: string, args: unknown[]): number {
  if (method !== 'acquireLease') return 0
  const body = args[0]
  return body && typeof body === 'object' && (body as { action?: unknown }).action !== 'release' ? 100 : 0
}

function writeTimeoutMs(): number {
  const configured = Number(process.env.MICA_SESSION_WRITE_TIMEOUT_MS)
  return Number.isSafeInteger(configured) && configured > 0 ? configured : 60_000
}
