import { describe, expect, it, mock } from 'bun:test'
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ChatView, MessageRowView, mergeReplayEvents, readChatRestore, statusLabel } from './ChatView'
import { resetTranscriptCache, writeCachedTranscript } from './chat-cache'

const payload = { id: 'node', sessionId: 'session', from: 'cursor' }
const page = { rows: [], startCursor: 'cursor' }
const state = { sessionId: 'session', running: false, events: [] }
const request = { signal: new AbortController().signal }
const options = { ...request, isCurrent: () => true, getSessionId: () => payload.sessionId }

describe('对话流里的状态行', () => {
  const row = (message) => renderToStaticMarkup(<MessageRowView message={message} />)

  it('摘要、通知、压缩说明、重试和命令回执共用高亮，用户与助手正文不带线', () => {
    for (const [message, tone] of [
      [{ kind: 'notice', variant: 'digest', status: 'running' }, 'running'],
      [{ kind: 'notice', status: 'success', text: '写入完成' }, 'success'],
      [{ kind: 'notice', command: '/retry', text: '请求暂时失败，正在重试\n502' }, 'warning'],
      [{ kind: 'command', variant: 'error', title: '未知命令' }, 'error'],
      [{ compactNote: true, text: '已清理工具调用' }, 'info']
    ]) {
      const html = row(message)
      expect(html).toContain('chat-block')
      expect(html).toContain(`data-tone="${tone}"`)
    }
    for (const role of ['user', 'assistant']) {
      expect(row({ kind: 'message', role, text: '普通消息' })).not.toContain('chat-block')
    }
  })

  it('压缩记录默认折叠，保留量、条数和本地时间独立展示', () => {
    const compact = {
      beforeTokens: 1190000,
      keptTokens: 131700,
      keptCount: 9,
      createdAt: '2026-12-23T02:42:00.000Z'
    }
    const html = row({ kind: 'compact', text: '摘要正文', compact })
    expect(html).toContain('chat-compact-block chat-block')
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain('压缩前 1.19M')
    expect(html).toContain('131.7K')
    expect(html).toContain('最近 9 条')
    expect(html).toContain(compact.createdAt)
    expect(html).not.toContain('摘要正文')
  })

  it('压缩元数据缺失时仍可读摘要，空摘要不产生可点的空行', () => {
    const html = row({ kind: 'compact', text: '历史摘要' })
    expect(html).toContain('已压缩上下文')
    expect(html).toContain('aria-expanded="false"')
    expect(html).not.toContain('chat-compact-meta')
    const empty = row({ kind: 'compact', text: '  ', compact: { createdAt: 'bad', keptCount: 2 } })
    expect(empty).not.toContain('<button')
    expect(empty).not.toContain('<time')
    expect(empty).toContain('保留最近 2 条')
  })
})

describe('切回已卸载会话的首帧', () => {
  const node = { id: 'a', sessionId: 'session-a' }
  const turnId = 'session-a:100'
  const todoInput = { todos: [{ content: '验证布局', status: 'in_progress' }] }
  const reasoning = { id: 'r', kind: 'reasoning', turnId, text: '检查进度' }
  const liveRows = [
    reasoning,
    { id: 'reply', kind: 'message', role: 'assistant', text: '部分回复', turnId },
    {
      id: 'tool',
      kind: 'tool',
      turnId,
      tool: { tool: 'todo_write', status: 'completed', input: todoInput }
    }
  ]

  // 服务端渲染只执行首次 render，任何依赖 effect 或 chat:restore 才出现的行都会缺失。
  function firstFrame({ rows = liveRows, meta, activity, props = {} }) {
    const previous = globalThis.window
    try {
      globalThis.window = { mica: { chat: {} } }
      writeCachedTranscript(node.id, rows, meta, null, {
        sessionId: node.sessionId,
        turnId,
        running: true,
        localRunAt: 100,
        phase: 'thinking',
        backgroundTasks: [],
        subagentTasks: [],
        waitTasks: [],
        ...activity
      })
      return renderToStaticMarkup(
        createElement(ChatView, { node, visible: true, localRunAt: 100, ...props })
      )
    } finally {
      resetTranscriptCache()
      if (previous === undefined) delete globalThis.window
      else globalThis.window = previous
    }
  }

  it('同时显示回复、思考、计划与任务，恢复确认前不启用停止操作', () => {
    const html = firstFrame({
      activity: { backgroundTasks: [{ id: 'task-a', status: 'running', command: 'check' }] }
    })
    expect(html).toContain('部分回复')
    expect(html).toContain('data-state="running"')
    expect(html).toContain('检查进度')
    expect(html).toContain('验证布局')
    expect(html).toContain('task-a')
    expect(html).toContain('思考中')
    expect(html).toMatch(/<button(?=[^>]*chat-composer-stop)(?=[^>]*disabled)[^>]*>/)
    expect(html).not.toContain('正在加载会话')
  })

  it('待确认问题和排队消息在首帧占据原有位置，预览期间不接受操作', () => {
    const html = firstFrame({
      activity: {
        pendingAsk: { id: 'ask-a', title: '选择主题', options: [{ id: 'a', label: '浅色' }] },
        queuedItems: [{ id: 'q', text: '补充问题', queueMode: 'after_iteration' }]
      }
    })
    expect(html).toContain('选择主题')
    expect(html).toContain('补充问题')
    expect(html).toContain('工具调用结束后发送')
    expect(html).toMatch(/class="chat-queue-dock-state"[^>]*>[\s\S]*?animate-spin/)
    expect(html).toMatch(/class="chat-ask-card"[^>]*inert/)
    expect(html).toMatch(/class="chat-queue-dock"[^>]*inert/)
    // 待发送气泡两行封顶靠 max-height：`-webkit-line-clamp` 在 `white-space: pre-wrap` 下
    // 遇到第二行正好是硬换行时，会把省略号画到第三行并溢出钳位盒（贴着下边框露半行字）。
    const css = readFileSync(new URL('../assets/app.css', import.meta.url), 'utf8')
    const body = css.slice(
      css.indexOf('.chat-queue-dock-body {'),
      css.indexOf('.chat-queue-dock-item:hover')
    )
    expect(body).toContain('max-height: calc(3em + 16px)')
    expect(body).not.toMatch(/-webkit-line-clamp\s*:/)
  })

  it('提交按钮上带着超时倒计时，让人看得见多久之后算没回复', () => {
    const html = firstFrame({
      activity: {
        pendingAsk: {
          id: 'ask-b',
          title: '选一个方案',
          multiple: true,
          options: [
            { id: 'a', label: '方案 A' },
            { id: 'b', label: '方案 B' }
          ],
          timeoutMs: 300_000,
          timeoutRemainingMs: 300_000,
          timeoutUpdatedAt: new Date().toISOString()
        }
      }
    })
    // 服务端渲染只跑首次 render，倒计时基线取 `timeoutRemainingMs`，不会因为没跑 effect 就空着。
    expect(html).toMatch(/chat-ask-submit-timer[^>]*>\s*5:00\s*</)
  })

  it('恢复中断时把计划收成一行摘要，保留手动隐藏选择', () => {
    const paused = {
      rows: [{ ...reasoning, resumableThinking: true }],
      meta: { turnState: 'aborted', todoInput },
      activity: { running: false, localRunAt: null, todoInterrupted: true },
      props: { localRunAt: null }
    }
    const html = firstFrame(paused)
    expect(html).toContain('Thinking stopped')
    // 计划默认折叠：清单不铺开，摘要行报出进度（悬停出浮层、点一下才钉在停靠区里）。
    expect(html).toContain('class="chat-plan"')
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain('等待开始')
    expect(html).not.toContain('chat-plan-items')
    expect(html).not.toContain('验证布局')
    expect(
      firstFrame({ ...paused, activity: { ...paused.activity, todoHidden: true } })
    ).not.toContain('class="chat-plan"')
  })

  it.each([null, 200])('后台已结束或换轮时不显示过期活动 (%s)', (localRunAt) => {
    const html = firstFrame({ props: { localRunAt } })
    expect(html).not.toContain('data-state="running"')
    expect(html).not.toContain('chat-composer-stop')
    expect(html).not.toContain('验证布局')
  })

  it('同一个节点换绑后不借用旧会话的画面', () => {
    const html = firstFrame({ props: { node: { ...node, sessionId: 'session-b' } } })
    expect(html).not.toContain('部分回复')
    expect(html).not.toContain('验证布局')
    expect(html).toContain('正在加载会话')
  })

  it('跟随其他进程期间只显示仍有租约的活动，不显示本地停止按钮', () => {
    const activity = { running: false, remoteRunning: true, localRunAt: null }
    const props = { localRunAt: null, leaseActive: true }
    const html = firstFrame({ activity, props })
    expect(html).toContain('data-state="running"')
    expect(html).not.toContain('chat-composer-stop')
    expect(firstFrame({ activity, props: { ...props, leaseActive: false } })).not.toContain(
      'data-state="running"'
    )
  })
})

it.each(['page', 'state'])('reports a %s error on the first read as well as reconnect', async (field) => {
  const result = { page, state, meta: null, [field]: null, errors: { [field]: `${field} failed` } }
  const chat = { restore: mock(async () => result), isRunning: mock() }
  const api = { chat }

  await expect(readChatRestore(api, payload, options)).rejects.toThrow(`${field} failed`)
  expect(chat.restore.mock.calls).toEqual([[payload, request]])
  expect(chat.isRunning).not.toHaveBeenCalled()
})

it.each(['page', 'state'])('rejects a missing %s during strict combined resync', async (field) => {
  const chat = { restore: async () => ({ page, state, [field]: null }) }
  await expect(readChatRestore({ chat }, payload, options)).rejects.toThrow('暂时无法读取会话')
})

it('keeps sequenced SSE replay usable when only metadata fails', async () => {
  const received = { type: 'text', text: 'answer' }
  const finish = { type: 'step_finish' }
  const running = { ...state, running: true, events: [{ sequence: 10, event: received }] }
  const chat = { restore: async () => ({ page, state: running, errors: { meta: 'unavailable' } }) }
  const restored = await readChatRestore({ chat }, payload, options)

  expect(restored).toEqual({ page, state: running, meta: null })
  expect(mergeReplayEvents(restored.state.events, [
    { sequence: 10, event: received }, { sequence: 11, event: finish }
  ])).toEqual([received, finish])
})

it('uses the legacy share readers and waits for history before sampling state', async () => {
  const history = Promise.withResolvers()
  const chat = {
    restore: mock(),
    historyPage: mock(() => history.promise),
    meta: mock(async () => { throw new Error('metadata failed') }),
    isRunning: mock(async () => state)
  }
  const pending = readChatRestore({ shareView: true, chat }, payload, options)
  expect(chat.historyPage.mock.calls).toEqual([['session', { id: 'node', from: 'cursor' }, request]])
  expect(chat.meta.mock.calls).toEqual([['session', undefined, request]])
  expect(chat.isRunning).not.toHaveBeenCalled()
  history.resolve(page)
  await expect(pending).resolves.toEqual({ page, meta: null, state })
  expect(chat.isRunning.mock.calls).toEqual([['node', 'session', request]])
  expect(chat.restore).not.toHaveBeenCalled()
})

it('does not sample share state after the view switches nodes', async () => {
  const history = Promise.withResolvers()
  let current = true
  const chat = { historyPage: () => history.promise, meta: async () => null, isRunning: mock() }
  const pending = readChatRestore({ shareView: true, chat }, payload, { ...options, isCurrent: () => current })
  current = false
  history.resolve(page)
  await expect(pending).resolves.toBeNull()
  expect(chat.isRunning).not.toHaveBeenCalled()
})

it('still rejects a failed history read during share resync before asking for state', async () => {
  const chat = {
    historyPage: async () => { throw new Error('history failed') },
    meta: async () => null,
    isRunning: mock()
  }
  await expect(readChatRestore({ shareView: true, chat }, payload, options)).rejects.toThrow('history failed')
  expect(chat.isRunning).not.toHaveBeenCalled()
})

it('rechecks a draft binding learned during the combined read without rereading history', async () => {
  const draft = { id: 'node', sessionId: null }
  const chat = {
    restore: mock(async () => ({ page: null, state: { ...state, sessionId: null } })),
    isRunning: mock(async () => state)
  }
  await expect(readChatRestore({ chat }, draft, options)).resolves.toEqual({ page: null, meta: null, state })
  expect(chat.restore.mock.calls).toEqual([[draft, request]])
  expect(chat.isRunning.mock.calls).toEqual([['node', 'session', request]])
})


describe('状态行文案', () => {
  it('云端同步与终态保存各有独立文案，不再都叫等待模型/正在回复', () => {
    expect(statusLabel('syncing')).toBe('同步会话')
    expect(statusLabel('connecting')).toBe('等待模型')
    expect(statusLabel('thinking')).toBe('思考中')
    expect(statusLabel('streaming')).toBe('正在回复')
    expect(statusLabel('saving')).toBe('保存结果')
    expect(statusLabel('working')).toBe('正在调用工具')
    expect(statusLabel('working', ['run_shell'])).toBe('run_shell')
  })
})
