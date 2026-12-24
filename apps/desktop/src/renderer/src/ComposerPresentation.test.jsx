import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { parse } from '@babel/parser'
import { renderToStaticMarkup } from 'react-dom/server'
import { ComposerTags, MobileComposerChoices } from './ComposerPickers'

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8')
const chat = read('./ChatView.jsx')
const css = read('../assets/app.css')
const chatCss = read('../assets/main-chat.css')
const mobileCss = read('../assets/chat-mobile.css')
const panels = read('./PluginPanels.jsx')

describe('composer presentation', () => {
  test('anchors the picker inside the composer and the completion panel outside the chat layout', () => {
    const file = parse(chat, { sourceType: 'module', plugins: ['jsx'] })
    const inside = {}
    const visit = (node, flags = {}) => {
      if (!node || typeof node !== 'object') return
      const className = node.type === 'JSXElement'
        ? node.openingElement.attributes.find(
            (prop) => prop.type === 'JSXAttribute' && prop.name.name === 'className'
          )
        : null
      const name = className ? chat.slice(className.value?.start, className.value?.end) : ''
      // 补全浮层用 `position: fixed` 贴着工具栏按钮展开：它必须在容器查询的那层
      // （`.chat-conversation-layout`）之外，否则坐标系是那一块而不是窗口。
      const next = {
        composer: flags.composer || name.includes('`chat-composer '),
        layout: flags.layout || name.includes('chat-conversation-layout')
      }
      if (node.type === 'JSXOpeningElement' && ['ComposerModelPicker', 'ComposerRolePicker', 'ComposerCompletionPalette'].includes(node.name.name)) {
        inside[node.name.name] = { composer: flags.composer, layout: flags.layout }
      }
      for (const child of Object.values(node)) {
        if (Array.isArray(child)) child.forEach((value) => visit(value, next))
        else if (child && typeof child === 'object') visit(child, next)
      }
    }
    visit(file)
    expect(inside).toEqual({
      ComposerModelPicker: { composer: true, layout: true },
      ComposerRolePicker: { composer: true, layout: true },
      ComposerCompletionPalette: { composer: false, layout: false }
    })
  })

  test('wraps plugin shortcuts after context actions in the same toolbar and keeps cards above it', () => {
    const start = chat.indexOf('className="chat-workspace-toolbar"')
    const end = chat.indexOf('className={`chat-composer ', start)
    expect(end).toBeGreaterThan(start)
    const toolbar = chat.slice(start, end)
    // 「扩展能力」按钮常驻在输入框上方工具栏（与项目目录、Git 分支同一排），等同在输入框打 `/`；
    // 旧的「选择能力」「引用文件」按钮不再有。
    expect(toolbar).toContain('扩展能力')
    expect(toolbar).toContain('startCapabilityCompletion')
    expect(chat).toContain('completion.fromButton ? capabilitiesButtonRef : null')
    expect(chat).toContain('caretRect={completion.fromButton ? null : completionCaretRect}')
    expect(chat).toContain('ignoreRef={composerCardRef}')
    expect(toolbar).not.toContain('选择能力')
  expect(toolbar).not.toContain("'本机'")
    // 「引用文件」不再是常驻按钮：引用走输入框里的 @（浮层退回输入框所在的 dock 定位）。
    expect(toolbar).not.toContain('引用文件')
    expect(toolbar).toContain('<PluginQuickBar')
    expect(toolbar).toContain('summaryHost={pluginSummaryHost}')
    expect(toolbar).toContain('inert={window.mica.shareView ? true : undefined}')
    expect(toolbar).toContain("aria-disabled={window.mica.shareView ? 'true' : undefined}")
    expect(css).toContain(".chat-workspace-toolbar[aria-disabled='true']")
    expect(css.match(/\.chat-workspace-toolbar\s*\{([^}]+)\}/)?.[1]).toContain('flex-wrap: wrap')
    expect(css.match(/\.chat-composer-images\s*\{([^}]+)\}/)?.[1]).toContain('padding: 5px 8px 0')
  })

  test('keeps mobile shortcuts scrollable and send controls on one line', () => {
    const mobileRule = (selector) => mobileCss.split(`.main-chat.is-mobile ${selector} {`)[1]?.split('}')[0]
    expect(chat).toContain("isMobile ? 'is-mobile ' : ''")
    expect(mobileRule('.chat-workspace-toolbar')).toContain('overflow: auto hidden')
    expect(mobileRule('.composer-execute-tools')).toContain('flex-wrap: nowrap')
    expect(mobileRule('.composer-execute-tools > :not(.composer-model-picker)')).toContain('flex: none')
    expect(mobileRule('.chat-composer-actions')).toContain('flex-wrap: nowrap')
    expect(mobileRule('.chat-composer-actions')).toContain('--chat-control-height: 44px')
    expect(mobileRule('.composer-context')).toContain('overflow: auto hidden')
    const input = chat.slice(chat.indexOf('className={`chat-composer '), chat.indexOf('<ChatComposer\n'))
    expect(input).toContain('{isMobile && contextTags}')
    expect(chat).toContain('{!isMobile && contextTags}')
  })

  test('only renders selected mobile context, with a read-only role and actionable plugin labels', () => {
    const tags = [{ panel: { id: 'project', label: '项目' }, tag: { label: '移动版' } }]
    const render = (props) => renderToStaticMarkup(<ComposerTags isMobile role="default" tags={[]} {...props} />)
    expect(render({})).toBe('')
    expect(render({ role: '设计师' })).not.toContain('<button')
    expect(render({ tags })).not.toContain('composer-role-tag')
    const both = render({ role: '设计师', tags, openPanel: 'project' })
    expect(both).toContain('设计师')
    expect(both).toContain('aria-label="项目 · 移动版"')
    expect(both).toContain('aria-expanded="true"')
    expect(both.match(/<button/g)).toHaveLength(1)
    const desktop = render({ isMobile: false, role: '设计师', tags })
    expect(desktop).not.toContain('composer-context')
    expect(desktop).not.toContain('设计师')
    expect(desktop).toContain('移动版')
  })

  test('shows a corner × only on choices that can still be cancelled', () => {
    const clearable = [{ panel: { id: 'thread', label: 'Thread' }, tag: { label: '数据性能优化', clear: { action: 'off', label: '取消绑定「数据性能优化」' } } }]
    const noop = () => {}
    const renderTags = (props) => renderToStaticMarkup(<ComposerTags tags={[]} openPanel="" onToggle={noop} {...props} />)
    // 插件在视图里给了 `tag.clear`（这次选择还能取消）、宿主也接了取消动作时才有 ×；
    // 只给动作没接线不画点不动的 ×，视图没给 clear 时也没有。
    const desktop = renderTags({ isMobile: false, role: 'default', tags: clearable, onClearTag: noop })
    expect(desktop).toContain('composer-tag-clear')
    expect(desktop).toContain('aria-label="取消绑定「数据性能优化」"')
    expect(renderTags({ isMobile: false, role: 'default', tags: clearable })).not.toContain('composer-tag-clear')
    const fixed = renderTags({
      isMobile: false,
      role: 'default',
      tags: [{ panel: { id: 'thread', label: 'Thread' }, tag: { label: '数据性能优化' } }],
      onClearTag: noop
    })
    expect(fixed).not.toContain('composer-tag-clear')
    // 手机上待生效角色（还没跑过一轮）有 ×，已固定的没有（仍是只读标签）。
    const pending = renderTags({ isMobile: true, role: '设计师', roleClearable: true, onClearRole: noop })
    expect(pending).toContain('aria-label="取消角色「设计师」"')
    expect(pending).toContain('has-clear')
    expect(renderTags({ isMobile: true, role: '设计师' })).not.toContain('composer-tag-clear')
    // × 平时藏着，悬停/聚焦标签才露出；触屏没有 hover 时常驻。
    expect(chatCss).toContain('.composer-tag-wrap:hover .composer-tag-clear')
    expect(chatCss).toContain('.composer-tag-wrap:focus-within .composer-tag-clear')
    expect(chatCss).toContain('@media (hover: none)')
    // 宿主侧：角色锁定只看已落盘角色，待生效覆盖（×）与插件标签取消都接上了。
    expect(chat).toContain("const roleLocked = metaRole !== 'default'")
    expect(chat).toContain('onClear={roleClearable ? clearRole : undefined}')
    expect(chat).toContain('onClearTag={shareView ? undefined : clearComposerTag}')
    // clearComposerTag 的依赖里读 pluginPanelOpen，定义必须在该状态之后（早了整页 TDZ 崩）。
    expect(chat.indexOf('const [pluginPanelOpen')).toBeLessThan(chat.indexOf('const clearComposerTag'))
  })

  test('mobile choices expose back, selected and disabled states, search and empty states', () => {
    const render = (props) => renderToStaticMarkup(<MobileComposerChoices title="选择角色" items={[]} {...props} />)
    const fixed = render({ items: [{ key: 'a', label: '设计师', hint: '已固定', selected: true, disabled: true }] })
    expect(fixed).toContain('aria-label="返回更多操作"')
    expect(fixed).toContain('aria-label="关闭选择"')
    expect(fixed).toMatch(/<button(?=[^>]*aria-checked="true")(?=[^>]*disabled)/)
    expect(fixed).toContain('已固定')
    expect(fixed).not.toContain('搜索选项')
    const items = Array.from({ length: 8 }, (_, index) => ({ label: `角色 ${index}` }))
    expect(render({ items })).toContain('搜索选项')
    expect(render({ loading: true })).toContain('正在加载')
    expect(render({ error: '读取失败' })).toContain('读取失败')
    expect(render({})).toContain('暂时没有可选项')
  })

  test('names the capability filters Skill and MCP only (no Mode filter)', () => {
    const palette = read('./ComposerCompletionPalette.jsx')
    expect(palette).toContain("['skill', 'Skill']")
    expect(palette).toContain("['mcp', 'MCP']")
    expect(palette).not.toContain('Mode')
  })

  test('routes the single compact action through the storage-independent plugin protocol', () => {
    expect(chat).not.toContain('云端快速压缩')
    expect(chat).not.toContain('window.mica.chat.compact')
    expect(chat).toContain("pluginId: 'session-compact', pluginAction: 'compact', label: '压缩'")
    expect(chat).toContain('正在压缩会话…')
  })

  test('uses Arco Popover for previews without the old shell and nested settings theme', () => {
    const preview = panels.slice(panels.indexOf('function QuickbarPreviewContent'), panels.indexOf('function QuickbarMenu'))
    const quickbar = panels.slice(panels.indexOf('export function PluginQuickBar'), panels.indexOf('function DynamicSelectField'))
    expect(quickbar).toContain('<ArcoPopover')
    expect(quickbar).toContain('popupVisible={opened}')
    expect(quickbar).toContain("position={menu ? 'tl' : 'top'}")
    expect(quickbar).toContain("['hover', 'focus']")
    expect(quickbar).not.toMatch(/hoverTimer|previewCloseTimer|menuPos|<FloatingMenu/)
    expect(preview).toContain('<ArcoAction')
    expect(preview).not.toMatch(/getBoundingClientRect|createPortal|mica-config-ui is-embed|useLayoutEffect/)
    expect(css).not.toMatch(/\.chat-plugin-quickbar-preview\s*\{/)
    expect(css.match(/\.chat-plugin-quickbar-preview-content\s*\{([^}]+)\}/)?.[1]).not.toMatch(/box-shadow|background|border-radius/)
  })

  test('keeps ask questions inline above the composer', () => {
    expect(chat).toContain('className="chat-ask-card"')
    expect(chat).toContain('role="region"')
    expect(chat).not.toContain('chat-ask-overlay')
    expect(chat).not.toContain('is-modal')
    expect(css).not.toContain('.chat-ask-overlay')
    expect(css).not.toContain('.chat-ask-card.is-modal')
    // 矮屏上 ask 展开时整块收起输入区（工具条 / 模型 / 用量 / 输入框）；折叠或答完
    // `.chat-ask-body` 重新带 hidden，输入区自动回来。桌面独有，移动端有自己的收缩规则。
    expect(chatCss).toContain('container: chat-pane / size')
    expect(chatCss).toMatch(
      /@container chat-pane \(max-height: 600px\) \{\s*\.main-chat:not\(\.is-mobile\)\s+\.chat-bottom-dock:has\(\.chat-ask-card \.chat-ask-body:not\(\[hidden\]\)\)\s+\.chat-composer-dock \{\s*display: none;/
    )
  })

  test('hides fork, share, detail, timing, plugin and clear actions from the share-view chat menu', () => {
    const start = chat.indexOf('function ChatContextMenu')
    const end = chat.indexOf('export function shortPath', start)
    const menu = chat.slice(start, end)
    const gate = menu.indexOf('...(shareView')
    expect(menu).toContain('const shareView = window.mica?.shareView === true')
    expect(gate).toBeGreaterThan(0)
    const hidden = menu.slice(gate)
    for (const action of ["'fork'", "'share'", "'detail'", "'timing'", "'clear'"]) {
      expect(menu.slice(0, gate)).not.toContain(`id: ${action}`)
      expect(hidden).toContain(`id: ${action}`)
    }
    expect(hidden).toContain('...otherPluginActions')
  })

  test('search input and both search actions use the same 28px height', () => {
    const source = read('./SessionTree.jsx')
    const toolbar = source.slice(
      source.indexOf('<div className="flex h-7 items-center gap-1.5">'),
      source.indexOf('{searching && (')
    )
    // 漏斗搬进了 `SessionFilterPopover`，但和搜索框、清除按钮仍得是同一条 28px 基准。
    const funnel = read('./SessionFilterPopover.jsx')
    const trigger = funnel.slice(funnel.indexOf('<ArcoAction'), funnel.indexOf('</ArcoAction>'))
    expect(toolbar).toContain('height={28}')
    expect(toolbar.match(/width: 28, height: 28/g)).toHaveLength(1)
    expect(toolbar.match(/\siconOnly\s/g)).toHaveLength(1)
    expect(trigger).toContain('style={{ width: 28, height: 28 }}')
    expect(trigger).toMatch(/\siconOnly\s/)
  })

  test('model and effort share one control, context usage stays its own', () => {
    const line = chat.slice(
      chat.indexOf('className="composer-execute-tools"'),
      chat.indexOf('chat-composer-queue-send')
    )
    // 模型与推理强度合并成一枚选择器（档位单独一列），用量是它右边那行读数。
    expect(line).toContain('<ComposerModelPicker')
    expect(line).not.toContain('<ComposerEffortPicker')
    expect(line.indexOf('<ComposerModelPicker')).toBeLessThan(line.indexOf('<ChatContextUsage'))
    // 用量不并进模型文案。
    expect(line).not.toContain('composer-status-sep')
    expect(chatCss).toContain('.composer-execute-tools > .arco-btn-icon-only')
    expect(chatCss).not.toContain('.composer-execute-tools .arco-btn:not(.composer-picker)')
    expect(chatCss).not.toContain('.composer-status-sep')
    expect(chatCss).not.toContain('.chat-context-usage-text')
  })

  test('keeps the running composer as a normal focused input', () => {
    // 运行中继续输入只是排队：不换红边、不加上沿提示，也不改占位文案。
    expect(chat).toContain("className={`chat-composer ${displayRunning ? 'chat-composer-running' : ''}`}")
    expect(chat).not.toContain("chat-composer-queue`")
    expect(chat).not.toContain('chat-composer-frame-label')
    expect(chat).not.toContain('消息会在下一个工具调用迭代后发送')
    expect(css).not.toContain('.chat-composer-queue {')
    expect(css).not.toContain('.chat-composer-frame-label')
    // 图标不能挂入场动画：状态行每秒刷新时会把动画反复重播成闪烁。
    expect(chatCss).not.toMatch(/chat-composer-stop[^{}]*\{[^}]*animation:/s)
    expect(chatCss).not.toContain(':is(.composer-submit, .chat-composer-stop) svg')
    // 停止按钮和发送按钮共用实心圆与悬停反馈，只换图标。
    const stopRule = [...chatCss.matchAll(/\.main-chat \.composer-execute-tools \.chat-composer-stop \{([^}]+)\}/g)]
      .map((match) => match[1])
      .find((rule) => rule.includes('box-sizing'))
    expect(stopRule).toContain('background: var(--color-fg-strong)')
    expect(stopRule).toContain('color: var(--color-canvas)')
    expect(css).not.toContain('background: color-mix(in srgb, var(--color-danger) 12%, transparent)')
  })

  test('aligns the model and usage labels with the same typography and control height', () => {
    const usageCss = read('../assets/chat-context-usage.css')
    expect(chatCss).toMatch(/\.chat-composer-actions \{[^}]*font: 12px\/1\.5 var\(--reading-font\)/)
    expect(chatCss).toMatch(
      /\.main-chat \.composer-model-picker \.composer-picker-trigger \{[^}]*border-radius: 999px/
    )
    for (const rule of [
      chatCss.match(/^\.main-chat \.composer-picker-trigger \{([^}]+)\}/m)?.[1],
      usageCss.match(/\.chat-context-usage \{([^}]+)\}/)?.[1]
    ]) {
      expect(rule).toContain('font: inherit;')
      expect(rule).toContain('height: var(--chat-control-height);')
      expect(rule).toContain('align-items: center;')
    }
  })
})
