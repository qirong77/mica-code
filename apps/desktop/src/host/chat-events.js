export function appendBufferedEvent(events, record, maxParts = 500) {
  const event = record.event
  const previous = events.at(-1)
  if (
    previous &&
    (event.type === 'text' || event.type === 'reasoning') &&
    previous.event.type === event.type &&
    previous.event.sessionID === event.sessionID &&
    previous.event.attemptId === event.attemptId
  ) {
    previous.sequence = record.sequence
    previous.event = {
      ...previous.event,
      part: {
        ...previous.event.part,
        text: `${previous.event.part?.text || ''}${event.part?.text || ''}`
      }
    }
    return
  }
  events.push(record)
  if (events.length > maxParts) events.shift()
}

function isPaceableDelta(event) {
  return event?.type === 'text' || event?.type === 'reasoning'
}

function copyDeltaRecord(record) {
  return {
    ...record,
    event: {
      ...record.event,
      part: { ...record.event?.part }
    }
  }
}

function canMergeDelta(previous, next) {
  return (
    isPaceableDelta(previous?.event) &&
    isPaceableDelta(next?.event) &&
    previous.event.type === next.event.type &&
    previous.event.sessionID === next.event.sessionID &&
    previous.event.attemptId === next.event.attemptId
  )
}

function mergeDelta(previous, next) {
  return {
    ...previous,
    sequence: next.sequence,
    event: {
      ...previous.event,
      part: {
        ...previous.event.part,
        text: `${previous.event.part?.text || ''}${next.event.part?.text || ''}`
      }
    }
  }
}

export function createChatEventPacer(
  emit,
  { delayMs = 32, setTimer = setTimeout, clearTimer = clearTimeout } = {}
) {
  let pending = null
  let timer = null

  const flush = () => {
    if (timer !== null) {
      clearTimer(timer)
      timer = null
    }
    if (!pending) return false
    const record = pending
    pending = null
    emit(record)
    return true
  }

  const schedule = () => {
    timer = setTimer(() => {
      timer = null
      flush()
    }, delayMs)
    timer?.unref?.()
  }

  return {
    push(record) {
      if (!isPaceableDelta(record?.event)) {
        flush()
        emit(record)
        return
      }

      if (pending && !canMergeDelta(pending, record)) flush()
      if (pending) {
        pending = mergeDelta(pending, record)
        return
      }

      pending = copyDeltaRecord(record)
      schedule()
    },
    flush
  }
}

// Chat starts a fresh headless CLI for every turn, so a broken MCP would add
// this delay repeatedly. Two seconds leaves enough room for normal npx-based
// servers while keeping an unavailable server from dominating model TTFT.
export const CHAT_MCP_INIT_TIMEOUT_MS = 2000

export function buildChatEnv(env = process.env) {
  return {
    ...env,
    MICA_MCP_INIT_TIMEOUT_MS: String(CHAT_MCP_INIT_TIMEOUT_MS)
  }
}

// Per-session resident `mica app-server` process: one host per chat node, kept
// alive across turns so repeated messages skip process startup, session reload
// and MCP re-init, and queued inputs get real after_iteration injection.
export function buildAppServerArgs({
  sessionId,
  parentSessionId,
  cwd,
  model,
  variant,
  role,
  maxTurns,
  mcpConfigPath
}) {
  // Keep `--thinking` so reasoning deltas reach the renderer turn log and
  // status line, matching the pre-codex `mica run --format json --thinking`.
  const args = ['app-server', '--thinking']
  if (sessionId) args.push('--session', sessionId)
  // 只有新会话（没有 --session）才传 --parent：resume 时父会话以持久化元数据为准，
  // 再用页签参数覆盖会把一条老会话的来历改成当前页签。
  if (!sessionId && parentSessionId) args.push('--parent', parentSessionId)
  if (cwd) args.push('--dir', cwd)
  if (model) args.push('--model', model)
  if (variant) args.push('--variant', variant)
  if (role) args.push('--role', role)
  if (Number.isInteger(maxTurns) && maxTurns > 0) args.push('--max-turns', String(maxTurns))
  // 受控浏览器 / 终端以 MCP 形式接入：每会话一份配置（带 x-mica-owner），
  // 与用户自己的配置文档合并（不是替换）。
  if (mcpConfigPath) args.push('--mcp-config', mcpConfigPath)
  return args
}

// `turn/start` params. Two Mica extensions ride along: `role` (the resident
// host applies it before the turn — see runAppServer's applyRoleOverride — so
// switching role in the app takes effect and lands in the session snapshot
// without respawning the host) and `clientMessageId` (correlates a rejected
// turn/start with the optimistic message the renderer already rendered so it
// can be rolled back).
// Codex clients never send any of them; the host ignores unknown params.
export function buildTurnStartParams({
  threadId,
  prompt,
  cwd,
  model,
  variant,
  role,
  clientMessageId
}) {
  const params = { threadId: threadId || '', micaTextRollback: true, micaThinkingRollback: true }
  params.input = [{ type: 'text', text: String(prompt || '') }]
  if (cwd) params.cwd = cwd
  if (model) params.model = model
  if (variant) params.effort = variant
  if (role) params.role = role
  if (clientMessageId) params.clientMessageId = clientMessageId
  return params
}

// Map a Codex v2 app-server notification (mica chat-host protocol) to the app's
// internal event shape consumed by the renderer. Returns null for notifications
// that need state accumulation (commandExecution outputDelta, token usage) or
// that have no UI projection.
export function codexNotificationToEvent(notification, steerMessageId = null) {
  const { method, params = {}, emittedAtMs } = notification
  const timestamp = emittedAtMs || Date.now()
  const sessionID = params.threadId || null
  switch (method) {
    case 'mica/queue/dequeue': {
      // Only a turn/steer we sent has a corresponding user bubble. The same
      // queue also drains internal system inputs, which must stay invisible.
      const input = params.input
      if (
        !steerMessageId ||
        input?.id !== steerMessageId ||
        !input.text ||
        (input.source && input.source !== 'ui')
      ) return null
      return { type: 'steer_input', timestamp, sessionID, clientMessageId: input.id, text: input.text }
    }
    case 'turn/started':
      return {
        type: 'step_start',
        timestamp,
        sessionID,
        turnId: params.turn?.id
      }
    case 'turn/completed':
      return {
        type: 'step_finish',
        timestamp,
        sessionID,
        part: {
          type: 'step-finish',
          reason: codexTurnStatusToReason(params.turn?.status),
          error: params.turn?.error?.message || undefined,
          tokens: {
            total: 0,
            input: 0,
            output: 0,
            reasoning: 0,
            cache: { read: 0, write: 0 }
          }
        }
      }
    case 'item/agentMessage/delta':
      return {
        type: 'text',
        timestamp,
        sessionID,
        ...(params.micaAttemptId ? { attemptId: params.micaAttemptId } : {}),
        part: { type: 'text', text: params.delta || '' }
      }
    case 'mica/agentMessage/textRollback':
      return {
        type: 'text_rollback',
        timestamp,
        sessionID,
        length: params.length,
        attemptId: params.micaAttemptId
      }
    case 'mica/reasoning/textRollback':
      return {
        type: 'reasoning_rollback',
        timestamp,
        sessionID,
        length: params.length,
        attemptId: params.micaAttemptId
      }
    case 'mica/reasoning/reset':
      return { type: 'reasoning_reset', timestamp, sessionID }
    case 'item/reasoning/textDelta':
      return {
        type: 'reasoning',
        timestamp,
        sessionID,
        ...(params.micaAttemptId ? { attemptId: params.micaAttemptId } : {}),
        part: { type: 'reasoning', text: params.delta || '' }
      }
    case 'item/started':
      if (params.item?.type !== 'commandExecution') return null
      return {
        type: 'tool_use',
        timestamp,
        sessionID,
        part: {
          type: 'tool',
          tool: commandToolName(params.item.command),
          callID: params.item.id,
          displayText: params.item.displayText || null,
          state: { status: 'pending', input: commandInput(params.item.command) }
        }
      }
    case 'item/completed':
      if (params.item?.type !== 'commandExecution') return null
      return {
        type: 'tool_use',
        timestamp,
        sessionID,
        part: {
          type: 'tool',
          tool: commandToolName(params.item.command),
          callID: params.item.id,
          displayText: params.item.displayText || null,
          state: {
            status: 'completed',
            input: commandInput(params.item.command),
            output: params.item.aggregatedOutput || ''
          }
        }
      }
    case 'item/commandExecution/outputDelta':
      // Accumulated into the item/completed output by chat.js.
      return null
    case 'thread/tokenUsage/updated':
      // Accumulated into step_finish tokens by chat.js.
      return { type: 'usage', timestamp, sessionID, tokenUsage: params.tokenUsage, usageId: params.micaUsageId }
    case 'mica/sessionContext/updated': {
      const { revision, contextUsage, contextWindowSize, lastUsage, cachedRate } = params
      return { type: 'session_context_updated', timestamp, sessionID, meta: { revision, contextUsage, contextWindowSize, lastUsage, cachedRate } }
    }
    case 'mica/backgroundTasks/updated':
      // Host-side snapshot of active background shell tasks, pushed whenever
      // the list changes (change-driven, ~1s poll). Replaces the whole list.
      return {
        type: 'background_tasks',
        timestamp,
        sessionID,
        tasks: Array.isArray(params.tasks) ? params.tasks : []
      }
    case 'mica/subagentTasks/updated':
      // Host-side snapshot of running subagents (foreground + background),
      // pushed whenever the list changes. Replaces the whole list.
      return {
        type: 'subagent_tasks',
        timestamp,
        sessionID,
        tasks: Array.isArray(params.tasks) ? params.tasks : []
      }
    case 'mica/waitTasks/updated':
      // Host-side snapshot of `wait_for` calls that are still waiting. The
      // records only exist inside the app-server process, so this is the only
      // way the dock can show what a blocked turn is waiting on. Replaces the
      // whole list; a released wait simply disappears from the snapshot.
      return {
        type: 'wait_tasks',
        timestamp,
        sessionID,
        tasks: Array.isArray(params.tasks) ? params.tasks : []
      }
    case 'mica/sessionHistory/replaced':
      // A session_* tool replaced the persisted history mid-host. chat.js
      // attaches the reloaded session rows; the renderer swaps its transcript.
      return {
        type: 'session_history_replaced',
        timestamp,
        sessionID
      }
    case 'mica/notice/updated':
      // A saved display-only row: update it in place without reloading history
      // or interrupting any assistant text that is still streaming.
      return {
        type: 'notice',
        timestamp,
        sessionID,
        text: params.notice?.displayContent ?? params.notice?.content ?? '',
        ...(typeof params.notice?.displayContent === 'string' && typeof params.notice?.content === 'string' && params.notice.displayContent !== params.notice.content
          ? { fullText: params.notice.content }
          : {}),
        variant: params.notice?.variant,
        ...(typeof params.notice?.title === 'string' && params.notice.title.trim()
          ? { title: params.notice.title.trim() }
          : {}),
        command: params.notice?.command,
        status: params.notice?.status,
        replace: params.replace === true,
        ...(Number.isSafeInteger(params.noticeIndex) && params.noticeIndex >= 0
          ? { noticeIndex: params.noticeIndex }
          : {})
      }
    case 'warning':
      // Non-fatal host degradation (stale --dir, failed MCP init, stray
      // rejection). Deliberately NOT mapped onto the error path: the host
      // keeps serving, so the renderer must show a notice and keep the run.
      return {
        type: 'notice',
        timestamp,
        sessionID,
        variant: 'warn',
        text: params.warning?.message || ''
      }
    case 'mica/turn/retrying':
      // The host re-sends a request that did not finish normally (10 retries,
      // 2/4/8/16s then a 30s cap). It is progress, not a failure: the run keeps
      // running, so this must stay a plain delta event (no run.running change).
      return {
        type: 'retrying',
        timestamp,
        sessionID,
        attempt: Number(params.attempt) || 0,
        delayMs: Number(params.delayMs) || 0,
        maxAttempts: Number(params.maxAttempts) || 0,
        error: typeof params.error === 'string' ? params.error : ''
      }
    case 'mica/turn/finalizing':
      // 模型输出已结束、宿主正在做终态保存/释放租约/turn:after。进度事件，不是终态：
      // run.running 保持不变，渲染层只把状态行从「正在回复」换成「保存结果」。
      return {
        type: 'finalizing',
        timestamp,
        sessionID
      }
    case 'error':
      return {
        type: 'error',
        timestamp,
        sessionID,
        error: {
          name: 'MicaRuntimeError',
          data: { message: params.error?.message || 'chat host 出错' }
        }
      }
    default:
      return null
  }
}

export function codexTurnStatusToReason(status) {
  if (status === 'completed') return 'completed'
  if (status === 'interrupted') return 'aborted'
  return 'error'
}

export function tokensFromCodexUsage(tokenUsage) {
  // CodexProjector emits the per-request `last` plus a `total` accumulated over
  // every model request in one turn (the projector is rebuilt per turn). The
  // status line's tokens/cached/ctx describe current context occupancy, which is
  // the latest request, so `last` is the right source: `total` sums up every
  // tool iteration and inflates long multi-iteration turns. The TUI reports
  // uiState.contextSize from that same single record.
  const usage = tokenUsage?.last || tokenUsage?.total
  if (!usage) return { total: 0, input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
  return {
    total: usage.total_tokens || 0,
    input: usage.input_tokens || 0,
    output: usage.output_tokens || 0,
    reasoning: usage.reasoning_output_tokens || 0,
    cache: {
      read: usage.cached_input_tokens || 0,
      write: usage.cache_write_input_tokens || 0
    }
  }
}

function commandToolName(command) {
  const text = String(command || '')
  const separator = text.indexOf(' ')
  return (separator < 0 ? text : text.slice(0, separator)) || 'tool'
}

function commandInput(command) {
  // The host encodes the call as `name + ' ' + JSON.stringify(args)`, so split
  // on the first space only: `split(/\s+/)` + `join(' ')` would collapse runs
  // of spaces inside JSON string values and silently corrupt the tool input.
  const text = String(command || '')
  const separator = text.indexOf(' ')
  const rest = separator < 0 ? '' : text.slice(separator + 1).trim()
  if (!rest) return {}
  try {
    const value = JSON.parse(rest)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : { value: rest }
  } catch {
    return { value: rest }
  }
}
