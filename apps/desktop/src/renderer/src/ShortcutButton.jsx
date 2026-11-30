import { ArcoAction, PluginIcon } from '@mica-config-ui/web'
import { quickbarButtonLook } from './plugin-panels'

export function ShortcutButton({
  shortcut,
  panelLabel = '',
  active = false,
  loading = false,
  hasMenu = Boolean(shortcut?.items || shortcut?.menu),
  badge,
  title,
  className = '',
  ...props
}) {
  const look = quickbarButtonLook(shortcut, { active, busy: loading, panelLabel })

  return (
    <ArcoAction
      type="button"
      tone={look.tone}
      iconOnly={look.iconOnly}
      title={title ?? look.title}
      aria-label={look.ariaLabel}
      aria-pressed={shortcut?.section ? active : undefined}
      aria-haspopup={hasMenu ? 'menu' : undefined}
      aria-busy={loading || undefined}
      {...props}
      className={`${look.className} ${className}`.trim()}
    >
      {look.icon && <PluginIcon name={look.icon} size={15} />}
      {!look.iconOnly && <span className="chat-plugin-quickbar-label">{look.label}</span>}
      {loading && <span aria-label="执行中">{'\u2026'}</span>}
      {badge && <span className="chat-plugin-quickbar-badge">{badge}</span>}
      {hasMenu && (
        <span className="chat-plugin-quickbar-caret" aria-hidden="true">
          {'\u25be'}
        </span>
      )}
    </ArcoAction>
  )
}
