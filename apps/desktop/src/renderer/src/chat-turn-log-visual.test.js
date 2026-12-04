import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { turnLogHeadFollowsTurn, turnLogHeadLabel, turnLogHeadMeta } from './chat-turn-log-state'

/**
 * 回合日志标题行的状态词：三档都取自宿主已经给出的状态。
 *
 * 等 Ask 的那段时间这一轮并没有在思考，说「正在思考」会让用户以为模型还在往下跑。
 */
describe('turnLogHeadLabel', () => {
  it('says the model is thinking only while it is running', () => {
    expect(turnLogHeadLabel({ running: true })).toBe('正在思考')
  })

  it('asks for the user while an Ask is pending', () => {
    expect(turnLogHeadLabel({ running: true, waiting: true })).toBe('等你选择')
  })

  it('keeps the interrupted round readable after the run', () => {
    expect(turnLogHeadLabel({ running: false, interrupted: true })).toBe('本轮已中断')
    expect(turnLogHeadLabel({})).toBe('本轮')
    expect(turnLogHeadLabel()).toBe('本轮')
  })
})

/**
 * 标题行右侧那份摘要：只在真有数的时候出现。
 *
 * 一轮刚开跑时步数是 0，历史轮次里只有一条活动时耗时正好是 0——「0 步」「0ms」
 * 都不是算出来的信息，写上去只会让标题行看起来像在报错。
 */
describe('turnLogHeadMeta', () => {
  it('joins the step count and the elapsed time', () => {
    expect(turnLogHeadMeta({ steps: 2, elapsed: '1.1s' })).toBe('2 步 · 1.1s')
  })

  it('says nothing before the first activity of a round', () => {
    expect(turnLogHeadMeta({ steps: 0, elapsed: '' })).toBe('')
    expect(turnLogHeadMeta()).toBe('')
  })

  it('keeps whichever half really has a number', () => {
    expect(turnLogHeadMeta({ steps: 3, elapsed: '' })).toBe('3 步')
    expect(turnLogHeadMeta({ steps: 0, elapsed: '733ms' })).toBe('733ms')
  })
})

/**
 * 新一轮的空白期：最新一块活动还属于上一轮时，标题行的摘要必须交白卷——否则
 * 「正在思考」旁边挂的是上一轮的原文，耗时也从上一轮的起点接着往上走。
 */
describe('turnLogHeadFollowsTurn', () => {
  it('matches the live round with the turn the host is running', () => {
    expect(turnLogHeadFollowsTurn({ roundKey: 's:1', turnKey: 's:1' })).toBe(true)
  })

  it('reports the gap while a new turn has no activity yet', () => {
    expect(turnLogHeadFollowsTurn({ roundKey: 's:1', turnKey: 'pending:abc' })).toBe(false)
  })

  it('treats keyless rows as one round', () => {
    expect(turnLogHeadFollowsTurn({ roundKey: '', turnKey: null })).toBe(true)
    expect(turnLogHeadFollowsTurn()).toBe(true)
  })
})

const rawCss = readFileSync(new URL('../assets/main-chat.css', import.meta.url), 'utf8')
const view = readFileSync(new URL('./ChatView.jsx', import.meta.url), 'utf8')

// 注释里会提到类名与旧色变量，检查选择器与色值前先把注释去掉。
const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, '')
// 思考区那一段的注释标题：这一段必须真的存在，别被无害化成一个空检查。
const SECTION_START = '回合日志（思考区）'
const marker = rawCss.indexOf(SECTION_START)

/** 逗号分组只在括号外拆：`:is(a, b)` 里的逗号不是并列选择器。 */
function splitSelectorList(selector) {
  const parts = []
  let depth = 0
  let start = 0
  for (let index = 0; index < selector.length; index += 1) {
    const char = selector[index]
    if (char === '(') depth += 1
    else if (char === ')') depth = Math.max(0, depth - 1)
    else if (char === ',' && depth === 0) {
      parts.push(selector.slice(start, index).trim())
      start = index + 1
    }
  }
  parts.push(selector.slice(start).trim())
  return parts
}

/** 文件里所有提到回合日志的选择器（含 `@media` 里面那条）。 */
function selectorsOf(text, needle) {
  return [...text.matchAll(/^[^@{}\s][^{}]*\{/gm)]
    .map((match) =>
      match[0]
        .slice(0, -1)
        .replace(/\s+/g, ' ')
        .trim()
    )
    .filter((selector) => selector.includes(needle))
    .flatMap(splitSelectorList)
}

describe('turn log visual', () => {
  it('styles the thinking area for the main chat only', () => {
    expect(marker).toBeGreaterThan(-1)
    const selectors = selectorsOf(css, '.chat-turn-log')
    expect(selectors.length).toBeGreaterThan(10)
    // 工具详情弹窗复用同一套 `.chat-turn-log-*` 类，但它 portal 到 body、不在 `.main-chat` 里：
    // 每条规则都必须以 `.main-chat` 起头，否则会连带把弹窗一起改掉。
    for (const selector of selectors) expect(selector.startsWith('.main-chat')).toBe(true)
  })

  it('reads as a compact disclosure instead of a terminal line', () => {
    expect(css).toMatch(
      /\.main-chat \.chat-turn-log-head \{[^}]*height: calc\(var\(--chat-log-row-height\) \+ 6px\)/
    )
    expect(css).toMatch(/\.main-chat \.chat-turn-log-head \{[^}]*font-family: var\(--reading-font\)/)
    // 一条线画在整块日志上边：收起时那一行不再上下各夹一条线。
    expect(css).toMatch(
      /\.main-chat \.chat-turn-log \{[^}]*border-top: 1px solid var\(--color-line-soft\)[^}]*border-bottom: 0/
    )
    // 思考是正文，工具行才是指向详情的一行索引。
    expect(css).toMatch(
      /\.main-chat \.chat-turn-log-thinking \{[^}]*font-family: var\(--reading-font\)[^}]*line-height: var\(--chat-log-row-height\)/
    )
  })

  it('keeps one text color per level, readable in the light theme', () => {
    expect(css).toMatch(/\.main-chat \.chat-turn-log-head-label \{[^}]*color: var\(--color-fg\)/)
    expect(css).toMatch(
      /\.main-chat \.chat-turn-log-head-doing,\s*\.main-chat \.chat-turn-log-head-meta \{[^}]*color: var\(--chat-log-detail-fg\)/
    )
    // `--color-fg-faint` 在浅色主题里贴着浅底，标题与辅助信息都不该退到那一档。
    expect(css).not.toMatch(
      /\.main-chat \.chat-turn-log-head[^{]*\{[^}]*var\(--color-fg-faint\)/
    )
  })

  it('colors the header by the state the host reports', () => {
    expect(css).toMatch(
      /\.main-chat \.chat-turn-log\[data-turn-state='running'\] \.chat-turn-log-toggle \{\s*color: var\(--color-accent\)/
    )
    expect(css).toMatch(
      /\.main-chat \.chat-turn-log\[data-turn-state='waiting'\]\s*:is\(\.chat-turn-log-toggle, \.chat-turn-log-head-label\) \{\s*color: color-mix\(in srgb, var\(--color-ask\)/
    )
    expect(css).toMatch(
      /\[data-turn-state='interrupted'\]\s*:is\(\.chat-turn-log-toggle, \.chat-turn-log-head-label\) \{\s*color: color-mix\(in srgb, var\(--color-warn\)/
    )
  })

  it('only breathes while the user allows motion', () => {
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: no-preference\) \{\s*\.main-chat \.chat-turn-log\[data-turn-state='running'\] \.chat-turn-log-toggle \{\s*animation: chat-dot-breathe/
    )
  })

  it('wires the head state from host props only', () => {
    expect(view).toContain('waiting={Boolean(pendingAsk || observed?.waiting)}')
    expect(view).toContain('data-turn-state={headState}')
    expect(view).toContain('turnLogHeadLabel({ running, waiting, interrupted })')
    expect(view).toContain("const headState = waiting ? 'waiting' : running ? 'running'")
    // 状态词由上面的函数给出，源码里不再有写死的「模型思考中」。
    expect(view).not.toContain('模型思考中')
  })

  it('leaves empty numbers out of the collapsed summary', () => {
    // 两处摘要（标题行与历史轮次那一行）都走同一个拼接函数，且耗时只在大于 0 时才算出来。
    expect(view).toContain('turnLogHeadMeta({')
    expect(view.match(/turnLogHeadMeta\(\{/g)?.length).toBe(2)
    expect(view).toContain("head?.elapsedMs > 0 ? formatLogElapsed(head.elapsedMs) : ''")
    // 源码里不再有「步数永远是数字」的写法。
    expect(view).not.toContain('`${head?.steps ?? 0} 步`')
    expect(view).not.toContain('`${head?.steps ?? round.messages.length} 步`')
  })

  it('drops the summary while the newest activity is still the previous round', () => {
    expect(view).toContain('liveTurnKey={observed?.preview ? observed.turn : activityTurnId}')
    expect(view).toContain(
      'turnLogHeadFollowsTurn({ roundKey: liveRound.key, turnKey: liveTurnKey })'
    )
    expect(view).toContain('if (!headFollowsLiveTurn) return null')
  })
})
