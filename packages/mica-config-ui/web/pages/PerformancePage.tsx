import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PageFrame } from '../components/PageFrame.js';
import { DataTable } from '../components/DataTable.js';
import { Alert, Button, Empty, Segmented, Tag } from '../components/Ui.js';
import { appIcons } from '../icons.js';
import {
  clearPerformanceLogs,
  readPerformanceDetails,
  supportsHeapSnapshot,
  takeHeapSnapshot,
} from '../api.js';
import { recentTimeline, rendererTimeline, timelineDelay } from '../performanceTimeline.js';
import type {
  ConfigWebPerfBucket,
  ConfigWebPerfEvent,
  ConfigWebPerformanceDetails,
  ConfigWebPerfMemoryProcess,
  ConfigWebPerfTimelinePoint,
} from '../../src/shared/types.js';

/**
 * Performance：本机性能与诊断面板。
 *
 * 数据全部来自各进程自己写的 JSONL（`@packages/mica-diagnostics`，落在
 * `~/Library/Logs/mica`，保留 7 天）：
 * - 渲染层每秒一个采样点：事件循环延迟（lag）、长任务（long/longN）、DOM 规模、堆大小；
 * - 每个 host 通道的调用耗时，超阈值记为 slow；
 * - 每个常驻进程（运行时 / Electron 主进程 / 每个会话宿主 / TUI）30s 一条内存采样；
 * - 渲染层 console.error 与未捕获异常、主进程的进程崩溃与页面无响应。
 *
 * 这一页只读 + 一个「清空」动作。它回答的是「刚才卡的时候，到底慢在哪」，
 * 所以重点是**按功能聚合的耗时**和**时间线**，而不是日志全文。
 */

const REFRESH_MS = 5000;

type SortKey = 'cost' | 'avg' | 'max' | 'count';

export function PerformancePage() {
  const [details, setDetails] = useState<ConfigWebPerformanceDetails | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [auto, setAuto] = useState(true);
  const [sortKey, setSortKey] = useState<SortKey>('cost');
  const [levelFilter, setLevelFilter] = useState<'all' | 'error' | 'warn'>('all');
  const mounted = useRef(false);
  const pending = useRef<Promise<void> | null>(null);
  const clearing = useRef(false);
  const [snapshotting, setSnapshotting] = useState(false);
  const [snapshotNote, setSnapshotNote] = useState('');
  const RefreshIcon = appIcons.refresh;
  const TrashIcon = appIcons.trash;
  const MemoryIcon = appIcons.memory;

  const load = useCallback((allowClearing = false): Promise<void> => {
    if (clearing.current && !allowClearing) return Promise.resolve();
    if (pending.current) return pending.current;
    setError(null);
    const request = (async () => {
      try {
        const next = await readPerformanceDetails({ limit: 200, buckets: 40, timeline: 180 });
        if (mounted.current) setDetails(next);
      } catch (loadError) {
        if (mounted.current) setError(formatError(loadError));
      } finally {
        if (mounted.current) setLoading(false);
      }
    })();
    pending.current = request;
    void request.finally(() => {
      if (pending.current === request) pending.current = null;
    });
    return request;
  }, []);

  useEffect(() => {
    mounted.current = true;
    if (document.visibilityState === 'visible' && document.hasFocus()) void load();
    return () => {
      mounted.current = false;
    };
  }, [load]);

  // 自动刷新要求可见且聚焦；回到窗口时补一次，慢读取与手动刷新共用同一请求。
  useEffect(() => {
    if (!auto) return;
    const refresh = () => {
      if (document.visibilityState === 'visible' && document.hasFocus()) void load();
    };
    refresh();
    const timer = window.setInterval(refresh, REFRESH_MS);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [auto, load]);

  async function handleClear() {
    if (clearing.current) return;
    clearing.current = true;
    try {
      await pending.current;
      await clearPerformanceLogs();
      await load(true);
    } catch (clearError) {
      if (mounted.current) setError(formatError(clearError));
    } finally {
      clearing.current = false;
    }
  }

  async function handleHeapSnapshot() {
    if (snapshotting) return;
    setSnapshotting(true);
    setSnapshotNote('');
    try {
      // 快照期间页面会停住几秒，先把「正在拍」画出来再发请求。
      await new Promise((resolve) => setTimeout(resolve, 0));
      const result = await takeHeapSnapshot();
      if (!mounted.current) return;
      if (result.ok) {
        const mb = Math.round((result.bytes ?? 0) / 1024 / 1024);
        setSnapshotNote(`已写入 ${result.path}${mb ? `（${mb}MB）` : ''}，用 Chrome DevTools 的 Memory 面板打开`);
      } else {
        setError(result.error || '堆快照失败');
      }
    } catch (snapshotError) {
      if (mounted.current) setError(formatError(snapshotError));
    } finally {
      if (mounted.current) setSnapshotting(false);
    }
  }

  const buckets = useMemo(() => sortBuckets(details?.buckets ?? [], sortKey), [details, sortKey]);
  const events = useMemo(
    () => (details?.events ?? []).filter((item) => levelFilter === 'all' || item.level === levelFilter),
    [details, levelFilter],
  );

  if (loading && !details) {
    return (
      <PageFrame title="Performance">
        <Empty description="正在读取性能数据…" />
      </PageFrame>
    );
  }

  if (details && !details.available) {
    return (
      <PageFrame title="Performance">
        <Alert message="当前宿主读不到性能数据：诊断日志由桌面运行时写入本机日志目录，浏览器宿主（config-web）没有这份数据。" />
      </PageFrame>
    );
  }

  const totals = details?.totals;
  const timeline = rendererTimeline(details?.timeline ?? []);

  return (
    <PageFrame
      title="Performance"
      description="桌面运行时写在本机日志目录的耗时与渲染采样，用于确认卡顿出在哪一段"
      path={details?.dir}
      actions={
        <div className="toolbar">
          <Button
            pressed={auto}
            title={auto ? '自动刷新已开启，点击暂停' : '自动刷新已暂停，点击恢复'}
            icon={<span className={`perf-auto-dot${auto ? ' perf-auto-dot-on' : ''}`} aria-hidden="true" />}
            onClick={() => setAuto((prev) => !prev)}
          >
            自动刷新
          </Button>
          <Button icon={<RefreshIcon size={14} strokeWidth={2} />} onClick={() => void load()}>
            刷新
          </Button>
          <Button
            variant="danger"
            icon={<TrashIcon size={14} />}
            title="清空本机性能日志"
            onClick={() => void handleClear()}
          >
            清空
          </Button>
          {supportsHeapSnapshot() ? (
            <Button
              icon={<MemoryIcon size={14} />}
              title="给当前页面拍一份 V8 堆快照（会停住几秒，文件可能上百 MB，落在日志目录）"
              disabled={snapshotting}
              onClick={() => void handleHeapSnapshot()}
            >
              {snapshotting ? '正在拍…' : '抓堆快照'}
            </Button>
          ) : null}
        </div>
      }
    >
      {error ? <Alert message={error} /> : null}
      {snapshotNote ? <Alert message={snapshotNote} /> : null}

      <div className="perf-summary">
        <PerfStat label="事件" value={totals?.events ?? 0} />
        <PerfStat label="错误" value={totals?.errors ?? 0} tone={totals?.errors ? 'danger' : undefined} />
        <PerfStat label="慢调用" value={totals?.slowCalls ?? 0} tone={totals?.slowCalls ? 'warn' : undefined} />
        <PerfStat
          label="采样点"
          value={totals?.samples ?? 0}
          hint={totals?.hiddenSamples ? `另有 ${totals.hiddenSamples} 帧窗口不可见，不记卡顿` : undefined}
        />
        <PerfStat label="观测时长" value={formatSpan(totals?.spanMs ?? 0)} />
        <PerfStat label="未落盘" value={details?.pending ?? 0} />
      </div>

      <section className="perf-section">
        <header className="perf-section-head">
          <h2>渲染时间线</h2>
          <span className="perf-hint">最近活跃页面，每秒一个采样点；柱高取事件循环延迟与最长任务的较大值</span>
        </header>
        {timeline.length === 0 ? (
          <Empty description="还没有采样数据。打开任意对话页，几秒后就会开始记录。" />
        ) : (
          <>
            <TimelineChart points={timeline} />
            <TimelineLegend points={timeline} />
          </>
        )}
      </section>

      <section className="perf-section">
        <header className="perf-section-head">
          <h2>按功能聚合</h2>
          <Segmented
            size="compact"
            ariaLabel="按功能排序"
            value={sortKey}
            options={Object.entries(SORT_LABEL).map(([value, label]) => ({ value, label }))}
            onChange={(value) => setSortKey(value as SortKey)}
          />
        </header>
        {buckets.length === 0 ? (
          <Empty description="还没有通道耗时数据。" />
        ) : (
          <DataTable
            ariaLabel="按功能聚合"
            rows={buckets}
            rowKey={(bucket) => `${bucket.scope}:${bucket.event}`}
            columns={[
              { key: 'name', label: '功能', width: '34%' },
              { key: 'count', label: '调用', align: 'right', width: '12%' },
              { key: 'avg', label: '平均', align: 'right', width: '15%' },
              { key: 'max', label: '最慢', align: 'right', width: '15%' },
              { key: 'slow', label: '慢调用', align: 'right', width: '13%', narrow: 'secondary' },
              { key: 'fails', label: '失败', align: 'right', width: '11%', narrow: 'tertiary' },
            ]}
            renderCells={(bucket) => [
              <span key="name" className="perf-cell-name">
                <span className="perf-scope">{bucket.scope}</span>
                <span className="perf-event">{bucket.event}</span>
              </span>,
              bucket.count,
              <span key="avg" className={bucket.avgMs >= 300 ? 'perf-slow' : undefined}>{bucket.avgMs}ms</span>,
              <span key="max" className={bucket.maxMs >= 1000 ? 'perf-slow' : undefined}>{bucket.maxMs}ms</span>,
              bucket.slow || '—',
              <span key="fails" className={bucket.fails ? 'perf-slow' : undefined}>{bucket.fails || '—'}</span>,
            ]}
          />
        )}
      </section>

      <MemorySection processes={details?.processes ?? []} samples={totals?.memSamples ?? 0} />

      <section className="perf-section">
        <header className="perf-section-head">
          <h2>最近事件</h2>
          <Segmented
            size="compact"
            ariaLabel="事件级别"
            value={levelFilter}
            options={[
              { value: 'all', label: '全部' },
              { value: 'error', label: '错误' },
              { value: 'warn', label: '警告' },
            ]}
            onChange={(value) => setLevelFilter(value as typeof levelFilter)}
          />
        </header>
        {events.length === 0 ? (
          <Empty description="没有匹配的事件。" />
        ) : (
          <ul className="perf-events">
            {events.map((item, index) => (
              <li key={`${item.at}-${item.scope}-${item.event}-${index}`} className="perf-event-row">
                <span className="perf-time">{formatTime(item.at)}</span>
                <Tag tone={item.level === 'error' ? 'red' : item.level === 'warn' ? 'blue' : 'default'}>
                  {item.level}
                </Tag>
                <span className="perf-scope">{item.scope}</span>
                <span className="perf-event">{item.event}</span>
                <span className="perf-event-meta">{eventMeta(item)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="perf-section">
        <header className="perf-section-head">
          <h2>日志文件</h2>
          <span className="perf-hint">本机日志目录（保留 7 天），也可以直接 tail / jq</span>
        </header>
        {details?.files.length ? (
          <ul className="perf-files">
            {details.files.map((file) => (
              <li key={file.name}>
                <span className="perf-event">{file.name}</span>
                <span className="perf-event-meta">
                  {formatBytes(file.bytes)} · {formatTime(file.modifiedAt)}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <Empty description="还没有日志文件。" />
        )}
      </section>
    </PageFrame>
  );
}

/**
 * 各进程的内存占用。
 *
 * 占用大头不在「运行时」这一个进程里：每个会话有自己的常驻 app-server（一个能有 1GB），
 * Electron 外壳另外还有页面、GPU、utility。它们各自上报一条（`startMemorySampler`），
 * 这里按当前 RSS 排序列出来，条宽相对最大的那个——「谁在吃内存」一眼看得出来。
 */
function MemorySection({ processes, samples }: { processes: ConfigWebPerfMemoryProcess[]; samples: number }) {
  // 基准取「本轮最后一条采样」，不用 now：这里读的是历史日志，昨天那份里的进程不该
  // 全被判成已退出。采样间隔 30 秒，落后 4 个周期说明这个进程已经不在了。
  const latest = processes.reduce((newest, item) => Math.max(newest, item.lastAt || 0), 0);
  // 还没重建的运行时不会带 `lastAt`：那时不做这个判断，否则活进程会全被标成已退出。
  const staleBefore = latest > 0 ? latest - 120_000 : Number.NEGATIVE_INFINITY;
  const alive = processes.filter((item) => (item.lastAt || 0) >= staleBefore);
  // 条宽按活进程归一：一个已经退出的 1.2GB 宿主会把还在跑的进程全压成一条线。
  const max = Math.max(1, ...alive.map((item) => item.lastRssMB));
  return (
    <section className="perf-section">
      <header className="perf-section-head">
        <h2>进程内存</h2>
        <span className="perf-hint">
          常驻进程每 30 秒自报一条（共 {samples} 条）；条宽相对最大的那个，右侧是窗口内的增长
        </span>
      </header>
      {processes.length === 0 ? (
        <Empty description="还没有内存采样。跑起一条会话后，几十秒内会陆续出现。" />
      ) : (
        <ul className="perf-memory">
          {processes.map((item) => {
            const exited = (item.lastAt || 0) < staleBefore;
            return (
              <li key={item.key} className={`perf-memory-row${exited ? ' perf-memory-row-exited' : ''}`}>
                <span className="perf-memory-host">
                  {item.host}
                  <span className="perf-memory-meta">
                    {item.pid}
                    {item.session ? ` · ${truncate(item.session, 28)}` : ''}
                  </span>
                </span>
                <span className="perf-memory-bar">
                  <span
                    className={`perf-memory-fill${item.lastRssMB >= 800 ? ' perf-memory-fill-bad' : ''}`}
                    style={{ width: `${Math.max(2, Math.round((item.lastRssMB / max) * 100))}%` }}
                  />
                </span>
                <span className="perf-memory-value">
                  {Math.round(item.lastRssMB)}MB
                  <span className="perf-memory-meta">
                    {exited ? '已退出 · ' : ''}峰值 {Math.round(item.peakRssMB)}MB
                    {item.growthMB ? ` · ${item.growthMB > 0 ? '↑' : '↓'}${Math.abs(Math.round(item.growthMB))}MB` : ''}
                  </span>
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

const SORT_LABEL: Record<SortKey, string> = {
  cost: '总耗时',
  avg: '平均',
  max: '最慢',
  count: '调用数',
};

function sortBuckets(buckets: ConfigWebPerfBucket[], key: SortKey): ConfigWebPerfBucket[] {
  const sorted = [...buckets];
  sorted.sort((a, b) => {
    if (key === 'avg') return b.avgMs - a.avgMs;
    if (key === 'max') return b.maxMs - a.maxMs;
    if (key === 'count') return b.count - a.count;
    return b.avgMs * b.count - a.avgMs * a.count;
  });
  return sorted;
}

function PerfStat({
  label,
  value,
  tone,
  hint,
}: {
  label: string;
  value: number | string;
  tone?: 'warn' | 'danger';
  hint?: string;
}) {
  return (
    <div className={`perf-stat ${tone ? `perf-stat-${tone}` : ''}`} title={hint}>
      <div className="perf-stat-value">{value}</div>
      <div className="perf-stat-label">{label}</div>
    </div>
  );
}

/**
 * 极简柱状图：不引图表库，用一个 flex 容器按 lag 高度画。
 * 超过 100ms 标红（人开始能感觉到卡），超过 500ms 标橙。
 */
function TimelineChart({ points }: { points: ConfigWebPerfTimelinePoint[] }) {
  const max = Math.max(100, ...points.map(timelineDelay));
  return (
    <div className="perf-chart">
      {points.map((point, index) => {
        const value = timelineDelay(point);
        const height = Math.max(1, Math.round((value / max) * 100));
        const tone = value >= 500 ? 'bad' : value >= 100 ? 'warn' : 'ok';
        return (
          <span
            key={`${point.at}-${index}`}
            className={`perf-bar perf-bar-${tone}`}
            style={{ height: `${height}%` }}
            title={`${formatTime(point.at)} · lag ${point.lag}ms · long ${point.long}ms · dom ${point.dom}`}
          />
        );
      })}
    </div>
  );
}

function TimelineLegend({ points }: { points: ConfigWebPerfTimelinePoint[] }) {
  const worst = points.reduce((acc, point) => Math.max(acc, timelineDelay(point)), 0);
  const recent = recentTimeline(points);
  const avg = recent.length
    ? Math.round(recent.reduce((sum, point) => sum + timelineDelay(point), 0) / recent.length)
    : 0;
  const dom = points.at(-1)?.dom ?? 0;
  const heap = points.at(-1)?.heapMB;
  return (
    <div className="perf-legend">
      <span>最慢 {worst}ms</span>
      <span>近 30 秒均值 {avg}ms</span>
      <span>DOM {dom}</span>
      {typeof heap === 'number' ? <span>堆 {heap}MB</span> : null}
    </div>
  );
}

function eventMeta(item: ConfigWebPerfEvent): string {
  const parts: string[] = [];
  if (typeof item.ms === 'number') parts.push(`${item.ms}ms`);
  if (typeof item.lag === 'number') parts.push(`lag ${item.lag}ms`);
  if (typeof item.long === 'number') parts.push(`long ${item.long}ms`);
  if (typeof item.count === 'number') parts.push(`${item.count} 条`);
  if (item.error) parts.push(truncate(item.error, 120));
  return parts.join(' · ');
}

function formatError(value: unknown): string {
  const message = value instanceof Error ? value.message : String(value);
  return message || '未知错误';
}

function formatTime(at: number): string {
  if (!at) return '—';
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}:${String(
    date.getSeconds(),
  ).padStart(2, '0')}`;
}

function formatSpan(ms: number): string {
  if (!ms) return '—';
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return `${Math.round(ms / 1000)}s`;
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h${minutes % 60}m`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

function truncate(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}
