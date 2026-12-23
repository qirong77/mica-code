import { DISTRIBUTION_COLORS } from './usage-series'

const DAY_MS = 86_400_000
const exactNumber = new Intl.NumberFormat('en-US', { maximumFractionDigits: 20 })

const positive = (value) => (Number.isFinite(value) && value > 0 ? value : 0)
const plain = (value) =>
  String(value ?? '')
    .replace(/\{/g, '\uff5b')
    .replace(/\}/g, '\uff5d')

export function formatAmount(value, formatValue) {
  const exact = exactNumber.format(value)
  const formatted = formatValue?.(value)
  return formatted && String(formatted) !== exact ? `${plain(formatted)} (${exact})` : exact
}

export function sanitizeRows(rows) {
  return (Array.isArray(rows) ? rows : [])
    .filter((row) => positive(row?.value))
    .map((row) => ({ ...row }))
}

export function shares(rows) {
  const clean = sanitizeRows(rows)
  const total = clean.reduce((sum, row) => sum + row.value, 0)
  return clean.map((row) => ({ ...row, share: row.value / total }))
}

function utcDay(day) {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null
  const time = Date.parse(`${day}T00:00:00.000Z`)
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === day ? time : null
}

export function trendRows(rows, start, end) {
  const byDay = new Map()
  for (const row of Array.isArray(rows) ? rows : []) {
    if (utcDay(row?.day) === null) continue
    const previous = byDay.get(row.day) || { day: row.day, tokens: 0, requests: 0 }
    byDay.set(row.day, {
      day: row.day,
      tokens: previous.tokens + positive(row.tokens),
      requests: previous.requests + positive(row.requests)
    })
  }
  const days = [...byDay.keys()].sort()
  const from = utcDay(start ?? days[0] ?? end)
  const to = utcDay(end ?? days.at(-1) ?? start)
  if (from === null || to === null || from > to) return []
  const result = []
  for (let time = from; time <= to; time += DAY_MS) {
    const day = new Date(time).toISOString().slice(0, 10)
    result.push({ ...(byDay.get(day) || { day, tokens: 0, requests: 0 }) })
  }
  return result
}

// 先在完整区间上分配颜色和占比，表格再自行排序和翻页。尾部只在饼图合并，
// 不能给合并项虚构一个 cwd（空字符串本身就是「未指定项目」的有效 id）。
export function distribution(rows, metric) {
  const sorted = [...rows].sort((a, b) => b[metric] - a[metric] || a.id.localeCompare(b.id))
  const items = sorted.map((row, index) => ({
    ...row,
    value: row[metric],
    color: DISTRIBUTION_COLORS[index] ?? 'var(--color-fg-faint)'
  }))
  const visible = items.filter((row) => row.value > 0)
  const limit = DISTRIBUTION_COLORS.length
  if (visible.length <= limit + 1) return { items, slices: visible }
  const tail = visible.slice(limit)
  const other = {
    id: null,
    label: `其他（${tail.length}）`,
    value: tail.reduce((sum, row) => sum + row.value, 0),
    color: tail[0].color
  }
  return { items, slices: [...visible.slice(0, limit), other] }
}

export function chartRowId(event) {
  return event?.componentType === 'series' ? (event.data?.id ?? null) : null
}

export function describeValues(rows, valueLabel = 'Tokens', formatValue, withShares = false) {
  const total = rows.reduce((sum, row) => sum + row.value, 0)
  if (!total) return `No ${valueLabel} data.`
  return `${valueLabel}: ${formatAmount(total, formatValue)} total. ${rows
    .map(
      (row) =>
        `${plain(row.label)}: ${formatAmount(row.value, formatValue)}${withShares ? `, ${((row.value / total) * 100).toFixed(2)}%` : ''}`
    )
    .join('; ')}.`
}

function baseOption(theme, reducedMotion, description) {
  return {
    animation: !reducedMotion,
    animationDuration: reducedMotion ? 0 : 280,
    animationDurationUpdate: reducedMotion ? 0 : 220,
    stateAnimation: { duration: reducedMotion ? 0 : 200 },
    color: theme.palette,
    textStyle: { fontFamily: theme.fontFamily, fontSize: 11, color: theme.foreground },
    aria: { enabled: true, label: { enabled: true, description } },
    tooltip: {
      confine: true,
      renderMode: 'richText',
      triggerOn: 'mousemove|click',
      backgroundColor: theme.surface,
      borderColor: theme.line,
      borderWidth: 1,
      padding: [9, 12],
      shadowColor: theme.empty,
      textStyle: { color: theme.foreground, fontSize: 12, fontFamily: theme.fontFamily }
    }
  }
}

export function makePieOption(
  rows,
  {
    theme = {},
    valueLabel = 'Tokens',
    formatValue,
    selectedKey,
    ring = false,
    parts = [],
    reducedMotion = false
  } = {}
) {
  const data = shares(rows)
  const option = baseOption(
    theme,
    reducedMotion,
    describeValues(data, valueLabel, formatValue, true)
  )
  return {
    ...option,
    tooltip: {
      ...option.tooltip,
      show: data.length > 0,
      trigger: 'item',
      formatter: ({ data: row }) => {
        if (!row) return ''
        const lines = [
          plain(row.name),
          `${formatAmount(row.value, formatValue)} ${plain(valueLabel)} · ${(row.share * 100).toFixed(2)}%`
        ]
        if (row.values) {
          parts.forEach((part, index) => {
            lines.push(`${plain(part)}: ${formatAmount(row.values[index], formatValue)}`)
          })
        }
        return lines.join('\n')
      }
    },
    series: [
      {
        id: 'composition',
        type: 'pie',
        radius: ring ? ['68%', '91%'] : '92%',
        center: ['50%', '50%'],
        selectedMode: false,
        silent: data.length === 0,
        stillShowZeroSum: false,
        showEmptyCircle: true,
        emptyCircleStyle: { color: theme.empty },
        padAngle: ring && data.length > 1 ? 2 : 0,
        label: {
          show: !ring,
          position: 'inside',
          color: theme.canvas,
          fontSize: 12,
          fontWeight: 600,
          formatter: ({ data }) => (data.share >= 0.1 ? `${Math.round(data.share * 100)}%` : '')
        },
        labelLine: { show: false },
        emphasis: { scale: true, scaleSize: 3, itemStyle: { opacity: 1 } },
        data: data.map((row, index) => ({
          ...row,
          name: row.label,
          cursor: row.id == null ? 'default' : 'pointer',
          itemStyle: {
            color: row.color || theme.palette?.[index % theme.palette.length],
            borderColor: theme.surface,
            borderWidth: !ring && data.length > 1 ? 1.5 : 0,
            borderRadius: ring && data.length > 1 ? 3 : 0,
            opacity: selectedKey != null && selectedKey !== row.id ? 0.35 : 1
          }
        }))
      }
    ]
  }
}

export function makeTrendOption(
  rows,
  { metric = 'tokens', formatValue, theme = {}, reducedMotion = false } = {}
) {
  const key = metric === 'requests' ? 'requests' : 'tokens'
  const label = key === 'requests' ? 'Requests' : 'Tokens'
  const data = trendRows(rows)
  const description = data.length
    ? `Daily ${label}, ${data[0].day} to ${data.at(-1).day}. ${describeValues(
        data.map((row) => ({ label: row.day, value: row[key] })),
        label,
        formatValue
      )}`
    : `No daily ${label} data.`
  const option = baseOption(theme, reducedMotion, description)
  return {
    ...option,
    grid: { left: 8, right: 16, top: 16, bottom: 8, containLabel: true },
    tooltip: {
      ...option.tooltip,
      show: data.length > 0,
      trigger: 'axis',
      axisPointer: { type: 'line', snap: true, lineStyle: { color: theme.muted, type: 'dashed' } },
      formatter: (items) => {
        const row = items[0]?.data
        return row ? `${plain(row.day)}\n${formatAmount(row.value, formatValue)} ${label}` : ''
      }
    },
    xAxis: {
      type: 'category',
      data: data.map((row) => row.day),
      boundaryGap: data.length === 1,
      triggerEvent: true,
      axisTick: { show: false },
      axisLine: { lineStyle: { color: theme.line } },
      axisLabel: {
        color: theme.muted,
        hideOverlap: true,
        margin: 12,
        formatter: (day) => day.slice(5).replace('-', '/')
      }
    },
    yAxis: {
      type: 'value',
      min: 0,
      minInterval: key === 'requests' ? 1 : undefined,
      splitNumber: 3,
      axisLabel: {
        color: theme.muted,
        formatter: formatValue || ((value) => exactNumber.format(value))
      },
      splitLine: { lineStyle: { color: theme.line, type: 'dashed' } }
    },
    series: [
      {
        id: key,
        name: label,
        type: 'line',
        smooth: false,
        showSymbol: true,
        symbol: 'circle',
        symbolSize: data.length === 1 ? 8 : 5,
        lineStyle: { color: theme.trend, width: 2 },
        itemStyle: { color: theme.trend },
        areaStyle: { color: theme.trend, opacity: 0.07 },
        emphasis: { scale: 1.6 },
        data: data.map((row) => ({ day: row.day, value: row[key] }))
      }
    ]
  }
}
