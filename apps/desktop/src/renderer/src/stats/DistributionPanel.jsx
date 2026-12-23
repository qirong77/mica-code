import { useMemo, useState } from 'react'
import { ArcoAction, DataTable, Empty, Segmented } from '@mica-config-ui/web'
import { distribution } from './chart-model'
import { PieChart } from './lazy-usage-charts'
import { StatsSection } from './StatsPanel'
import { USAGE_KIND_LABELS, USAGE_KIND_ORDER } from './usage-series'
import { METRIC_OPTIONS, tokensShort, percentage } from './format'

const PROJECT_PARTS = USAGE_KIND_ORDER.map((kind) => USAGE_KIND_LABELS[kind])
const COLUMNS = [
  {
    key: 'sessions',
    label: '会话',
    width: '12%',
    align: 'right',
    sortable: true,
    narrow: 'tertiary'
  },
  { key: 'requests', label: '请求', width: '14%', align: 'right', sortable: true },
  { key: 'tokens', label: 'Tokens', width: '19%', align: 'right', sortable: true },
  { key: 'value', label: '占比', width: '16%', align: 'right', sortable: true }
]

// 表格也是饼图的图例。排序和翻页只改变表格，不改变颜色、扇区和百分比的分母。
export function DistributionPanel({
  kind,
  rows,
  metric = 'tokens',
  onMetricChange,
  selected,
  onSelect
}) {
  const models = kind === 'models'
  const name = models ? '模型' : '项目'
  const title = models ? '模型分布' : '项目明细'
  const unit = metric === 'requests' ? '请求' : 'Tokens'
  const { items, slices } = useMemo(() => distribution(rows, metric), [rows, metric])
  const total = slices.reduce((sum, row) => sum + row.value, 0)
  const other = slices.find((row) => row.id == null)
  const [sort, setSort] = useState({ key: metric, desc: true })
  const sorted = useMemo(() => {
    if (sort.key === metric && sort.desc) return items
    return [...items].sort(
      (a, b) =>
        (sort.desc ? b[sort.key] - a[sort.key] : a[sort.key] - b[sort.key]) ||
        a.id.localeCompare(b.id)
    )
  }, [items, sort, metric])

  return (
    <StatsSection
      title={title}
      className={`stats-distribution stats-${kind}`}
      summary={`${rows.length} 个${name}`}
      actions={
        models && (
          <Segmented
            ariaLabel="模型分布指标"
            size="compact"
            value={metric}
            options={METRIC_OPTIONS}
            onChange={onMetricChange}
          />
        )
      }
    >
      {!items.length ? (
        <Empty description={`所选区间没有${name}用量`} />
      ) : (
        <div className="stats-distribution-layout">
          <div className="stats-distribution-chart">
            {total > 0 ? (
              <PieChart
                kind={kind}
                label={title}
                rows={slices}
                parts={models ? undefined : PROJECT_PARTS}
                valueLabel={unit}
                formatValue={metric === 'tokens' ? tokensShort : undefined}
                selectedKey={slices.some((row) => row.id === selected) ? selected : null}
                onSelect={onSelect}
              />
            ) : (
              <Empty description={`暂无${unit}用量`} />
            )}
            {other && (
              <span className="stats-other stats-meta">
                <i className="stats-swatch" style={{ background: other.color }} />
                {other.label} · {percentage(other.value, total)}
              </span>
            )}
          </div>
          <div className="mica-config-ui is-embed stats-table">
            <DataTable
              ariaLabel={`按${name}用量`}
              columns={[{ key: 'name', label: name, width: '39%' }, ...COLUMNS]}
              rows={sorted}
              rowKey={(row) => row.id}
              pageSize={10}
              sort={sort}
              onSortChange={(key) =>
                setSort((current) => ({ key, desc: current.key !== key || !current.desc }))
              }
              renderCells={(row) => [
                <ArcoAction
                  key="name"
                  className="mica-arco-row stats-name"
                  aria-pressed={selected === row.id}
                  title={`${row.cwd || row.label} · 查看会话`}
                  onClick={() => onSelect(row.id)}
                >
                  <i className="stats-swatch" style={{ background: row.color }} />
                  <span className="truncate">{row.label}</span>
                </ArcoAction>,
                <span key="sessions">{row.sessions.toLocaleString()}</span>,
                <span key="requests" className={metric === 'requests' ? 'stats-emphasis' : ''}>
                  {row.requests.toLocaleString()}
                </span>,
                <span
                  key="tokens"
                  className={metric === 'tokens' ? 'stats-emphasis' : ''}
                  title={row.tokens.toLocaleString()}
                >
                  {tokensShort(row.tokens)}
                </span>,
                <span key="share" title={`${unit} 占比`}>
                  {percentage(row.value, total)}
                </span>
              ]}
            />
          </div>
        </div>
      )}
    </StatsSection>
  )
}
