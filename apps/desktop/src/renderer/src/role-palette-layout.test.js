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

it('keeps the model popup at one height while the pointer moves between providers', () => {
  const css = readFileSync(new URL('../assets/main-chat.css', import.meta.url), 'utf8')
  const pickers = readFileSync(new URL('./ComposerPickers.jsx', import.meta.url), 'utf8')
  // 固定高度 + chat-start 的 max-height 会把底部 effort 栏裁掉：面板要跟着内容长，
  // 高度只由组件按目录算出的行数决定（`--composer-model-rows`）。
  expect(css).toContain('.composer-model-menu .arco-cascader-popup-inner { height: auto; }')
  // 两列的高度按整份目录里最长的一列固定：悬停换服务商时面板不伸缩，指针底下那几行
  // 才不会上下跳（跳完指针落到面板外面，面板自己就关了）。
  expect(css).toMatch(/\.composer-model-menu \.arco-cascader-list-wrapper \{\s*height: min\(calc\(var\(--composer-model-rows/)
  expect(pickers).toContain('modelMenuRows(options)')
  expect(pickers).toContain("'--composer-model-rows': menuRows")
  const startClamp = css.match(/\.main-chat \.chat-start :is\(([^)]*)\)/)
  expect(startClamp?.[1]).not.toContain('composer-model-menu')
})
