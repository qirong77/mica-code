import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('./ChatView.jsx', import.meta.url), 'utf8')
const composerStart = source.indexOf('<div className="chat-composer-actions">')
const composer = source.slice(composerStart, source.indexOf('{imagePreview &&', composerStart))
const actions = [...composer.matchAll(/<ArcoAction\b[\s\S]*?<\/ArcoAction>/g)].map(([action]) => action)
const actionByLabel = (label) => {
  const matches = actions.filter((action) => action.includes(`aria-label="${label}"`))
  expect(matches).toHaveLength(1)
  return matches[0]
}

describe('chat composer icon actions', () => {
  for (const label of ['更多', '加入发送队列', '停止生成', '发送']) {
    it(`uses Arco icon-only spacing for ${label}`, () => {
      expect(actionByLabel(label)).toMatch(/^\s+iconOnly\s*$/m)
    })
  }

  it('keeps the stop square and stopping spinner in the same icon-only button', () => {
    const stop = actionByLabel('停止生成')
    expect(stop).toContain('className="chat-composer-stop"')
    expect(stop).toContain('onClick={stop}')
    expect(stop).toContain('{stopping ? (')
    expect(stop).toContain('<IconLoader2 size={13} className="animate-spin" />')
    expect(stop).toContain('<IconSquareFilled size={10} />')
  })

  it('renders the queue action as the same send button as the idle submit', () => {
    const queue = actionByLabel('加入发送队列')
    expect(queue).toContain('composer-submit')
    expect(queue).toContain('<IconArrowUp')
  })

  it('uses the shared keyboard menu for attachments and plugin panels', () => {
    const menu = [...composer.matchAll(/<MenuItem\b[\s\S]*?<\/MenuItem>/g)].map(([item]) => item)
    // The nested action is a shared droplist for role and plugin entries.
    const nested = source.slice(source.indexOf('const submenuList ='), source.indexOf('const roleClearable ='))
    expect(menu).toHaveLength(5)
    expect(menu[0]).toContain('添加附件')
    expect(menu[0]).toContain('attachInputRef.current?.click()')
    expect(menu[1]).toContain('会话设置')
    expect(menu[1]).toContain("setSettingsSection('capabilities')")
    expect(menu[2]).toContain('切换角色')
    // 桌面端「切换角色」与 Thread 等插件面板一样是级联二级菜单（悬停/点击展开）；
    // 手机端仍是点开后的下钻列表。
    expect(menu[2]).toContain("openPicker('role')")
    expect(composer).toContain('void fetchRoleSubmenu()')
    expect(menu[2]).toContain('<PluginIcon name="mascot-role-switch" variant="brand"')
    for (const panel of menu.slice(3, 5)) {
      expect(panel).toContain('<PluginIcon name={panel.icon} variant="brand"')
    }
    expect(menu[3]).toContain('aria-haspopup="menu"')
    expect(menu[2]).toContain('aria-haspopup="menu"')
    expect(menu[4]).toContain('setPluginPanelOpen(panel.id)')
    expect(nested).toContain('runMoreSubmenuItem(panel, item)')
    expect(nested).toContain('chooseRole(item.key)')
    expect(nested).toContain('className="mica-picker-row"')
    expect(composer.match(/<MenuSubmenu\b/g)).toHaveLength(2)
    expect(composer).toContain('droplist={isMobile ? undefined : submenuList}')
    expect(source).not.toMatch(/moreSubmenu(?:OpenTimer|CloseTimer|\.x|\.y)|scheduleRoleSubmenu/)
    expect(nested).toContain("event.key !== 'ArrowLeft'")
    expect(composer).toContain("event.key !== 'ArrowRight'")
    expect(source.match(/ref=\{attachInputRef\}/g)).toHaveLength(1)
    for (const action of menu) {
      expect(action).not.toMatch(/^\s+iconOnly\s*$/m)
      expect(action).toMatch(/className="mica-picker-label(?: |")/)
      expect(action).toContain('className="mica-picker-row"')
    }
    expect(composer).toContain('<MenuList')
  })

  it('disables session settings, roles, and plugin panels in share view', () => {
    const menu = [...composer.matchAll(/<MenuItem\b[\s\S]*?<\/MenuItem>/g)].map(([item]) => item)
    expect(menu[1]).toContain('disabled={shareView}')
    expect(menu[2]).toContain('disabled={shareView || roleLocked}')
    for (const panel of menu.slice(3, 5)) {
      expect(panel).toContain('disabled={shareView}')
    }
    expect(source).toContain('if (shareView || !panel || !item || item.disabled === true) return')
  })

  it('desaturates plugin icon art on disabled menu rows', () => {
    // 插件图标是整彩 `<img>`，`color: inherit` 传不进去，只能靠滤镜跟着禁用态一起变灰。
    const css = readFileSync(
      new URL('../../../../../packages/mica-config-ui/web/arco-settings.css', import.meta.url),
      'utf8',
    )
    expect(css).toContain(".mica-menu-item:is(:disabled, [aria-disabled='true']) .mica-menu-icon img {")
    expect(css).toMatch(/\.mica-menu-icon img \{\s*filter: grayscale\(1\);\s*opacity:/)
  })
})
