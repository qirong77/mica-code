import { createPortal } from 'react-dom'
import { ArcoAction } from '@mica-config-ui/web'
import { IconX } from '@tabler/icons-react'
import { CHAT_MOBILE_QUERY, useIsMobile } from './hooks'
import { useQuickPickAnchor, useQuickPickCaretAnchor } from './quick-pick-anchor'
import { beginSheetDrag } from './sheet-drag'

/** Completion stays non-modal so typing continues in the composer. */
export function QuickPickDialog({
  title, icon, headerExtra, anchorRef, fallbackRef, align = 'start', onBackdrop,
  zIndex = 10000, portal = false, className = '', style, children, panelRef,
  onMobileClose, caretRect = null, caretFollow = null, ...props
}) {
  // 移动端不用锚点定位：这些从输入框上方按钮长出来的选择器统一收成底部面板，
  // 跟着可见视口（软键盘上沿）走，和模型选择面板保持同一套位置规则。
  const sheet = useIsMobile(CHAT_MOBILE_QUERY)
  // 光标位置优先（输入框里的 `/`、`@` 补全贴着光标）；拿不到光标时才退回按钮 / 底栏锚点。
  const caret = useQuickPickCaretAnchor(caretRect, {
    align,
    enabled: !sheet && typeof caretRect === 'function',
    follow: caretFollow
  })
  const anchor = useQuickPickAnchor(anchorRef, { align, enabled: !sheet && !caret && !!anchorRef })
  const fallback = useQuickPickAnchor(fallbackRef, {
    align,
    enabled: !sheet && !caret && !anchor && !!fallbackRef
  })
  const position = sheet ? null : caret || anchor || fallback
  const panel = (
    <section
      ref={panelRef}
      role="dialog" aria-label={title} aria-modal={onBackdrop ? true : undefined}
      {...props}
      data-mobile={sheet || undefined}
      className={`quick-pick-dialog mica-picker-surface ${className}`.trim()}
      style={{ ...position, ...style }}
    >
      <header
        className="quick-pick-heading"
        onPointerDown={sheet ? (event) => beginSheetDrag(event, onMobileClose || onBackdrop) : undefined}
      >
        <span className="quick-pick-title">{icon}{title}</span>
        {headerExtra}
        {sheet && (onBackdrop || onMobileClose) ? (
          <ArcoAction
            iconOnly
            className="quick-pick-close"
            aria-label="关闭"
            title="关闭"
            onClick={onMobileClose || onBackdrop}
          >
            <IconX size={18} aria-hidden="true" />
          </ArcoAction>
        ) : null}
      </header>
      {children}
    </section>
  )
  const content = onBackdrop ? (
    <div
      className={`quick-pick-overlay${position ? ' is-anchored' : ''}${sheet ? ' is-mobile-sheet' : ''}`}
      style={{ zIndex }}
      onClick={(event) => event.target === event.currentTarget && onBackdrop()}>
      {panel}
    </div>
  ) : panel
  return portal || sheet ? createPortal(content, document.body) : content
}
