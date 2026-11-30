import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { execFileSync } from 'node:child_process'
import { createSessionReader, filterCurrentThinking } from './session-reader'
import { historyPage } from './chat-history-page'

describe('session reader', () => {
  it('reads small snapshots without a worker and distinguishes missing or invalid data from empty history', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'session-reader-small-'))
    const file = join(dir, 'session.json')
    let workers = 0
    const read = createSessionReader({ startWorker() { workers++; throw new Error('unexpected worker') } })
    try {
      expect(await read(file)).toMatchObject({ error: '找不到这条会话记录' })
      writeFileSync(file, '{incomplete')
      expect(await read(file)).toMatchObject({ error: '暂时无法读取会话记录' })
      writeFileSync(file, JSON.stringify({ snapshot: { conversationMessages: [] } }))
      const pending = read(file)
      expect(read(file)).toBe(pending)
      const result = await pending
      expect(result.history).toEqual([])
      expect(result.error).toBeUndefined()
      expect(await read(file)).toBe(result)
      expect(workers).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('marks the completed turn duration on its last reply, and pages keep it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'session-reader-duration-'))
    const file = join(dir, 'session.json')
    try {
      writeFileSync(file, JSON.stringify({ snapshot: {
        conversationMessages: [
          { role: 'user', content: 'question', sentAt: 1795968863240 },
          { role: 'assistant', content: '工具前说明', finishedAt: 1795968864500 },
          { role: 'assistant', content: 'answer', finishedAt: 1795968871688 }
        ],
        turnTimings: [
          { startedAt: 1795968863264, endedAt: 1795968871694, outcome: 'completed', segments: [] },
          { startedAt: 1795968900000, endedAt: 1795968910000, outcome: 'aborted', segments: [] }
        ]
      } }))
      // A worker load failure would log and fall back to reading in process.
      const errors = []
      const original = console.warn
      console.warn = (...args) => errors.push(args.join(' '))
      let page
      try {
        page = historyPage((await createSessionReader({ inlineBytes: 0 })(file)).history)
      } finally {
        console.warn = original
      }
      expect(errors).toEqual([])
      expect(page.rows.map(({ role, turnDurationMs }) => ({ role, turnDurationMs }))).toEqual([
        { role: 'user', turnDurationMs: undefined },
        // 工具前的那段说明不打时长，只有这一轮最后一条正文带。
        { role: 'assistant', turnDurationMs: undefined },
        { role: 'assistant', turnDurationMs: 8430 }
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps the recorded send and finish times and drops the ones nobody recorded', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'session-reader-times-'))
    const file = join(dir, 'session.json')
    try {
      writeFileSync(file, JSON.stringify({ snapshot: { conversationMessages: [
        { role: 'user', content: 'question', sentAt: 1_760_000_000_000 },
        { role: 'assistant', content: 'answer', finishedAt: 1_760_000_002_500 },
        { role: 'user', content: 'legacy question' },
        { role: 'assistant', content: 'legacy answer' },
        { role: 'user', content: 'broken time', sentAt: 'yesterday' },
        { role: 'assistant', content: 'negative time', finishedAt: -1 },
        { role: 'notice', content: 'note', sentAt: 1_760_000_000_000 }
      ] } }))
      const rows = (await createSessionReader()(file)).history
      expect(rows.map(({ role, text, sentAt, finishedAt }) => ({ role, text, sentAt, finishedAt }))).toEqual([
        { role: 'user', text: 'question', sentAt: 1_760_000_000_000, finishedAt: undefined },
        { role: 'assistant', text: 'answer', sentAt: undefined, finishedAt: 1_760_000_002_500 },
        { role: 'user', text: 'legacy question', sentAt: undefined, finishedAt: undefined },
        { role: 'assistant', text: 'legacy answer', sentAt: undefined, finishedAt: undefined },
        { role: 'user', text: 'broken time', sentAt: undefined, finishedAt: undefined },
        { role: 'assistant', text: 'negative time', sentAt: undefined, finishedAt: undefined },
        // Notices are not messages: they never carry a send or finish time.
        { role: 'notice', text: 'note', sentAt: undefined, finishedAt: undefined }
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('restores notice previews and complete text from the session', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'session-reader-notice-'))
    const file = join(dir, 'session.json')
    try {
      writeFileSync(file, JSON.stringify({ snapshot: { conversationMessages: [
        { role: 'notice', content: '完整摘要', displayContent: '短摘要…', variant: 'digest' }
      ] } }))
      expect((await createSessionReader()(file)).history[0]).toMatchObject({
        role: 'notice', text: '短摘要…', fullText: '完整摘要', variant: 'digest'
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
  it('filters checkpoints from a previous endpoint or protocol', () => {
    const history = [
      { role: 'user', text: 'question' },
      { role: 'assistant', kind: 'reasoning', text: 'old', providerId: 'p', protocol: 'openai_responses', model: 'm', apiBase: 'https://old' }
    ]
    expect(filterCurrentThinking(history, { id: 'p', protocol: 'openai_responses', api_base: 'https://old' })).toEqual(history)
    expect(filterCurrentThinking(history, { id: 'p', protocol: 'openai_responses', api_base: 'https://new' })).toEqual([history[0]])
    expect(filterCurrentThinking(history, { id: 'p', protocol: 'openai_chat_completions', api_base: 'https://old' })).toEqual([history[0]])
  })
  it('restores interrupted thinking only for the matching Responses model', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'session-reader-thinking-'))
    const file = join(dir, 'session.json')
    const read = createSessionReader()
    const snapshot = {
      providerId: 'p', protocol: 'openai_responses', model: 'm',
      messages: [], conversationMessages: [{ role: 'user', content: 'question' }],
      interruptedThinking: { providerId: 'p', protocol: 'openai_responses', model: 'm', apiBase: 'https://test', text: 'first\n\nsecond' }
    }
    try {
      writeFileSync(file, JSON.stringify({ turnState: 'aborted', snapshot }))
      expect((await read(file)).history.at(-1)).toMatchObject({ role: 'assistant', kind: 'reasoning', text: 'first\n\nsecond' })
      snapshot.model = 'another-model'
      writeFileSync(file, JSON.stringify({ turnState: 'aborted', snapshot }))
      expect((await read(file)).history.map((row) => row.kind)).not.toContain('reasoning')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('exposes an active checkpoint when restoring a running session', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'session-reader-active-thinking-'))
    const file = join(dir, 'session.json')
    const read = createSessionReader()
    const snapshot = {
      providerId: 'p', protocol: 'openai_responses', model: 'm', messages: [],
      conversationMessages: [{ role: 'user', content: 'question' }],
      activeThinking: { providerId: 'p', protocol: 'openai_responses', model: 'm', apiBase: '', text: 'completed' }
    }
    try {
      writeFileSync(file, JSON.stringify({ turnState: 'running', snapshot }))
      expect((await read(file)).history.at(-1)).toMatchObject({ role: 'assistant', kind: 'reasoning', text: 'completed', activeCheckpoint: true })
      snapshot.model = 'different'
      writeFileSync(file, JSON.stringify({ turnState: 'running', snapshot }))
      expect((await read(file)).history.some((row) => row.kind === 'reasoning')).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('recovers only completed todo writes from the last turn in pi history', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'session-reader-todo-'))
    const file = join(dir, 'session.json')
    const read = createSessionReader()
    const plan = { todos: [{ content: 'Test', status: 'in_progress' }] }
    const write = async (messages) => {
      writeFileSync(file, JSON.stringify({ turnState: 'aborted', snapshot: { messages } }))
      return (await read(file)).meta.todoInput
    }
    try {
      const messages = [
        { role: 'user', content: 'work' },
        { role: 'assistant', content: [{ type: 'toolCall', id: 'a|fc_a', name: 'todo_write', arguments: plan }] },
        { role: 'toolResult', toolCallId: 'a|fc_a', content: [{ type: 'text', text: 'ok' }], isError: false }
      ]
      expect(await write(messages)).toEqual(plan)
      expect(await write([...messages, { role: 'user', content: 'new turn' }])).toBeNull()
      expect(
        await write([
          ...messages,
          {
            role: 'user',
            content: [
              { type: 'text', text: 'new turn with attachment' },
              { type: 'image', data: 'image', mimeType: 'image/png' }
            ]
          }
        ])
      ).toBeNull()
      expect(await write(messages.slice(0, 2))).toBeNull()
      expect(await write([
        ...messages.slice(0, 2),
        { role: 'toolResult', toolCallId: 'a|fc_a', content: [{ type: 'text', text: 'failed' }], isError: true }
      ])).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
  it('projects history and metadata in a worker and reads fresh data on later requests', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'session-reader-'))
    const file = join(dir, 'session.json')
    try {
      writeFileSync(
        file,
        JSON.stringify({
          cwd: ' /tmp ',
          snapshot: {
            providerId: 'p',
            conversationMessages: [
              { role: 'user', content: [{ type: 'text', text: 'hello' }, { type: 'image' }] }
            ],
            usageHistory: [{ inputTokens: 100, cachedInputTokens: 0 }, { inputTokens: 100, cachedInputTokens: 25 }],
            displayUsage: { totalTokens: 42, compactedAt: '2026-11-30T00:00:00Z' }
          }
        })
      )
      const read = createSessionReader({ inlineBytes: 0 })
      const first = read(file)
      expect(read(file)).toBe(first)
      const result = await first
      expect(result.history).toEqual([
        {
          role: 'user',
          text: 'hello[图片]',
          variant: null,
          command: null,
          status: null,
          usage: null,
          stop_reason: null
        }
      ])
      expect(result.meta).toMatchObject({
        providerId: 'p',
        cwd: '/tmp',
        cachedRate: 0.25,
        contextUsage: { totalTokens: 42, estimated: true },
        lastUsage: { inputTokens: 100, cachedInputTokens: 25 },
        role: 'default'
      })
      writeFileSync(file, '{bad')
      expect(await read(file)).toMatchObject({ history: [], meta: null, error: '暂时无法读取会话记录' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('does not join a read of an older file revision or let it replace the current cache', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'session-reader-revision-'))
    const file = join(dir, 'session.json')
    const workers = []
    const read = createSessionReader({
      inlineBytes: 0,
      startWorker: () => {
        const worker = new EventEmitter()
        workers.push(worker)
        return worker
      }
    })
    try {
      writeFileSync(file, '{"revision":1}')
      const old = read(file)
      expect(read(file)).toBe(old)
      writeFileSync(file, '{"revision":"newer revision"}')
      const current = read(file)
      expect(current).not.toBe(old)
      expect(workers).toHaveLength(2)
      const latest = { history: [{ role: 'notice', text: 'summary finished' }], meta: null }
      workers[1].emit('message', latest)
      expect(await current).toBe(latest)
      workers[0].emit('message', {
        history: [{ role: 'notice', text: 'still running' }],
        meta: null
      })
      await old
      expect(await read(file)).toBe(latest)
      expect(workers).toHaveLength(2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('shares concurrent work and recovers from worker failures', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'session-reader-fallback-'))
    const file = join(dir, 'session.json')
    writeFileSync(file, JSON.stringify({ snapshot: { conversationMessages: [{ role: 'user', content: 'saved' }] } }))
    try {
      let calls = 0
      const read = createSessionReader({
        inlineBytes: 0,
        startWorker: () => {
          calls++
          const worker = new EventEmitter()
          queueMicrotask(() => worker.emit('error', new Error('failed')))
          return worker
        }
      })
      const [result] = await Promise.all([read(file), read(file)])
      expect(result.history[0].text).toBe('saved')
      expect(calls).toBe(1)
      expect((await read(file)).history[0].text).toBe('saved')
      expect(calls).toBe(2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reads sessions when the parent was started with module input mode', () => {
    const dir = mkdtempSync(join(tmpdir(), 'session-reader-argv-'))
    const file = join(dir, 'session.json')
    try {
      writeFileSync(file, JSON.stringify({ snapshot: { conversationMessages: [{ role: 'user', content: 'saved' }] } }))
      const moduleUrl = new URL('./session-reader.js', import.meta.url).href
      const script = `import { createSessionReader } from ${JSON.stringify(moduleUrl)}; const result = await createSessionReader({ inlineBytes: 0 })(${JSON.stringify(file)}); console.log(JSON.stringify(result.history))`
      const output = execFileSync('node', ['--input-type=module', '-e', script], { encoding: 'utf8' })
      expect(JSON.parse(output)[0].text).toBe('saved')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
