import { createPortal } from 'react-dom'
import { useQuickPickAnchor } from './quick-pick-anchor'

/** Completion stays non-modal so typing continues in the composer. */
export function QuickPickDialog({
  title, icon, headerExtra, anchorRef, fallbackRef, align = 'start', onBackdrop,
  zIndex = 10000, portal = false, className = '', style, children, panelRef, ...props
}) {
  const anchor = useQuickPickAnchor(anchorRef, { align })
  const fallback = useQuickPickAnchor(fallbackRef, { align, enabled: !!fallbackRef && !anchor })
  const position = anchor || fallback
  const panel = (
    <section
      ref={panelRef}
      role="dialog" aria-label={title} aria-modal={onBackdrop ? true : undefined}
      {...props}
      className={`quick-pick-dialog mica-picker-surface ${className}`.trim()}
      style={{ ...position, ...style }}
    >
      <header className="quick-pick-heading">
        <span className="quick-pick-title">{icon}{title}</span>
        {headerExtra}
      </header>
      {children}
    </section>
  )
  const content = onBackdrop ? (
    <div className={`quick-pick-overlay${position ? ' is-anchored' : ''}`} style={{ zIndex }}
      onClick={(event) => event.target === event.currentTarget && onBackdrop()}>
      {panel}
    </div>
  ) : panel
  return portal ? createPortal(content, document.body) : content
}
