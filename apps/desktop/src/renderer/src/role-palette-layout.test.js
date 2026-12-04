import { expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'

it('uses Arco for roles and the fixed two-column production model panel', () => {
  const source = readFileSync(new URL('./ChatView.jsx', import.meta.url), 'utf8')
  const pickers = readFileSync(new URL('./ComposerPickers.jsx', import.meta.url), 'utf8')
  const css = readFileSync(new URL('../assets/main-chat.css', import.meta.url), 'utf8')
  expect(source).toContain('<ComposerRolePicker')
  expect(source).toContain('<ComposerModelPicker')
  expect(pickers).toContain('<Select')
  expect(pickers).toContain('createPortal(')
  expect(pickers).toContain('className="composer-model-panel"')
  expect(pickers).toContain('MODEL_PANEL_WIDTH')
  expect(pickers).toContain('MODEL_PANEL_HEIGHT')
  expect(pickers).not.toContain('<Cascader')
  expect(css).toContain('.composer-role-menu')
  expect(css).toContain('.composer-model-panel')
})

it('labels every role option and draws the card on the popup wrapper', () => {
  const source = readFileSync(new URL('./ChatView.jsx', import.meta.url), 'utf8')
  const css = readFileSync(new URL('../assets/main-chat.css', import.meta.url), 'utf8')
  // 选项的 label 是人看的标题：只给 detail 时，插件角色那一行只剩「插件 · notebook」，
  // 自己写的角色整行空白。value 是契约，label 必须跟着给。
  expect(source).toMatch(/value: name,\s*\n\s*label: name,/)
  // Select 的 dropdownMenuClassName 落在滚动层（.arco-select-popup-inner）上，外壳还带着自己
  // 的底色和 4px 留白：卡片必须画在外壳上，否则两层卡片叠着、选中行顶到圆角外面。
  expect(css).toContain('.arco-select-popup:has(> .composer-role-menu)')
})

it('keeps the model popup at one height while the pointer moves between providers', () => {
  const css = readFileSync(new URL('../assets/main-chat.css', import.meta.url), 'utf8')
  const pickers = readFileSync(new URL('./ComposerPickers.jsx', import.meta.url), 'utf8')
  // 面板在组件里一次算出固定宽高并写到 portal 上，目录长度和悬停换组都不改变外框。
  expect(pickers).toContain('const width = Math.min(MODEL_PANEL_WIDTH')
  expect(pickers).toContain('const height = Math.min(MODEL_PANEL_HEIGHT')
  expect(pickers).toContain('width: position.width')
  expect(pickers).toContain('height: position.height')
  expect(css).toContain('.composer-model-panel-body')
  expect(css).toContain('.composer-model-panel-main')
  expect(css).toContain('.composer-model-panel-side')
  expect(css).not.toContain('.composer-model-menu')
})
