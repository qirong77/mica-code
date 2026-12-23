export const METRIC_OPTIONS = [
  { value: 'tokens', label: 'Tokens' },
  { value: 'requests', label: '请求' }
]

export function tokensShort(value) {
  if (!Number.isFinite(value) || value <= 0) return '0'
  if (value >= 1e9) return `${Number((value / 1e9).toFixed(2))}B`
  if (value >= 1e6) return `${Number((value / 1e6).toFixed(2))}M`
  if (value >= 1e3) return `${Number((value / 1e3).toFixed(1))}K`
  return String(Math.round(value))
}

export function percentage(value, total) {
  if (total <= 0) return '—'
  const percent = (value / total) * 100
  return percent > 0 && percent < 0.05 ? '<0.1%' : `${percent.toFixed(1)}%`
}
