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
  const css = readFileSync(new URL('../assets/main-chat.css', import.meta.url), 'utf8').replace(
    /\/\*[\s\S]*?\*\//g,
    ''
  )

  it('puts the prompt time in the last column, with 当前 to its left', () => {
    const row = source.slice(source.indexOf('chat-prompt-row'), source.indexOf('</button>)'))
    expect(row).toContain('chat-prompt-time')
    expect(row).toContain('times[index].label')
    // 时刻固定在最右一列：`当前` 在它左边，扫描时是一条竖着的时刻栏
    expect(row.indexOf('当前')).toBeLessThan(row.indexOf('chat-prompt-time'))
  })

  it('keeps the tick column beside the centered transcript, not the pane edge', () => {
    // 刻痕要贴着正文列：窗口拉宽后正文列居中、两侧留白变大，刻度轨若钉在窗格左缘
    // 就会漂到空白里，和左侧标记列断开。位置按居中列算，窄窗用 max() 兜回左缘。
    // 间距 14px + 手柄内 2px 留白 = 刻痕右缘正好贴住正文列左缘（也就是 `●` 标记列），
    // 不再像原先 20px 那样往外探出近一格；再往里刻痕会盖住浮层下的圆点。
    expect(css).toMatch(/\.chat-prompt-rail \{[^}]*--rail-gap: 14px/)
    expect(css).toMatch(
      /\.chat-prompt-rail \{[^}]*left: max\(\s*0px,\s*calc\(\s*50% - \(min\(100cqi, var\(--session-column\)\) \/ 2 - var\(--session-gutter\)\)/
    )
    // 手柄的居中量只该在 `--rail-left` 里算一次：`left` 再减一次 handle/2 会让间距
    // 和实际位置对不上，调 `--rail-gap` 时越调越偏。
    expect(css).toMatch(/\.chat-prompt-rail \{[^}]*-\s*var\(--rail-gap\)\s*-\s*var\(--rail-left\)/)
    expect(css).not.toMatch(/\.chat-prompt-rail \{[^}]*var\(--rail-handle\) \/ 2/)
  })

  it('hover opens the full list; deliberate open loads all older history once', () => {
    const track = readFileSync(new URL('./ChatPromptTrack.jsx', import.meta.url), 'utf8')
    // 悬停稍停打开完整列表（不再只给单击预览卡），列表带筛选与条数。
    expect(track).toContain("onOpenList('hover'")
    expect(track).not.toContain('chat-prompt-preview')
    expect(source).toContain("onLoadOlder?.(true)")
    expect(source).toContain('筛选本次对话的提问')
    expect(css).not.toContain('chat-prompt-preview')
    expect(css).toMatch(/\.chat-prompt-panel:not\(\[hidden\]\) \{[^}]*width: min\(360px/)
  })
})
