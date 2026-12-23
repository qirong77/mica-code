import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'

const stats = readFileSync(new URL('./StatsView.jsx', import.meta.url), 'utf8')
const overview = readFileSync(new URL('./OverviewVisuals.jsx', import.meta.url), 'utf8')
const distribution = readFileSync(new URL('./DistributionPanel.jsx', import.meta.url), 'utf8')
const charts = readFileSync(new URL('./lazy-usage-charts.jsx', import.meta.url), 'utf8')
const detail = readFileSync(new URL('./SessionDetailModal.jsx', import.meta.url), 'utf8')
const sharedDetail = readFileSync(
  new URL(
    '../../../../../../packages/mica-config-ui/web/components/SessionDetailView.tsx',
    import.meta.url
  ),
  'utf8'
)
const actions = (source) =>
  Array.from(source.matchAll(/<Button\b[\s\S]*?<\/Button>/g), ([action]) => action)

describe('stats controls', () => {
  it('uses shared compact actions without a second button skin', () => {
    const buttons = [...actions(stats), ...actions(detail)]
    expect(buttons.length).toBeGreaterThan(0)
    expect(detail).toContain('<DataTable')
    expect(detail).toContain('pageSizeOptions=')
    expect(detail).not.toMatch(/<table\b|上一页|下一页/)
    for (const button of buttons) {
      expect(button).toContain('size="compact"')
      const className = button.match(/className="([^"]+)"/)?.[1] || ''
      expect(className).not.toMatch(/(?:^|\s)(?:px-|py-|gap-|text-|bg-|border|rounded)/)
    }
    expect(stats + detail + distribution + overview).not.toMatch(/<button\b/)
    for (const row of (stats + distribution + overview).match(
      /<ArcoAction\b[\s\S]*?<\/ArcoAction>/g
    )) {
      expect(row).toContain('mica-arco-row')
    }
  })

  it('puts the clear-day icon in the shared icon slot instead of spacing button children', () => {
    const clearDay = actions(stats).find((button) => button.includes('title="清除单日筛选"'))
    expect(clearDay).toBeDefined()
    expect(clearDay).toContain('icon={<IconX size={12} />}')
    expect(clearDay).toContain('variant="ghost"')
    expect(clearDay).not.toContain('<span')
  })

  it('only embeds shared layouts, not individual stats controls', () => {
    expect(
      (stats + distribution).match(/className="mica-config-ui is-embed stats-table"/g)
    ).toHaveLength(3)
    expect(stats).not.toMatch(/className="mica-config-ui is-embed">\s*<(?:Segmented|SelectMenu)/)
    expect(detail).not.toMatch(/className="mica-config-ui is-embed">\s*<(?:Segmented|SelectMenu)/)
    expect(detail).toContain('className="mica-config-ui is-embed session-detail-embed"')
  })

  it('keeps request-level usage reads and errors in the selected Usage tab', () => {
    const [usagePane, modal] = detail.split('export function SessionDetailModal(')
    expect(usagePane).toMatch(/function SessionUsagePane[\s\S]*?\.sessionDetail\(sessionId\)/)
    expect(usagePane).toContain('role="alert"')
    expect(usagePane).toContain('if (alive) setDetail(data)')
    expect(modal).not.toContain('.sessionDetail(')
    expect(modal).toContain('defaultTab="conversation"')
    expect(modal).toMatch(/extraTabs=\{\[[\s\S]*?id: 'usage'[\s\S]*?content: <SessionUsagePane/)
    expect(sharedDetail).toContain(
      'tab === item.id ? <div key={item.id}>{item.content}</div> : null'
    )
  })

  it('starts the chart chunk from the mount effect without blocking the first read', () => {
    expect(stats + overview + distribution).not.toMatch(/from ['"]\.\/usage-charts/)
    expect(charts).toContain("import('./usage-charts')")
    expect(stats).toMatch(
      /useEffect\(\(\) => \{\s+(?:\/\/[^\n]*\n\s+)?void preloadUsageCharts\(\)[\s\S]*?window\.mica\.stats\.read\(requested\)/
    )
    for (const name of ['PieChart', 'TrendChart']) {
      expect(charts).toContain(`lazyView(preloadUsageCharts, '${name}')`)
    }
  })
})
