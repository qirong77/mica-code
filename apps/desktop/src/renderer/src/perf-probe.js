import { runtimeUrl } from './runtime-url.js'

// 渲染层性能探针：每秒采一个点，每 15 秒整批交给运行时落盘
// （`host/perf.js` → `~/Library/Logs/mica/perf-YYYYMMDD.jsonl`，保留 7 天）。
//
// 为什么不筛选：只记录"异常"会漏掉用户主观觉得卡、但没越过阈值的时刻，
// 也拿不到卡顿之前的前文。全量记录的成本是每 15 秒一次本地 append。
//
// 采的三类指标对应"卡"的三种成因：
// - lag：定时器实际间隔 vs 预期，直接反映主线程被占住多久（卡顿最直接的证据）
// - long：PerformanceObserver 的 longtask（>50ms 的任务块）与最长一次
// - heap/dom/rows：堆大小、DOM 节点数、对话行数，用来判断"是不是会话太长"
// - sid：当前可见会话的 id。页面里同时挂着少量 ChatView（`chat-cache` 保留当前 + 最近一个），
//   DOM 是它们叠起来的，不带会话 id 的 `dom`/`rows` 回答不了「哪条会话占了 3 万节点」。
//   `rows` 只数**可见**那个对话的记录行，面板里看到的才是「这条会话多长」。
//
// 错误采集在 log-probe.js（scope=renderer），这里只负责计时，避免两处重复记录。
const SAMPLE_MS = 1000
const FLUSH_MS = 15000
// 内存里最多攒 5 分钟（300 点）；写盘失败时不丢，攒到下轮重试。
const MAX_PENDING = 300
// DOM 规模变化慢，每 5 秒量一次就够；长会话里 querySelectorAll 不能每秒跑。
const DOM_STATS_EVERY = 5

function round(value, digits = 1) {
  const factor = 10 ** digits
  return Number.isFinite(value) ? Math.round(value * factor) / factor : null
}

function domStats(doc) {
  const transcripts = doc.querySelectorAll('.chat-transcript')
  // 可见的那个对话：隐藏的 ChatView 带 `hidden` 类，它们的记录行不该算进「这条会话多长」。
  let visibleRows = 0
  for (const node of transcripts) {
    if (node.closest('.hidden') || node.closest('[hidden]')) continue
    visibleRows += node.children.length
  }
  return {
    dom: doc.getElementsByTagName('*').length,
    // 只剩一个实例时也要走同一判断：切到设置 / Performance 页时那个对话是隐藏的，
    // 按实例数走快捷分支会把它的行数当成「当前会话多长」。
    rows: visibleRows
  }
}

/** 当前可见会话的 id（`ChatView` 挂在根节点的 `data-perf-session` 上）。 */
function activeSessionId(doc) {
  const node = doc.querySelector('.chat-view[data-perf-session]')
  return node?.getAttribute('data-perf-session') || undefined
}

function heapStats(win) {
  const memory = win.performance?.memory
  if (!memory) return null
  return {
    heapMB: round(memory.usedJSHeapSize / 1048576, 1),
    heapTotalMB: round(memory.totalJSHeapSize / 1048576, 1)
  }
}

/**
 * @param {object} win
 * @param {object} doc
 */
export function startPerfProbe(win, doc) {
  if (!win || !doc || win.__micaPerf) return win?.__micaPerf || null

  // 同一会话可以在多个窗口打开。页面身份独立于 sid，也随刷新重建。
  const pageId =
    win.crypto?.randomUUID?.() ||
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  const pending = []
  let stopLongTask = null
  let timer = null
  let flushTimer = null
  let stopped = false
  let lastAt = win.performance.now()
  // 上一次采样时页面是否可见。lag 量的是「两次采样之间主线程被占住多久」，
  // 两次都可见时这个差才有意义。
  let lastVisible = doc.visibilityState === 'visible'
  let longCount = 0
  let longMax = 0
  let dropped = 0
  let domStatsCache = { dom: 0, rows: 0 }
  let sid
  let domTick = DOM_STATS_EVERY

  // longtask 拿不到归属细节没关系，关键是"这一秒里主线程被占了多少次"。
  if (typeof win.PerformanceObserver === 'function') {
    try {
      const observer = new win.PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          longCount += 1
          if (entry.duration > longMax) longMax = entry.duration
        }
      })
      observer.observe({ entryTypes: ['longtask'] })
      stopLongTask = () => observer.disconnect()
    } catch {
      // 浏览器不支持 longtask：只靠 lag 也能判断卡顿
    }
  }

  const push = (sample) => {
    pending.push(sample)
    if (pending.length > MAX_PENDING) {
      pending.splice(0, pending.length - MAX_PENDING)
      dropped += 1
    }
  }

  const sample = () => {
    const now = win.performance.now()
    const visible = doc.visibilityState === 'visible'
    // 上一轮定时器本该在 SAMPLE_MS 后触发；多出来的就是主线程被占住的时间。
    //
    // 隐藏窗口不能这样算：Chromium 会把定时器节流到 1 次/分钟，于是每条都是
    // ~59s 的「冻结」，掩盖真实数据（整天的窗口就这样全成了噪声）。这时不记 lag，
    // 返回 null 让分析端直接跳过这一维。
    // 从隐藏恢复的那一帧同样不能算：定时器被节流期间根本没跑，恢复后第一跳的间隔是
    // 「隐藏了多久」而不是「卡了多久」。下面的 `visibilitychange` 虽然也把基准点挪到
    // 当下，但它和恢复后的第一跳是同一次事件循环里的两个任务，先后顺序不保证——
    // 实测出现过 `lag=11744ms` 而 `longN=0`（那一秒没有任何长任务）的假数据。
    // 所以再按「上一次采样是否可见」判一次：两重保险都只影响 lag，其他维度照常记录。
    // 定时器有时会比 SAMPLE_MS 早零点几毫秒触发，直减会得到负值（实测占 47%），
    // 均值被拉负、分位数失真。提前触发就是「没有延迟」，下限取 0。
    const lag = visible && lastVisible ? Math.max(0, now - lastAt - SAMPLE_MS) : null
    lastAt = now
    lastVisible = visible
    // sid 每秒都读：一次 querySelector，比每 5 秒一次的 getElementsByTagName('*') 便宜。
    // 切会话时立刻重量 DOM，否则切换后的几个采样会把上一条会话的规模记到新会话名下。
    const currentSid = activeSessionId(doc)
    if (currentSid !== sid) {
      sid = currentSid
      domTick = DOM_STATS_EVERY
    }
    // 只在需要时量 DOM，其余采样复用上次结果
    if (domTick >= DOM_STATS_EVERY) {
      domStatsCache = domStats(doc)
      domTick = 0
    }
    domTick += 1
    const startup = win.__micaStartupTiming
    if (startup) delete win.__micaStartupTiming
    push({
      at: Date.now(),
      ...(startup ? { startup } : {}),
      pageId,
      lag: lag == null ? null : round(lag),
      long: round(longMax),
      longN: longCount,
      ...domStatsCache,
      ...(heapStats(win) || {}),
      ...(sid ? { sid } : {}),
      vis: visible ? 1 : 0
    })
    // longtask 计数按窗口统计，别累加成全局总量
    longCount = 0
    longMax = 0
  }

  const flush = async () => {
    if (pending.length === 0 || stopped) return
    const samples = pending.splice(0, pending.length)
    const tailDropped = dropped
    dropped = 0
    try {
      const response = await win.fetch(runtimeUrl('/api/invoke'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          channel: 'perf:report',
          payload: { samples, mode: 'all', dropped: tailDropped }
        })
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
    } catch {
      // 写失败就把样本放回去，下一轮再试（探针不能因为落盘失败而丢数据）
      pending.unshift(...samples)
      dropped += tailDropped
      if (pending.length > MAX_PENDING) pending.splice(0, pending.length - MAX_PENDING)
    }
  }

  timer = win.setInterval(sample, SAMPLE_MS)
  flushTimer = win.setInterval(flush, FLUSH_MS)
  // 重新可见时把基准点挪到当下：否则隐藏期间积累的时间会被算进第一帧的 lag。
  // 隐藏时也要清掉：`lastVisible` 只在同一个可见区间内才允许量 lag。
  const onVisibility = () => {
    const showing = doc.visibilityState === 'visible'
    if (showing) lastAt = win.performance.now()
    lastVisible = showing
  }
  doc.addEventListener?.('visibilitychange', onVisibility)

  const api = {
    version: 'perf-2',
    pageId,
    report: () => pending.slice(),
    /** 立刻落盘当前缓存（人工排查时用，比如"刚才卡了一下"马上取现场）。 */
    snapshot: flush,
    flush,
    stop: () => {
      stopped = true
      if (timer) win.clearInterval(timer)
      if (flushTimer) win.clearInterval(flushTimer)
      doc.removeEventListener?.('visibilitychange', onVisibility)
      stopLongTask?.()
      if (win.__micaPerf === api) delete win.__micaPerf
    }
  }
  win.__micaPerf = api
  sample()
  return api
}
