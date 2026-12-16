import { describe, expect, it } from 'bun:test'
import { retryNoticeText, retryStatusView, statusLinePhase } from './ChatView'

// 状态行的阶段与它的耗时是同一份判定：阶段文本由 statusLinePhase 决定，计时锚点也按它取
// （working 取最早 running 工具的 startedAt，其余阶段取阶段起点）。这条规则得能挡住
// 「工具结果回来后 phase 仍是 working」那种回归——那时既会显示成 calling_tool，又会因为
// 没有 running 工具而把整段时间隐藏掉。
describe('statusLinePhase', () => {
  it('settles back to waiting_model once no tool is in flight', () => {
    expect(statusLinePhase('working', [])).toBe('connecting')
  })

  it('keeps the working phase while a tool is running', () => {
    expect(statusLinePhase('working', ['run_shell'])).toBe('working')
    expect(statusLinePhase('working', ['read_file', 'grep_search'])).toBe('working')
  })

  it('leaves the other phases untouched', () => {
    for (const phase of ['idle', 'connecting', 'thinking', 'streaming', 'stopping', 'error']) {
      expect(statusLinePhase(phase, [])).toBe(phase)
      expect(statusLinePhase(phase, ['run_shell'])).toBe(phase)
    }
  })

  it('does not treat a missing tool list as "no tools"', () => {
    expect(statusLinePhase('working', undefined)).toBe('connecting')
  })
})

// host 内部重试期间没有别的进度信号：这两段文案是「在等，不是卡死」的唯一证据。
describe('retry labels', () => {
  const retry = { attempt: 2, maxAttempts: 5, delayMs: 10000, error: 'provider 503' }

  it('counts the remaining seconds down during the delay and keeps the reason', () => {
    const view = retryStatusView({ ...retry, startedAt: 1000 }, 1000)
    expect(view.phase).toBe('waiting')
    expect(view.text).toBe('请求失败，10 秒后重试（第 2/5 次）')
    expect(view.error).toBe('provider 503')
    expect(retryStatusView({ ...retry, startedAt: 1000 }, 1500).text).toBe(
      '请求失败，10 秒后重试（第 2/5 次）'
    )
    expect(retryStatusView({ ...retry, startedAt: 1000 }, 8500).text).toBe(
      '请求失败，3 秒后重试（第 2/5 次）'
    )
    expect(retryStatusView(null)).toBe(null)
  })

  it('switches to "waiting for the retried request" once the delay is over', () => {
    // delay 到点：重试请求已经发出，不能还停在「即将重试」。
    const sent = retryStatusView({ ...retry, startedAt: 1000 }, 11000)
    expect(sent.phase).toBe('sending')
    expect(sent.text).toBe('正在重试（第 2/5 次）· 请求已发出，等待响应')
    // 请求卡在上游几分钟时，报的是「本次请求已等多久」。
    const late = retryStatusView({ ...retry, startedAt: 1000 }, 1000 + 10000 + 134000)
    expect(late.phase).toBe('sending')
    expect(late.text).toBe('正在重试（第 2/5 次）· 本次请求已等 2m 14s')
  })

  it('puts the attempt, wait and failure reason in the tooltip', () => {
    const view = retryStatusView({ ...retry, startedAt: 1000 }, 8500)
    expect(view.title).toContain('第 2/5 次')
    expect(view.title).toContain('3 秒后')
    expect(view.title).toContain('错误：provider 503')
  })

  it('keeps the notice text in the same shape and appends the error', () => {
    expect(retryNoticeText(retry)).toBe(
      '请求暂时失败，将在 10 秒后重试（2/5）\n错误：provider 503'
    )
    expect(retryNoticeText({ ...retry, error: '' })).toBe(
      '请求暂时失败，将在 10 秒后重试（2/5）'
    )
  })
})
