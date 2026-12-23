import { describe, expect, test } from 'bun:test'
import {
  chartRowId,
  describeValues,
  distribution,
  makePieOption,
  makeTrendOption,
  sanitizeRows,
  shares,
  trendRows
} from './chart-model.js'

describe('stats chart data', () => {
  test('sanitizes non-positive and non-finite values while preserving identity and input', () => {
    const valid = Object.freeze({
      id: 'cached',
      label: 'Cached input',
      value: 42_000_000,
      color: 'var(--color-fg-faint)'
    })
    const rows = Object.freeze([
      valid,
      ...[0, -2, NaN, Infinity, '3'].map((value) => Object.freeze({ value })),
      null
    ])
    const clean = sanitizeRows(rows)
    expect(clean).toEqual([valid])
    expect(clean[0]).not.toBe(valid)
    expect(rows).toHaveLength(7)
    expect(sanitizeRows(undefined)).toEqual([])
  })

  test('uses every valid value in the denominator and shares add up to one', () => {
    const result = shares([
      { id: 'cached', value: 42_000_000 },
      { id: 'uncached', value: 3_950_000 },
      { id: 'output', value: 2_650_000 },
      { id: 'invalid', value: NaN },
      { id: 'zero', value: 0 }
    ])
    expect(result.reduce((sum, row) => sum + row.value, 0)).toBe(48_600_000)
    expect(result[0].share).toBeCloseTo(42_000_000 / 48_600_000, 12)
    expect(result.reduce((sum, row) => sum + row.share, 0)).toBeCloseTo(1, 12)
    expect(shares([{ value: 0 }])).toEqual([])
  })

  test('fills daily gaps across DST, sorting and combining duplicate dates without input mutation', () => {
    const rows = Object.freeze([
      Object.freeze({ day: '2026-03-10', tokens: 30, requests: 3 }),
      Object.freeze({ day: '2026-03-07', tokens: 10, requests: 1 }),
      Object.freeze({ day: '2026-03-10', tokens: 5, requests: 2 }),
      Object.freeze({ day: '2026-03-09', tokens: NaN, requests: -2 })
    ])
    expect(trendRows(rows)).toEqual([
      { day: '2026-03-07', tokens: 10, requests: 1 },
      { day: '2026-03-08', tokens: 0, requests: 0 },
      { day: '2026-03-09', tokens: 0, requests: 0 },
      { day: '2026-03-10', tokens: 35, requests: 5 }
    ])
    expect(rows[0].tokens).toBe(30)
    expect(rows[0].day).toBe('2026-03-10')
    expect(rows[3].tokens).toBeNaN()
  })

  test('supports inclusive ranges and leap days, rejecting invalid dates and reversed ranges', () => {
    expect(trendRows([], '2024-02-28', '2024-03-01').map((row) => row.day)).toEqual([
      '2024-02-28',
      '2024-02-29',
      '2024-03-01'
    ])
    expect(
      trendRows([
        { day: '2026-02-29', tokens: 20 },
        { day: '2026-01-01T12:00Z', tokens: 5 }
      ])
    ).toEqual([])
    expect(trendRows([], '2026-03-02', '2026-03-01')).toEqual([])
    expect(trendRows([{ day: '2026-03-01', tokens: 9 }], '2026-03-02', '2026-03-02')).toEqual([
      { day: '2026-03-02', tokens: 0, requests: 0 }
    ])
    expect(trendRows([], 'not-a-date', '2026-03-01')).toEqual([])
  })

  test('draws a single category as a full ring and empty charts without invented values', () => {
    const single = makePieOption([{ id: 'one', label: 'Only category', value: 12 }], { ring: true })
    expect(single.series[0].data).toHaveLength(1)
    expect(single.series[0].data[0].share).toBe(1)
    expect(single.series[0].padAngle).toBe(0)
    expect(single.series[0].radius).toEqual(['68%', '91%'])
    const empty = makePieOption([], {
      ring: true,
      theme: { empty: 'neutral-token' }
    })
    expect(empty.series[0].data).toEqual([])
    expect(empty.series[0].showEmptyCircle).toBe(true)
    expect(empty.series[0].emptyCircleStyle.color).toBe('neutral-token')
    expect(empty.tooltip.show).toBe(false)
    expect(makePieOption([]).series[0].data).toEqual([])
    const trend = makeTrendOption([])
    expect(trend.xAxis.data).toEqual([])
    expect(trend.series[0].data).toEqual([])
    expect(trend.tooltip.show).toBe(false)
    expect(trend.tooltip.formatter([])).toBe('')
    expect(describeValues([], 'Tokens')).toBe('No Tokens data.')
  })

  test('confines rich-text tooltips with exact values, correct percentages and escaped markup', () => {
    const label = '<img src=x onerror=alert(1)> {value|label}'
    const option = makePieOption(
      [
        { id: 'a', label, value: 3_000_000 },
        { id: 'b', label: 'B', value: 1_000_000 }
      ],
      {
        formatValue: (value) => `${value / 1_000_000}M`,
        reducedMotion: true,
        selectedKey: 'a'
      }
    )
    expect(option.tooltip.renderMode).toBe('richText')
    expect(option.tooltip.confine).toBe(true)
    const text = option.tooltip.formatter({ data: option.series[0].data[0] })
    expect(text).toContain('3M (3,000,000)')
    expect(text).toContain('75.00%')
    expect(text).not.toContain('{value|label}')
    expect(option.animation).toBe(false)
    expect(option.animationDuration).toBe(0)
    expect(option.animationDurationUpdate).toBe(0)
    expect(option.stateAnimation.duration).toBe(0)
    expect(option.series[0].data.map((row) => row.itemStyle.opacity)).toEqual([1, 0.35])
  })

  test('plots the selected daily metric, retaining zero days and exact tooltips', () => {
    const option = makeTrendOption(
      [
        { day: '2026-10-01', tokens: 2_000, requests: 2 },
        { day: '2026-10-03', tokens: 5_000, requests: 4 }
      ],
      { metric: 'requests', reducedMotion: true }
    )
    expect(option.xAxis.data).toEqual(['2026-10-01', '2026-10-02', '2026-10-03'])
    expect(option.series).toHaveLength(1)
    expect(option.series[0].id).toBe('requests')
    expect(option.series[0].data.map((row) => row.value)).toEqual([2, 0, 4])
    expect(option.tooltip.formatter([{ data: option.series[0].data[2] }])).toBe(
      '2026-10-03\n4 Requests'
    )
    expect(option.animation).toBe(false)
  })

  test('renders an actual single-day point without fabricating hourly data', () => {
    const option = makeTrendOption([{ day: '2026-10-01', tokens: 1_234_567, requests: 3 }], {
      formatValue: () => '1.23M'
    })
    expect(option.xAxis.data).toEqual(['2026-10-01'])
    expect(option.xAxis.boundaryGap).toBe(true)
    expect(option.xAxis.triggerEvent).toBe(true)
    expect(option.series[0].showSymbol).toBe(true)
    expect(option.series[0].data).toEqual([{ day: '2026-10-01', value: 1_234_567 }])
    expect(option.tooltip.formatter([{ data: option.series[0].data[0] }])).toBe(
      '2026-10-01\n1.23M (1,234,567) Tokens'
    )
  })

  test('project pies preserve exact totals, source tooltips and full cwd identity', () => {
    const rows = Object.freeze([
      Object.freeze({ id: '/work/a', label: 'Same', tokens: 100001, values: [80000, 20001] }),
      Object.freeze({ id: '/work/b', label: 'Same', tokens: 35, values: [30, 5] }),
      Object.freeze({ id: '', label: 'Unassigned', tokens: 4, values: [4, 0] })
    ])
    const { slices } = distribution(rows, 'tokens')
    const option = makePieOption(slices, { parts: ['Main', 'Helper'], reducedMotion: true })
    expect(option.series).toHaveLength(1)
    const [series] = option.series
    expect(series.type).toBe('pie')
    expect(series.radius).toBe('92%')
    expect(series.data.map((row) => row.value)).toEqual([100001, 35, 4])
    expect(option.tooltip.formatter({ data: series.data[0] })).toContain('100,001 Tokens · 99.96%')
    expect(option.tooltip.formatter({ data: series.data[0] })).toContain('Main: 80,000')
    expect(chartRowId({ componentType: 'series', data: series.data[1] })).toBe('/work/b')
    expect(chartRowId({ componentType: 'series', data: series.data[2] })).toBe('')
    expect(chartRowId({ componentType: 'xAxis', value: 'Same' })).toBeNull()
    expect(rows[0].value).toBeUndefined()
  })

  test('only combines the pie tail; zero rows and every original id stay in the table', () => {
    const rows = Array.from({ length: 11 }, (_, i) => ({
      id: String(i),
      tokens: i,
      requests: 10 - i
    }))
    for (const metric of ['tokens', 'requests']) {
      const { slices, items } = distribution(rows, metric)
      expect(items).toHaveLength(11)
      expect(items[0].id).toBe(metric === 'tokens' ? '10' : '0')
      expect(slices).toHaveLength(7)
      expect(slices.at(-1)).toMatchObject({ label: '其他（4）', value: 10, id: null })
      expect(slices[0].color).toBe(items[0].color)
      expect(slices.at(-1).color).toBe(items[6].color)
      const data = makePieOption(slices).series[0].data
      expect(data[0].share).toBeCloseTo(10 / 55)
      expect(data.reduce((sum, row) => sum + row.share, 0)).toBeCloseTo(1)
      expect(chartRowId({ componentType: 'series', data: data.at(-1) })).toBeNull()
    }
    expect(distribution([{ id: 'empty', tokens: 0 }], 'tokens').slices).toEqual([])
    expect(distribution(rows.slice(1, 8), 'tokens').slices.at(-1).id).toBe('1')
  })
})
