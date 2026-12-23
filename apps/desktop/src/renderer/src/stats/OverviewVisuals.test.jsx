import { describe, expect, it, mock } from 'bun:test'
import * as rootReact from '../../../../../../node_modules/react/index.js'
mock.module(import.meta.dir + '/../../../../node_modules/react/index.js', () => rootReact)
import { createElement } from '../../../../../../node_modules/react/index.js'
import { renderToStaticMarkup } from '../../../../../../node_modules/react-dom/server.node.js'
const { OverviewVisuals } = await import('./OverviewVisuals.jsx')
const { DistributionPanel } = await import('./DistributionPanel.jsx')
const { StatsView } = await import('./StatsView.jsx')
const { StatsPanel } = await import('./StatsPanel.jsx')

const overview = {
  totals: {
    activeSessions: 12,
    requests: 3456,
    inputTokens: 1000000,
    outputTokens: 100000,
    cachedInputTokens: 800000,
    uncachedInputTokens: 200000,
    totalTokens: 1100000,
    cacheRate: 0.8
  },
  days: [{ day: '2026-11-05', tokens: 1100000, requests: 3456 }],
  models: [
    { id: 'large', label: 'Large model', sessions: 7, requests: 1000, tokens: 800000 },
    { id: 'fast', label: 'Fast model', sessions: 5, requests: 2456, tokens: 300000 }
  ],
  projects: [
    {
      id: 'mica',
      label: 'Mica project',
      cwd: '/work/mica',
      sessions: 12,
      requests: 3456,
      tokens: 1100000,
      values: [700000, 200000, 150000, 50000]
    }
  ]
}
const noop = () => {}
const render = (data = overview, metric = 'tokens', extra = {}) =>
  renderToStaticMarkup(
    createElement(OverviewVisuals, {
      overview: data,
      metric,
      onMetricChange: noop,
      ...extra
    })
  )

describe('OverviewVisuals', () => {
  it('renders exact KPI values with real Arco Card and Statistic components', () => {
    const html = render()
    expect(html.match(/arco-statistic-title/g)).toHaveLength(4)
    expect(html).toMatch(/data-metric="totalTokens" data-value="1100000"/)
    expect(html).toContain('1,100,000')
    expect(html).toContain('3,456')
    expect(html).toContain('data-metric="activeSessions" data-value="12"')
    expect(html).toMatch(/arco-statistic-value-int">80<\/span>/)
    expect(html).toContain('.0')
    expect(html).toContain('arco-statistic-value-suffix">%')
    expect(html).toContain('stats-metrics-panel')
    expect(html).toContain('arco-card arco-card-size-small arco-card-bordered stats-panel')
  })

  it('uses all tokens for the ring shares, not the input denominator of the cache rate', () => {
    const html = render()
    expect(html).toContain('Token 构成数值')
    expect(html).toContain('缓存输入 · 800,000 Tokens · 占全部 72.7%')
    expect(html).toContain('未缓存输入 · 200,000 Tokens · 占全部 18.2%')
    expect(html).toContain('输出 · 100,000 Tokens · 占全部 9.1%')
    expect(html).toContain('缓存占总量 72.7%；缓存命中率 80.0% 仅以输入为分母。')
    expect(html).toContain('background:var(--color-teal)')
    expect(html).toContain('background:var(--color-warn)')
    expect(html).toContain('background:var(--color-accent)')
  })

  it('shows exact real single-day totals without inventing hourly changes', () => {
    const html = render()
    expect(html).toContain('stats-chart-trend')
    expect(html).toContain('2026-11-05 · 3,456 请求 · 1,100,000 Tokens')
    expect(html).not.toContain('峰值')
    expect(html).not.toContain('清除选日')
  })

  it('pairs the model pie with a complete table ordered by the active metric', () => {
    const renderModels = (metric) =>
      renderToStaticMarkup(
        createElement(DistributionPanel, {
          kind: 'models',
          rows: overview.models,
          metric,
          onMetricChange: noop,
          onSelect: noop
        })
      )
    const tokens = renderModels('tokens')
    const requests = renderModels('requests')
    expect(tokens).toContain('stats-chart-models')
    expect(tokens).toContain('按模型用量')
    expect(tokens).not.toContain('arco-card')
    expect(tokens.indexOf('Large model')).toBeLessThan(tokens.indexOf('Fast model'))
    expect(tokens).toContain('72.7%')
    expect(requests.indexOf('Fast model')).toBeLessThan(requests.indexOf('Large model'))
    expect(requests).toContain('71.1%')
    expect(render(overview, 'requests')).toContain('Daily requests')
    expect(overview.models.map((row) => row.id)).toEqual(['large', 'fast'])
  })

  it('keeps every project in the table and shows a non-interactive tail summary', () => {
    const rows = Array.from({ length: 9 }, (_, i) => ({
      ...overview.projects[0],
      id: String(i),
      label: `Project ${i}`,
      tokens: 9 - i
    }))
    const html = renderToStaticMarkup(
      createElement(DistributionPanel, { kind: 'projects', rows, selected: '8', onSelect: noop })
    )
    expect(html).toContain('stats-chart-projects')
    expect(html).toContain('按项目用量')
    expect(html).not.toContain('arco-card')
    expect(html).toContain('其他（3）')
    expect(html).toContain('13.3%')
    expect(html).toContain('Project 8')
    expect(html).toContain('aria-pressed="true"')
    expect(html.match(/stats-name/g)).toHaveLength(9)
    expect(html).not.toContain('模型分布指标')
  })

  it('keeps date selection local and describes the multi-day range', () => {
    const html = render({
      ...overview,
      days: [
        { day: '2026-11-03', tokens: 100000, requests: 1 },
        { day: '2026-11-05', tokens: 1000000, requests: 3455 }
      ]
    })
    expect(html).toContain('2026-11-03 — 2026-11-05')
    expect(html).toContain('选日仅查看，不改变区间总量')
    expect(html).not.toContain('单日汇总')
    expect(html).toContain('data-metric="totalTokens" data-value="1100000"')
  })

  it('uses Arco empty states and no invented rate for zero data', () => {
    const html = render({
      totals: {
        activeSessions: 0,
        requests: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        uncachedInputTokens: 0,
        totalTokens: 0,
        cacheRate: null
      },
      days: [],
      models: [],
      projects: []
    })
    expect(html.match(/class="arco-empty ui-empty"/g)).toHaveLength(2)
    for (const kind of ['models', 'projects']) {
      const empty = renderToStaticMarkup(
        createElement(DistributionPanel, { kind, rows: [], onSelect: noop })
      )
      expect(empty).toContain(kind === 'models' ? '所选区间没有模型用量' : '所选区间没有项目用量')
      expect(empty).not.toContain('stats-chart-slot')
    }
    expect(html).toContain('所选区间没有每日用量')
    expect(html).toContain('所选区间没有 Token 用量')
    expect(html).toContain('缓存占总量 —；缓存命中率 —')
    expect(html).not.toContain('%')
    expect(html).not.toContain('stats-chart-donut')
    expect(html).not.toContain('NaN')
  })

  it('does not invent a cache hit rate when output exists but no input was measured', () => {
    const html = render({
      ...overview,
      totals: {
        ...overview.totals,
        inputTokens: 0,
        cachedInputTokens: 0,
        uncachedInputTokens: 0,
        outputTokens: 100000,
        totalTokens: 100000,
        cacheRate: null
      }
    })
    expect(html).toContain('缓存占总量 0.0%；缓存命中率 —')
    expect(html).toContain('输出 · 100,000 Tokens · 占全部 100.0%')
  })

  it('slots extra content directly under the KPI strip, before trend and token charts', () => {
    const html = render(overview, 'tokens', { afterMetrics: 'AFTER_METRICS_SLOT' })
    const kpi = html.indexOf('stats-metrics-panel')
    const slot = html.indexOf('AFTER_METRICS_SLOT')
    const trend = html.indexOf('stats-chart-trend')
    expect(kpi).toBeGreaterThan(-1)
    expect(slot).toBeGreaterThan(kpi)
    expect(trend).toBeGreaterThan(slot)
  })

  it('keeps the overview cards out of the detail sections, including sources and sessions', () => {
    const html = renderToStaticMarkup(createElement(StatsView))
    const modules = html.split('class="stats-modules"')[1]
    expect(modules).toContain('>来源明细</h2>')
    expect(modules).toContain('>会话明细</h2>')
    expect(modules).not.toContain('arco-card')
  })

  it('exports the reusable Arco panel for the overview charts', () => {
    const html = renderToStaticMarkup(
      createElement(
        StatsPanel,
        { title: '用量趋势', extra: '近 7 天', className: 'stats-trend-panel' },
        '趋势内容'
      )
    )
    expect(html).toContain(
      'arco-card arco-card-size-small arco-card-bordered stats-panel stats-trend-panel'
    )
    expect(html).toContain('arco-card-header-title">用量趋势')
    expect(html).toContain('class="stats-meta">近 7 天')
    expect(html).toContain('arco-card-body">趋势内容')
  })
})
