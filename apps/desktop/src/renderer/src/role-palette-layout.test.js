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
