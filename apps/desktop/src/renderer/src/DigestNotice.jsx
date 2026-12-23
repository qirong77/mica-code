import { useState } from 'react'
import { IconAlertCircle, IconChevronDown, IconFileDescription, IconLoader2 } from '@tabler/icons-react'
import { ArcoAction, CollapsiblePanel } from '@mica-config-ui/web'
import { SessionBlockFrame } from './SessionBlock'

export function DigestNoticeContent({ text, fullText, renderMarkdown }) {
  const [expanded, setExpanded] = useState(false)
  return (
    <DigestNoticeContentView
      text={text}
      fullText={fullText}
      renderMarkdown={renderMarkdown}
      expanded={expanded}
      onToggle={() => setExpanded((value) => !value)}
    />
  )
}

export function DigestNoticeContentView({ text, fullText, renderMarkdown, expanded, onToggle }) {
  const canExpand = typeof fullText === 'string' && fullText.trim() !== '' && fullText !== text
  return (
    <>
      {renderMarkdown(canExpand && expanded ? fullText : text)}
      {canExpand && (
        <div className="chat-digest-more">
          <ArcoAction className="mica-arco-row" aria-expanded={expanded} onClick={onToggle}>
            <span>{expanded ? '收起全文' : '展开全文'}</span>
            <IconChevronDown size={13} className="transition-transform" aria-hidden="true" />
          </ArcoAction>
        </div>
      )}
    </>
  )
}

export function DigestNotice({ children, status }) {
  const running = status === 'running'
  const failed = status === 'warning' || status === 'error'
  const Icon = failed ? IconAlertCircle : IconFileDescription
  return (
    <SessionBlockFrame
      as="section"
      className="chat-digest-notice"
      data-status={status}
      tone={running ? 'running' : failed ? 'warning' : 'info'}
      aria-label="长回复摘要"
      aria-busy={running}
    >
      {running ? (
        <div className="chat-digest-pending" role="status">
          <IconLoader2 className="animate-spin" size={16} aria-hidden="true" />
          正在整理长回复摘要…
        </div>
      ) : (
        <CollapsiblePanel
          title={
            <>
              <Icon size={16} stroke={1.75} aria-hidden="true" />
              长回复摘要
            </>
          }
          meta={
            <span className="chat-digest-meta" role="status">
              {failed ? '未生成' : '自动整理'}
            </span>
          }
          defaultOpen
        >
          {children}
        </CollapsiblePanel>
      )}
    </SessionBlockFrame>
  )
}
