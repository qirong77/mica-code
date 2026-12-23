import { useEffect, useState } from 'react'
import Statistic from '@arco-design/web-react/es/Statistic'
import { ArcoAction, Button, Empty, Segmented } from '@mica-config-ui/web'
import { StatsPanel } from './StatsPanel'
import { PieChart, TrendChart } from './lazy-usage-charts'
import { METRIC_OPTIONS, percentage, tokensShort as tokens } from './format'
import { USAGE_TOKEN_PARTS } from './usage-series'

const TOKEN_FIELDS = {
  cached: 'cachedInputTokens',
  uncached: 'uncachedInputTokens',
  output: 'outputTokens'
}
function count(value) {
  return value.toLocaleString('en-US')
}

function cacheRateLabel(totals) {
  return totals.inputTokens > 0 && Number.isFinite(totals.cacheRate)
    ? `${(totals.cacheRate * 100).toFixed(1)}%`
    : '—'
}

function MetricStrip({ totals }) {
  const hasCacheRate = totals.inputTokens > 0 && Number.isFinite(totals.cacheRate)
  const items = [
    { key: 'totalTokens', label: '总 Tokens', value: totals.totalTokens, note: '输入与输出合计' },
    { key: 'requests', label: '模型请求', value: totals.requests, note: '包含主对话与后台' },
    {
      key: 'activeSessions',
      label: '活跃会话',
      value: totals.activeSessions,
      note: '有模型用量的会话'
    },
    {
      key: 'cacheRate',
      label: '缓存命中率',
      value: hasCacheRate ? totals.cacheRate * 100 : '—',
      precision: hasCacheRate ? 1 : undefined,
      suffix: hasCacheRate ? '%' : undefined
    }
  ]
  return (
    <StatsPanel className="stats-metrics-panel">
      <div className="stats-metrics">
        {items.map((item) => (
          <div
            className="stats-metric"
            key={item.key}
            data-metric={item.key}
            data-value={totals[item.key] ?? ''}
            style={{ '--value-length': item.key === 'cacheRate' ? 6 : count(item.value).length }}
            title={
              item.key === 'cacheRate'
                ? `缓存输入 / 全部输入：${count(totals.cachedInputTokens)} / ${count(totals.inputTokens)} 输入 Tokens`
                : `${item.label} ${count(item.value)} · ${item.note}`
            }
          >
            <Statistic
              title={item.label}
              value={item.value}
              precision={item.precision}
              suffix={item.suffix}
              countUp={false}
              groupSeparator
            />
          </div>
        ))}
      </div>
    </StatsPanel>
  )
}

function TokenRing({ totals, rows, selectedKey, onSelect }) {
  const empty = totals.totalTokens <= 0
  const selected = rows.find((row) => row.id === selectedKey)
  return (
    <StatsPanel
      title="Token 构成"
      extra={
        <span
          title={`缓存占总量 ${percentage(totals.cachedInputTokens, totals.totalTokens)}；缓存命中率 ${cacheRateLabel(totals)} 仅以输入为分母。`}
        >
          占全部 Tokens
        </span>
      }
    >
      {empty ? (
        <div className="stats-chart-empty">
          <Empty description="所选区间没有 Token 用量" />
        </div>
      ) : (
        <div className="stats-ring-layout">
          <div className="stats-ring">
            <PieChart
              kind="donut"
              label="Token 构成"
              rows={rows}
              valueLabel="Tokens"
              formatValue={tokens}
              selectedKey={selectedKey}
              onSelect={onSelect}
            />
            <div className="stats-ring-center" aria-hidden="true">
              <strong>{tokens(selected?.value ?? totals.totalTokens)}</strong>
              <span>{selected?.label || 'Tokens'}</span>
            </div>
          </div>
          <div className="stats-chart-legend" aria-label="Token 构成数值">
            {rows.map((row) => (
              <ArcoAction
                key={row.id}
                aria-pressed={selectedKey === row.id}
                className="mica-arco-row stats-legend-action"
                title={`${row.label} · ${count(row.value)} Tokens · 占全部 ${percentage(row.value, totals.totalTokens)}`}
                onClick={() => onSelect(row.id)}
              >
                <span className="stats-legend-content">
                  <span className="stats-legend-name">
                    <i aria-hidden="true" style={{ background: row.color }} />
                    <span>{row.label}</span>
                  </span>
                  <strong>{tokens(row.value)}</strong>
                  <span>{percentage(row.value, totals.totalTokens)}</span>
                </span>
              </ArcoAction>
            ))}
          </div>
        </div>
      )}
    </StatsPanel>
  )
}

function Trend({ days, hasUsage, metric, onMetricChange, selectedDay, onSelectDay }) {
  const selected = days.find((row) => row.day === selectedDay)
  const singleDay = days.length === 1
  const exactDay = selected || (singleDay && hasUsage ? days[0] : null)
  const peak = days.reduce((best, row) => (!best || row[metric] > best[metric] ? row : best), null)
  return (
    <StatsPanel
      title="用量趋势"
      extra={
        <Segmented
          ariaLabel="用量趋势指标"
          size="compact"
          value={metric}
          options={METRIC_OPTIONS}
          onChange={onMetricChange}
        />
      }
      className="stats-trend-panel"
    >
      {hasUsage && days.length ? (
        <TrendChart
          rows={days}
          metric={metric}
          formatValue={metric === 'requests' ? count : tokens}
          onSelectDay={onSelectDay}
        />
      ) : (
        <div className="stats-chart-empty">
          <Empty description="所选区间没有每日用量" />
        </div>
      )}
      {hasUsage && peak && (
        <div className="stats-chart-caption" aria-live="polite">
          {exactDay ? (
            <>
              <span>
                {exactDay.day} · {count(exactDay.requests)} 请求 · {count(exactDay.tokens)} Tokens
              </span>
              {selected && (
                <Button variant="ghost" size="compact" onClick={() => onSelectDay(null)}>
                  清除选日
                </Button>
              )}
            </>
          ) : (
            <>
              <span title={`${days[0].day} — ${days.at(-1).day}`}>
                峰值 {peak.day.slice(5).replace('-', '/')} ·{' '}
                {metric === 'requests'
                  ? `${count(peak.requests)} 次请求`
                  : `${tokens(peak.tokens)} Tokens`}
              </span>
              <span title="选日仅查看，不改变区间总量">点击日期查看用量</span>
            </>
          )}
        </div>
      )}
    </StatsPanel>
  )
}

/**
 * `afterMetrics` 插在 KPI 条与趋势区之间：活跃日历是「什么时候在干活」的总览，和
 * 四项 KPI 是同一层的问题（都是区间总量），排在趋势/构成之前比压到页面下半部分合适。
 * 它由 StatsView 传进来，因为这个组件不认识日历的数据来源。
 */
export function OverviewVisuals({ overview, metric, onMetricChange, afterMetrics }) {
  const [selectedDay, setSelectedDay] = useState(null)
  const [selectedToken, setSelectedToken] = useState(null)
  const { totals, days } = overview
  const hasUsage = totals.requests > 0 || totals.totalTokens > 0
  const tokenRows = USAGE_TOKEN_PARTS.map((part) => ({
    id: part.key,
    label: part.label,
    color: part.color,
    value: totals[TOKEN_FIELDS[part.key]]
  }))
  const validDay = hasUsage && days.some((row) => row.day === selectedDay) ? selectedDay : null
  const validToken =
    totals.totalTokens > 0 && tokenRows.some((row) => row.id === selectedToken && row.value > 0)
      ? selectedToken
      : null

  useEffect(() => {
    if (selectedDay !== validDay) setSelectedDay(null)
    if (selectedToken !== validToken) setSelectedToken(null)
  }, [selectedDay, validDay, selectedToken, validToken])

  return (
    <div className="stats-overview">
      <MetricStrip totals={totals} />
      {afterMetrics}
      <div className="stats-main-grid">
        <Trend
          days={days}
          hasUsage={hasUsage}
          metric={metric}
          onMetricChange={onMetricChange}
          selectedDay={validDay}
          onSelectDay={(day) => setSelectedDay(selectedDay === day ? null : day)}
        />
        <TokenRing
          totals={totals}
          rows={tokenRows}
          selectedKey={validToken}
          onSelect={(key) => setSelectedToken(selectedToken === key ? null : key)}
        />
      </div>
    </div>
  )
}
