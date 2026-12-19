import { expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { withoutPlanReceipts } from './plugin-panels'
import { MessageRowView } from './ChatView'
import { PlanSidebarActions, PlanDetails } from './PluginPanels'

const plan = {
  title: '巡检',
  status: '执行中',
  items: [
    { label: '连接', status: 'completed', detail: '响应正常' },
    { label: '同步', status: 'failed' }
  ],
  actions: [{ id: 'retry', label: '重试' }]
}

test('侧栏显示进度、证据、统计和操作，忙碌时禁用操作', () => {
  const html = renderToStaticMarkup(
    <>
      <PlanDetails plan={plan} sections={[{ title: '目标', text: '检查同步' }]} subtitle="验收 2 次" />
      <PlanSidebarActions plan={plan} busy />
    </>
  )
  expect(html).toContain('检查同步')
  expect(html).toContain('1 / 2')
  expect(html).toContain('响应正常')
  expect(html).toContain('验收 2 次')
  expect(html).toContain('aria-label="未通过"')
  expect(html).toMatch(/<button[^>]*disabled[^>]*>[^<]*(?:<span>)?重试/)
  expect(renderToStaticMarkup(<PlanSidebarActions plan={{ ...plan, actions: [] }} />)).toBe('')
})

test('普通列表按行打开详情，折叠资料不抢首屏，动作进行中不重复触发', () => {
  const html = renderToStaticMarkup(
    <PlanDetails
      plan={{ title: '历史', itemsTitle: '最近记录', showProgress: false, items: [
        { key: 'a', label: '已查明原因', detail: '10:32', action: 'open' }
      ] }}
      sections={[{ title: '参考资料', subtitle: '3 项', collapsed: true, markdown: '资料正文' }]}
      subtitle="共 12 条"
      busy="open:a"
    />
  )
  expect(html.indexOf('最近记录')).toBeLessThan(html.indexOf('参考资料'))
  expect(html).toContain('共 12 条')
  expect(html).toContain('已查明原因')
  expect(html).toContain('aria-busy="true"')
  expect(html).toMatch(/<button[^>]*disabled/)
  expect(html).toContain('aria-expanded="false"')
  expect(html).not.toContain('资料正文')
  expect(html).not.toContain('待完成')
  expect(html).not.toContain('<progress')
})

test('侧栏使用共享 small 按钮，图标和操作名同时可见', () => {
  const actions = [
    { id: 'start', label: '开始', tone: 'primary', icon: 'play' },
    { id: 'edit', label: '修改', tone: 'ghost', icon: 'edit' },
    { id: 'end', label: '结束', tone: 'danger', icon: 'stop' }
  ]
  const html = renderToStaticMarkup(<PlanSidebarActions plan={{ ...plan, actions }} />)
  expect(html.match(/arco-btn-size-small/g)).toHaveLength(3)
  expect(html.match(/class="ui-button-icon"/g)).toHaveLength(3)
  expect(html).toContain('arco-btn-primary')
  expect(html.match(/arco-btn-secondary/g)).toHaveLength(2)
  expect(html).not.toContain('arco-btn-text')
  expect(html).toContain('arco-btn-status-danger')
  for (const action of actions) expect(html).toContain(`>${action.label}<`)
})

test('模板字段（disabled）按禁用的输入框铺开：显示值、不出输入框、无标签也不崩', () => {
  const html = renderToStaticMarkup(
    <PlanDetails
      plan={{ title: 'Thread', items: [], actions: [] }}
      sections={[
        {
          title: '基本信息',
          fields: [
            { key: 'name', label: '名称', value: '云服务端数据性能优化', disabled: true },
            { key: 'goal', label: '目标', value: '第一行\n第二行', disabled: true }
          ]
        },
        {
          title: '遗留事项',
          fields: [{ key: 'body', label: '', value: '- 待定：轮询间隔 2s → 3s', disabled: true }]
        }
      ]}
    />
  )
  expect(html).toContain('基本信息')
  expect(html).toContain('名称')
  expect(html).toContain('云服务端数据性能优化')
  expect(html).toContain('第一行\n第二行')
  expect(html).toContain('plan-side-field-value')
  expect(html).not.toContain('<input')
  expect(html).not.toContain('<textarea')
  expect(html).toContain('遗留事项')
  expect(html).toContain('- 待定：轮询间隔 2s → 3s')
  // 无标签的模板字段不留一只空标签
  expect(html).not.toContain('plan-side-field-label"></span>')
})

test('列表字段（type: list）：模板按列表项铺开，编辑态一行一项、可增删', () => {
  const templateHtml = renderToStaticMarkup(
    <PlanDetails
      plan={{ title: 'Thread', items: [], actions: [] }}
      sections={[
        {
          title: '基本信息',
          fields: [{ key: 'paths', label: '运行路径', type: 'list', value: 'a\nb', disabled: true }]
        }
      ]}
    />
  )
  expect(templateHtml).toContain('plan-side-list-items')
  expect(templateHtml).toContain('<li>a</li>')
  expect(templateHtml).toContain('<li>b</li>')
  expect(templateHtml).not.toContain('<input')
  // 空列表退回普通占位盒
  const emptyHtml = renderToStaticMarkup(
    <PlanDetails
      plan={{ title: 'Thread', items: [], actions: [] }}
      sections={[
        {
          title: '基本信息',
          fields: [{ key: 'paths', label: '运行路径', type: 'list', value: '', disabled: true, placeholder: '未填写' }]
        }
      ]}
    />
  )
  expect(emptyHtml).toContain('未填写')
  expect(emptyHtml).not.toContain('plan-side-list-items')
  // 编辑态：一个值一行输入框 + 移除 + 添加
  const editHtml = renderToStaticMarkup(
    <PlanDetails
      plan={{ title: 'Thread', items: [], actions: [] }}
      drafts={{ '0:paths': 'x\ny' }}
      onChangeDraft={() => {}}
      sections={[
        {
          title: '基本信息',
          fields: [{ key: 'paths', label: '运行路径', type: 'list', value: '' }]
        }
      ]}
    />
  )
  expect(editHtml.match(/<input/g)).toHaveLength(2)
  expect(editHtml).toContain('添加一项')
})

test('去掉重复的当前自动回执，保留历史、主动查询和错误', () => {
  const automatic = {
    kind: 'notice', variant: 'compact', command: '/scan', status: 'warning', text: '巡检 · 执行中\n同步'
  }
  const earlier = { ...automatic, text: '巡检 · 执行中\n连接' }
  const keep = [earlier, { ...automatic, status: 'info' }, { ...automatic, status: 'error' },
    { ...automatic, command: '/other' }, { ...automatic, text: '发生错误' }]
  const all = [...keep, automatic]
  expect(withoutPlanReceipts(all, [{ panel: { id: 'scan' }, plan }])).toEqual(keep)
  expect(withoutPlanReceipts(all, [])).toBe(all)
  expect(all).toHaveLength(6)
})

const receipt = (text) => renderToStaticMarkup(
  <MessageRowView message={{ kind: 'notice', variant: 'compact', command: '/scan', text }} />
)

test('多行命令简报优先显示结论，折叠证据，不重复显示标题中的状态', () => {
  const html = receipt('Scan · 已结束\n已结束 · 用时 3 秒\n\n范围：文档\n\n结论：检查正常\n\n证据\n- 日志')
  expect(html).toContain('Scan · 已结束')
  expect(html.match(/已结束/g)).toHaveLength(1)
  expect(html).toContain('用时 3 秒')
  expect(html).toContain('结论：检查正常')
  expect(html).toContain('aria-expanded="false"')
  expect(html).not.toContain('日志')
})

test('短回执保持可读且没有空的展开按钮', () => {
  expect(receipt('检查开始')).not.toContain('chat-command-brief')
  const html = receipt('检查结束\n未发现问题')
  expect(html).toContain('未发现问题')
  expect(html).not.toContain('chat-brief-toggle')
})
