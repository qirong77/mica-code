import { Suspense } from 'react'
import { lazyView } from '../lazy-view'

let chartsPromise

// Share the import between the visible-entry preload and all chart slots.
export function preloadUsageCharts() {
  return (chartsPromise ??= import('./usage-charts').catch((error) => {
    // Let lazyView's local retry request the module again after a failed preload.
    chartsPromise = undefined
    throw error
  }))
}

const LazyPieChart = lazyView(preloadUsageCharts, 'PieChart')
const LazyTrendChart = lazyView(preloadUsageCharts, 'TrendChart')

function ChartSlot({ kind, label, children }) {
  // Keep the same footprint during loading and on the local error UI.
  return (
    <div className={`stats-chart-slot stats-slot-${kind}`}>
      <Suspense
        fallback={
          <div className={`stats-chart stats-chart-${kind}`}>
            <span className="sr-only" role="status">
              {label}
            </span>
          </div>
        }
      >
        {children}
      </Suspense>
    </div>
  )
}

export function PieChart({ kind, label, ...props }) {
  return (
    <ChartSlot kind={kind} label={`正在加载${label}…`}>
      <LazyPieChart kind={kind} {...props} />
    </ChartSlot>
  )
}

export function TrendChart(props) {
  return (
    <ChartSlot
      kind="trend"
      label={`Daily ${props.metric === 'requests' ? 'requests' : 'tokens'} chart loading…`}
    >
      <LazyTrendChart {...props} />
    </ChartSlot>
  )
}
