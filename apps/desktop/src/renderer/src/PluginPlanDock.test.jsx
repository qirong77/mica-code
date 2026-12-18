import { describe, expect, it } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MessageRowView } from './ChatView'
import { PluginPlanDock } from './PluginPanels'

describe('插件进度行', () => {
  const plan = {
    title: '检查',
    status: '已暂停',
    items: [
      { label: '加载数据', status: 'completed' },
      { label: '生成报告', detail: '磁盘空间不足', status: 'failed' }
    ],
    actions: [{ id: 'retry', label: '重新执行' }]
  }

  it('默认仅显示状态、分段进度与可操作的按钮', () => {
    const html = renderToStaticMarkup(createElement(PluginPlanDock, { plan }))
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain('检查，已暂停，已完成 1 项，共 2 项')
    expect(html).toContain('data-status="completed"')
    expect(html).toContain('data-status="failed"')
    expect(html).toContain('重新执行')
    expect(html).not.toContain('disabled')
    expect(html).not.toContain('生成报告')
  })

  it('展开时显示说明，动作处理中禁用按钮', () => {
    const html = renderToStaticMarkup(
      createElement(PluginPlanDock, { plan: { ...plan, defaultOpen: true }, busy: true })
    )
    expect(html).toContain('aria-expanded="true"')
    expect(html).toContain('生成报告')
    expect(html).toContain('磁盘空间不足')
    expect(html).toMatch(/<button(?=[^>]*chat-plan-action)(?=[^>]*disabled)[^>]*>/)
  })
})

describe('多行命令回执', () => {
  function receipt(fullText) {
    return renderToStaticMarkup(
      createElement(MessageRowView, {
        message: {
          kind: 'notice',
          command: '/check',
          variant: 'compact',
          status: 'warning',
          fullText
        }
      })
    )
  }

  it('优先展示结论和未通过项，原文默认折叠', () => {
    const html = receipt(
      '检查结束\n已完成 4/6\n\n说明：补充材料\n\n结论：需要复核\n\n- ✓ 第一项：就绪\n- ○ 第二项\n- ✓ 第三项\n- ✓ 第四项\n- ✓ 第五项\n- ✗ 第六项：超时'
    )
    expect(html).toContain('检查结束')
    expect(html).toContain('已完成 4/6')
    expect(html).toContain('需要复核')
    expect(html).toContain('就绪')
    expect(html).toContain('超时')
    expect(html).toContain('另有 1 项')
    expect(html).toContain('aria-expanded="false"')
    expect(html).not.toContain('补充材料')
    expect(html).not.toContain('第五项')
  })

  it('简短回执直接保留正文，不推断步骤', () => {
    const html = receipt('更新完成\n已保留三条记录')
    expect(html).toContain('已保留三条记录')
    expect(html).not.toContain('chat-receipt-steps')
    expect(html).not.toContain('查看原文')
  })
})
