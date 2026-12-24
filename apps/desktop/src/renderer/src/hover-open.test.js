import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { shouldHoverOpen } from './hover-open'

const app = readFileSync(new URL('./App.jsx', import.meta.url), 'utf8')
const chat = readFileSync(new URL('./ChatView.jsx', import.meta.url), 'utf8')

describe('hover open', () => {
  test('only a fine pointer opens a closed picker', () => {
    expect(shouldHoverOpen({ pointerType: 'mouse', enabled: true, open: false })).toBe(true)
    // 触屏 / 笔没有 hover 语义，点一下才是打开
    expect(shouldHoverOpen({ pointerType: 'touch', enabled: true, open: false })).toBe(false)
    expect(shouldHoverOpen({ pointerType: 'pen', enabled: true, open: false })).toBe(false)
    // 已经打开（或当前不允许打开）时不再触发一次打开
    expect(shouldHoverOpen({ pointerType: 'mouse', enabled: true, open: true })).toBe(false)
    expect(shouldHoverOpen({ pointerType: 'mouse', enabled: false, open: false })).toBe(false)
  })

  test('工作目录、分支和扩展能力只在激活按钮时展开', () => {
    const triggers = [
      app.slice(app.indexOf('const cwdButton ='), app.indexOf('const branchName =', app.indexOf('const cwdButton ='))),
      app.slice(app.indexOf('const branchButton ='), app.indexOf('</StatusBarAction>', app.indexOf('const branchButton ='))),
      chat.slice(chat.indexOf('ref={capabilitiesButtonRef}'), chat.indexOf('<PluginQuickBar', chat.indexOf('ref={capabilitiesButtonRef}')))
    ]
    for (const trigger of triggers) {
      expect(trigger).toContain('onClick=')
      expect(trigger).toContain('aria-expanded=')
      expect(trigger).not.toMatch(/hoverProps|on(?:Pointer|Mouse)(?:Enter|Over)/)
    }
    expect(triggers[2]).toContain('onClick={startCapabilityCompletion}')
  })
})
