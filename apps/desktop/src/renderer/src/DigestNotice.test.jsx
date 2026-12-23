import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { createElement } from '../../../../../node_modules/react/index.js'
import { renderToStaticMarkup } from '../../../../../node_modules/react-dom/server.node.js'
import { ArcoAction, CollapsiblePanel } from '@mica-config-ui/web'
import { DigestNotice, DigestNoticeContentView } from './DigestNotice'

const source = (path) => readFileSync(new URL(path, import.meta.url), 'utf8')

describe('DigestNotice', () => {
  test('delegates an initially open summary to the shared Arco collapse adapter', () => {
    const children = createElement('div', { className: 'chat-markdown' }, 'Summary')
    const tree = DigestNotice({ children })
    expect(renderToStaticMarkup(tree)).toMatch(/^<section [^>]*class="chat-digest-notice chat-block"/)
    expect(tree.props['aria-label']).toBe('长回复摘要')
    const panel = tree.props.children
    expect(panel.type).toBe(CollapsiblePanel)
    expect(panel.props.defaultOpen).toBe(true)
    expect(renderToStaticMarkup(panel.props.title)).toContain('长回复摘要')
    expect(panel.props.children).toBe(children)
    expect(panel.props.meta.props.children).toBe('自动整理')
  })

  test('renders a focusable expanded Arco header and preserves rich children', () => {
    const html = renderToStaticMarkup(
      createElement(
        DigestNotice,
        null,
        createElement(
          'div',
          { className: 'chat-markdown' },
          createElement('strong', null, 'Decision'),
          createElement('code', null, '/example/a/long/path/to/summary.jsx'),
          createElement('a', { href: '/example/file.jsx' }, 'Open file')
        )
      )
    )
    expect(html.match(/class="arco-collapse arco-collapse-border collapsible-card"/g)).toHaveLength(
      1
    )
    expect(html).toContain('arco-collapse-item-active')
    expect(html).toContain('role="button"')
    expect(html).toContain('aria-expanded="true"')
    expect(html).toContain('tabindex="0"')
    expect(html).toContain('arco-collapse-item-content-expanded')
    expect(html).toContain('<strong>Decision</strong>')
    expect(html).toContain('<code>/example/a/long/path/to/summary.jsx</code>')
    expect(html).toContain('<a href="/example/file.jsx">Open file</a>')
    expect(html.match(/长回复摘要/g)).toHaveLength(2)
    expect(html.match(/自动整理/g)).toHaveLength(1)
    for (const legacy of [
      'chat-digest-card',
      'chat-digest-mark',
      'chat-digest-head',
      'chat-digest-body'
    ]) {
      expect(html).not.toContain(legacy)
    }
  })

  test('keeps the original Markdown renderer in the existing notice branch', () => {
    const chat = source('./ChatView.jsx')
    expect(chat).toContain("import { DigestNotice, DigestNoticeContent } from './DigestNotice'")
    expect(chat).toMatch(/<DigestNotice status=\{message\.status\}>\s*<DigestNoticeContent/)
    expect(chat).toContain('fullText={message.fullText}')
    expect(chat).toContain('renderMarkdown={(text) => <Markdown text={text} onOpenFile={onOpenFile} />}')
    expect(chat).not.toContain('function DigestNotice(')
  })

  test('shows the short version initially and toggles the full-text action', () => {
    let expanded = false
    const props = {
      text: 'Short…', fullText: 'Full **summary**',
      renderMarkdown: (text) => createElement('div', { className: 'chat-markdown' }, text),
      onToggle: () => { expanded = !expanded }
    }
    expect(source('./DigestNotice.jsx')).toContain('useState(false)')
    const initial = renderToStaticMarkup(DigestNoticeContentView({ ...props, expanded }))
    expect(initial).toContain('Short…')
    expect(initial).toContain('展开全文')
    expect(initial).not.toContain('Full **summary**')
    let view = DigestNoticeContentView({ ...props, expanded })
    expect(view.props.children[1].props.className).toBe('chat-digest-more')
    expect(view.props.children[1].props.children.type).toBe(ArcoAction)
    view.props.children[1].props.children.props.onClick()
    view = DigestNoticeContentView({ ...props, expanded })
    expect(renderToStaticMarkup(view)).toContain('Full **summary**')
    expect(renderToStaticMarkup(view)).toContain('收起全文')
    view.props.children[1].props.children.props.onClick()
    expect(renderToStaticMarkup(DigestNoticeContentView({ ...props, expanded }))).toContain('Short…')
  })

  test('does not offer expansion for a missing or identical full text', () => {
    for (const fullText of [undefined, '', '  ', 'Same']) {
      const html = renderToStaticMarkup(DigestNoticeContentView({
        text: 'Same', fullText, expanded: false, renderMarkdown: (text) => createElement('div', null, text)
      }))
      expect(html).toContain('Same')
      expect(html).not.toContain('展开全文')
    }
  })

  test('keeps one busy status and its rail without a placeholder or disclosure', () => {
    const html = renderToStaticMarkup(<DigestNotice status="running">Not ready</DigestNotice>)
    expect(html).toContain('chat-digest-notice chat-block')
    expect(html).toContain('data-tone="running"')
    expect(html).toContain('aria-busy="true"')
    expect(html).toContain('role="status"')
    expect(html).toContain('正在整理长回复摘要…')
    expect(html).toContain('animate-spin')
    expect(html).not.toContain('Not ready')
    expect(html).not.toContain('aria-expanded')
  })

  test('keeps the rail and readable content when the summary finishes or fails', () => {
    for (const status of ['info', 'success', 'warning', 'error']) {
      const failed = status === 'warning' || status === 'error'
      const html = renderToStaticMarkup(<DigestNotice status={status}>Result</DigestNotice>)
      expect(html).toContain('chat-digest-notice chat-block')
      expect(html).toContain(`data-tone="${failed ? 'warning' : 'info'}"`)
      expect(html).toContain('aria-busy="false"')
      expect(html).toContain('aria-expanded="true"')
      expect(html).not.toContain('animate-spin')
      expect(html).not.toContain('chat-digest-pending')
      expect(html).toContain(failed ? '未生成' : '自动整理')
      expect(html).toContain('Result')
    }
  })

  test('keeps chat typography, long inline code wrapping and motion preferences', () => {
    const css = source('../assets/app.css')
    const chat = source('../assets/main-chat.css')
    expect(chat).toMatch(/\.chat-digest-notice \.chat-markdown,[^{]+\{[^}]*var\(--chat-text-size\)\/1\.65 var\(--reading-font\)/)
    expect(css).toMatch(/\.chat-digest-notice \.chat-markdown code[^}]*overflow-wrap: anywhere[^}]*white-space: normal/)
    expect(css).toContain('prefers-reduced-motion: reduce')
    expect(css).toContain('animation-iteration-count: 1 !important')
    expect(css + chat).not.toMatch(/\.chat-digest-pending[^}]*chat-dot-breathe/)
  })
})
