import {
  IconAlertCircle,
  IconChevronDown,
  IconCircleCheck,
  IconClock,
  IconLayersSubtract
} from '@tabler/icons-react'
import { PathText } from './PathToken'
import { SessionBlock, SessionBlockFrame, SessionReceipt, sessionBlockTone } from './SessionBlock'

// Plain notices support inline code and host path actions, not plugin-provided markup.
function NoticeText({ text }) {
  return text
    .split(/(`[^`\r\n]+`)/g)
    .map((part, index) =>
      index % 2 === 1 ? (
        <code key={index}>{part.slice(1, -1)}</code>
      ) : (
        <PathText key={index} text={part} />
      )
    )
}

function RetryNotice({ lines, recovered }) {
  // The host persists pending and exhausted retries with the same error variant.
  const pending = lines[0].startsWith('请求暂时失败')
  const tone = recovered ? 'success' : pending ? 'warning' : 'error'
  const Icon = recovered ? IconCircleCheck : pending ? IconClock : IconAlertCircle
  const label = (
    <>
      <Icon size={16} aria-hidden="true" />
      <span>{lines[0]}</span>
    </>
  )
  const detail = lines.slice(1).join('\n').trim()
  if (!detail) {
    return (
      <SessionBlockFrame className="chat-retry-result" tone={tone}>
        {label}
      </SessionBlockFrame>
    )
  }
  return (
    <SessionBlockFrame
      as="details"
      key={tone}
      className="chat-retry-result"
      tone={tone}
      open={tone === 'error'}
    >
      <summary>
        {label}
        <IconChevronDown size={12} aria-hidden="true" />
      </summary>
      <div className="chat-notice-text">
        <PathText text={detail} />
      </div>
    </SessionBlockFrame>
  )
}

// Existing compact command reports contain a headline, optional metrics and paragraphs.
// Other plugins should supply title and displayContent rather than imitating this format.
function CompactCommandBrief({ lines, command, tone }) {
  const [heading, ...body] = lines
  const title = heading.trim() || command
  const titleParts = title.split(' · ')
  const resultLabel = /^(结论|结果|摘要|总结)[:：]/
  const hasMetrics = body[0]?.length < 100 && body[0].includes(' · ') && !resultLabel.test(body[0])
  const metrics = hasMetrics
    ? body
        .shift()
        .split(' · ')
        .filter((part) => !titleParts.includes(part))
    : []
  const result = body.findIndex((line) => resultLabel.test(line))
  const lead = result >= 0 ? result : body.findIndex((line) => line.trim())
  const summary = body[lead] || ''
  const short = summary.length > 160
  if (!short && lead >= 0) body.splice(lead, 1)
  const details = body.join('\n').trim()
  const showCommand =
    command.startsWith('/') &&
    titleParts[0].replace(/^\//, '').toLowerCase() !== command.slice(1).toLowerCase()
  return (
    <SessionBlock
      className="chat-command-brief"
      tone={tone}
      details={details && <NoticeText text={details} />}
    >
      <div className="chat-brief-heading">
        <strong>{title}</strong>
        {showCommand && <span>{command}</span>}
        {metrics.map((metric, index) => (
          <span key={index}>{metric}</span>
        ))}
      </div>
      {summary && (
        <div className="chat-brief-summary">
          <PathText text={short ? `${summary.slice(0, 159)}…` : summary} />
        </div>
      )}
    </SessionBlock>
  )
}

/** Shared by live events and restored history. Do not infer plugin identity from its text. */
export function SessionNotice({ message }) {
  const { status, variant } = message
  const command = typeof message.command === 'string' ? message.command : ''
  const text = typeof message.text === 'string' ? message.text : ''
  const fullText = typeof message.fullText === 'string' ? message.fullText : ''
  const tone = sessionBlockTone(status, variant)
  if (command === '/retry') {
    return <RetryNotice lines={(fullText || text).split('\n')} recovered={tone === 'success'} />
  }
  const title = typeof message.title === 'string' ? message.title.trim() : ''
  if (variant === 'compact' && !title && !fullText && text.includes('\n')) {
    const lines = text.split('\n')
    if (command) return <CompactCommandBrief lines={lines} command={command} tone={tone} />
    return (
      <SessionBlock tone={tone} icon={tone === 'info' ? IconLayersSubtract : undefined}>
        <span className="chat-notice-summary">{lines[0]}</span>
        <span className="chat-notice-text">
          <PathText text={lines.slice(1).join('\n')} />
        </span>
      </SessionBlock>
    )
  }
  // A command is an update key. Only user-facing slash commands double as a fallback title.
  const slashTitle = command.startsWith('/') && command !== '/error' ? command : ''
  return (
    <SessionReceipt
      title={title || slashTitle}
      tone={tone}
      text={text}
      details={fullText}
      renderText={(value) => <NoticeText text={value} />}
    />
  )
}
