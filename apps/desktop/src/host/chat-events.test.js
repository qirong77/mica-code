import { describe, expect, it } from 'bun:test'
import {
  appendBufferedEvent,
  buildAppServerArgs,
  buildChatEnv,
  buildTurnStartParams,
  CHAT_MCP_INIT_TIMEOUT_MS,
  codexNotificationToEvent,
  createChatEventPacer,
  tokensFromCodexUsage
} from './chat-events'

function timerHarness() {
  let scheduled = null
  return {
    setTimer(callback, delay) {
      scheduled = { callback, delay }
      return scheduled
    },
    clearTimer(timer) {
      if (scheduled === timer) scheduled = null
    },
    fire() {
      const timer = scheduled
      scheduled = null
      timer?.callback()
    },
    delay() {
      return scheduled?.delay
    }
  }
}

function record(sequence, type, text, sessionID = 's1') {
  return {
    sequence,
    event: { type, sessionID, part: { type, text } }
  }
}

describe('chat event buffering', () => {
  it('keeps a delivered steer between text deltas in both live and replay streams', () => {
    const notification = {
      method: 'mica/queue/dequeue', emittedAtMs: 123,
      params: { threadId: 's1', input: { id: 'q1', text: '进度如何', queueMode: 'after_iteration' } }
    }
    const event = codexNotificationToEvent(notification, 'q1')
    expect(event).toEqual({
      type: 'steer_input', timestamp: 123, sessionID: 's1', clientMessageId: 'q1', text: '进度如何'
    })
    expect(codexNotificationToEvent(notification)).toBeNull()
    expect(codexNotificationToEvent(notification, 'another-id')).toBeNull()
    const events = []
    const emitted = []
    const pacer = createChatEventPacer((value) => emitted.push(value), timerHarness())
    for (const value of [record(1, 'text', '正在验证'), { sequence: 2, event }, record(3, 'text', '已经改好')]) {
      appendBufferedEvent(events, value)
      pacer.push(value)
    }
    pacer.flush()
    expect(events.map(({ event }) => event.type)).toEqual(['text', 'steer_input', 'text'])
    expect(emitted).toEqual(events)
  })

  it('does not turn a plugin or system queue item into a user steer row', () => {
    const notification = {
      method: 'mica/queue/dequeue',
      params: { threadId: 's1', input: { id: 'internal-1', text: 'internal wake', source: 'system' } }
    }
    expect(codexNotificationToEvent(notification, 'internal-1')).toBeNull()
  })

  it('projects a notice preview and full text together', () => {
    expect(codexNotificationToEvent({
      method: 'mica/notice/updated',
      params: { notice: { role: 'notice', content: '完整摘要', displayContent: '短摘要…', title: '摘要标题', variant: 'digest' } }
    })).toMatchObject({ text: '短摘要…', fullText: '完整摘要', title: '摘要标题' })
  })
  it('projects saved notice progress updates without replacing history or losing replay data', () => {
    const events = []
    const emitted = []
    const timers = timerHarness()
    const pacer = createChatEventPacer((value) => emitted.push(value), timers)
    for (const [index, status] of ['running', 'success'].entries()) {
      const event = codexNotificationToEvent({
        method: 'mica/notice/updated',
        emittedAtMs: 123 + index,
        params: {
          threadId: 's1',
          notice: { role: 'notice', content: status, variant: 'info', command: '/progress', status },
          replace: true,
          noticeIndex: 3
        }
      })
      expect(event).toEqual({
        type: 'notice', timestamp: 123 + index, sessionID: 's1', text: status,
        variant: 'info', command: '/progress', status, replace: true, noticeIndex: 3
      })
      const value = { sequence: index + 1, event }
      appendBufferedEvent(events, value)
      pacer.push(value)
    }
    expect(events).toHaveLength(2)
    expect(emitted).toEqual(events)
  })

  it('defaults notice replacement to false while preserving the existing warning projection', () => {
    const notice = codexNotificationToEvent({
      method: 'mica/notice/updated',
      params: { notice: { content: 'Saved' } }
    })
    expect(notice).toMatchObject({ type: 'notice', text: 'Saved', replace: false })
    expect(notice).not.toHaveProperty('noticeIndex')
    expect(notice).not.toHaveProperty('title')
    expect(codexNotificationToEvent({
      method: 'warning', emittedAtMs: 123,
      params: { threadId: 's1', warning: { message: 'Non-fatal' } }
    })).toEqual({ type: 'notice', timestamp: 123, sessionID: 's1', variant: 'warn', text: 'Non-fatal' })
  })

  it('projects only safe non-negative integer notice slots', () => {
    for (const noticeIndex of [0, 1, Number.MAX_SAFE_INTEGER]) {
      expect(codexNotificationToEvent({
        method: 'mica/notice/updated',
        params: { notice: { content: 'Saved' }, noticeIndex }
      })).toMatchObject({ noticeIndex })
    }
    for (const noticeIndex of [undefined, null, -1, 0.5, '0', NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(codexNotificationToEvent({
        method: 'mica/notice/updated',
        params: { notice: { content: 'Saved' }, noticeIndex }
      })).not.toHaveProperty('noticeIndex')
    }
  })

  it('keeps attempt boundaries when buffering and pacing text', () => {
    const events = []
    const emitted = []
    const timers = timerHarness()
    const pacer = createChatEventPacer((value) => emitted.push(value), timers)
    const first = { ...record(1, 'text', 'old'), event: { ...record(1, 'text', 'old').event, attemptId: 'a' } }
    const second = { ...record(2, 'text', 'new'), event: { ...record(2, 'text', 'new').event, attemptId: 'b' } }
    for (const value of [first, second]) {
      appendBufferedEvent(events, value)
      pacer.push(value)
    }
    pacer.push({ sequence: 3, event: { type: 'text_rollback', attemptId: 'b', length: 3 } })
    expect(events).toEqual([first, second])
    expect(emitted.map((value) => value.event.type)).toEqual(['text', 'text', 'text_rollback'])
    expect(emitted[1].event.attemptId).toBe('b')
  })

  it('preserves attempt ids when projecting notifications', () => {
    const delta = codexNotificationToEvent({ method: 'item/agentMessage/delta', params: { delta: 'x', micaAttemptId: 't:1' } })
    const reasoning = codexNotificationToEvent({ method: 'item/reasoning/textDelta', params: { delta: 'think', micaAttemptId: 't:1' } })
    const rollback = codexNotificationToEvent({ method: 'mica/agentMessage/textRollback', params: { length: 1, micaAttemptId: 't:1' } })
    const thinkingRollback = codexNotificationToEvent({ method: 'mica/reasoning/textRollback', params: { threadId: 's', turnId: 't', itemId: 'i', length: 5, micaAttemptId: 't:1' } })
    const thinkingReset = codexNotificationToEvent({ method: 'mica/reasoning/reset', params: { threadId: 's', turnId: 't' } })
    expect(delta.attemptId).toBe('t:1')
    expect(reasoning.attemptId).toBe('t:1')
    expect(rollback.attemptId).toBe('t:1')
    expect(thinkingRollback).toMatchObject({ type: 'reasoning_rollback', sessionID: 's', length: 5, attemptId: 't:1' })
    expect(thinkingReset).toMatchObject({ type: 'reasoning_reset', sessionID: 's' })
  })
  it('keeps reasoning attempts separate through buffering and pacing before rollback', () => {
    const events = []
    const emitted = []
    const timers = timerHarness()
    const pacer = createChatEventPacer((value) => emitted.push(value), timers)
    for (const [sequence, attemptId] of [[1, 'a'], [2, 'b']]) {
      const value = { sequence, event: { type: 'reasoning', sessionID: 's', attemptId, part: { text: attemptId } } }
      appendBufferedEvent(events, value)
      pacer.push(value)
    }
    const rollback = { sequence: 3, event: { type: 'reasoning_rollback', attemptId: 'b', length: 1 } }
    appendBufferedEvent(events, rollback)
    pacer.push(rollback)
    timers.fire()
    expect(events.map(({ event }) => event.attemptId)).toEqual(['a', 'b', 'b'])
    expect(emitted.map(({ event }) => event.type)).toEqual(['reasoning', 'reasoning', 'reasoning_rollback'])
  })
  it('coalesces long text and reasoning delta streams without crossing part boundaries', () => {
    const events = []
    for (let sequence = 1; sequence <= 1000; sequence++) {
      appendBufferedEvent(events, {
        sequence,
        event: {
          type: 'text',
          sessionID: 's1',
          part: { type: 'text', text: String(sequence % 10) }
        }
      })
    }
    appendBufferedEvent(events, {
      sequence: 1001,
      event: { type: 'tool_use', sessionID: 's1', part: { type: 'tool', tool: 'read_file' } }
    })
    appendBufferedEvent(events, {
      sequence: 1002,
      event: {
        type: 'reasoning',
        sessionID: 's1',
        part: { type: 'reasoning', text: 'after tool' }
      }
    })

    expect(events).toHaveLength(3)
    expect(events[0].sequence).toBe(1000)
    expect(events[0].event.part.text).toHaveLength(1000)
    expect(events.map((record) => record.event.type)).toEqual(['text', 'tool_use', 'reasoning'])
  })
})

describe('chat live event pacing', () => {
  it('coalesces consecutive deltas until the pacing window expires', () => {
    const emitted = []
    const timers = timerHarness()
    const pacer = createChatEventPacer((value) => emitted.push(value), timers)
    const first = record(1, 'text', 'hello ')

    pacer.push(first)
    pacer.push(record(2, 'text', 'world'))

    expect(emitted).toEqual([])
    expect(timers.delay()).toBe(32)
    timers.fire()
    expect(emitted).toEqual([record(2, 'text', 'hello world')])
    expect(first).toEqual(record(1, 'text', 'hello '))
  })

  it('flushes in order at type, session, and non-delta boundaries', () => {
    const emitted = []
    const timers = timerHarness()
    const pacer = createChatEventPacer((value) => emitted.push(value), timers)
    const tool = {
      sequence: 5,
      event: { type: 'tool_use', sessionID: 's2', part: { tool: 'read_file' } }
    }

    pacer.push(record(1, 'text', 'a'))
    pacer.push(record(2, 'reasoning', 'b'))
    pacer.push(record(3, 'reasoning', 'c', 's2'))
    pacer.push(record(4, 'reasoning', 'd', 's2'))
    pacer.push(tool)

    expect(emitted).toEqual([
      record(1, 'text', 'a'),
      record(2, 'reasoning', 'b'),
      record(4, 'reasoning', 'cd', 's2'),
      tool
    ])
    timers.fire()
    expect(emitted).toHaveLength(4)
  })

  it('supports an explicit flush before process exit', () => {
    const emitted = []
    const timers = timerHarness()
    const pacer = createChatEventPacer((value) => emitted.push(value), timers)

    pacer.push(record(7, 'text', 'partial'))
    expect(pacer.flush()).toBe(true)
    expect(pacer.flush()).toBe(false)
    expect(emitted).toEqual([record(7, 'text', 'partial')])
    timers.fire()
    expect(emitted).toHaveLength(1)
  })
})

describe('chat CLI arguments', () => {
  it('bounds managed MCP startup through an environment variable compatible with older CLIs', () => {
    const source = { PATH: '/usr/bin' }
    expect(buildChatEnv(source)).toEqual({
      PATH: '/usr/bin',
      MICA_MCP_INIT_TIMEOUT_MS: String(CHAT_MCP_INIT_TIMEOUT_MS)
    })
    expect(source).toEqual({ PATH: '/usr/bin' })
  })

  it('builds resident app-server arguments with overrides', () => {
    expect(
      buildAppServerArgs({
        sessionId: 's1',
        cwd: '/tmp/work',
        model: 'krill/gpt-5.6-terra',
        variant: 'high',
        role: 'coder',
        maxTurns: 50
      })
    ).toEqual([
      'app-server',
      '--thinking',
      '--session',
      's1',
      '--dir',
      '/tmp/work',
      '--model',
      'krill/gpt-5.6-terra',
      '--variant',
      'high',
      '--role',
      'coder',
      '--max-turns',
      '50'
    ])
  })

  it('omits optional app-server flags when absent', () => {
    const args = buildAppServerArgs({})
    expect(args[0]).toBe('app-server')
    expect(args).toContain('--thinking')
    for (const flag of [
      '--session',
      '--dir',
      '--model',
      '--variant',
      '--role',
      '--max-turns',
      '--mcp-config'
    ]) {
      expect(args).not.toContain(flag)
    }
  })

  // 受控浏览器 / 终端以 MCP 接入：每会话一份配置，与账号配置合并。
  it('passes the per-session mcp config through to app-server', () => {
    const args = buildAppServerArgs({
      sessionId: 's1',
      mcpConfigPath: '/home/u/.mica/desktop/mcp/x.json'
    })
    expect(args.slice(-2)).toEqual(['--mcp-config', '/home/u/.mica/desktop/mcp/x.json'])
  })

  it('forwards the composer role so a resident host can switch without respawning', () => {
    expect(
      buildTurnStartParams({
        threadId: 's1',
        prompt: 'hi',
        cwd: '/tmp/work',
        model: 'krill/gpt-5.6-terra',
        variant: 'high',
        role: 'reviewer',
        clientMessageId: 'm1'
      })
    ).toEqual({
      threadId: 's1',
      micaTextRollback: true,
      micaThinkingRollback: true,
      input: [{ type: 'text', text: 'hi' }],
      cwd: '/tmp/work',
      model: 'krill/gpt-5.6-terra',
      effort: 'high',
      role: 'reviewer',
      clientMessageId: 'm1'
    })
  })

  it('omits the Mica-only params when the composer has no override', () => {
    const params = buildTurnStartParams({ threadId: '', prompt: 'hi' })
    expect(params).toEqual({ threadId: '', micaTextRollback: true, micaThinkingRollback: true, input: [{ type: 'text', text: 'hi' }] })
    expect(params).not.toHaveProperty('role')
    expect(params).not.toHaveProperty('clientMessageId')
  })

  it('maps codex turn/started to a step_start app event', () => {
    const event = codexNotificationToEvent({
      method: 'turn/started',
      emittedAtMs: 1234,
      params: { threadId: 's1', turn: { id: 'turn-1', status: 'inProgress' } }
    })
    expect(event).toMatchObject({
      type: 'step_start',
      timestamp: 1234,
      sessionID: 's1',
      turnId: 'turn-1'
    })
  })

  it('maps codex warning notifications to a non-terminal notice event', () => {
    const event = codexNotificationToEvent({
      method: 'warning',
      emittedAtMs: 99,
      params: { threadId: 's1', turnId: '', warning: { message: 'MCP init failed: boom' } }
    })
    expect(event).toMatchObject({
      type: 'notice',
      timestamp: 99,
      sessionID: 's1',
      variant: 'warn',
      text: 'MCP init failed: boom'
    })
  })

  it('maps retry progress to a non-terminal retrying event', () => {
    expect(
      codexNotificationToEvent({
        method: 'mica/turn/retrying',
        emittedAtMs: 4321,
        params: {
          threadId: 's1',
          turnId: 'turn-1',
          attempt: 2,
          maxAttempts: 5,
          delayMs: 10000,
          error: 'provider 503'
        }
      })
    ).toEqual({
      type: 'retrying',
      timestamp: 4321,
      sessionID: 's1',
      attempt: 2,
      delayMs: 10000,
      maxAttempts: 5,
      error: 'provider 503'
    })
    // 字段缺失时给安全默认值，渲染层不用再判空。
    expect(
      codexNotificationToEvent({ method: 'mica/turn/retrying', params: { threadId: 's1' } })
    ).toMatchObject({
      type: 'retrying',
      sessionID: 's1',
      attempt: 0,
      delayMs: 0,
      maxAttempts: 0,
      error: ''
    })
  })

  it('maps finalizing progress to a non-terminal finalizing event', () => {
    expect(
      codexNotificationToEvent({
        method: 'mica/turn/finalizing',
        emittedAtMs: 5000,
        params: { threadId: 's1', turnId: 'turn-1' }
      })
    ).toEqual({ type: 'finalizing', timestamp: 5000, sessionID: 's1' })
  })

  it('maps codex agentMessage/reasoning deltas to text/reasoning events', () => {
    expect(
      codexNotificationToEvent({
        method: 'item/agentMessage/delta',
        params: { threadId: 's1', turnId: 't1', itemId: 'i1', delta: 'hi' }
      })
    ).toMatchObject({ type: 'text', part: { type: 'text', text: 'hi' } })
    expect(
      codexNotificationToEvent({
        method: 'item/reasoning/textDelta',
        params: { threadId: 's1', turnId: 't1', itemId: 'i1', delta: 'think', contentIndex: 0 }
      })
    ).toMatchObject({ type: 'reasoning', part: { type: 'reasoning', text: 'think' } })
  })

  it('maps codex commandExecution items to pending/completed tool events', () => {
    const started = codexNotificationToEvent({
      method: 'item/started',
      params: {
        threadId: 's1',
        turnId: 't1',
        item: {
          type: 'commandExecution',
          id: 'c1',
          command: 'run_shell {"cmd":"ls"}',
          displayText: '$ ls',
          status: 'inProgress'
        }
      }
    })
    expect(started).toMatchObject({
      type: 'tool_use',
      part: {
        type: 'tool',
        tool: 'run_shell',
        callID: 'c1',
        displayText: '$ ls',
        state: { status: 'pending', input: { cmd: 'ls' } }
      }
    })
    const completed = codexNotificationToEvent({
      method: 'item/completed',
      params: {
        threadId: 's1',
        turnId: 't1',
        item: {
          type: 'commandExecution',
          id: 'c1',
          command: 'run_shell',
          displayText: '$ ls',
          status: 'completed',
          aggregatedOutput: 'out'
        }
      }
    })
    expect(completed).toMatchObject({
      type: 'tool_use',
      part: {
        type: 'tool',
        callID: 'c1',
        displayText: '$ ls',
        state: { status: 'completed', output: 'out' }
      }
    })
  })

  it('parses tool input on the first space so JSON string runs of spaces survive', () => {
    const event = codexNotificationToEvent({
      method: 'item/started',
      params: {
        threadId: 's1',
        turnId: 't1',
        item: {
          type: 'commandExecution',
          id: 'c2',
          command: 'write_file {"path":"a.txt","text":"a  b"}',
          status: 'inProgress'
        }
      }
    })
    expect(event.part.tool).toBe('write_file')
    expect(event.part.state.input).toEqual({ path: 'a.txt', text: 'a  b' })
  })

  it('maps codex turn/completed and token usage for step_finish', () => {
    const event = codexNotificationToEvent({
      method: 'turn/completed',
      params: {
        threadId: 's1',
        turn: { id: 't1', status: 'completed' }
      }
    })
    expect(event).toMatchObject({ type: 'step_finish', part: { reason: 'completed' } })
    expect(
      codexNotificationToEvent({
        method: 'thread/tokenUsage/updated',
        params: {
          threadId: 's1',
          turnId: 't1',
          tokenUsage: {
            total: { total_tokens: 100 },
            last: {
              total_tokens: 10,
              input_tokens: 4,
              cached_input_tokens: 2,
              output_tokens: 6,
              reasoning_output_tokens: 1,
              cache_write_input_tokens: 0
            }
          }
        }
      })
    ).toMatchObject({ type: 'usage', tokenUsage: expect.any(Object) })
  })

  it('carries the failed turn error message through step_finish', () => {
    const event = codexNotificationToEvent({
      method: 'turn/completed',
      params: {
        threadId: 's1',
        turn: { id: 't1', status: 'failed', error: { message: '400 unknown model' } }
      }
    })
    expect(event).toMatchObject({
      type: 'step_finish',
      part: { reason: 'error', error: '400 unknown model' }
    })
  })

  it('builds status-line tokens from the latest request, not the turn total', () => {
    expect(
      tokensFromCodexUsage({
        total: {
          total_tokens: 100,
          input_tokens: 40,
          cached_input_tokens: 20,
          output_tokens: 60,
          reasoning_output_tokens: 10,
          cache_write_input_tokens: 5
        },
        last: {
          total_tokens: 10,
          input_tokens: 4,
          cached_input_tokens: 2,
          output_tokens: 6,
          reasoning_output_tokens: 1,
          cache_write_input_tokens: 3
        }
      })
    ).toEqual({
      total: 10,
      input: 4,
      output: 6,
      reasoning: 1,
      cache: { read: 2, write: 3 }
    })
    // 回退：没有 last 时仍用 total（单次请求或旧协议）。
    expect(
      tokensFromCodexUsage({
        total: {
          total_tokens: 100,
          input_tokens: 40,
          cached_input_tokens: 20,
          output_tokens: 60
        }
      })
    ).toEqual({
      total: 100,
      input: 40,
      output: 60,
      reasoning: 0,
      cache: { read: 20, write: 0 }
    })
    expect(tokensFromCodexUsage(null)).toEqual({
      total: 0,
      input: 0,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 }
    })
  })

  it('maps mica background task snapshots to background_tasks events', () => {
    const event = codexNotificationToEvent({
      method: 'mica/backgroundTasks/updated',
      emittedAtMs: 5678,
      params: {
        threadId: 's1',
        tasks: [
          {
            id: 'abc123',
            command: 'npm run dev',
            cwd: '/tmp/proj',
            shell: '/bin/bash',
            status: 'running',
            startedAt: '2026-08-06T00:00:00.000Z'
          }
        ]
      }
    })
    expect(event).toMatchObject({
      type: 'background_tasks',
      timestamp: 5678,
      sessionID: 's1',
      tasks: [{ id: 'abc123', command: 'npm run dev', status: 'running' }]
    })
  })

  it('maps mica wait snapshots to wait_tasks events', () => {
    const event = codexNotificationToEvent({
      method: 'mica/waitTasks/updated',
      emittedAtMs: 91011,
      params: {
        threadId: 's1',
        tasks: [
          {
            id: 'w1',
            kind: 'file',
            label: '/tmp/out.txt 出现',
            status: 'waiting',
            startedAt: 1234,
            polls: 3,
            timeoutMs: 60000
          }
        ]
      }
    })
    expect(event).toMatchObject({
      type: 'wait_tasks',
      timestamp: 91011,
      sessionID: 's1',
      tasks: [{ id: 'w1', kind: 'file', status: 'waiting', polls: 3 }]
    })
  })

  it('maps mica subagent snapshots to subagent_tasks events', () => {
    const event = codexNotificationToEvent({
      method: 'mica/subagentTasks/updated',
      params: {
        threadId: 's1',
        tasks: [
          {
            taskId: 'task-1',
            parentTaskId: 'task-0',
            subagentType: 'Explore',
            description: 'find usages',
            status: 'running',
            startedAt: '2026-08-06T00:00:00.000Z',
            activities: [
              {
                id: 'a1',
                summary: 'searching files',
                toolName: 'grep_search',
                startedAt: '2026-08-06T00:00:01.000Z'
              }
            ]
          }
        ]
      }
    })
    expect(event).toMatchObject({
      type: 'subagent_tasks',
      sessionID: 's1',
      tasks: [{ taskId: 'task-1', subagentType: 'Explore', status: 'running' }]
    })
  })

  it('defaults missing task arrays to empty lists', () => {
    expect(
      codexNotificationToEvent({
        method: 'mica/backgroundTasks/updated',
        params: { threadId: 's1' }
      })
    ).toMatchObject({ type: 'background_tasks', tasks: [] })
    expect(
      codexNotificationToEvent({ method: 'mica/subagentTasks/updated', params: { threadId: 's1' } })
    ).toMatchObject({ type: 'subagent_tasks', tasks: [] })
  })

  it('maps replaced session history to a session_history_replaced event', () => {
    expect(
      codexNotificationToEvent({
        method: 'mica/sessionHistory/replaced',
        emittedAtMs: 1234,
        params: { threadId: 's1' }
      })
    ).toMatchObject({
      type: 'session_history_replaced',
      timestamp: 1234,
      sessionID: 's1'
    })
    expect(
      codexNotificationToEvent({ method: 'mica/sessionHistory/replaced', params: {} })
    ).toMatchObject({ type: 'session_history_replaced', sessionID: null })
  })
})
