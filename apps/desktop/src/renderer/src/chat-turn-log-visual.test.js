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
const rawAppCss = readFileSync(new URL('../assets/app.css', import.meta.url), 'utf8')
const view = readFileSync(new URL('./ChatView.jsx', import.meta.url), 'utf8')
const flow = readFileSync(new URL('./chat-turn-activity.js', import.meta.url), 'utf8')

// 注释里会提到类名与旧色变量，检查选择器与色值前先把注释去掉。
const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, '')
const appCss = rawAppCss.replace(/\/\*[\s\S]*?\*\//g, '')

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
    // 淡轨版：思考块不铺底色。左侧是一条 2px 的淡蓝实轨，正文缩进到与计划文本
    // 同一列的起点；没有渐变、没有发光。
    expect(appCss).toMatch(/--chat-row-marker-width: 18px/)
    expect(css).toMatch(
      /\.main-chat \.chat-transcript > \.chat-thinking \{[^}]*padding: 4px 10px 4px 0/
    )
    // 思考正文与助手回复正文缩进同一个标记列，轨道节点压在那枚 `●` 的圆心上。
    expect(css).toMatch(
      /\.main-chat \.chat-thinking-main \{[^}]*padding-left: var\(--chat-row-marker-width\)/
    )
    expect(css).toMatch(/\.main-chat \.chat-transcript > \.chat-thinking \{[^}]*margin: 5px 0 0/)
    expect(css).toMatch(/\.chat-thinking \{[^}]*--notice-accent: var\(--color-info\)/)
    expect(css).toMatch(
      /\.main-chat \.chat-thinking \.chat-thinking-head::before \{[^}]*left: calc\(var\(--chat-marker-x\) - var\(--chat-thinking-node\) \/ 2 - var\(--chat-row-marker-width\)\)/
    )
    expect(css).toMatch(/\.main-chat \.chat-transcript > \.chat-thinking \{[^}]*background: transparent/)
    expect(css).not.toMatch(/\.main-chat \.chat-thinking-main::before \{[^}]*box-shadow:/)
    expect(css).not.toMatch(/\.main-chat \.chat-thinking-main \{[^}]*box-shadow:/)
    expect(css).not.toMatch(/\.main-chat \.chat-thinking-main \{[^}]*border-radius:/)
    expect(css).toMatch(
      /\.main-chat \.chat-thinking-body \.chat-turn-log-thinking \{[^}]*font-size: 13px[^}]*line-height: 1\.55/
    )
  })

  it('aligns every transcript status with thinking and the dock on one shared rail', () => {
    expect(css).toMatch(/\.chat-conversation-layout \{[^}]*--chat-marker-x: 4\.5px/)
    const shared = css.match(
      /\.chat-transcript > \.chat-block::before,\s*\.main-chat \.chat-thinking-main::before,\s*\.main-chat \.chat-status-dock::before \{([^}]*)\}/
    )?.[1]
    expect(shared).toContain('left: calc(var(--chat-marker-x) - 1px)')
    expect(shared).toContain('width: 2px')
    expect(shared).toContain('var(--notice-accent)')
    expect(shared).not.toContain('box-shadow')
    expect(css).not.toMatch(/\.chat-block:not\([^)]*(chat-digest-notice|chat-compact-block)/)
    expect(css).toMatch(/\.chat-transcript > \.chat-block \{[^}]*padding-left: var\(--chat-row-marker-width\)/)
  })

  it('keeps the original plan and background rows', () => {
    // 计划：一行「计划 x/y」摘要常驻，清单默认折叠——悬停看浮层预览，点一下钉在停靠区里。
    expect(view).toContain('className="chat-plan"')
    expect(view).toContain('chat-todo-toggle')
    expect(view).toContain('chat-plan-items')
    expect(view).toContain('<ArcoPopover')
    expect(view).toContain('className="chat-plan-preview mica-picker-surface"')
    expect(view).toContain('const preview = previewOpen && !open')
    // 默认折叠：不再是「还有没做完的就自动展开」。
    expect(view).toContain('const open = expanded ?? false')
    expect(view).not.toContain('expanded ?? progress.remaining > 0')
    expect(appCss).toMatch(
      /\.chat-plan-preview \.chat-plan-items\.is-picker \{[^}]*max-height: min\(15rem, 42dvh\)/
    )
    // 浮层用共享选择器的行语言（`.mica-picker-row`），把 Arco 弹层自带的那层
    // 内边距 / 描边 / 底色 / 投影剥掉，只留 `mica-picker-surface` 一份皮肤。
    expect(view).toContain("picker ? ' mica-picker-row' : ''")
    expect(appCss).toMatch(/\.chat-plan-preview \.arco-popover-content \{[^}]*box-shadow: none/)
    // 摘要行接进停靠区那张列宽表（`.chat-task-grid` 的 subgrid）：轨道 / 种类 / 状态 /
    // 数值 / 描述各列与子代理、后台任务行对齐，而不是自己排一行。
    expect(view).toContain('className="chat-plan-kind"')
    // 行首不挂收放箭头：那一格会把「计划」顶到任务行的右边一格。
    expect(view).not.toContain('className="chat-task-lead"')
    expect(appCss).toMatch(/\.chat-plan-kind \{[^}]*grid-column: 1 \/ 3/)
    expect(appCss).toMatch(/\.chat-plan \{[^}]*grid-template-columns: subgrid/)
    expect(appCss).toMatch(
      /\.chat-plan \.chat-todo-toggle\.arco-btn \{[^}]*grid-template-columns: subgrid/
    )
    // 计划行是日志行高，不是 Arco small 按钮的 28px。
    expect(appCss).toMatch(
      /\.chat-plan \.chat-todo-toggle\.arco-btn \{[^}]*height: var\(--chat-log-row-height\)/
    )
    // 停靠区里那份清单用 6px 状态点（浮层里用共享选择器的 15px 图标位）；
    // 「进行中」取低饱和的 --chat-plan-active（强调色混中性灰），不是纯强调色。
    expect(appCss).toMatch(
      /\.chat-plan-items:not\(\.is-picker\) li\[data-status='in_progress'\] \.chat-plan-item-marker \{[^}]*background: var\(--chat-plan-active\)/
    )
    expect(appCss).toMatch(
      /\.chat-plan \{[^}]*--chat-plan-active: color-mix\(in srgb, var\(--color-accent\) 40%, var\(--color-fg-muted\)\)/
    )
    expect(appCss).not.toMatch(/\.chat-plan-items svg/)
    // 浮层表头下面是一条横贯卡片的进度线。
    expect(view).toContain('chat-plan-preview-track')
    // 标题行多了：细进度条 + 当前任务；列表项带图标 / 文案 / 状态三列。
    expect(view).toContain('chat-plan-progress')
    expect(view).toContain('chat-plan-current')
    expect(view).toContain('chat-plan-item-marker')
    expect(view).toContain('chat-plan-item-state')
    // 计划 / 后台任务那条竖轨与思考轨落在同一条竖线上：底栏不再另缩左外边距，
    expect(css).toMatch(/\.main-chat \.chat-status-dock \{[^}]*--notice-accent: var\(--color-success\)/)
    expect(css).toMatch(/\.main-chat \.chat-status-dock \{[^}]*margin: 2px 12px 7px 0/)
    expect(css).toMatch(
      /\.main-chat \.chat-status-dock \{[^}]*padding-left: var\(--chat-row-marker-width\)/
    )
    // 后台任务：保留原来的六列（$ shell / 状态 / 耗时 / 任务 id / 命令 / 终止），
    // 任务 id 回到行里（`chat-task-type`），不再被隐藏。
    expect(view).toContain('className="chat-task-row"')
    expect(view).toContain('chat-task-summary-row chat-task-openable')
    expect(view).toContain('chat-task-type')
    expect(view).toContain('{task.id}')
  })

  it('caps the thinking height and offers resize / collapse', () => {
    expect(view).toContain('thinkingAutoMax')
    expect(view).toContain('viewportHeight={transcriptViewportHeight}')
    expect(view).toContain('startResize')
    expect(view).not.toContain('chat-thinking-resize')
    expect(view).toContain('收起')
    // 展开态整行标题栏都是高度拖拽区，右侧只留「收起」；正文下面不再留操作脚注。
    expect(view).toContain('chat-thinking-actions')
    expect(view).not.toContain('chat-thinking-footer')
    const thinkingBlock = view.slice(
      view.indexOf('function ThinkingBlock('),
      view.indexOf('function readTranscriptSelection(')
    )
    const head = thinkingBlock.indexOf('data-resizable="true"')
    const collapse = thinkingBlock.indexOf('chat-thinking-collapse')
    expect(head).toBeGreaterThan(-1)
    expect(collapse).toBeGreaterThan(head)
    expect(thinkingBlock).toContain("if (event.target.closest?.('button')) return")
    expect(css).toMatch(/\.main-chat \.chat-thinking-scroll \{[^}]*max-height: min\(38dvh, 420px\)/)
    expect(css).toMatch(/\.main-chat \.chat-thinking-scroll \{[^}]*min-height: 52px/)
    expect(css).toMatch(
      /\.main-chat \.chat-thinking-head\[data-resizable\] \{[^}]*cursor: ns-resize/
    )
  })

  it('keeps the thinking block at the very bottom, never in front of the reply', () => {
    // 落点规则在 planThinkingFlow 里，排布顺序由它的单测守着。
    expect(view).toContain('planThinkingFlow(transcriptMessages')
    expect(flow).toContain('thinkingBlockAnchors(rows)')
    expect(flow).toContain('anchors.get(turnKey) === message')
    // 先放完所有对话行、再放流里的那一块：模型有正文时回复在上，过程在下。
    // 块不跟着 anchor 落位（那一轮的 turnId 只落在用户行上时会插到回复前面）。
    const pushMessage = flow.indexOf("out.push({ type: 'message', message")
    const flowBlock = flow.indexOf('const flowRound = ')
    expect(pushMessage).toBeGreaterThan(-1)
    expect(flowBlock).toBeGreaterThan(pushMessage)
    expect(flow).toContain('out.push(block(flowRound, { collapsed: flowKey !== liveKey }))')
  })

  it('moves a settled round into the reply footer instead of hanging in the flow', () => {
    // 跑完的轮次不再占回复流里的一行：入口在脚注（复制 / 耗时那一行），点开才铺原文。
    expect(flow).toContain('const liveKey = ')
    expect(view).toContain("entry.footnote ? 'Thought' : undefined")
    expect(flow).toContain('out.push(block(round, { panel: true }))')
    expect(view).toContain('className={`chat-message-thinking${thinking.open ? \' is-open\' : \'\'}`}')
    expect(css).toMatch(/\.main-chat \.chat-message-thinking \{[^}]*font-size: 11px/)
    expect(css).toMatch(/\.main-chat \.chat-thinking\[data-panel\] \{/)
  })

  it('breathes only while the user allows motion and leaves no stray caret line', () => {
    // 正文末尾不再单独掉一条渐变横线：运行中只靠标题行节点的呼吸表示进行中，
    // 孤立的 caret 与上方的竖轨断开，看起来像残留划线。
    expect(view).not.toContain('chat-thinking-caret')
    expect(css).not.toMatch(/chat-thinking-caret|chat-thinking-sheen/)
    expect(css).toMatch(
      /\.main-chat \.chat-thinking\[data-state='running'\] \.chat-thinking-head::before \{[^}]*animation: chat-thinking-breathe/
    )
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.main-chat \.chat-thinking\[data-state='running'\] \.chat-thinking-head::before[\s\S]*?animation: none/
    )
  })

  it('labels the head in one English word and keeps a single rail dot', () => {
    // 标题行左侧只有轨道上的那一枚节点（`.chat-thinking-head::before`）：行内再挂一枚
    // 小圆点就有两个点，读者不知道该看哪个。
    expect(view).not.toContain('chat-thinking-dot')
    expect(css).not.toMatch(/chat-thinking-dot/)
    expect(view).toContain("const label = running ? 'Thinking'")
  })

  it('collapses into a single clickable summary row', () => {
    // 收起态由标题行自己承担开合：一行摘要 + 箭头，不再在下面单独挂一条「展开」。
    expect(view).toContain("data-collapsed={open ? undefined : 'true'}")
    expect(view).toContain('aria-label="展开思考"')
    expect(view).not.toContain('is-collapsed')
    expect(css).not.toContain('chat-thinking-footer.is-collapsed')
    expect(css).not.toMatch(
      /\.main-chat \.chat-thinking\[data-collapsed\] \.chat-thinking-main::before \{[^}]*display: none/
    )
    expect(css).toMatch(
      /\.main-chat \.chat-thinking\[data-collapsed\]:hover \{[^}]*background:/
    )
    // 折叠态额外托一层浅阴影，展开态保持扁平底带。
    expect(css).toMatch(
      /\.main-chat \.chat-thinking\[data-collapsed\] \{[^}]*box-shadow:/
    )
  })

  it('paints the tool duration as ordinary grey', () => {
    // 行尾耗时只是注脚：与工具文案、思考正文同一种灰，不单独加深。
    expect(css).toMatch(/\.main-chat \.chat-turn-log-duration \{[^}]*color: var\(--color-fg-muted\)/)
  })

  it('breathes the running subagent status instead of leaving a static word', () => {
    // subagent / 后台任务行共用这套状态列：running 既要有呼吸文字，也要有一枚
    // 画在列前间隙里的状态点——进程在干活这件事得看得见。
    expect(appCss).toMatch(/\.chat-task-status-running \{[^}]*animation: chat-dot-breathe/)
    expect(appCss).toMatch(
      /\.chat-task-status-running::before \{[^}]*border-radius: 50%[^}]*background: currentColor/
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
