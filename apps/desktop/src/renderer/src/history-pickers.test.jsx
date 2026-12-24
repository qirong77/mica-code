import { expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ChatPromptTimeline } from './ChatPromptTimeline'
import { SessionQuickOpen } from './SessionQuickOpen'

test('触屏手柄只呈现五个采样点，桌面轨道按轮次渲染且顶部不挂图标', () => {
  const prompts = Array.from({ length: 120 }, (_, index) => ({
    id: `p${index}`,
    text: `提问 ${index}`
  }))
  const markup = renderToStaticMarkup(
    createElement(ChatPromptTimeline, { prompts, hasOlder: true, listRef: { current: null } })
  )
  const handle = markup.match(/<button\b[^>]*aria-expanded="false"[^>]*>(.*?)<\/button>/s)?.[1]
  expect(handle?.match(/<span\b/g)).toHaveLength(5)
  expect(handle?.match(/class="chat-prompt-tick"/g)).toHaveLength(5)
  expect(markup.slice(0, markup.indexOf('chat-prompt-panel'))).not.toContain('<svg')
  expect(markup).toContain('class="chat-prompt-step"')
  expect(markup).not.toContain('role="tooltip"')
  expect(markup).toContain('加载更早的提问')
  // 完整列表的头部常驻：筛选框与总条数，收起时也在隐藏面板里渲染。
  expect(markup).toContain('120 条')
  expect(markup).toContain('筛选提问')
})

test('快速打开保留标题、完整目录提示、状态名称和活动选项', () => {
  const title = '需要保留完整的标题'.repeat(15)
  const sessions = [{ id: 's1', title, cwd: '/work/history/pickers', awaiting: true }]
  const markup = renderToStaticMarkup(createElement(SessionQuickOpen, { sessions }))
  expect(markup).toContain(`title="${title}"`)
  expect(markup).toContain('title="/work/history/pickers"')
  expect(markup).toContain('aria-label="正在等你做一个选择"')
  expect(markup).toContain('aria-selected="true"')
  const activeId = markup.match(/aria-activedescendant="([^"]+)"/)?.[1]
  expect(markup).toContain(`id="${activeId}" role="option"`)
})

test('首次使用快速打开时说明没有会话', () => {
  const markup = renderToStaticMarkup(createElement(SessionQuickOpen, { sessions: [] }))
  expect(markup).toContain('role="status">还没有可打开的会话')
  expect(markup).not.toContain('aria-activedescendant')
})
