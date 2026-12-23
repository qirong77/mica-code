// UI-forms mock provider (OpenAI Responses, streaming). See README.md.
// Main case [case:allforms] — two batches on purpose:
//   R1: reasoning, then todo_write + 2 background_tasks + run_shell +
//       wait_for(never file, 25s). wait_for is overlappable, so it ticks
//       alongside the serial calls.
//   R2: reasoning (drive queues a message in this window), then
//       subagent_drive(fast child) + wait_for(resume, 30s) + ask_user(1h).
//       Freeze state: Todo + Background + Subagent + Wait + Ask + Queue.
//   R3+: final answer.
//
// Do not put subagent_drive in R1: when the child finishes it injects its
// result back into the parent session, which preempts the round-2 model
// request and the ask card never shows. Keep it in the last batch, where the
// blocking ask_user holds the turn open.
// Do not emit subagent_wait at all: without a session id it waits for every
// registered subagent to go idle and stalls the batch to its timeout.
// Subagent sessions (body contains UI_FORMS_SUBAGENT_SLOW): slow reasoning
// drip ~4min, then a short final answer.
import { createServer } from 'node:http'

const PORT = Number(process.env.DEMO_PROVIDER_PORT || 8932)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const sse = (res, p) => res.write(`data: ${JSON.stringify(p)}\n\n`)

async function streamReasoning(res, text, { delay = 120, index = 0 } = {}) {
  sse(res, { type: 'response.output_item.added', output_index: index, item: { id: `reasoning_${index}`, type: 'reasoning', status: 'in_progress', summary: [] } })
  const parts = text.match(/.{1,8}/gs) || [text]
  for (const part of parts) {
    if (res.writableEnded || res.destroyed) return false
    sse(res, { type: 'response.reasoning_summary_text.delta', item_id: `reasoning_${index}`, output_index: index, content_index: 0, delta: part })
    await sleep(delay)
  }
  sse(res, { type: 'response.output_item.done', output_index: index, item: { id: `reasoning_${index}`, type: 'reasoning', status: 'completed', summary: [{ type: 'summary_text', text }] } })
  return true
}

let callSeq = 0
function emitFunctionCall(res, { index, name, args }) {
  callSeq += 1
  const callId = `call_${callSeq}`
  const argumentsText = JSON.stringify(args)
  sse(res, { type: 'response.output_item.added', output_index: index, item: { id: `fc_${callId}`, type: 'function_call', status: 'in_progress', call_id: callId, name, arguments: '' } })
  sse(res, { type: 'response.function_call_arguments.done', output_index: index, item_id: `fc_${callId}`, arguments: argumentsText })
  sse(res, { type: 'response.output_item.done', output_index: index, item: { id: `fc_${callId}`, type: 'function_call', status: 'completed', call_id: callId, name, arguments: argumentsText } })
}

function emitText(res, text, index = 0) {
  sse(res, { type: 'response.output_item.added', output_index: index, item: { id: `msg_${index}`, type: 'message', status: 'in_progress', role: 'assistant', content: [] } })
  sse(res, { type: 'response.output_text.delta', item_id: `msg_${index}`, output_index: index, content_index: 0, delta: text })
  sse(res, { type: 'response.output_text.done', output_index: index, item_id: `msg_${index}`, output_index: index, content_index: 0, text })
  sse(res, { type: 'response.output_item.done', output_index: index, item: { id: `msg_${index}`, type: 'message', status: 'completed', content: [{ type: 'output_text', text }] } })
}

function finish(res, n) {
  const usage = { input_tokens: 900, output_tokens: 120, total_tokens: 1020 }
  sse(res, { type: 'response.completed', response: { id: `resp_done_${n}`, object: 'response', status: 'completed', usage } })
  sse(res, { type: 'response.done', response: { id: `resp_done_${n}`, object: 'response', status: 'completed', usage } })
  res.end()
}

const SUBAGENT_SLOW_TEXT =
  '子代理正在核对：先把范围缩小到演示工作区，再逐项确认每个脚本的输出节奏。' +
  'dev 脚本大约每四秒一行，api 脚本大约每三秒一行，测试脚本周期性打印通过行。'.repeat(4)

const state = { requests: 0, main: 0, sub: 0 }

function extractWaitId(body) {
  const m = body.match(/wait_id:\s*"([0-9a-f-]{8,})"/)
  return m ? m[1] : null
}

async function respond(res, n, body) {
  sse(res, { type: 'response.created', response: { id: `resp_${n}`, object: 'response' } })

  if (body.includes('UI_FORMS_SUBAGENT_')) {
    state.sub += 1
    console.log(`[ui-one] subagent request #${state.sub}`)
    const ok = await streamReasoning(res, SUBAGENT_SLOW_TEXT, { delay: 320 })
    if (!ok) return
    emitText(res, '子代理演示完成：核对了 dev / api / test-watch 三个脚本的输出节奏，与主会话描述一致。')
    finish(res, n)
    return
  }

  if (!body.includes('[case:allforms]')) {
    const ok = await streamReasoning(res, '没有标记的请求，简单回答。', { delay: 30 })
    if (!ok) return
    emitText(res, '这是演示 provider 的兜底回答。')
    finish(res, n)
    return
  }

  state.main += 1
  const count = state.main
  console.log(`[ui-one] main request #${count}`)

  if (count === 1) {
    const ok = await streamReasoning(res, '先把这一轮要挂起来的状态挂上：计划、后台任务，再加一个等待条件。下一批再派子代理并问用户一个问题。', { delay: 45 })
    if (!ok) return
    emitFunctionCall(res, { index: 1, name: 'todo_write', args: { todos: [
      { content: '挂计划并推进到进行中', status: 'in_progress', activeForm: '正在挂计划' },
      { content: '启动两个后台任务', status: 'pending' },
      { content: '等一个永远不会出现的文件（演示等待）', status: 'pending' },
      { content: '派子代理慢慢核对', status: 'pending' },
      { content: '问用户一个选择并收尾', status: 'pending' },
    ] } })
    emitFunctionCall(res, { index: 2, name: 'background_tasks', args: { action: 'start', command: 'node scripts/dev.mjs' } })
    emitFunctionCall(res, { index: 3, name: 'background_tasks', args: { action: 'start', command: 'node scripts/api.mjs' } })
    emitFunctionCall(res, { index: 4, name: 'run_shell', args: { command: 'echo ui-forms-quick-ok' } })
    emitFunctionCall(res, { index: 5, name: 'wait_for', args: { kind: 'file', file_path: 'never-appears-ui-forms.txt', until: 'exists', timeout_ms: 25000, reason: '演示等待：等一个不会出现的文件' } })
    finish(res, n)
    return
  }

  if (count === 2) {
    // Long-ish reasoning: the drive script queues a message in this window.
    const ok = await streamReasoning(res, '第一批状态都挂起来了。接下来派一个子代理去核对，续上刚才那个等待，并把选择题抛给用户；卡片会停在输入框上方等点选，这段时间计划、后台任务、子代理、等待和排队会同时亮着。'.repeat(2), { delay: 120 })
    if (!ok) return
    const waitId = extractWaitId(body)
    emitFunctionCall(res, { index: 1, name: 'subagent_drive', args: {
      prompt: 'UI_FORMS_SUBAGENT_FAST\n<goal>逐项确认演示工作区三个脚本的输出节奏，给出一句结论。</goal>',
      title: 'UI_FORMS 子会话',
    } })
    if (waitId) {
      emitFunctionCall(res, { index: 2, name: 'wait_for', args: { wait_id: waitId, timeout_ms: 30000, reason: '演示续等：继续等那个文件' } })
    }
    emitFunctionCall(res, { index: waitId ? 3 : 2, name: 'ask_user', args: {
      title: '这一页演示接下来怎么走？',
      detail: '主会话现在同时挂着计划、两个后台任务、一个等待条件和一条排队消息。点一个选项，这轮就会收尾；不点，卡片会一直停在这里。',
      options: [
        { id: 'a', label: '选项A：就在这页收尾', description: '回答后本轮结束，页面恢复平静' },
        { id: 'b', label: '选项B：继续挂着不动', description: '什么都不做，卡片继续停留' },
        { id: 'c', label: '选项C：换一种演示方式', description: '换个脚本重新演示一轮' },
      ],
      timeoutMs: 3600000,
    } })
    finish(res, n)
    return
  }

  const ok = await streamReasoning(res, '选择已经回来（或者排队消息到了），收尾。', { delay: 40 })
  if (!ok) return
  emitText(res, '演示收尾：这一轮已经走完「思考 → 计划 → 后台任务 → 等待 → 子代理 → 提问 → 回答」的完整链路。页面上方的历史区还能看到摘要、压缩与各类通知形态。')
  finish(res, n)
}

createServer((req, res) => {
  if (req.method === 'GET' && req.url?.startsWith('/v1/models')) {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-chat', object: 'model' }] }))
    return
  }
  if (req.method === 'GET' && req.url?.startsWith('/health')) {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, mock: 'ui-forms-provider' }))
    return
  }
  if (req.method !== 'POST' || !req.url?.startsWith('/v1/responses')) {
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'not found' } }))
    return
  }
  let body = ''
  req.on('data', (c) => (body += c))
  req.on('end', async () => {
    state.requests += 1
    const n = state.requests
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
    try { await respond(res, n, body) } catch (e) {
      console.log(`[ui-one] request ${n} failed: ${e.message}`)
      if (!res.writableEnded) { sse(res, { type: 'response.failed', response: { error: { message: e.message } } }); res.end() }
    }
  })
}).listen(PORT, '127.0.0.1', () => console.log(`[ui-one] listening on ${PORT}`))
