import { useId } from 'react'
import Card from '@arco-design/web-react/es/Card'
import './stats.css'

export function StatsPanel({ title, extra, children, className = '' }) {
  return (
    <Card
      className={`stats-panel${className ? ` ${className}` : ''}`}
      size="small"
      title={title}
      extra={typeof extra === 'string' ? <span className="stats-meta">{extra}</span> : extra}
    >
      {children}
    </Card>
  )
}

// 明细直接排在页面上，表头和数据行共用页面的左右边界。
export function StatsSection({ ref, title, summary, actions, children, className = '' }) {
  const heading = useId()
  return (
    <section ref={ref} aria-labelledby={heading} className={`stats-section ${className}`.trim()}>
      <header className="stats-section-header">
        <h2 id={heading}>{title}</h2>
        {summary && <span className="stats-meta">{summary}</span>}
        {actions && <div className="stats-section-actions">{actions}</div>}
      </header>
      {children}
    </section>
  )
}
