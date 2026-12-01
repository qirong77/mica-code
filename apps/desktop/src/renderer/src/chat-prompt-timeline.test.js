import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { promptTimeLabel } from './chat-message-time.js'

const local = (year, month, day, hour, minute, second = 0) =>
  new Date(year, month - 1, day, hour, minute, second).getTime()

describe('promptTimeLabel', () => {
  it('keeps the clock for prompts asked today', () => {
    const asked = local(2026, 11, 30, 20, 38, 52)
    const now = local(2026, 11, 30, 21, 5)
    expect(promptTimeLabel(asked, now)).toEqual({
      at: asked,
      label: '20:38',
      full: '2026-11-30 20:38:52'
    })
  })

  it('adds the date once the prompt is from another day', () => {
    // 一串提问常常跨天：只写 09:05 会让人以为都是今天
    expect(promptTimeLabel(local(2026, 11, 29, 9, 5), local(2026, 11, 30, 21, 5)).label).toBe(
      '11-29 09:05'
    )
    expect(promptTimeLabel(local(2025, 12, 31, 23, 59), local(2026, 1, 1, 0, 1)).label).toBe(
      '12-31 23:59'
    )
  })

  it('shows nothing for prompts without a usable time', () => {
    expect(promptTimeLabel(undefined)).toBeNull()
    expect(promptTimeLabel(null)).toBeNull()
    expect(promptTimeLabel(0)).toBeNull()
    expect(promptTimeLabel('not a time')).toBeNull()
    expect(promptTimeLabel(1e20)).toBeNull()
  })
})

describe('prompt timeline rows', () => {
  const source = readFileSync(new URL('./ChatPromptTimeline.jsx', import.meta.url), 'utf8')

  it('puts the prompt time in the last column, with 当前 to its left', () => {
    const row = source.slice(source.indexOf('chat-prompt-row'), source.indexOf('</button>)'))
    expect(row).toContain('chat-prompt-time')
    expect(row).toContain('times[index].label')
    // 时刻固定在最右一列：`当前` 在它左边，扫描时是一条竖着的时刻栏
    expect(row.indexOf('当前')).toBeLessThan(row.indexOf('chat-prompt-time'))
  })
})
