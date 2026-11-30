import { expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'

it('uses the same Arco picker surface for roles and models', () => {
  const source = readFileSync(new URL('./ChatView.jsx', import.meta.url), 'utf8')
  const pickers = readFileSync(new URL('./ComposerPickers.jsx', import.meta.url), 'utf8')
  const css = readFileSync(new URL('../assets/main-chat.css', import.meta.url), 'utf8')
  expect(source).toContain('<ComposerRolePicker')
  expect(source).toContain('<ComposerModelPicker')
  expect(pickers).toContain('<Select')
  expect(pickers).toContain('<Cascader')
  expect(css).toContain('.composer-role-menu')
  expect(css).toContain('.composer-model-menu')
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
