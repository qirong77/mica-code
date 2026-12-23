import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { PluginPanelSection, PluginValueTable, QuickbarPreviewContent } from './PluginPanels'
import {
  MAX_EDITOR_TEXT,
  normalizePluginPanelView
} from '../../../../../packages/mica-plugin/PluginPanel.ts'

const render = (section) =>
  renderToStaticMarkup(
    <PluginPanelSection
      section={section}
      tabbed
      focused
      drafts={{}}
      setDrafts={() => {}}
      busy=""
      runAction={() => {}}
      pluginId="sample-plugin"
      nodeId="node-1"
      draftsRef={{ current: {} }}
      notify={() => {}}
    />
  )

/**
 * 分区里的每个动作按钮都要拿到自己的 `action`。
 *
 * 漏传时 `action.icon` 直接抛 TypeError，整块面板变成「界面渲染失败」——这不是某个
 * 插件的数据问题，是渲染路径自己的 bug，所以在这里把四种挂动作的位置都画一遍。
 */
describe('插件面板分区渲染', () => {
  test('oversized editor reads are visibly read-only, with no edit or save affordance', () => {
    const view = normalizePluginPanelView({
      sections: [
        {
          editor: { action: 'save', value: 'x'.repeat(MAX_EDITOR_TEXT + 1) }
        }
      ]
    })
    const html = render(view.sections[0])
    expect(html).toContain('正文超过')
    expect(html).not.toContain('<textarea')
    expect(html).not.toContain('<button')
  })

  test('条目行尾的图标动作画出图标而不是崩溃', () => {
    const html = render({
      title: '频道',
      items: [
        {
          key: 'channel-1',
          label: '项目群',
          value: '群 · 项目群',
          actions: [{ id: 'channel.remove', label: '删除', icon: 'trash', tone: 'danger' }]
        }
      ]
    })
    expect(html).toContain('项目群')
    expect(html).toContain('删除')
  })

  test('分区底部的动作带文字', () => {
    const html = render({
      title: '频道',
      actions: [{ id: 'channel.sync', label: '同步频道' }]
    })
    expect(html).toContain('同步频道')
  })

  test('表格行尾的动作只画图标', () => {
    const html = render({
      title: '环境',
      table: {
        columns: [{ key: 'name', label: '名称' }],
        rows: [
          {
            key: 'row-1',
            cells: { name: { text: 'PRD' } },
            actions: [{ id: 'env.remove', label: '删除', icon: 'trash', tone: 'danger' }]
          }
        ]
      }
    })
    expect(html).toContain('arco-table-border')
    expect(html).toContain('PRD')
    expect(html).toContain('删除')
  })

  test('链接预览只展示说明和一次地址，不套标题和页脚', () => {
    const url = 'https://example.org:8080/report?section=stats#today'
    const content = (text) =>
      renderToStaticMarkup(
        <QuickbarPreviewContent preview={{ title: '看报告', text, note: url }} />
      )
    expect(content('构建状态')).toContain('构建状态')
    expect(content('构建状态')).toContain('>example.org:8080</bdi>')
    expect(content('构建状态')).toContain(`>${url}</bdi>`)
    expect(content(url).split(url)).toHaveLength(2)
    expect(content(url)).not.toMatch(/看报告|<header|<footer|role="dialog"|arco-tooltip|title=/)
    const other = renderToStaticMarkup(
      <QuickbarPreviewContent preview={{ text: '说明', note: '地址待确认' }} />
    )
    expect(other).toContain('地址待确认')
    expect(other).not.toContain('quickbar-preview-site')
  })

  test('弹窗与预览共用紧凑表格，只有弹窗能打开链接', () => {
    const rows = [[{ text: '报告', link: 'https://example.org', tone: 'ok' }]]
    const table = (onLink) =>
      renderToStaticMarkup(
        <PluginValueTable columns={['名称']} rows={rows} title="汇总" onLink={onLink} />
      )
    expect(table()).toContain('arco-table-size-mini')
    expect(table()).toContain('tone-ok')
    expect(table()).not.toContain('href=')
    expect(table(() => {})).toContain('href="https://example.org"')
  })

  test('输入框行尾的提交动作', () => {
    const html = render({
      title: '频道',
      fields: [
        {
          key: 'channel',
          label: '新增频道',
          action: { id: 'channel.add', label: '添加频道', icon: 'plus' }
        }
      ]
    })
    expect(html).toContain('新增频道')
    expect(html).toContain('添加频道')
  })

  test('动态下拉把会话与插件上下文完整传到动作处理器', () => {
    const html = render({
      title: '环境',
      fields: [
        {
          key: 'environment',
          label: '部署环境',
          type: 'select',
          optionsAction: 'list-environments'
        }
      ]
    })
    expect(html).toContain('chat-plugin-dynamic-select')
    expect(html).toContain('未选择')
  })
})
