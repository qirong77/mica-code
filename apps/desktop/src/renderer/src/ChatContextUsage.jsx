import { memo, useCallback, useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
// `.js` 后缀是渲染层导入 TypeScript 模块的既有写法（同 `config-web.js` 的 actionClient）。
import { readSessionContextAnalysis } from '@packages/mica-config-ui/web/api.js'
import {
  contextSourceRows,
  contextToolSchemaSummary,
  contextTotalTokens,
  formatTokens
} from '@packages/mica-config-ui/web/contextView.js'
import { TOOLTIP_CLOSE_DELAY_MS, TOOLTIP_MARGIN, TOOLTIP_OPEN_DELAY_MS, tooltipLayout } from './chat-tooltip'
import '../assets/chat-context-usage.css'

/**
 * 上下文圆环 + 悬停 / 键盘详情，挂在主对话状态行里紧挨模型名的位置。
 *
 * 两个数各有各的口径，卡片里分开摆，不混成一份：
 * - 圆环与「已用 / 容量」用宿主给的 `usedTokens` / `windowSize`（最近一次请求的用量，
 *   与状态行原来的 `ctx x%` 同源）；
 * - 分类用 `readSessionContextAnalysis` 读快照里**已保存的消息**（`chars / 4` 估算），
 *   只回答「谁占了消息体」，不冒充那次请求的 input。工具定义单列并标「不计入」；
 *   缓存命中只是 input 的属性，不重复加到容量里。
 *
 * 卡片是一屏就能读完的摘要：口径换算、逐条消息、完整说明都在「详细分析」（点击圆环打开）
 * 里，这里只放标签与值。
 *
 * 上游参考（MIT）：VS Code
 *   src/vs/workbench/contrib/chat/browser/widgetHosts/viewPane/chatContextUsageWidget.ts
 *   src/vs/workbench/contrib/chat/browser/widgetHosts/viewPane/chatContextUsageDetails.ts
 *   src/vs/workbench/contrib/chat/browser/widgetHosts/viewPane/media/chatContextUsageWidget.css
 *   Copyright (c) Microsoft Corporation. Licensed under the MIT License.
 * 沿用它的交互形状（顶部顺时针圆环 + 悬停展开的卡片 + 点击看详情）。卡片内容按 Mica
 * 快照里真的有的数据重写：autocompact buffer、deferred tools 这类上游有、我们快照里
 * 没有的项一律不画，也不从当前工具集 / 当前配置推断历史。
 *
 * 读存档只在悬停 / 键盘聚焦时发生；每次打开都重读（新一轮、压缩之后的快照不该被上一份
 * 结果顶住），缓存里只留展示用的投影（不是整份 `items`）。切会话按会话 id 认领结果，
 * 旧会话晚到的响应不会盖到新会话上。
 */

const RING_CENTER = 18
const RING_RADIUS = 14
const RING_STROKE = 4
/** 卡片宽度上下限：一屏读完的摘要，300–380px；视口更窄时按视口收。 */
const PANEL_MIN_WIDTH = 300
const PANEL_MAX_WIDTH = 380

/**
 * 触屏判定（`hover: none`）。
 *
 * 手机上没有「悬停」这一步：桌面那套「悬停看摘要卡、点击进详细分析」在手机上的实测结果
 * 是**点一下直接跳出整页详情**，摘要卡永远打不开。所以触屏上改成「点一下看摘要、卡片底部
 * 再进详情」。跟着媒体查询走而不是只读一次：平板接上鼠标之后它就该回到桌面那套。
 */
function useNoHover() {
  const [query] = useState(() => typeof window === 'undefined' ? null : window.matchMedia?.('(hover: none)'))
  const [noHover, setNoHover] = useState(Boolean(query?.matches))
  useEffect(() => {
    if (!query?.addEventListener) return undefined
    const sync = () => setNoHover(query.matches)
    query.addEventListener('change', sync)
    return () => query.removeEventListener('change', sync)
  }, [query])
  return noHover
}

/**
 * 描边的归一化长度：圆环用 `pathLength="100"`，于是「已用 12.3%」就是「画 0 到 12.3」，
 * 不必依赖浏览器对圆路径长度的近似（实测比 2πr 短 0.6%，按周长算小占比会偏一点）。
 */
export const RING_PATH_LENGTH = 100

/** 占比文字：小数值给一位小数（1.8%），几乎为零时不说成 0%（看起来像没占）。 */
export function formatPct(value) {
  if (value == null) return '—'
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return '—'
  if (n === 0) return '0%'
  if (n < 0.1) return '<0.1%'
  if (n < 10) return `${n.toFixed(1)}%`
  return `${Math.round(n)}%`
}

/**
 * 圆环几何 + 占比。窗口未知时所有比例都是 `null`：没有分母就不给百分比，
 * 不拿别的数（快照里记的窗口、模型目录里的默认值）冒充当前窗口。
 */
export function usageRing({ usedTokens, windowSize } = {}) {
  const used = Math.max(0, Number(usedTokens) || 0)
  const window = Math.max(0, Number(windowSize) || 0)
  const hasUsed = used > 0
  const hasWindow = window > 0
  // 有用量也有窗口才谈占比：0 / 未知都不是「0%」。
  const ratio = hasUsed && hasWindow ? used / window : null
  const filled = ratio == null ? 0 : Math.min(1, Math.max(0, ratio))
  const free = hasWindow ? Math.max(0, window - used) : 0
  const state = !hasUsed ? 'empty' : !hasWindow ? 'unknown-window' : ratio > 1 ? 'overflow' : 'ready'
  return {
    used,
    window,
    free,
    hasUsed,
    hasWindow,
    ratio,
    pct: ratio == null ? null : Math.round(ratio * 1000) / 10,
    freePct: ratio == null ? null : Math.max(0, Math.round((1 - Math.min(1, ratio)) * 1000) / 10),
    overflow: ratio != null && ratio > 1,
    fillPct: filled * 100,
    // 与 `fillPct` 同一把尺子：已用画到哪，缺口就从哪开始。
    dashOffset: RING_PATH_LENGTH * (1 - filled),
    state
  }
}

/** 卡片顶部「已用 / 容量」：缺哪一半就说哪一半缺，不把未知写成 0。 */
export function capacityLabel(ring) {
  if (!ring.hasUsed) return ring.hasWindow ? `— / ${formatTokens(ring.window)}` : '还没有请求数据'
  if (!ring.hasWindow) return `${formatTokens(ring.used)} / 窗口未知`
  return `${formatTokens(ring.used)} / ${formatTokens(ring.window)}`
}

/**
 * 三行固定事实：已用、剩余空间、缓存命中。
 *
 * `cachedPct` 传 `null` 表示快照没记录缓存；传 0 是真的 0%（命中不了）。
 * 缓存命中的是 input 的一部分，已经包含在「已用」里，不再另行加一遍。
 */
export function contextUsageFacts({ usedTokens, windowSize, cachedPct } = {}) {
  const ring = usageRing({ usedTokens, windowSize })
  const cached = cachedPct == null || !Number.isFinite(Number(cachedPct)) ? null : Number(cachedPct)
  return [
    {
      key: 'used',
      label: '已用',
      value: ring.hasUsed ? formatTokens(ring.used) : '—',
      hint: !ring.hasUsed ? '还没有请求数据' : ring.hasWindow ? formatPct(ring.pct) : '窗口未知'
    },
    {
      key: 'free',
      label: '剩余空间',
      value: ring.hasUsed && ring.hasWindow ? formatTokens(ring.free) : '—',
      hint: ring.hasUsed && ring.hasWindow ? formatPct(ring.freePct) : ring.hasUsed ? '窗口未知' : '—'
    },
    {
      key: 'cached',
      label: '缓存命中',
      value: ring.hasUsed ? (cached == null ? '—' : formatPct(cached)) : '—',
      // 有记录时不再挂副标：这行下面有一句说明它和「已用」的关系，重复写会更吵。
      hint: ring.hasUsed ? (cached == null ? '快照没有缓存记录' : '') : '还没有请求数据'
    }
  ]
}

/**
 * 存档消息的展示投影：分类行 + 一行「快照已作废」提示 + 工具定义。
 *
 * 只产出标量（不含 `items` 这类整份历史）：缓存也只留这份投影。分类走共享投影
 * （`contextSourceRows` / `contextTotalTokens`），分母是「最近一次请求 input 与消息体
 * 估算取大」，与配置页 Context 页签同一个数。工具定义**不进**分类总量（工具调用参数 /
 * 结果已经在消息体分类里），缓存也不进——重复相加是这类摘要最容易错的地方。
 *
 * 行按估算 tokens 从多到少排（同值保持类别原有顺序，`sort` 稳定），每行带
 * `sharePct` / `shareLabel`：这一组行**共用同一个分母**（`contextTotalTokens`），
 * 所以背景条可以直接横向比较谁占得多。工具定义、缓存、剩余容量不在这一组里，
 * 各自单列、不画条。
 */
export function contextEstimate(analysis) {
  if (!analysis) return null
  const total = contextTotalTokens(analysis)
  const rows = contextSourceRows(analysis, total)
  const schemas = contextToolSchemaSummary(analysis)
  const stale = Number(analysis.staleInput?.inputTokens) > 0 ? analysis.staleInput : null
  return {
    rows,
    totalLabel: `~${formatTokens(total)}`,
    itemCount: Array.isArray(analysis.items) ? analysis.items.length : 0,
    /** 只有窗口未知时才用得上：快照记的窗口，仅供参考，不冒充当前窗口。 */
    snapshotWindow: Number(analysis.contextWindowSize) || 0,
    // 那次请求的 input 已作废时，分类看起来会像「当前请求」——一句话说清就够，
    // 完整解释留在详细分析里。
    staleNote: stale
      ? stale.reason === 'truncated'
        ? '那次请求之后历史被裁剪过，分类按当前消息体估算。'
        : '那次请求之后压缩过，分类按当前消息体估算。'
      : '',
    toolSchemasRecorded: Array.isArray(analysis.toolSchemas),
    toolSchemaLabel: schemas ? `~${formatTokens(schemas.totalTokens)}` : '未记录'
  }
}

/** 圆环的 `aria-label`：读屏听到的就是卡片第一屏的三件事。 */
export function ringAriaLabel(ring) {
  if (!ring.hasUsed) return '上下文用量：还没有请求数据'
  if (!ring.hasWindow) return `上下文已用 ${formatTokens(ring.used)}，窗口大小未知`
  return `上下文已用 ${formatTokens(ring.used)} / ${formatTokens(ring.window)}（${formatPct(ring.pct)}），剩余 ${formatPct(ring.freePct)}`
}

function Ring({ ring, levelClass }) {
  // 有比例才画弧线。没有可画的用量时（0，或窗口未知算不出占比）弧线整段不上场：
  // 零长度的圆头描边会在 12 点方向留下一个点，看起来像「已经用了一点点」。
  const drawArc = ring.dashOffset < RING_PATH_LENGTH
  return (
    <svg
      className="chat-context-usage-ring"
      viewBox={`0 0 ${RING_CENTER * 2} ${RING_CENTER * 2}`}
      aria-hidden="true"
      focusable="false"
    >
      <circle
        // 没有弧线时轨道自己承担高亮：档位还在，只是没有占比可画。
        className={`chat-context-usage-track ${drawArc ? '' : levelClass}`.trim()}
        cx={RING_CENTER}
        cy={RING_CENTER}
        r={RING_RADIUS}
        strokeWidth={RING_STROKE}
      />
      {drawArc ? (
        <circle
          className={`chat-context-usage-arc ${levelClass}`.trim()}
          cx={RING_CENTER}
          cy={RING_CENTER}
          r={RING_RADIUS}
          pathLength={RING_PATH_LENGTH}
          strokeWidth={RING_STROKE}
          strokeDasharray={RING_PATH_LENGTH}
          strokeDashoffset={ring.dashOffset}
          // 从顶部开始顺时针：-90° 从 12 点钟方向起画。
          transform={`rotate(-90 ${RING_CENTER} ${RING_CENTER})`}
        />
      ) : null}
    </svg>
  )
}

function EstimateSection({ view }) {
  return (
    // `data-group="message"`：这一组的行共用 `view.totalLabel` 那个分母、可相加，
    // 所以每行背后能画一条同尺度的占比条；别处的数字（工具定义 / 缓存 / 剩余容量）
    // 不在这一组里，不画。
    <section className="chat-context-usage-section" data-group="message">
      <header className="chat-context-usage-section-head">
        <span>已保存消息估算 · {view.itemCount} 条</span>
        <span className="chat-context-usage-section-value">{view.totalLabel}</span>
      </header>
      {view.staleNote ? <p className="chat-context-usage-note">{view.staleNote}</p> : null}
      {view.rows.length > 0 ? (
        <ul className="chat-context-usage-rows" aria-label="各分类的上下文占用，按估算 tokens 从多到少">
          {view.rows.map((row) => (
            <li key={row.key} className="chat-context-usage-row">
              {/* 背景条只是把「占多少」画出来：宽度与右边的百分比同源，读屏读文字就够。 */}
              <span
                className="chat-context-usage-row-bar"
                aria-hidden="true"
                style={{ width: `${row.sharePct}%` }}
              />
              <span className="chat-context-usage-row-label">{row.label}</span>
              <span className="chat-context-usage-row-tokens">{row.tokensLabel}</span>
              <span className="chat-context-usage-row-share">{row.shareLabel}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="chat-context-usage-note">这份快照里没有可拆解的消息体。</p>
      )}
    </section>
  )
}

function ToolSchemaSection({ view }) {
  return (
    <section className="chat-context-usage-section">
      <header className="chat-context-usage-section-head">
        <span>{view.toolSchemasRecorded ? '工具定义（不计入）' : '工具定义'}</span>
        <span className="chat-context-usage-section-value">{view.toolSchemaLabel}</span>
      </header>
    </section>
  )
}

/**
 * 卡片正文：纯 props 渲染（无 hooks），静态渲染与真实悬停走同一份实现。
 *
 * 只放标签与值：口径换算、逐条消息、完整说明都在「详细分析」里。
 *
 * `view` 是 `contextEstimate` 的投影（可能是上一次打开留下的，先顶上再刷新）；
 * `status`：`none`（没有会话 id）/ `idle` / `loading` / `refreshing` / `ready` / `error`。
 *
 * `onOpenDetail` 只在触屏上传（`noHover`）：手机上点圆环先看到的是这张摘要卡，详细分析
 * 得从卡片底部这一步走进去；桌面上悬停看摘要、点击直接进详情，卡片里不需要这个按钮。
 */
export function ChatContextUsagePanel({
  id,
  usedTokens,
  windowSize,
  cachedPct,
  tokenClass = '',
  ctxClass = '',
  view = null,
  status = 'idle',
  error = '',
  style,
  panelRef,
  onOpenDetail,
  onPointerEnter,
  onPointerLeave
}) {
  const ring = usageRing({ usedTokens, windowSize })
  const facts = contextUsageFacts({ usedTokens, windowSize, cachedPct })
  const levelClass = ctxClass || tokenClass
  const snapshotWindow = Number(view?.snapshotWindow) || 0
  const windowNote = !ring.hasUsed
    ? { text: '还没有请求用量。', tone: 'dim' }
    : !ring.hasWindow
      ? snapshotWindow > 0
        ? {
            text: `窗口大小未知，没有占比（快照记录过 ~${formatTokens(snapshotWindow)}）。`,
            tone: 'warn'
          }
        : { text: '窗口大小未知，没有占比。', tone: 'warn' }
      : ring.overflow
        ? { text: '已用超过窗口容量，圆环按满格画。', tone: 'warn' }
        : null

  return (
    <section
      ref={panelRef}
      id={id}
      role="dialog"
      aria-label="上下文使用"
      className="chat-context-usage-panel"
      data-status={status}
      style={style}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
    >
      <header className="chat-context-usage-head">
        <span className="chat-context-usage-title">上下文</span>
        <span className="chat-context-usage-capacity">{capacityLabel(ring)}</span>
      </header>
      <div
        className="chat-context-usage-bar"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={ring.pct == null ? undefined : Math.min(100, Math.round(ring.pct))}
        aria-valuetext={ring.pct == null ? (windowNote?.text ?? '') : formatPct(ring.pct)}
        data-state={ring.state}
      >
        <span
          className={`chat-context-usage-fill ${levelClass}`.trim()}
          style={{ width: `${ring.fillPct}%` }}
        />
      </div>
      {windowNote ? (
        <p className="chat-context-usage-note" data-tone={windowNote.tone}>
          {windowNote.text}
        </p>
      ) : null}
      <dl className="chat-context-usage-facts">
        {facts.map((fact) => (
          <div key={fact.key} className="chat-context-usage-fact">
            <dt>{fact.label}</dt>
            <dd>
              <span
                className={
                  fact.key === 'used'
                    ? `chat-context-usage-used ${tokenClass}`.trim()
                    : 'chat-context-usage-value'
                }
              >
                {fact.value}
              </span>
              {fact.hint ? <small className="chat-context-usage-hint">{fact.hint}</small> : null}
            </dd>
          </div>
        ))}
      </dl>
      {status === 'none' ? (
        <p className="chat-context-usage-note">没有会话 id，读不到存档。</p>
      ) : null}
      {status === 'error' ? (
        // 卡片只留一行，错误原文挂在 title 上；打开卡片就会重读，所以不用在这里放重试按钮。
        <p className="chat-context-usage-note" data-tone="warn" title={error || undefined}>
          读不到上下文分析，重开卡片会重试。
        </p>
      ) : null}
      {!view && (status === 'idle' || status === 'loading') ? (
        <p className="chat-context-usage-note">正在读取上下文分析…</p>
      ) : null}
      {view ? <EstimateSection view={view} /> : null}
      {view ? <ToolSchemaSection view={view} /> : null}
      {onOpenDetail ? (
        <button type="button" className="chat-context-usage-detail" onClick={onOpenDetail}>
          查看详细分析
        </button>
      ) : null}
    </section>
  )
}

/**
 * 圆环触发件。
 *
 * props：
 * - `sessionId`：读存档分析用；空值时不请求，卡片如实写「读不到」。
 * - `usedTokens` / `windowSize`：最近一次请求的用量与窗口（宿主现有口径）。
 * - `cachedPct`：缓存命中百分比；`null` 表示快照没记录（0 是真的 0%）。
 * - `tokenClass` / `ctxClass`：宿主按旧阈值算好的高亮类，原样贴到圆环 / 数值上，
 *   CSS 不给这些节点声明 `color`，所以不会被这里的样式盖掉。
 * - `onOpenDetail`：点击 / Enter / Space 打开详细分析（本组件不自己弹窗）。触屏上这一跳
 *   落在摘要卡底部的按钮上，见下面 `useNoHover` 的说明。
 */
export const ChatContextUsage = memo(function ChatContextUsage({
  sessionId,
  usedTokens,
  windowSize,
  cachedPct = null,
  tokenClass = '',
  ctxClass = '',
  onOpenDetail,
  className = ''
}) {
  const panelId = useId()
  const anchorRef = useRef(null)
  const panelRef = useRef(null)
  const timers = useRef({ open: 0, close: 0 })
  const hovered = useRef(false)
  // 键盘聚焦（`:focus-visible`）打开的卡片不跟鼠标走：焦点还在圆环上就一直开着。
  // 鼠标点按过后按钮同样拿到焦点，但那种情况不能算——否则指针移开卡片再也关不掉。
  const keyboardFocus = useRef(false)
  // 只留展示投影（分类行那种标量），不把整份分析（含 `items`）挂在后台。
  const cache = useRef({ sessionId: '', view: null })
  const [open, setOpen] = useState(false)
  const [layout, setLayout] = useState(null)
  const [record, setRecord] = useState({ sessionId: '', status: 'idle', view: null, error: '' })
  const noHover = useNoHover()

  const clearTimers = useCallback(() => {
    window.clearTimeout(timers.current.open)
    window.clearTimeout(timers.current.close)
    timers.current.open = 0
    timers.current.close = 0
  }, [])

  const show = useCallback(() => {
    const anchor = anchorRef.current
    if (!anchor) return
    const bounds = anchor.getBoundingClientRect()
    const next = tooltipLayout({
      anchorRect: bounds,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight
    })
    if (!next) return
    // Align the card's right edge with the ring. Its natural width is narrower
    // than a text tooltip, so clamping the left edge using the tooltip width creates a gap.
    const maxWidth = Math.min(PANEL_MAX_WIDTH, window.innerWidth - TOOLTIP_MARGIN * 2)
    const right = Math.min(window.innerWidth - maxWidth - TOOLTIP_MARGIN,
      Math.max(TOOLTIP_MARGIN, window.innerWidth - bounds.right))
    setLayout({ ...next, right, maxWidth })
    setOpen(true)
  }, [])

  const hide = useCallback(() => {
    clearTimers()
    setOpen(false)
    setLayout(null)
  }, [clearTimers])

  const scheduleShow = useCallback(() => {
    clearTimers()
    timers.current.open = window.setTimeout(show, TOOLTIP_OPEN_DELAY_MS)
  }, [clearTimers, show])

  // 收起前再看一眼：指针还在圆环上、或键盘焦点还在圆环 / 卡片里就不收。
  const scheduleHide = useCallback(() => {
    // 触屏没有「指针离开」这回事——点按之后 pointerleave 紧跟着就来，照收就等于卡片
    // 一闪就没了。触屏上的收起只有三条路：再点一次圆环、点卡片外面、Esc。
    if (noHover) return
    clearTimers()
    timers.current.close = window.setTimeout(() => {
      timers.current.close = 0
      if (hovered.current || keyboardFocus.current) return
      const active = document.activeElement
      if (panelRef.current?.contains(active)) return
      setOpen(false)
      setLayout(null)
    }, TOOLTIP_CLOSE_DELAY_MS)
  }, [clearTimers, noHover])

  useEffect(() => () => clearTimers(), [clearTimers])

  // 打开期间：Esc、点别处、改窗口大小都收起。卡片锚在状态行上，对话区滚动不影响它。
  useEffect(() => {
    if (!open) return undefined
    const onPointerDown = (event) => {
      if (panelRef.current?.contains(event.target)) return
      if (anchorRef.current?.contains(event.target)) return
      hide()
    }
    const onKeyDown = (event) => {
      if (event.key !== 'Escape' || event.isComposing) return
      // 卡片开着时 Esc 只收卡片：提问卡的 Escape 挂在 window 上、且先看 `defaultPrevented`，
      // 这里在 document 捕获阶段把这次按键吃掉，免得顺手把正等着回答的提问取消掉。
      event.preventDefault()
      event.stopPropagation()
      hide()
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('resize', hide)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('resize', hide)
    }
  }, [open, hide])

  // 每次打开都重读存档：跑完一轮或压缩过之后，快照换了，上一份结果不能一直顶着。
  // 读的同时先把上一次的投影显示着（卡片不闪空白），读到就替换；切会话按 sessionId
  // 认领结果，旧会话晚到的响应不会盖到新会话上。
  useEffect(() => {
    if (!open || !sessionId) return undefined
    let alive = true
    const previous = cache.current.sessionId === sessionId ? cache.current.view : null
    setRecord({ sessionId, status: previous ? 'refreshing' : 'loading', view: previous, error: '' })
    let request
    try {
      request = readSessionContextAnalysis(sessionId)
    } catch (loadError) {
      request = Promise.reject(loadError)
    }
    request
      .then((analysis) => {
        if (!alive) return
        const view = contextEstimate(analysis)
        cache.current = { sessionId, view }
        setRecord({ sessionId, status: 'ready', view, error: '' })
      })
      .catch((loadError) => {
        if (!alive) return
        setRecord({
          sessionId,
          status: 'error',
          view: previous,
          error: loadError?.message || '读取失败'
        })
      })
    return () => {
      alive = false
    }
  }, [open, sessionId])

  const data = sessionId
    ? record.sessionId === sessionId
      ? record
      : { sessionId, status: 'idle', view: null, error: '' }
    : { sessionId: '', status: 'none', view: null, error: '' }
  const ring = usageRing({ usedTokens, windowSize })
  const levelClass = ctxClass || tokenClass

  const panelStyle = layout
    ? {
        right: layout.right,
        minWidth: Math.min(layout.maxWidth, PANEL_MIN_WIDTH),
        maxWidth: Math.min(layout.maxWidth, PANEL_MAX_WIDTH),
        maxHeight: layout.maxHeight,
        ...(layout.top != null ? { top: layout.top } : { bottom: layout.bottom })
      }
    : undefined

  const panel =
    open && layout
      ? createPortal(
          <ChatContextUsagePanel
            id={panelId}
            style={panelStyle}
            panelRef={panelRef}
            usedTokens={usedTokens}
            windowSize={windowSize}
            cachedPct={cachedPct}
            tokenClass={tokenClass}
            ctxClass={ctxClass}
            view={data.view}
            status={data.status}
            error={data.error}
            onOpenDetail={noHover && onOpenDetail ? () => { hide(); onOpenDetail() } : undefined}
            onPointerEnter={() => {
              // 指针挪进卡片（读文字 / 选数字）不算离开；这里只取消收起倒计时。
              clearTimers()
            }}
            onPointerLeave={() => {
              hovered.current = false
              scheduleHide()
            }}
          />,
          document.body
        )
      : null

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        className={`chat-context-usage ${className}`.trim()}
        data-state={ring.state}
        aria-label={ringAriaLabel(ring)}
        aria-haspopup={noHover || onOpenDetail ? 'dialog' : undefined}
        aria-expanded={noHover ? open : undefined}
        aria-controls={open ? panelId : undefined}
        aria-describedby={open ? panelId : undefined}
        title={
          onOpenDetail
            ? noHover
              ? '上下文使用：点一下看摘要，详细分析在卡片底部'
              : '上下文使用：点击查看详细分析'
            : '上下文使用'
        }
        onPointerEnter={(event) => {
          if (event.pointerType === 'touch' || event.buttons) return
          hovered.current = true
          scheduleShow()
        }}
        onPointerLeave={() => {
          hovered.current = false
          scheduleHide()
        }}
        onPointerDown={() => {
          keyboardFocus.current = false
        }}
        onFocus={(event) => {
          // 鼠标点按不算「看数字」：只在键盘聚焦（:focus-visible）时展开，且不再等悬停延迟。
          if (!event.target?.matches?.(':focus-visible')) return
          keyboardFocus.current = true
          clearTimers()
          show()
        }}
        onBlur={() => {
          keyboardFocus.current = false
          scheduleHide()
        }}
        onClick={(event) => {
          // 触屏：点一下给摘要卡（再点一下收起），详细分析从卡片底部走。
          if (noHover && (event.detail > 0 || !onOpenDetail)) {
            if (open) hide()
            else show()
            return
          }
          hide()
          onOpenDetail?.()
        }}
      >
        <Ring ring={ring} levelClass={levelClass} />
      </button>
      {panel}
    </>
  )
})
