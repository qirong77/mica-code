import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  MessageRowView,
  activateQueuedMessage,
  appendRunStartedMessage,
  finishedStreamMessage,
  historyMessages,
  messageTimeLabel,
  messageTimeMs
} from './ChatView'

// 本地时间按本地日历分量构造：断言不依赖跑测试的机器在哪个时区。
const local = (year, month, day, hour, minute, second) =>
  new Date(year, month - 1, day, hour, minute, second).getTime()

const SENT = local(2026, 11, 29, 16, 5, 10)
const FINISHED = local(2026, 11, 29, 16, 6, 42)

const userRow = (rows) => historyMessages(rows, 's')[0]
const assistantRow = (rows) => historyMessages(rows, 's')[0]

const render = (message) =>
  renderToStaticMarkup(
    createElement(MessageRowView, {
      message,
      latestReply: false,
      edit: null,
    })
  )

describe('messageTimeLabel', () => {
  it('shows the local date and clock with an explicit sent/finished verb', () => {
    expect(messageTimeLabel(SENT, 'user')).toEqual({
      at: SENT,
      chip: '发送 11-29 16:05:10',
      full: '发送于 2026-11-29 16:05:10',
      dateTime: new Date(SENT).toISOString()
    })
    // 助手行前面已经有「已完成 · 耗时」，chip 只报时刻，「完成于 …」留在 title 里
    expect(messageTimeLabel(FINISHED, 'assistant').chip).toBe('11-29 16:06:42')
    expect(messageTimeLabel(FINISHED, 'assistant').full).toBe('完成于 2026-11-29 16:06:42')
  })

  it('treats a missing or unusable timestamp as unknown instead of now', () => {
    expect(messageTimeLabel(undefined)).toBeNull()
    expect(messageTimeLabel(null)).toBeNull()
    expect(messageTimeLabel(0)).toBeNull()
    expect(messageTimeLabel(-1)).toBeNull()
    expect(messageTimeLabel('not a time')).toBeNull()
    expect(messageTimeLabel(Number.NaN)).toBeNull()
    expect(messageTimeLabel('1764504310000').at).toBe(1764504310000)
  })

  it('only accepts unix milliseconds', () => {
    expect(messageTimeMs(SENT)).toBe(SENT)
    expect(messageTimeMs(`${SENT}`)).toBe(SENT)
    expect(messageTimeMs('2026-11-29T16:05:10Z')).toBeNull()
  })

  it('rejects values a Date cannot represent instead of throwing', () => {
    // 一条坏数据（例如 1e20）不能把整篇对话炸掉：`new Date(1e20).toISOString()` 会抛。
    expect(messageTimeMs(1e20)).toBeNull()
    expect(messageTimeMs(Number.MAX_VALUE)).toBeNull()
    expect(() => messageTimeLabel(1e20)).not.toThrow()
    expect(messageTimeLabel(1e20)).toBeNull()
    expect(messageTimeLabel(-1e20)).toBeNull()
    // ECMAScript 时间值上限本身仍然可用
    expect(messageTimeLabel(8.64e15).dateTime).toBe('+275760-09-13T00:00:00.000Z')
  })
})

describe('historyMessages', () => {
  it('carries the host timestamps of user and assistant rows', () => {
    expect(userRow([{ role: 'user', text: '问题', sentAt: SENT }]).sentAt).toBe(SENT)
    expect(
      assistantRow([{ role: 'assistant', text: '回答', finishedAt: FINISHED }]).finishedAt
    ).toBe(FINISHED)
  })

  it('invents nothing for history that never recorded a time', () => {
    const [row] = historyMessages(
      [
        { role: 'user', text: '老会话里的问题' },
        { role: 'assistant', text: '老会话里的回答' }
      ],
      's'
    )
    expect('sentAt' in row).toBe(false)

    const [assistant] = historyMessages([{ role: 'assistant', text: '回答' }], 's')
    expect('finishedAt' in assistant).toBe(false)
  })

  it('does not put a user sentAt on an assistant row or the other way round', () => {
    const [assistant] = historyMessages(
      [{ role: 'assistant', text: '回答', sentAt: SENT, finishedAt: FINISHED }],
      's'
    )
    expect(assistant.finishedAt).toBe(FINISHED)
    expect('sentAt' in assistant).toBe(false)

    const [user] = historyMessages(
      [{ role: 'user', text: '问题', sentAt: SENT, finishedAt: FINISHED }],
      's'
    )
    expect(user.sentAt).toBe(SENT)
    expect('finishedAt' in user).toBe(false)
  })

  it('carries the turn duration the host projected on the last reply only', () => {
    const rows = historyMessages(
      [
        { role: 'user', text: '问题', sentAt: SENT },
        { role: 'assistant', text: '前半', finishedAt: FINISHED },
        { role: 'assistant', text: '后半', finishedAt: FINISHED, turnDurationMs: 8420 }
      ],
      's'
    )

    expect(rows.map((row) => row.turnDurationMs)).toEqual([undefined, undefined, 8420])
    const [userRow] = historyMessages([{ role: 'user', text: '问题', turnDurationMs: 8420 }], 's')
    expect('turnDurationMs' in userRow).toBe(false)
    const [noDuration] = historyMessages(
      [{ role: 'assistant', text: '回答', turnDurationMs: 0 }],
      's'
    )
    expect('turnDurationMs' in noDuration).toBe(false)
  })

  it('keeps the same timestamp when a page is read again', () => {
    const rows = [{ role: 'user', text: '问题', sentAt: SENT }]
    expect(historyMessages(rows, 's')[0].sentAt).toBe(historyMessages(rows, 's')[0].sentAt)
  })
})

describe('appendRunStartedMessage timestamps', () => {
  it('uses the host start time for a host-initiated turn', () => {
    const next = appendRunStartedMessage([], { prompt: '另一个窗口发来的', startedAt: SENT })
    expect(next.at(-1).sentAt).toBe(SENT)
  })

  it('leaves the time unset when the host reports none', () => {
    const next = appendRunStartedMessage([], { prompt: '不知道什么时候发的' })
    expect('sentAt' in next.at(-1)).toBe(false)
  })

  it('replaces the local queue time with the moment it was actually sent', () => {
    const queued = [
      {
        id: 'msg-1',
        kind: 'message',
        role: 'user',
        text: '排队内容',
        done: true,
        queued: true,
        sentAt: SENT
      }
    ]
    const next = appendRunStartedMessage(queued, {
      prompt: '排队内容',
      clientMessageId: 'msg-1',
      startedAt: FINISHED
    })
    expect(next[0].sentAt).toBe(FINISHED)
    expect(next[0].queued).toBe(true)
  })

  it('calibrates the trailing row that has no client message id', () => {
    const edited = [
      { id: 'history-session-0', kind: 'message', role: 'user', text: '改过的内容', done: true }
    ]
    const next = appendRunStartedMessage(edited, { prompt: '改过的内容', startedAt: SENT })
    expect(next[0].sentAt).toBe(SENT)
  })

  it('keeps the list reference when a replayed event carries the same time', () => {
    const messages = [
      { id: 'msg-1', kind: 'message', role: 'user', text: '你好', done: true, sentAt: SENT }
    ]
    const run = { prompt: '你好', clientMessageId: 'msg-1', startedAt: SENT }
    expect(appendRunStartedMessage(messages, run)).toBe(messages)
    expect(appendRunStartedMessage(messages, { prompt: '你好', clientMessageId: 'msg-1' })).toBe(
      messages
    )
  })
})

describe('activateQueuedMessage', () => {
  it('stamps the moment the queued message is actually sent', () => {
    const messages = [
      {
        id: 'msg-1',
        kind: 'message',
        role: 'user',
        text: '排队内容',
        done: true,
        queued: true,
        sentAt: SENT
      }
    ]
    const next = activateQueuedMessage(messages, 'msg-1', FINISHED)
    expect(next.at(-1)).toMatchObject({ id: 'msg-1', queued: false, sentAt: FINISHED })
  })

  it('keeps the local time when the host gives no event timestamp', () => {
    const messages = [
      {
        id: 'msg-1',
        kind: 'message',
        role: 'user',
        text: '排队内容',
        done: true,
        queued: true,
        sentAt: SENT
      }
    ]
    expect(activateQueuedMessage(messages, 'msg-1').at(-1).sentAt).toBe(SENT)
  })

  it('leaves queued rows without any recorded time alone', () => {
    const messages = [
      { id: 'msg-1', kind: 'message', role: 'user', text: '排队内容', done: true, queued: true }
    ]
    expect('sentAt' in activateQueuedMessage(messages, 'msg-1').at(-1)).toBe(false)
  })
})

describe('finishedStreamMessage', () => {
  it('records the finish time only when an event actually carried one', () => {
    const live = finishedStreamMessage({ id: 'a1', text: '回答', done: false }, FINISHED)
    expect(live).toEqual({ id: 'a1', text: '回答', done: true, finishedAt: FINISHED })

    // 重放一条没有 timestamp 的事件：本地拿 Date.now() 只能用来排序/测耗时，
    // 不能变成脚注上的「完成」时间。
    const replayed = finishedStreamMessage({ id: 'a2', text: '旧回答', done: false }, SENT, false)
    expect(replayed.done).toBe(true)
    expect('finishedAt' in replayed).toBe(false)
  })

  it('keeps the message object shape for rows that never had a time', () => {
    expect(finishedStreamMessage({ id: 'a3', text: '回答', done: false })).toEqual({
      id: 'a3',
      text: '回答',
      done: true
    })
  })
})

describe('message footer markup', () => {
  it('puts the quote button beside copy, before the send time', () => {
    const html = render({
      id: 'msg-1',
      kind: 'message',
      role: 'user',
      text: '你好',
      done: true,
      sentAt: SENT
    })
    expect(html).toContain('<time class="chat-message-time"')
    expect(html).toContain('发送 11-29 16:05:10')
    expect(html).toContain('title="发送于 2026-11-29 16:05:10"')
    // 复制按钮自己的 title / aria-label 也带时间：悬停或键盘聚焦图标就能知道
    expect(html).toContain('aria-label="复制消息 · 发送于 2026-11-29 16:05:10"')
    // 引用不再挂在脚注上：引用走选区浮条（见 agent/desktop.md）
    expect(html).not.toContain('aria-label="引用这条消息"')
  })

  it('shows the finish time only after the assistant reply is done', () => {
    const done = render({
      id: 'a1',
      kind: 'message',
      role: 'assistant',
      text: '回答',
      done: true,
      finishedAt: FINISHED
    })
    // 助手行只报时刻；「完成于 …」在 title 里，不和上一行的「已完成 · 耗时」重复
    expect(done).toContain('11-29 16:06:42')
    expect(done).toContain('title="完成于 2026-11-29 16:06:42"')
    expect(done).not.toContain('完成 11-29 16:06:42')
    expect(done.indexOf('aria-label="复制消息')).toBeLessThan(done.indexOf('chat-message-time'))

    const streaming = render({
      id: 'a2',
      kind: 'message',
      role: 'assistant',
      text: '回答中',
      done: false
    })
    expect(streaming).not.toContain('chat-message-footer')
    expect(streaming).not.toContain('chat-message-time')
  })

  it('keeps the copy action for messages without a recorded time', () => {
    const html = render({ id: 'msg-2', kind: 'message', role: 'user', text: '老消息', done: true })
    expect(html).toContain('chat-message-footer')
    expect(html).not.toContain('chat-message-time')
    expect(html).toContain('aria-label="复制消息"')
    // 脚注上只剩复制一枚按钮
    expect(html.match(/class="[^"]*mica-arco-action/g)?.length ?? 0).toBe(1)
  })

  it('puts the turn duration between copy and the finish time', () => {
    const html = render({
      id: 'a1',
      kind: 'message',
      role: 'assistant',
      text: '回答',
      done: true,
      finishedAt: FINISHED,
      turnDurationMs: 8420
    })

    expect(html).toContain('已完成 · 8.4s')
    const copy = html.indexOf('aria-label="复制消息')
    const elapsed = html.indexOf('chat-message-elapsed')
    const time = html.indexOf('chat-message-time')
    expect(copy).toBeGreaterThanOrEqual(0)
    expect(copy).toBeLessThan(elapsed)
    expect(elapsed).toBeLessThan(time)
  })

  it('keeps the duration off user bubbles and off turns without one', () => {
    const user = render({
      id: 'm1',
      kind: 'message',
      role: 'user',
      text: '你好',
      done: true,
      sentAt: SENT
    })
    expect(user).not.toContain('chat-message-elapsed')

    const reply = render({
      id: 'a2',
      kind: 'message',
      role: 'assistant',
      text: '回答',
      done: true,
      finishedAt: FINISHED
    })
    expect(reply).not.toContain('chat-message-elapsed')

    const zero = render({
      id: 'a3',
      kind: 'message',
      role: 'assistant',
      text: '回答',
      done: true,
      finishedAt: FINISHED,
      turnDurationMs: 0
    })
    expect(zero).not.toContain('chat-message-elapsed')
  })
})

// 脚注默认隐形：复制、耗时、时间只在悬停这一条消息（或聚焦其中的按钮）时浮出来；
// 触摸屏没有悬停，一律常显。行高不变靠 `opacity` 而不是 `display`。
const css = readFileSync(new URL('../assets/main-chat.css', import.meta.url), 'utf8')

describe('footer styles', () => {
  it('styles the time inside the same footer row', () => {
    expect(css).toMatch(/\.main-chat \.chat-message-time \{/)
    expect(css).toMatch(/\.main-chat \.chat-message-footer \{[^}]*align-items: center/)
    expect(css).toMatch(/\.main-chat \.chat-message-footer \{[^}]*gap: 6px/)
  })

  it('starts the footer at the body text edge instead of indenting twice', () => {
    // 助手行整体缩进一个标记列（给 ● 让位），脚注再叠一层同样的缩进就会让复制图标、
    // 耗时与日期时间整体右移一截——看起来像时间没跟正文对齐。
    const row = /\.main-chat \.chat-transcript > \.chat-message-assistant \{([^}]*)\}/.exec(css)?.[1]
    expect(row).toContain('padding-inline-start: var(--chat-row-marker-width)')
    const footer = /\.main-chat \.chat-message-assistant > \.chat-message-footer \{([^}]*)\}/.exec(css)?.[1]
    expect(footer).toContain('padding-inline-start: 0')
  })

  it('keeps the bubble at its own width while the hover target includes the whole footer', () => {
    const row = /\.main-chat \.chat-transcript > \.chat-message-user \{([^}]*)\}/.exec(css)?.[1]
    expect(row).toContain('align-items: flex-end')
    expect(row).toContain('width: fit-content')
    expect(css).not.toMatch(/\.chat-message-footer\s*\{[^}]*contain:\s*inline-size/)
  })

  it('hides the footer until the message is hovered or focused', () => {
    // 默认隐形用 opacity（行高不变，扫过对话时下面的内容不跳）
    expect(css).toMatch(/\.main-chat \.chat-message-footer \{[^}]*opacity: 0/)
    expect(css).not.toMatch(/\.main-chat \.chat-message-footer \{[^}]*display: none/)
    expect(css).toMatch(/\.main-chat \.chat-message:hover > \.chat-message-footer/)
    expect(css).toMatch(/\.main-chat \.chat-message:focus-within > \.chat-message-footer/)
    // 触摸屏没有悬停：那一档里必须常显
    const touch = /@media \(hover: none\) \{([\s\S]*?)\n\}/.exec(css)?.[1] || ''
    expect(touch).toContain('.main-chat .chat-message-footer')
    expect(touch).toMatch(/opacity: 1/)
  })

  it('separates the duration from the clock so they do not read as one sentence', () => {
    expect(css).toMatch(
      /\.main-chat \.chat-message-elapsed \+ \.chat-message-time::before \{\s*content: '·'/
    )
  })

  it('never hides the turn duration', () => {
    expect(css).toMatch(/\.main-chat \.chat-message-elapsed \{/)
    expect(css).not.toMatch(/chat-message-elapsed[^{}]*\{[^}]*(opacity|visibility)/)
    expect(css).not.toMatch(/:not\(:hover, :focus-within\) \.chat-message-elapsed/)
  })
})
