import type { contextSourceRows } from '../contextView.js';
import './context-source-list.css';

export function ContextSourceList({
  rows,
  detailed = false,
}: {
  rows: ReturnType<typeof contextSourceRows>;
  detailed?: boolean;
}) {
  return (
    <ul
      className="context-source-list"
      data-detailed={detailed || undefined}
      role="list"
      aria-label="各分类的上下文占用，按估算 tokens 从多到少"
    >
      {rows.map((row) => (
        <li key={row.key} className="mica-picker-row context-source-row">
          {row.tokens > 0 && <span className="context-source-bar" aria-hidden="true" style={{ width: `${row.sharePct}%` }} />}
          <span className="mica-picker-label context-source-label" title={row.label}>
            {row.label}
          </span>
          {detailed ? <span className="mica-picker-meta">{row.count != null ? `${row.count} 条` : '—'}</span> : null}
          <span className="context-source-value" title={`估算 ${row.tokens.toLocaleString()} tokens`}>
            {detailed ? `~${row.tokens.toLocaleString()}` : row.tokensLabel}
          </span>
          <span className="mica-picker-meta">{row.shareLabel}</span>
        </li>
      ))}
    </ul>
  );
}
