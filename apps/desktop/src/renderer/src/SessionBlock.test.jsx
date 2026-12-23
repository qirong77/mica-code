import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { historyMessages, MessageRowView } from './ChatView'
import { PluginSessionBlock } from './PluginUiViews'
import { noticeFromEvent, restoreChatNotices } from './chat-notices'
import { SESSION_BLOCK_TONES } from './SessionBlock'

const row = (message) => renderToStaticMarkup(<MessageRowView message={message} />)

describe('插件回执在主会话和插件界面使用相同的展示规则', () => {
  test('五种状态均由宿主提供图标、可读标签和颜色', () => {
    expect(SESSION_BLOCK_TONES).toEqual(['info', 'running', 'success', 'warning', 'error'])
    for (const status of SESSION_BLOCK_TONES) {
      const plugin = renderToStaticMarkup(
        <PluginSessionBlock tone={status}>同步</PluginSessionBlock>
      )
      const notice = row({ kind: 'notice', status, text: '同步' })
      expect(plugin).toBe(notice)
      expect(plugin).toContain(`data-tone="${status}"`)
      expect(plugin).toContain('chat-notice-icon')
      expect(plugin).toContain('aria-label=')
    }
  })

  test('页面组件不把样式、图标、DOM 属性和自定义渲染函数透传给宿主', () => {
    const html = renderToStaticMarkup(
      <PluginSessionBlock
        tone="constructor"
        title="检查结果"
        className="custom"
        data-tone="error"
        style={{ color: 'red' }}
        icon={() => <b>custom</b>}
        renderText={() => 'custom'}
      >
        {'<b>OK</b>'}
      </PluginSessionBlock>
    )
    expect(html).toContain('data-tone="info"')
    expect(html).toContain('&lt;b&gt;OK&lt;/b&gt;')
    expect(html).not.toContain('custom')
    expect(html).not.toContain('color:red')
    expect(row({ kind: 'notice', variant: 'bad injected', text: 'test' })).not.toContain('injected')
  })

  test('同一插件回执实时、恢复、重放一致，短结论先显示，详情按需挂载', () => {
    const event = {
      type: 'notice',
      noticeIndex: 0,
      command: 'review:auth:1',
      title: '子代理核对',
      status: 'success',
      text: '3 个场景通过',
      fullText: '详细过程'
    }
    const live = noticeFromEvent(event, 'n')
    const history = historyMessages([{ role: 'notice', ...event }], 's')
    const pending = { ...live, text: '正在核对', status: 'running', fullText: undefined }
    const replay = restoreChatNotices([pending], [], [event, event])
    expect(replay).toHaveLength(1)
    expect(replay[0].id).toBe('n')
    const html = row(live)
    expect(row(history[0])).toBe(html)
    expect(row(replay[0])).toBe(html)
    expect(html).toContain('子代理核对')
    expect(html).toContain('3 个场景通过')
    expect(html).toContain('已完成')
    expect(html).toContain('aria-expanded="false"')
    expect(html).not.toContain('review:auth:1')
    expect(html).not.toContain('详细过程')
    const [plain] = restoreChatNotices(
      replay,
      [],
      [{ ...event, title: undefined, fullText: undefined }]
    )
    expect(row(plain)).not.toContain('子代理核对')
    expect(row(plain)).not.toContain('查看详情')
  })

  test('长日志自动折叠，空白或重复详情不生成多余按钮', () => {
    for (const text of ['1\n2\n3\n4\n5', 'a'.repeat(300)]) {
      const html = row({ kind: 'notice', text })
      expect(html).toContain('查看详情')
      expect(html).toContain('…')
    }
    for (const fullText of ['', '  ', '相同']) {
      expect(row({ kind: 'notice', text: '相同', fullText })).not.toContain('查看详情')
    }
  })

  test('相同子代理文案不改变消息身份，工具和模型回复不额外插入状态行', () => {
    const text = '子代理核对：三个场景通过'
    expect(row({ kind: 'notice', text })).toContain('chat-block')
    expect(row({ kind: 'message', role: 'assistant', text })).not.toContain('chat-block')
    expect(row({ kind: 'message', role: 'user', text })).not.toContain('chat-block')
    expect(row({ kind: 'tool', tool: { tool: 'subagent_drive' } })).toBe('')
  })
})
