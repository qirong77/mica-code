import { describe, expect, it } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { MessageRowView } from './ChatView'
import { PluginPlanDock } from './PluginPanels'

const receipt = (text, extra) =>
  renderToStaticMarkup(
    <MessageRowView
      message={{ kind: 'notice', variant: 'compact', command: '/check', text, ...extra }}
    />
  )

describe('多行命令回执', () => {
  it('收起时保留状态和结论，隐藏检查明细', () => {
    const html = receipt('检查暂停\r\n已运行两次\r\n\r\n结论：需要选择目录\r\n- 文件列表', {
      status: 'warning'
    })
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain('data-tone="warning"')
    expect(html).toContain('检查暂停')
    expect(html).toContain('需要选择目录')
    expect(html).not.toContain('已运行两次')
    expect(html).not.toContain('文件列表')
  })

  it('优先展示命令提供的摘要，单行回执不产生空入口', () => {
    const html = receipt('已完成检查', { fullText: '原始记录\n路径列表' })
    expect(html).toContain('已完成检查')
    expect(html).not.toContain('原始记录')
    expect(receipt('已完成检查\n')).not.toContain('aria-expanded')
  })
})

describe('插件清单', () => {
  const plan = {
    title: '检查',
    status: '进行中',
    items: [
      { label: '检查工作区', status: 'completed' },
      { label: '验证 /workspace/src/renderer/index.jsx', status: 'failed', detail: '文件不存在' }
    ],
    actions: [{ id: 'pause', label: '暂停' }]
  }

  it('默认展开并标注状态、进度和明细', () => {
    const html = renderToStaticMarkup(<PluginPlanDock plan={plan} />)
    expect(html).toContain('aria-expanded="true"')
    expect(html).toContain('已完成 1 项，共 2 项')
    expect(html).toContain('aria-label="未通过"')
    expect(html).toContain('title="文件不存在"')
    expect(html).toContain('/workspace/src/renderer/index.jsx')
  })

  it('折叠后仍保留动作，忙碌时禁用', () => {
    const html = renderToStaticMarkup(<PluginPlanDock plan={{ ...plan, defaultOpen: false }} busy />)
    expect(html).toContain('aria-expanded="false"')
    expect(html).not.toContain('检查工作区')
    expect(html).toContain('暂停')
    expect(html).toContain('disabled')
  })
})
