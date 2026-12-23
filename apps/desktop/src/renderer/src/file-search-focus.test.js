import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'

const panel = readFileSync(new URL('./FileSidePanels.jsx', import.meta.url), 'utf8')
const appCss = readFileSync(new URL('../assets/app.css', import.meta.url), 'utf8')

// 搜索框（输入 + Aa / ab / .*）是**一条**框，焦点态也只由这条框表示。Arco 的 input
// 聚焦时会自己再描一圈主色边、把底色换成画布色，叠在 26px 的行里就成了「框里套框」，
// 文字还比旁边的开关矮一截——所以行内的 input 必须被压成一段纯文字。
describe('文件搜索框的焦点态', () => {
  it('整行是一条框，行内的 Arco 输入框不画自己的边框与底色', () => {
    expect(panel).toContain('mica-search-field')
    expect(panel).toMatch(/className="mica-search-field[^"]*focus-within:border-accent/)
    for (const state of [
      '.mica-search-field .arco-input',
      '.mica-search-field .arco-input:hover',
      '.mica-search-field .arco-input:focus',
      '.mica-search-field .arco-input.arco-input-focus'
    ]) {
      expect(appCss).toContain(state)
    }
    const rule = /\.mica-search-field \.arco-input\.arco-input-focus \{[^}]*\}/.exec(appCss)?.[0] || ''
    expect(rule).toContain('border-color: transparent')
    expect(rule).toContain('background: transparent')
    expect(rule).toContain('box-shadow: none')
  })
})
