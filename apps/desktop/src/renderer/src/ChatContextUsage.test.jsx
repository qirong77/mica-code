import { describe, expect, test } from 'bun:test'
import { ContextSourceList } from '@packages/mica-config-ui/web/components/ContextSourceList.js'
import { readFileSync } from 'node:fs'
import {
  ChatContextUsage,
  ChatContextUsagePanel,
  RING_PATH_LENGTH,
  capacityLabel,
  contextEstimate,
  contextUsageFacts,
  formatPct,
  ringAriaLabel,
  usageRing
} from './ChatContextUsage'
// 与页面同一个 react / react-dom（apps/desktop 自己装的那份）：用仓库根的另一份会让
// `useId` 拿到空的 dispatcher（两个实例），静态渲染直接抛 Invalid hook call。
import { createElement } from '../../../node_modules/react/index.js'
import { renderToStaticMarkup } from '../../../node_modules/react-dom/server.node.js'

const componentSource = readFileSync(new URL('./ChatContextUsage.jsx', import.meta.url), 'utf8')
const css = readFileSync(new URL('../assets/chat-context-usage.css', import.meta.url), 'utf8')

const sourceCss = readFileSync(new URL('../../../../../packages/mica-config-ui/web/components/context-source-list.css', import.meta.url), 'utf8')

/** 快照分析的形状（字段与 `ConfigWebContextAnalysis` 一致）：分类只来自已保存消息。 */
function analysis(overrides = {}) {
  return {
    providerId: 'anthropic',
    model: 'claude',
    contextWindowSize: 786_400,
    imageCount: 0,
    turnCount: 2,
    totals: { conversationTokens: 1, toolTokens: 2, thinkingTokens: 3, totalTokens: 6 },
    turns: [],
    messageChars: 52_800,
    messageTokens: 13_200,
    clearedResults: 0,
    categories: [
      { kind: 'user', count: 2, chars: 1_200, tokens: 300 },
      { kind: 'assistant', count: 2, chars: 8_000, tokens: 2_000 },
      { kind: 'tool_call', count: 3, chars: 2_000, tokens: 500 },
      { kind: 'tool_result', count: 3, chars: 41_600, tokens: 10_400 }
    ],
    items: [
      { sequence: 1, kind: 'user', chars: 1_200, tokens: 300, parts: {} },
      { sequence: 2, kind: 'assistant', chars: 8_000, tokens: 2_000, parts: {} }
    ],
    currentContextUsage: { totalTokens: 13_900, estimated: true },
    staleInput: null,
    overheadTokens: 0,
    toolSchemas: [
      { name: 'read', source: 'other', tokens: 400 },
      { name: 'grep', source: 'mcp', server: 'browser', tokens: 300 }
    ],
    ...overrides
  }
}

const view = (overrides) => contextEstimate(analysis(overrides))

const panel = (props) =>
  renderToStaticMarkup(
    createElement(ChatContextUsagePanel, {
      usedTokens: 13_800,
      windowSize: 786_400,
      cachedPct: 62,
      tokenClass: '',
      ctxClass: '',
      status: 'ready',
      ...props
    })
  )

describe('圆环几何', () => {
  test('已用部分从顶部顺时针画到对应比例，剩余为空', () => {
    const ring = usageRing({ usedTokens: 13_800, windowSize: 786_400 })
    expect(ring.state).toBe('ready')
    expect(ring.pct).toBeCloseTo(1.7548, 4)
    expect(formatPct(ring.pct)).toBe('1.8%')
    expect(ring.dashOffset).toBeCloseTo(RING_PATH_LENGTH * (1 - 13_800 / 786_400), 6)
    expect(ring.fillPct).toBeCloseTo((13_800 / 786_400) * 100, 6)
  })

  test('超过窗口时按满格画，不越出圆环', () => {
    const ring = usageRing({ usedTokens: 900_000, windowSize: 786_400 })
    expect(ring.state).toBe('overflow')
    expect(ring.overflow).toBe(true)
    expect(ring.dashOffset).toBe(0)
    expect(ring.fillPct).toBe(100)
    expect(ring.free).toBe(0)
  })

  test('窗口未知时不给百分比，也不把未知写成 0%', () => {
    const ring = usageRing({ usedTokens: 13_800, windowSize: 0 })
    expect(ring.state).toBe('unknown-window')
    expect(ring.hasUsed).toBe(true)
    expect(ring.pct).toBeNull()
    expect(ring.freePct).toBeNull()
    expect(ring.dashOffset).toBe(RING_PATH_LENGTH)
    expect(capacityLabel(ring)).toBe('13.8K / 窗口未知')
  })

  test('还没有请求用量时是空环，不当成 0% 已用', () => {
    const ring = usageRing({ usedTokens: 0, windowSize: 786_400 })
    expect(ring.state).toBe('empty')
    expect(ring.hasUsed).toBe(false)
    expect(ring.pct).toBeNull()
    expect(capacityLabel(ring)).toBe('— / 786.4K')
    expect(capacityLabel(usageRing({}))).toBe('还没有请求数据')
  })

  test('占比文字在极小时不说成 0%', () => {
    expect(formatPct(null)).toBe('—')
    expect(formatPct(0)).toBe('0%')
    expect(formatPct(0.04)).toBe('<0.1%')
    expect(formatPct(usageRing({ usedTokens: 1, windowSize: 1_000_000 }).pct)).toBe('<0.1%')
    expect(formatPct(1.7548)).toBe('1.8%')
    expect(formatPct(98.2451)).toBe('98%')
  })

  test('aria-label 描述的是同一组数字', () => {
    expect(ringAriaLabel(usageRing({}))).toBe('上下文用量：还没有请求数据')
    expect(ringAriaLabel(usageRing({ usedTokens: 13_800, windowSize: 786_400 }))).toBe(
      '上下文已用 13.8K / 786.4K（1.8%），剩余 98%'
    )
    expect(ringAriaLabel(usageRing({ usedTokens: 13_800, windowSize: 0 }))).toBe(
      '上下文已用 13.8K，窗口大小未知'
    )
  })
})

describe('卡片三行事实', () => {
  test('已用 / 剩余空间 / 缓存命中各用各的口径', () => {
    const facts = contextUsageFacts({ usedTokens: 13_800, windowSize: 786_400, cachedPct: 62 })
    expect(facts.map((fact) => fact.key)).toEqual(['used', 'free', 'cached'])
    expect(facts[0]).toMatchObject({ label: '已用', value: '13.8K / 786.4K', hint: '1.8%' })
    expect(facts[1]).toMatchObject({ label: '剩余空间', value: '772.6K' })
    expect(facts[2]).toMatchObject({ value: '62%' })
    expect(facts[2].hint).toBeUndefined()
  })

  test('缓存没有记录时显示「未记录」，不写成 0%', () => {
    const cached = contextUsageFacts({ usedTokens: 13_800, windowSize: 786_400, cachedPct: null })[2]
    expect(cached.value).toBe('未记录')
    expect(contextUsageFacts({ usedTokens: 13_800, windowSize: 786_400, cachedPct: 0 })[2].value).toBe(
      '0%'
    )
  })

  test('窗口未知 / 没有用量时如实说缺哪一半', () => {
    const unknownWindow = contextUsageFacts({ usedTokens: 13_800, windowSize: 0 })
    expect(unknownWindow[0].value).toBe('13.8K / 窗口未知')
    expect(unknownWindow[1]).toMatchObject({ value: '—', hint: '' })
    const empty = contextUsageFacts({})
    expect(empty[0]).toMatchObject({ value: '还没有请求数据', hint: '' })
    expect(empty[2].value).toBe('—')
  })
})

describe('已保存消息估算', () => {
  test('分类按估算 tokens 从多到少排，工具定义与缓存都不重复计入', () => {
    const estimate = view()
    expect(estimate.rows.map((row) => row.label)).toEqual(['工具结果', '助手回复', '工具定义', '工具调用', '用户消息'])
    const rowTokens = estimate.rows.reduce((sum, row) => sum + row.tokens, 0)
    expect(rowTokens).toBe(13_900)
    // 工具的 700 是那次请求单独带上的，在总量中计一次。
    expect(estimate.toolSchemaLabel).toBe('~700')
    expect(estimate.totalLabel).toBe('~13.9K')
    expect(estimate.itemCount).toBe(2)
    // 同一组行共用一个分母：加起来就是 100%，条的长度可以横向比较。
    expect(estimate.rows.map((row) => row.shareLabel)).toEqual(['74.8%', '14.4%', '5%', '3.6%', '2.2%'])
    expect(estimate.rows[0].sharePct).toBeCloseTo((10_400 / 13_900) * 100, 1)
  })

  test('同值的行保持原有类别顺序，不随排序抖动', () => {
    // 用户 / 助手 / 信封 都是 100 tokens：稳定排序保持类别原有顺序 user → assistant → envelope。
    const tied = view({
      messageTokens: 700,
      toolSchemas: [],
      currentContextUsage: { totalTokens: 700, estimated: true },
      categories: [
        { kind: 'user', count: 1, chars: 400, tokens: 100 },
        { kind: 'assistant', count: 1, chars: 400, tokens: 100 },
        { kind: 'tool_result', count: 1, chars: 400, tokens: 400 },
        { kind: 'envelope', count: 1, chars: 400, tokens: 100 }
      ]
    })
    expect(tied.rows.map((row) => row.key)).toEqual(['tool_result', 'user', 'assistant', 'envelope'])
  })

  test('极小项写 <0.1%，不写成 0%', () => {
    const tiny = view({
      messageTokens: 1_000_000,
      currentContextUsage: { totalTokens: 1_000_010, estimated: true },
      toolSchemas: [],
      categories: [
        { kind: 'tool_result', count: 1, chars: 3_600_000, tokens: 900_000 },
        { kind: 'user', count: 1, chars: 400_000, tokens: 100_000 },
        { kind: 'other', count: 1, chars: 40, tokens: 10 }
      ]
    })
    const other = tiny.rows.find((row) => row.key === 'other')
    expect(other.shareLabel).toBe('<0.1%')
    expect(other.sharePct).toBeLessThan(0.1)
  })

  test('投影只留标量，不带整份历史', () => {
    const keys = Object.keys(view()).sort()
    for (const heavy of ['items', 'turns', 'categories', 'totals']) {
      expect(keys).not.toContain(heavy)
    }
    expect(keys).toEqual(
      [
        'itemCount',
        'rows',
        'snapshotWindow',
        'staleNote',
        'toolSchemaLabel',
        'toolSchemasRecorded',
        'totalLabel'
      ].sort()
    )
  })

  test('请求差额单独一行；压缩 / 裁剪只留一句短说明', () => {
    const withOverhead = view({ currentContextUsage: { totalTokens: 15_900, estimated: false }, overheadTokens: 2_000 })
    expect(withOverhead.rows.find((row) => row.key === 'overhead')).toMatchObject({ tokens: 2_000 })
    expect(withOverhead.totalLabel).toBe('15.9K')

    const compacted = view({
      lastInputTokens: 0,
      staleInput: {
        inputTokens: 76_525,
        reason: 'compacted',
        compactedAt: '2026-11-01T10:00:00.000Z',
        recordedMessages: 40,
        currentMessages: 12
      }
    })
    // 压缩后总量包含系统提示与工具开销。
    expect(compacted.totalLabel).toBe('~13.9K')
    expect(compacted.staleNote).toBe('那次请求之后压缩过，分类按当前消息体估算。')

    const truncated = view({
      staleInput: { inputTokens: 20_000, reason: 'truncated', recordedMessages: 40, currentMessages: 12 }
    })
    expect(truncated.staleNote).toBe('那次请求之后历史被裁剪过，分类按当前消息体估算。')
    expect(view().staleNote).toBe('')
  })

  test('旧快照没有工具定义记录时明说未记录，不拿当前工具集补齐', () => {
    const legacy = view({ toolSchemas: undefined })
    expect(legacy.toolSchemasRecorded).toBe(false)
    expect(legacy.toolSchemaLabel).toBe('未记录')
  })

  test('没有分析数据时不投影任何分类', () => {
    expect(contextEstimate(null)).toBeNull()
  })
})

describe('卡片渲染', () => {
  test('首屏就是已用 / 容量、进度条、剩余空间与缓存', () => {
    const html = panel({ view: view() })
    expect(html).toContain('上下文')
    expect(html).toContain('13.8K / 786.4K')
    expect(html).toContain('role="progressbar"')
    expect(html).toContain('data-state="ready"')
    expect(html).toContain('剩余空间')
    expect(html).toContain('772.6K')
    expect(html).toContain('缓存命中')
    expect(html).toContain('占用来源 · 2 条消息')
    expect(html).toContain('工具调用')
    expect(html).not.toContain('<dt>已用</dt>')
    expect(html).toContain('role="dialog" aria-label="上下文使用"')
  })

  test('每行都有背景条、短 token 数与百分比，且条长与百分比同源', () => {
    const html = panel({ view: view() })
    const compact = renderToStaticMarkup(createElement(ContextSourceList, { rows: view().rows }))
    const detail = renderToStaticMarkup(createElement(ContextSourceList, { rows: view().rows, detailed: true }))
    expect(html).toContain(compact)
    for (const list of [compact, detail]) {
      expect(list.match(/context-source-bar/g)).toHaveLength(view().rows.length)
      expect(list).toContain('aria-hidden="true" style="width:74.8%"')
      expect(list).toContain('>74.8%</span>')
      expect(list.indexOf('工具结果')).toBeLessThan(list.indexOf('用户消息'))
    }
    expect(compact).toContain('>~10.4K</span>')
    expect(detail).toContain(`>~${(10400).toLocaleString()}</span>`)
    expect(detail).toContain('>3 条</span>')
    expect(compact).not.toContain('>3 条</span>')
  })

  test('工具定义有占比，缓存和剩余容量各自展示', () => {
    const html = panel({ view: view() })
    const tools = html.slice(html.lastIndexOf('</ul>'))
    expect(tools).not.toContain('工具定义')
    expect(tools).not.toContain('context-source-bar')
    const facts = html.slice(html.indexOf('chat-context-usage-facts'), html.indexOf('占用来源'))
    expect(facts).toContain('缓存命中')
    expect(facts).not.toContain('context-source-bar')
  })

  test('工具定义进分类总量一次，零工具与旧会话有各自的说明', () => {
    const html = panel({ view: view() })
    expect(html).toContain('title="工具定义"')
    expect(html.match(/~700</g)).toHaveLength(1)
    expect(panel({ view: view({ toolSchemas: [] }) })).toContain('~0')
    expect(panel({ view: view({ toolSchemas: undefined }) })).toContain('未记录')
    expect(html).toContain('~700')
    expect(html).not.toContain('不计入上面的消息估算')
    expect(html).not.toContain('MCP server / 工具明细已含在')
  })

  test('一屏读完：不带口径换算、缓存解释与详情入口这些长文', () => {
    const html = panel({ view: view() })
    for (const long of [
      'chars / 4',
      '占比以最近一次请求 input',
      '不额外占用容量',
      '来自快照中记录的最近一次请求',
      '点击查看详细分析'
    ]) {
      expect(html).not.toContain(long)
    }
  })

  test('不虚构快照里没有的项（autocompact / deferred tools）', () => {
    const html = panel({ view: view() })
    expect(html).not.toMatch(/autocompact/i)
    expect(html).not.toMatch(/deferred/i)
    expect(html).not.toMatch(/system tools|system prompt/i)
  })

  test('快照作废过时留一句短说明', () => {
    const html = panel({
      view: view({ lastInputTokens: 0, staleInput: { inputTokens: 76_525, reason: 'compacted' } })
    })
    expect(html).toContain('那次请求之后压缩过，分类按当前消息体估算。')
  })

  test('窗口未知 / 无数据时给出诚实的说明', () => {
    const unknown = panel({ view: null, windowSize: 0, status: 'ready' })
    expect(unknown).toContain('13.8K / 窗口未知')
    expect(unknown).not.toMatch(/aria-valuenow=/)
    expect(unknown).toContain('data-state="unknown-window"')

    const withSnapshotWindow = panel({ view: view(), windowSize: 0 })
    expect(withSnapshotWindow).toContain('快照记录过 ~786.4K')

    const empty = panel({ usedTokens: 0, windowSize: 0, cachedPct: null, view: null })
    expect(empty).toContain('还没有请求数据')
    expect(empty).not.toMatch(/aria-valuenow=/)
    expect(panel({ usedTokens: 0, windowSize: 1234 })).toContain('还没有请求用量。')
    expect(empty).toContain('data-state="empty"')
  })

  test('读取中 / 失败 / 没有会话 id 都只是少一块数据，卡片照常可用', () => {
    expect(panel({ status: 'loading' })).toContain('正在读取上下文分析…')
    const failed = panel({ status: 'error', error: '会话文件不存在' })
    expect(failed).toContain('读不到上下文分析，重开卡片会重试。')
    expect(failed).toContain('title="会话文件不存在"')
    expect(failed).toContain('13.8K / 786.4K')
    expect(panel({ status: 'none' })).toContain('没有会话 id')
  })

  test('刷新失败时先顶着上一次的投影', () => {
    const html = panel({ status: 'error', error: '读不到', view: view() })
    expect(html).toContain('占用来源 · 2 条消息')
    expect(html).toContain('刷新失败，显示上次读取的快照。')
    expect(panel({ status: 'refreshing', view: view() })).toContain('正在刷新快照…')
  })

  test('宿主的高亮类贴到数值与填充块上', () => {
    const html = panel({ view: view(), tokenClass: 'chat-status-yellow', ctxClass: 'chat-status-red' })
    expect(html).toContain('chat-context-usage-used chat-status-yellow')
    expect(html).toContain('chat-context-usage-fill chat-status-red')
  })
})

describe('触发件', () => {
  test('只有圆环本体，卡片与存档读取都等悬停之后', () => {
    const html = renderToStaticMarkup(
      createElement(ChatContextUsage, {
        sessionId: 'session-1',
        usedTokens: 13_800,
        windowSize: 786_400,
        cachedPct: 62,
        onOpenDetail: () => {}
      })
    )
    expect(html).toContain('class="chat-context-usage"')
    expect(html).toContain('aria-haspopup="dialog"')
    expect(html).toContain('aria-label="上下文已用 13.8K / 786.4K（1.8%），剩余 98%"')
    expect(html).not.toContain('chat-context-usage-panel')
  })

  test('圆环按已用比例留出缺口，并从 12 点方向开始', () => {
    const html = renderToStaticMarkup(
      createElement(ChatContextUsage, { usedTokens: 786_400 / 4, windowSize: 786_400 })
    )
    expect(html).toContain('pathLength="100"')
    expect(html).toContain(`stroke-dasharray="${RING_PATH_LENGTH}"`)
    expect(html).toContain(`stroke-dashoffset="${RING_PATH_LENGTH * 0.75}"`)
    expect(html).toContain('transform="rotate(-90 18 18)"')
  })

  test('窗口未知时圆环只画轨道', () => {
    const html = renderToStaticMarkup(
      createElement(ChatContextUsage, { usedTokens: 13_800, windowSize: 0 })
    )
    expect(html).toContain('data-state="unknown-window"')
    // 算不出占比就不画弧线：零长度的圆头描边会在顶部留一个点，像用了 0.几%。
    expect(html).not.toContain('chat-context-usage-arc')
    expect(html).toContain('class="chat-context-usage-track"')
    expect(html).toContain('aria-label="上下文已用 13.8K，窗口大小未知"')
  })

  test('没有数据时不假装有百分比', () => {
    const html = renderToStaticMarkup(createElement(ChatContextUsage, {}))
    expect(html).toContain('data-state="empty"')
    expect(html).not.toContain('chat-context-usage-arc')
    expect(html).toContain('aria-label="上下文用量：还没有请求数据"')
    expect(html).not.toContain('aria-haspopup')
  })

  test('圆环缩进 19px 的按钮里还有 2px 以上的线宽', () => {
    const html = renderToStaticMarkup(
      createElement(ChatContextUsage, { usedTokens: 13_800, windowSize: 786_400 })
    )
    const stroke = Number(html.match(/stroke-width="(\d+)"/)?.[1])
    const view = Number(html.match(/viewBox="0 0 (\d+)/)?.[1])
    const css = readFileSync(new URL('../assets/chat-context-usage.css', import.meta.url), 'utf8')
    const block = css.match(/\.chat-context-usage \{[^}]*\}/)?.[0] ?? ''
    const box = Number(block.match(/width:\s*(\d+)px/)?.[1])
    const padding = Number(block.match(/padding:\s*(\d+)px/)?.[1])
    // viewBox 36 单位缩到 15px 的画布上：线宽 4 只有 ~1.7px，缩在输入条里看不出是一圈
    // 进度；6 是 ~2.5px。这条钉住「画到屏幕上至少 2px」，改按钮尺寸时也得跟着看。
    expect((stroke * (box - padding * 2)) / view).toBeGreaterThanOrEqual(2)
  })

  test('宿主算好的高亮类原样带到弧线上', () => {
    const html = renderToStaticMarkup(
      createElement(ChatContextUsage, {
        usedTokens: 300_000,
        windowSize: 786_400,
        tokenClass: 'chat-status-yellow',
        ctxClass: 'chat-status-red'
      })
    )
    // 圆环画的是窗口占用：占比档位优先，窗口未知时才退回 token 档位。
    expect(html).toContain('chat-context-usage-arc chat-status-red')
    const tokenOnly = renderToStaticMarkup(
      createElement(ChatContextUsage, {
        usedTokens: 300_000,
        windowSize: 0,
        tokenClass: 'chat-status-yellow'
      })
    )
    // 窗口未知时没有弧线，档位落在轨道上（不假装有占比）。
    expect(tokenOnly).toContain('chat-context-usage-track chat-status-yellow')
    expect(tokenOnly).not.toContain('chat-context-usage-arc')
  })

  test('每次打开都重读存档，缓存里只留展示投影', () => {
    // 新一轮 / 压缩之后快照换了，上一份结果不能一直顶着：打开卡片必然重新请求。
    expect(componentSource).toContain('}, [open, sessionId, revision])')
    expect(componentSource).not.toMatch(/cache\.current[^\n]*status === 'ready'/)
    expect(componentSource).toContain('cache.current = { sessionId, view }')
    expect(componentSource).not.toMatch(/cache\.current = \{ sessionId, analysis/)
  })

  test('Esc 只收卡片，不把按键漏给提问卡', () => {
    // 提问卡的 Escape 挂在 window 上、先看 defaultPrevented；这里必须吃掉这次按键。
    const escape = componentSource.slice(componentSource.indexOf("if (event.key !== 'Escape'"))
    expect(escape.slice(0, 400)).toContain('event.preventDefault()')
    expect(escape.slice(0, 400)).toContain('event.stopPropagation()')
  })
})

describe('样式', () => {
  test('圆环与填充块只用 currentColor，不给带档位类的节点声明 color', () => {
    expect(css).toMatch(/\.chat-context-usage-arc \{[^}]*stroke: currentColor;/)
    expect(css).toMatch(/\.chat-context-usage-fill \{[^}]*background: currentColor;/)
    // 这几个节点会挂上宿主的 chat-status-* 高亮类：本文件一旦无条件给它们声明 color，
    // 同特异性 + 后加载就会把高亮盖掉。要声明默认色就必须带 `:not([class*='chat-status-'])`
    // 守卫（档位类在场时整条规则不生效）。
    for (const selector of ['arc', 'fill', 'track', 'used']) {
      const rules = [...css.matchAll(new RegExp(`\\.chat-context-usage-${selector}[^{]*\\{([^}]*)\\}`, 'g'))]
      for (const rule of rules) {
        if (!/(^|[\s;])color:/.test(rule[1])) continue
        expect(rule[0]).toContain(":not([class*='chat-status-'])")
      }
    }
    // 也不复制一份档位配色：文件里每一处 chat-status- 都只出现在那道守卫里。
    const code = css.replace(/\/\*[\s\S]*?\*\//g, '')
    expect(code.match(/chat-status-/g) ?? []).toHaveLength(
      (code.match(/:not\(\[class\*='chat-status-'\]\)/g) ?? []).length
    )
  })

  test('卡片是一屏的宽度，没有给详情页留的版式', () => {
    expect(css).toContain('max-width: calc(100vw - 24px)')
    expect(css).toMatch(/\.chat-context-usage-body \{[^}]*overflow: hidden auto;/)
    expect(componentSource).toContain('const PANEL_MAX_WIDTH = 340')
    expect(panel({ onOpenDetail: () => {} })).toContain('查看详细分析')
    expect(panel({})).not.toContain('查看详细分析')
  })

  test('两处共享同一个淡底条，窄屏保留单行数值与可读标签', () => {
    expect(sourceCss).toMatch(/\.context-source-bar \{[^}]*position: absolute;/)
    expect(sourceCss).toContain('var(--mica-arco-accent)')
    expect(sourceCss).toContain("html[data-appearance='light'] .context-source-bar")
    expect(sourceCss).toContain('isolation: isolate')
    expect(sourceCss).toContain('z-index: -1')
    expect(sourceCss).toContain('grid-template-columns: subgrid')
    expect(sourceCss).toContain('minmax(0, 1fr)')
    expect(sourceCss).toContain('white-space: nowrap')
    expect(sourceCss).toContain('text-overflow: ellipsis')
    expect(panel({ view: view() })).toContain('title="工具调用"')
  })

  test('只用主题 token，不写死颜色', () => {
    const code = css.replace(/\/\*[\s\S]*?\*\//g, '')
    expect(code).not.toMatch(/#[0-9a-f]{3,8}\b/i)
    expect(code.replace(/box-shadow:[^;]*;/g, '')).not.toMatch(/\b(rgb|hsl)\(/i)
    expect(panel({})).toContain('mica-picker-surface')
  })
})
