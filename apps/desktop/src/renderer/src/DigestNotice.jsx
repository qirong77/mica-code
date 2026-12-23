import { useState } from 'react'
import { Button, CollapsiblePanel } from '@mica-config-ui/web'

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
  const canExpand = typeof fullText === 'string' && fullText !== text
  return (
    <>
      {renderMarkdown(canExpand && expanded ? fullText : text)}
      {/* 摘要正文是块级 Markdown，收起态最后一行不会是行内文本，按钮必然落在新的一行：
         那就让它整行居中，读起来是「继续读」的落点，而不是靠左挂着一个右边拖长空白的
         孤零零按钮。展开后同一位置变「收起」，按钮不挪位。 */}
      {canExpand && (
        <div className="chat-digest-more">
          <Button size="compact" variant="ghost" aria-expanded={expanded} onClick={onToggle}>
            {expanded ? '收起' : '展开全文'}
          </Button>
        </div>
      )}
    </>
  )
}

export function DigestNotice({ children, status }) {
  const running = status === 'running'
  const tone = running
    ? 'running'
    : status === 'warning' || status === 'error'
      ? 'warning'
      : 'info'
  return (
    <section
      className="chat-digest-notice chat-block"
      data-status={status}
      data-tone={tone}
      aria-label="长回复摘要"
      aria-busy={running}
    >
      <CollapsiblePanel
        title="长回复摘要"
        meta={
          <span className={`chat-digest-meta${running ? ' is-running' : ''}`} role="status">
            {running
              ? '正在整理'
              : status === 'warning' || status === 'error'
                ? '未生成'
                : '自动整理'}
          </span>
        }
        defaultOpen
      >
        {running ? <p className="chat-digest-pending">正在提炼回复要点…</p> : children}
      </CollapsiblePanel>
    </section>
  )
}
