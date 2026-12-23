import { useId, useState } from 'react'
import {
  IconAlertCircle,
  IconAlertTriangle,
  IconChevronRight,
  IconCircleCheck,
  IconInfoCircle,
  IconLoader2
} from '@tabler/icons-react'
import { ArcoAction } from '@mica-config-ui/web'
import Collapse from './Collapse'

// The host owns the vocabulary, glyphs and accessible names. Never use plugin
// input as a CSS class, an element name or a component constructor.
const states = {
  info: { label: '提示', icon: IconInfoCircle },
  running: { label: '进行中', icon: IconLoader2 },
  success: { label: '已完成', icon: IconCircleCheck },
  warning: { label: '提醒', icon: IconAlertTriangle },
  error: { label: '出错了', icon: IconAlertCircle }
}
export const SESSION_BLOCK_TONES = Object.freeze(Object.keys(states))

export function sessionBlockTone(status, variant) {
  for (const value of [status, variant]) {
    if (value === 'warn') return 'warning'
    if (SESSION_BLOCK_TONES.includes(value)) return value
  }
  return 'info'
}

/** Internal frame for transcript rows that own their disclosure (digest, checkpoint, retry). */
export function SessionBlockFrame({ as: Tag = 'div', className = '', tone, ...props }) {
  return (
    <Tag
      {...props}
      className={`${className} chat-block`.trim()}
      data-tone={sessionBlockTone(tone)}
    />
  )
}

function SessionBlockDetails({ children }) {
  const [open, setOpen] = useState(false)
  const id = useId()
  return (
    <>
      <ArcoAction
        className="chat-brief-toggle mica-arco-row"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen((value) => !value)}
      >
        <IconChevronRight size={13} className="transition-transform" aria-hidden="true" />
        <span>{open ? '收起详情' : '查看详情'}</span>
      </ArcoAction>
      <Collapse open={open}>
        <div id={id} className="chat-brief-details">
          {children}
        </div>
      </Collapse>
    </>
  )
}

/** Host-only slots: callers with specialized content can keep native controls and path links. */
export function SessionBlock({
  tone,
  title,
  icon,
  iconLabel,
  className = '',
  children,
  details,
  action,
  ...props
}) {
  const resolved = sessionBlockTone(tone)
  const state = states[resolved]
  const Icon = resolved === 'running' ? state.icon : icon || state.icon
  const showStatus = title && resolved !== 'info' && title !== state.label
  const label = iconLabel ?? (showStatus || title === state.label ? undefined : state.label)
  return (
    <SessionBlockFrame {...props} className={`chat-notice ${className}`.trim()} tone={resolved}>
      <Icon
        className="chat-notice-icon"
        size={16}
        aria-label={label}
        aria-hidden={label ? undefined : true}
      />
      <div className="chat-notice-body">
        {title && (
          <div className="chat-notice-title">
            <strong>{title}</strong>
            {showStatus && <span className="chat-notice-status">{state.label}</span>}
          </div>
        )}
        {children}
        {details && <SessionBlockDetails>{details}</SessionBlockDetails>}
      </div>
      {action}
    </SessionBlockFrame>
  )
}

/** The text-only contract shared by persisted notices and api.ui.SessionBlock. */
export function SessionReceipt({ title, tone, text, details, renderText }) {
  const heading = typeof title === 'string' ? title.trim() : ''
  const preview = typeof text === 'string' ? text.trim() : ''
  const full = typeof details === 'string' && details.trim() ? details.trim() : preview
  if (!full && !heading) return null
  // Keep pasted logs from filling the transcript even when a plugin omits displayContent.
  const source = preview || full
  const long = source.length > 240 || source.split('\n', 5).length > 4
  const summary = long ? `${source.match(/^[^\r\n]{1,160}/u)?.[0] || ''}…` : source
  const content = (value) => (
    <span className="chat-notice-text">{renderText ? renderText(value) : value}</span>
  )
  return (
    <SessionBlock
      title={heading}
      tone={tone}
      details={full && full !== summary ? content(full) : null}
    >
      {summary && content(summary)}
    </SessionBlock>
  )
}
