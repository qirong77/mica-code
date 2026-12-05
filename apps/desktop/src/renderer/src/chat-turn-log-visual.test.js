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
    .map((match) => match[0].slice(0, -1).replace(/\s+/g, ' ').trim())
    .filter((selector) => selector.includes(needle))
    .flatMap(splitSelectorList)
}

describe('thinking block visual', () => {
  it('lives in the reply flow instead of the bottom dock', () => {
    expect(view).toContain('function ThinkingBlock(')
    expect(view).toContain('className="chat-thinking"')
    // 底栏只保留计划和后台任务；思考块由 transcriptRows 插进回复流。
    expect(view).toContain('className="chat-status-dock"')
    const bottomDock = view.indexOf('className="chat-bottom-dock"')
    expect(view.indexOf('<TurnLogDock', bottomDock)).toBe(-1)
    expect(view).toContain('<ThinkingBlock')
    expect(view).toContain('{transcriptRows}')
  })

  it('styles the thinking body for the main chat only', () => {
    expect(css).toMatch(
      /\.main-chat \.chat-transcript > \.chat-thinking \{[^}]*padding-inline-start: 20px/
    )
    expect(css).toMatch(
      /\.main-chat \.chat-thinking-body \.chat-turn-log-thinking \{[^}]*font-size: 13px[^}]*line-height: 1\.65/
    )
    expect(css).toMatch(
      /\.main-chat \.chat-thinking-main \{[^}]*border-left: 1px solid/
    )
  })

  it('renders plan and background as aligned one-line rows', () => {
    expect(view).toContain('chat-plan-line')
    expect(view).toContain('chat-task-line')
    expect(css).toMatch(/\.main-chat \.chat-plan-line-head/)
    expect(css).toMatch(/\.main-chat \.chat-task-line \{[^}]*grid-template-columns/)
    expect(css).toMatch(/\.main-chat \.chat-task-line-command \{[^}]*white-space: nowrap/)
  })

  it('caps the thinking height and offers resize / collapse', () => {
    expect(view).toContain('thinkingHeight')
    expect(view).toContain('startResize')
    expect(view).toContain('chat-thinking-resize')
    expect(view).toContain('收起')
    expect(view).toContain('chat-thinking-footer')
    expect(css).toMatch(/\.main-chat \.chat-thinking-scroll \{[^}]*max-height: min\(36dvh, 380px\)/)
    expect(css).toMatch(/\.main-chat \.chat-thinking-resize \{[^}]*cursor: ns-resize/)
  })

  it('breathes and shimmers only while the user allows motion', () => {
    expect(css).toMatch(
      /\.main-chat \.chat-thinking\[data-state='running'\] \.chat-thinking-head::before \{[^}]*animation: chat-thinking-breathe/
    )
    expect(css).toMatch(/\.main-chat \.chat-thinking-caret \{[^}]*animation: chat-thinking-sheen/)
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.main-chat \.chat-thinking\[data-state='running'\] \.chat-thinking-head::before[\s\S]*?animation: none/
    )
  })

  it('keeps the status dock between the transcript and the composer', () => {
    const transcript = view.indexOf('<div ref={transcriptRef}')
    const statusDock = view.indexOf('className="chat-status-dock"', transcript)
    const composer = view.indexOf('className={`chat-composer ', statusDock)
    expect(statusDock).toBeGreaterThan(transcript)
    expect(composer).toBeGreaterThan(statusDock)
  })
})
