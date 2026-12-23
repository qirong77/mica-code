import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Alert,
  ArcoAction,
  Button,
  DataTable,
  Empty,
  PageFrame,
  Segmented,
  SelectMenu
} from '@mica-config-ui/web'
import { IconArrowUpRight, IconCornerDownRight, IconListDetails, IconX } from '@tabler/icons-react'
import { CalendarHeatmap } from './charts'
import { SpeedBars } from './SpeedBars'
import { OverviewVisuals } from './OverviewVisuals'
import { StatsPanel, StatsSection } from './StatsPanel'
import { buildOverview } from './overview'
import { SessionDetailModal } from './SessionDetailModal'
import {
  bucketByDay,
  isDayRange,
  modelSpeed,
  scopeSession,
  statsRangeKey,
  statsRequestRange
} from './scope'
import { DistributionPanel } from './DistributionPanel'
import { percentage, tokensShort } from './format'
import { preloadUsageCharts } from './lazy-usage-charts'
import {
  USAGE_KIND_COLORS as SOURCE_COLORS,
  USAGE_KIND_ORDER as SOURCE_ORDER
} from './usage-series'
import { usePluginsDetails } from '../plugins-details'
import { createReadQueue } from '../read-queue'
import {
  SOURCE_KIND_HINTS,
  SOURCE_KIND_LABELS,
  flattenSourceRows,
  sourceRowKey
} from './source-groups'
import {
  addDays,
  calendarGrid,
  currentStreak,
  intensityLevel,
  intensityThresholds,
  localDayKey,
  longestStreak,
  monthLabelCols
} from './geometry'

const RANGE_OPTIONS = [
  ['today', '今天'],
  ['7d', '近 7 天'],
  ['30d', '近 30 天'],
  ['90d', '近 90 天'],
  ['all', '全部']
]
// 按会话的明细表一页放多少行。它会长到几百条；来源表是两层树（插件 → 子项），
// 分页会把父行和它的子项劈到两页上，所以那张表不分页。
const SESSION_PAGE_SIZE = 10
// 载荷只含当前区间的「会话 × 本地日」明细，另带每日一行完整活跃汇总给日历。
// 面板半分钟刷新一次；写入后运行时另推 stats:changed，不靠这个间隔。
const STATS_REFRESH_MS = 30_000
const CALENDAR_RAMP = [
  'var(--color-heat-empty)',
  'color-mix(in srgb, var(--color-accent) 24%, var(--color-heat-empty))',
  'color-mix(in srgb, var(--color-accent) 47%, var(--color-heat-empty))',
  'color-mix(in srgb, var(--color-accent) 72%, var(--color-heat-empty))',
  'var(--color-accent)'
]

function basename(cwd) {
  if (!cwd) return '~'
  const parts = String(cwd).split('/').filter(Boolean)
  return parts.length ? parts[parts.length - 1] : cwd
}

function agoShort(ms, now) {
  const diff = now - ms
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`
  const d = new Date(ms)
  return `${d.getMonth() + 1}/${d.getDate()}`
}

function dayShort(day) {
  const d = day.split('-')
  return `${Number(d[1])}/${Number(d[2])}`
}

function ActivityModule({ days, activity, range, onSelectDay, calendar }) {
  const busiest = days.reduce((best, row) => {
    if (!row.sessions) return best
    if (
      !best ||
      row.sessions > best.sessions ||
      (row.sessions === best.sessions && row.tokens > best.tokens)
    )
      return row
    return best
  }, null)
  const allDays = useMemo(() => activity.map((row) => row.day).sort(), [activity])
  const streaks = useMemo(
    () => ({
      longest: longestStreak(allDays),
      current: currentStreak(allDays, localDayKey(Date.now()))
    }),
    [allDays]
  )
  const byDayMap = useMemo(() => new Map(activity.map((row) => [row.day, row])), [activity])
  const calendarWeeks = calendar.calendarWeeks
  const thresholds = useMemo(
    () =>
      intensityThresholds(
        calendarWeeks
          .flat()
          .filter((c) => c.inRange)
          .map((c) => byDayMap.get(c.day)?.tokens || 0),
        CALENDAR_RAMP.length
      ),
    [calendarWeeks, byDayMap]
  )
  const levelOf = (day) => intensityLevel(byDayMap.get(day)?.tokens || 0, thresholds)
  const monthLabels = useMemo(
    () =>
      monthLabelCols(calendarWeeks).map((m) => ({
        col: m.col,
        label: `${Number(m.firstDay.slice(5, 7))}月`
      })),
    [calendarWeeks]
  )

  const describeDay = (day) => {
    const row = byDayMap.get(day)
    return `${day}: ${row ? `${row.sessions} 个会话，${row.tokens.toLocaleString()} Tokens` : '无活动'}`
  }

  return (
    <StatsPanel
      title="活跃日历"
      extra={
        <SelectMenu
          size="compact"
          value={calendar.year === null ? 'trailing' : String(calendar.year)}
          options={[
            { value: 'trailing', label: '近 12 个月' },
            ...calendar.years.map((y) => ({ value: String(y), label: String(y) }))
          ]}
          ariaLabel="日历年份"
          onChange={(next) => calendar.onYear(next === 'trailing' ? null : Number(next))}
        />
      }
      className="stats-activity-module"
    >
      <CalendarHeatmap
        weeks={calendarWeeks}
        levelOf={levelOf}
        colors={CALENDAR_RAMP}
        selectedDay={isDayRange(range) ? range.day : null}
        onSelectDay={onSelectDay}
        renderTooltip={(day) => {
          const row = byDayMap.get(day)
          return (
            <div className="flex flex-col gap-0.5">
              <div className="font-medium text-fg-strong">{day}</div>
              <div className="text-fg-muted">
                {row
                  ? `${row.sessions} 个会话 · ${row.requests} 次请求 · ${tokensShort(row.tokens)} Tokens`
                  : '无活动'}
              </div>
            </div>
          )
        }}
        ariaLabelOf={describeDay}
        monthLabels={monthLabels}
      />
      <div className="stats-activity-summary">
        <span>
          累计活跃 <strong>{allDays.length} 天</strong>
        </span>
        <span>
          当前连续 <strong>{streaks.current} 天</strong>
        </span>
        <span>
          最长连续 <strong>{streaks.longest} 天</strong>
        </span>
        {busiest && (
          <span title={`${busiest.day} · ${busiest.sessions} 个会话`}>
            区间最忙日{' '}
            <strong>
              {dayShort(busiest.day)} · {busiest.sessions} 个会话
            </strong>
          </span>
        )}
        <span className="stats-heat-legend">
          少
          {CALENDAR_RAMP.map((color) => (
            <i key={color} style={{ background: color }} />
          ))}
          多
        </span>
      </div>
    </StatsPanel>
  )
}

function ModelSpeedModule({ scoped }) {
  const [metric, setMetric] = useState('responseWait')
  const rows = useMemo(() => modelSpeed(scoped, metric), [scoped, metric])
  const formatValue = (value) =>
    metric === 'responseWait' ? `${(value / 1000).toFixed(2)} s` : `${value.toFixed(1)} tokens/s`
  const unitText = metric === 'responseWait' ? '秒 · 越低越快' : 'tokens/s · 估算 · 越高越快'
  return (
    <StatsSection
      title="模型速度"
      actions={
        <Segmented
          size="compact"
          value={metric}
          options={[
            { value: 'responseWait', label: '响应等待' },
            { value: 'generation', label: '生成速率' }
          ]}
          ariaLabel="模型速度指标"
          onChange={setMetric}
        />
      }
    >
      <p className="text-[11px] text-fg-dim">
        {metric === 'responseWait'
          ? '请求开始到首次内容的平均等待，包含重试。'
          : '扣除推理与首个 token 后，按正文首末增量间隔估算；仅采纳至少 32 个正文 tokens、持续 0.5 秒的无工具请求。'}{' '}
        {metric === 'responseWait'
          ? '仅统计有计时的成功请求，按区间平均值逐行对比。'
          : '缺少推理用量明细或旧口径记录不参与，按有效 tokens 总量 ÷ 总时长比较；仍受网络分块与格式 tokens 影响。'}
      </p>
      {rows.length === 0 ? (
        <p className="py-6 text-center text-xs text-fg-faint">当前区间没有可用的请求计时数据。</p>
      ) : (
        <SpeedBars rows={rows} metric={metric} formatValue={formatValue} unit={unitText} />
      )}
    </StatsSection>
  )
}

/**
 * 按来源列出每一条用量：父行是插件（同一个功能的两条记录——例如模型摘要既可以由插件经
 * `ctx.llm` 发，也可以由内核起摘要子代理——都挂在同一个父级下面），子行是具体请求，
 * 按 token 排。每行给出「类型 + 具体名称 + 谁派发 + 用途」。
 *
 * Type 列不参与排序、也不随容器变宽退场：它是「这笔请求哪来的」的答案，退掉之后剩下的
 * 名称与数字就又要靠副标题去猜。
 */
const SOURCE_COLUMNS = [
  { key: 'source', label: '来源', width: '32%' },
  { key: 'kind', label: '类型', width: '13%' },
  { key: 'requests', label: '请求', width: '13%', align: 'right', sortable: true },
  {
    key: 'input',
    label: '输入',
    width: '13%',
    align: 'right',
    sortable: true,
    narrow: 'tertiary'
  },
  {
    key: 'output',
    label: '输出',
    width: '12%',
    align: 'right',
    sortable: true,
    // 先退 Output（用量的大头都在 Input 里，输出量小到可以点进会话看），再窄才退 Input。
    // 请求数一直留着——「这个来源被调了多少次」是判断它值不值的第一眼。
    narrow: 'secondary'
  },
  { key: 'share', label: '占比', width: '17%', align: 'right', sortable: true }
]

function SourceModule({ scoped }) {
  const plugins = usePluginsDetails()
  const pluginNames = useMemo(
    () => new Map(plugins.map((plugin) => [plugin.id, plugin.name])),
    [plugins]
  )
  const pluginDescriptions = useMemo(
    () => new Map(plugins.map((plugin) => [plugin.id, plugin.description])),
    [plugins]
  )
  const [sort, setSort] = useState({ key: 'share', desc: true })

  const rows = useMemo(() => {
    const map = new Map()
    for (const s of scoped) {
      for (const usage of s.sourceUsage || []) {
        // 同一个功能只占一行（同 kind + 同 id）。会话 id 按 Set 去重，合并不虚增会话数。
        const key = sourceRowKey(usage)
        const row = map.get(key) || {
          key,
          kind: usage.kind,
          // 名字原样用记账里的 id：插件名由清单提供，类型名 / 功能名不在这里翻译。
          id: usage.id,
          // 父级：这笔请求是哪个插件发起的。子代理与插件后台请求都带着它。
          pluginId: usage.pluginId || null,
          sessions: new Set(),
          tasks: new Set(),
          purposes: new Set(),
          requests: 0,
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0
        }
        // 账本里的无会话用量没有 id，不能算进「几个会话」。
        if (s.id) row.sessions.add(s.id)
        for (const task of usage.tasks) row.tasks.add(task)
        for (const purpose of usage.purposes) row.purposes.add(purpose)
        row.requests += usage.requests
        row.inputTokens += usage.inputTokens
        row.outputTokens += usage.outputTokens
        row.totalTokens += usage.totalTokens
        map.set(key, row)
      }
    }
    return [...map.values()].map((row) => ({
      ...row,
      sessions: row.sessions.size,
      tasks: row.tasks.size,
      purposes: [...row.purposes]
    }))
  }, [scoped])

  // 排序与分组都在数据层：分组是结构（父行 = 插件），指标只决定组内顺序。
  const flattened = useMemo(
    () => flattenSourceRows(rows, { pluginNames, pluginDescriptions, sort }),
    [rows, pluginNames, pluginDescriptions, sort]
  )

  return (
    <StatsSection
      title="来源明细"
      summary={`${flattened.groups} 个来源 · ${tokensShort(flattened.total)} Tokens`}
    >
      {rows.length === 0 ? (
        <Empty description="当前区间没有来源用量" />
      ) : (
        <>
          <div className="mica-config-ui is-embed stats-table">
            <DataTable
              ariaLabel="按来源用量"
              columns={SOURCE_COLUMNS}
              rows={flattened.rows}
              rowKey={(row) => row.key}
              pageSize={0}
              sort={sort}
              onSortChange={(key) =>
                setSort((current) =>
                  current.key === key ? { key, desc: !current.desc } : { key, desc: true }
                )
              }
              renderCells={(row) => [
                <div key="source" className="stats-source-name">
                  {row.depth > 0 && <IconCornerDownRight size={14} aria-hidden="true" />}
                  <div className="min-w-0">
                    <span
                      className={`block truncate ${row.isGroup ? 'stats-emphasis' : ''}`}
                      title={row.title}
                    >
                      {row.title}
                    </span>
                    {row.detail && (
                      <span className="stats-secondary" title={row.detail}>
                        {row.detail}
                      </span>
                    )}
                  </div>
                </div>,
                <span key="kind" className="stats-source-type" title={row.kindHint}>
                  <i className="stats-swatch" style={{ background: row.color }} />
                  {row.kindLabel}
                </span>,
                <span key="requests">{row.requests.toLocaleString()}</span>,
                <span key="input" title={row.inputTokens.toLocaleString()}>
                  {tokensShort(row.inputTokens)}
                </span>,
                <span key="output" title={row.outputTokens.toLocaleString()}>
                  {tokensShort(row.outputTokens)}
                </span>,
                <div
                  key="share"
                  className="stats-share"
                  title={`${row.totalTokens.toLocaleString()} Tokens`}
                >
                  <span aria-hidden="true">
                    <span
                      className="motion-bar"
                      style={{ width: `${row.share * 100}%`, background: row.color }}
                    />
                  </span>
                  {percentage(row.totalTokens, flattened.total)}
                </div>
              ]}
            />
          </div>
          <ul className="stats-source-notes">
            {SOURCE_ORDER.map((kind) => (
              <li key={kind} className="flex gap-1.5">
                <span
                  aria-hidden
                  className="mt-[5px] size-1.5 shrink-0 rounded-full"
                  style={{ background: SOURCE_COLORS[kind] }}
                />
                <span className="min-w-0">
                  <span className="text-fg-muted">{SOURCE_KIND_LABELS[kind]}</span>
                  {` — ${SOURCE_KIND_HINTS[kind]}`}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </StatsSection>
  )
}

/**
 * 明细表按容器宽度隐藏次要列（模型、缓存命中率、请求数），剩下的列按比例摊开。
 */
const SESSION_COLUMNS = [
  { key: 'session', label: '会话', width: '32%' },
  { key: 'model', label: '模型', width: '19%', narrow: 'secondary' },
  {
    key: 'lastActivity',
    label: '最近活跃',
    // 窄表里模型列先退场，这一列只剩一窄溜：表头 nowrap 会压到 Requests 上，
    // 所以窄容器换一个短标签。
    narrowLabel: '活跃',
    width: '14%',
    sortable: true
  },
  {
    key: 'requests',
    label: '请求',
    width: '10%',
    align: 'right',
    sortable: true,
    narrow: 'tertiary'
  },
  { key: 'tokens', label: 'Tokens', width: '13%', align: 'right', sortable: true },
  {
    key: 'cacheRate',
    label: '缓存命中',
    narrowLabel: '命中',
    width: '12%',
    align: 'right',
    sortable: true,
    narrow: 'tertiary'
  }
]

const SESSION_SORT_VALUE = {
  lastActivity: (row) => row.updatedAtMs,
  requests: (row) => row.requests,
  tokens: (row) => row.totalTokens,
  cacheRate: (row) => (row.inputTokens > 0 ? row.cachedInputTokens / row.inputTokens : 0)
}

/** 按会话明细表（可排序、翻页），每行可打开详情弹窗 */
function SessionTable({ scoped, onDetail }) {
  const [sort, setSort] = useState({ key: 'lastActivity', desc: true })

  const sorted = useMemo(() => {
    const value = SESSION_SORT_VALUE[sort.key] || SESSION_SORT_VALUE.lastActivity
    const list = scoped.slice()
    list.sort((a, b) => (sort.desc ? value(b) - value(a) : value(a) - value(b)))
    return list
  }, [scoped, sort])

  if (sorted.length === 0) return null
  const now = Date.now()
  return (
    <div className="motion-swap-in">
      <div className="mica-config-ui is-embed stats-table">
        <DataTable
          ariaLabel="按会话用量"
          columns={SESSION_COLUMNS}
          rows={sorted}
          rowKey={(s) => s.id}
          pageSize={SESSION_PAGE_SIZE}
          sort={sort}
          onSortChange={(key) =>
            setSort((current) =>
              current.key === key ? { key, desc: !current.desc } : { key, desc: true }
            )
          }
          renderCells={(s) => [
            <ArcoAction
              key="session"
              className="mica-arco-row stats-name"
              title={`查看会话详情：${s.title || basename(s.cwd)} · ${s.cwd || ''} · ${s.id}`}
              onClick={() => onDetail(s.id)}
            >
              <span className="min-w-0">
                <span className="block truncate">{s.title || basename(s.cwd)}</span>
                <span className="stats-secondary">
                  {basename(s.cwd)}
                  {Number(s.delegationTasks) > 0 && ` · ${s.delegationTasks} 个委派任务`}
                  {Number(s.pluginRequests) > 0 && ` · ${s.pluginRequests} 次插件请求`}
                </span>
              </span>
              <IconArrowUpRight size={14} aria-hidden="true" />
            </ArcoAction>,
            <span key="model" className="block truncate" title={s.model}>
              {s.model || '—'}
            </span>,
            <span
              key="activity"
              className="whitespace-nowrap"
              title={new Date(s.updatedAtMs).toLocaleString()}
            >
              {agoShort(s.updatedAtMs, now)}
            </span>,
            <span key="requests">{s.requests.toLocaleString()}</span>,
            <span key="tokens" className="stats-emphasis" title={s.totalTokens.toLocaleString()}>
              {tokensShort(s.totalTokens)}
            </span>,
            <span key="cacheRate">{percentage(s.cachedInputTokens, s.inputTokens)}</span>
          ]}
        />
      </div>
    </div>
  )
}

export function StatsView() {
  // 默认看近 7 天：只看今天会让活跃日历与模型速度大半空着（周末、刚换机器、只在昨天干过活
  // 都读不出东西），而近 7 天仍能回答「这几天花了多少」。要精确到某一轮就切「今天」。
  const [range, setRange] = useState('7d')
  const [snap, setSnap] = useState(null)
  const [snapRangeKey, setSnapRangeKey] = useState('')
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [metric, setMetric] = useState('tokens')
  const detailsRef = useRef(null)
  const [selectedModel, setSelectedModel] = useState(null)
  const [selectedProject, setSelectedProject] = useState(null)
  const [calendarYear, setCalendarYear] = useState(null)
  const [detailSessionId, setDetailSessionId] = useState(null)
  const readQueueRef = useRef(null)
  const rangeRef = useRef(range)
  const requestedRangeRef = useRef('')
  rangeRef.current = range

  useEffect(() => {
    // Start ECharts alongside the first stats read; chart slots handle loading/errors locally.
    void preloadUsageCharts().catch(() => {})
    const reads = createReadQueue(
      async (isCurrent) => {
        const requested = statsRequestRange(rangeRef.current)
        const requestedKey = statsRangeKey(rangeRef.current)
        const data = await window.mica.stats.read(requested)
        if (isCurrent()) {
          setSnap(data)
          setSnapRangeKey(requestedKey)
          setLoadError('')
          setLoading(false)
        }
      },
      {
        // 会话统计索引由运行时按文件签名增量维护；隐藏窗口里刷新纯属白烧 CPU。
        canRead: () => document.visibilityState === 'visible' && document.hasFocus(),
        onError: (error) => {
          console.error('read stats failed', error)
          setLoadError(error instanceof Error ? error.message : String(error))
          setLoading(false)
        }
      }
    )
    readQueueRef.current = reads
    const tick = () => {
      requestedRangeRef.current = statsRangeKey(rangeRef.current)
      void reads.refresh()
    }
    tick()
    const timer = window.setInterval(tick, STATS_REFRESH_MS)
    // 回到窗口时立刻补一次，免得刚打开就看到几十秒前的数字。
    const onFocus = () => {
      void reads.refresh({ trailing: true })
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onFocus)
    // 首次构建索引要遍历全部会话快照：运行时按进度推送，这里跟着刷新，页面因此是
    // 逐个填充而不是先空着等一次全量扫描。
    // 这一页只在被选中时挂载（切走就卸载），所以不需要额外的「可见」开关。
    const offChanged = window.mica.stats.onChanged?.(() => {
      // 扫描进度可能比读取更快：在途时只补一次最新结果，避免整份统计叠着传输/解析。
      void reads.refresh({ trailing: true })
    })
    return () => {
      reads.dispose()
      if (readQueueRef.current === reads) readQueueRef.current = null
      window.clearInterval(timer)
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onFocus)
      offChanged?.()
    }
  }, [])

  const currentRangeKey = statsRangeKey(range)
  const sessions = useMemo(
    () => (snapRangeKey === currentRangeKey ? snap?.sessions || [] : []),
    [snap, snapRangeKey, currentRangeKey]
  )
  const activity = useMemo(() => {
    if (snapRangeKey === currentRangeKey && Array.isArray(snap?.activity)) return snap.activity
    return [...bucketByDay(sessions).values()]
  }, [snap, snapRangeKey, currentRangeKey, sessions])

  useEffect(() => {
    if (requestedRangeRef.current === currentRangeKey) return
    requestedRangeRef.current = currentRangeKey
    setLoading(true)
    void readQueueRef.current?.refresh({ trailing: true })
  }, [currentRangeKey])

  const calendar = useMemo(() => {
    const today = localDayKey(Date.now())
    const years = new Set(activity.map((row) => row.day.slice(0, 4)))
    const yearList = [...years].sort().reverse()
    const startDay = calendarYear != null ? `${calendarYear}-01-01` : addDays(today, -364)
    const endDay =
      calendarYear != null && calendarYear < Number(today.slice(0, 4))
        ? `${calendarYear}-12-31`
        : today
    return {
      calendarWeeks: calendarGrid(startDay, endDay),
      years: yearList,
      year: calendarYear,
      onYear: setCalendarYear
    }
  }, [activity, calendarYear])

  const scoped = useMemo(() => {
    return sessions.map((session) => scopeSession(session, range)).filter(Boolean)
  }, [sessions, range])
  const activeScoped = useMemo(
    () => scoped.filter((session) => (Number(session.requests) || 0) > 0),
    [scoped]
  )
  // 账本里的无会话用量没有 id，进不了按会话的明细表。
  const sessionScoped = useMemo(() => activeScoped.filter((session) => session.id), [activeScoped])

  const overview = useMemo(() => buildOverview(activeScoped, range), [activeScoped, range])
  const modelFilter = overview.models.some((row) => row.id === selectedModel) ? selectedModel : null
  const projectFilter = overview.projects.some((row) => row.id === selectedProject)
    ? selectedProject
    : null
  const filteredSessions = useMemo(
    () =>
      sessionScoped.filter(
        (session) =>
          (projectFilter === null || (session.cwd || '') === projectFilter) &&
          (modelFilter === null ||
            session.modelUsage.some((usage) => usage.model === modelFilter && usage.requests > 0))
      ),
    [sessionScoped, modelFilter, projectFilter]
  )
  const progress = snap?.progress
  const showSessions = () => detailsRef.current?.scrollIntoView({ block: 'start' })
  const selectModel = (id) => {
    setSelectedModel(id === modelFilter ? null : id)
    setSelectedProject(null)
    showSessions()
  }
  const selectProject = (id) => {
    setSelectedProject(id === projectFilter ? null : id)
    setSelectedModel(null)
    showSessions()
  }
  const rangeText = isDayRange(range)
    ? range.day
    : RANGE_OPTIONS.find(([value]) => value === range)?.[1]
  const periodText =
    overview.days.length > 1
      ? `${overview.days[0].day} — ${overview.days.at(-1).day}`
      : (overview.days[0]?.day ?? rangeText)

  // 页头用设置页公共的 PageFrame：这一页现在的身份是导航里的普通一项，与 Performance、
  // Sessions 共用同一条标题栏与同一种滚动区，不再自带一套整页外壳。
  return (
    <PageFrame
      title="用量全景"
      description={`${periodText} · ${overview.totals.activeSessions} 个活跃会话`}
      actions={
        <>
          {isDayRange(range) && (
            <Button
              size="compact"
              variant="ghost"
              onClick={() => setRange('today')}
              title="清除单日筛选"
              icon={<IconX size={12} />}
            >
              {dayShort(range.day)}
            </Button>
          )}
          <Segmented
            size="compact"
            value={isDayRange(range) ? 'day' : range}
            options={RANGE_OPTIONS.map(([value, label]) => ({ value, label }))}
            ariaLabel="统计区间"
            onChange={setRange}
          />
          <Button
            size="compact"
            variant="ghost"
            icon={<IconListDetails size={14} />}
            onClick={showSessions}
          >
            会话明细
          </Button>
        </>
      }
    >
      {loadError ? (
        <Alert
          type="error"
          message={`用量数据读取失败：${loadError}`}
          action={
            <Button size="compact" onClick={() => void readQueueRef.current?.refresh()}>
              重试
            </Button>
          }
        />
      ) : null}
      {loading && !snap ? (
        <p className="py-8 text-center text-xs text-fg-muted">正在统计用量…</p>
      ) : null}
      {progress?.building && (
        <Alert
          type="info"
          message={`正在统计会话用量 ${progress.done} / ${progress.total}，先展示已统计的部分…`}
        />
      )}
      <OverviewVisuals
        overview={overview}
        metric={metric}
        onMetricChange={setMetric}
        afterMetrics={
          <ActivityModule
            days={overview.days}
            activity={activity}
            range={range}
            onSelectDay={(day) => setRange({ day })}
            calendar={calendar}
          />
        }
      />
      <div className="stats-modules">
        <DistributionPanel
          key={metric}
          kind="models"
          rows={overview.models}
          metric={metric}
          onMetricChange={setMetric}
          selected={modelFilter}
          onSelect={selectModel}
        />
        <DistributionPanel
          kind="projects"
          rows={overview.projects}
          selected={projectFilter}
          onSelect={selectProject}
        />
        <ModelSpeedModule scoped={activeScoped} />
        <SourceModule scoped={activeScoped} />
        <StatsSection
          ref={detailsRef}
          className="stats-details"
          title="会话明细"
          summary={`${filteredSessions.length} 个会话`}
          actions={
            (modelFilter !== null || projectFilter !== null) && (
              <>
                <span className="truncate" title={modelFilter ?? projectFilter}>
                  {modelFilter !== null
                    ? `模型：${modelFilter}`
                    : `项目：${overview.projects.find((row) => row.id === projectFilter)?.label}`}
                </span>
                <Button
                  size="compact"
                  variant="ghost"
                  onClick={() => {
                    setSelectedModel(null)
                    setSelectedProject(null)
                  }}
                >
                  清除筛选
                </Button>
              </>
            )
          }
        >
          {filteredSessions.length ? (
            <SessionTable
              key={`${currentRangeKey}:${modelFilter}:${projectFilter}`}
              scoped={filteredSessions}
              onDetail={setDetailSessionId}
            />
          ) : (
            <Empty description="当前筛选下没有会话用量" />
          )}
        </StatsSection>
      </div>
      {detailSessionId && (
        <SessionDetailModal sessionId={detailSessionId} onClose={() => setDetailSessionId(null)} />
      )}
    </PageFrame>
  )
}
