import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { shouldHoverOpen } from './hover-open'

const app = readFileSync(new URL('./App.jsx', import.meta.url), 'utf8')
const cwd = readFileSync(new URL('./CwdPicker.jsx', import.meta.url), 'utf8')
const branch = readFileSync(new URL('./BranchPicker.jsx', import.meta.url), 'utf8')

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

  test('目录与分支按钮都接上了悬停预览', () => {
    expect(app).toContain("from './hover-open'")
    expect(app).toContain('branchHover.hoverProps')
    expect(app).toContain('cwdHover.hoverProps')
    // 悬停打开的面板不能抢走草稿焦点
    expect(app).toContain('autoFocus={!branchHover.byHover}')
    expect(app).toContain('autoFocus={!cwdHover.byHover}')
    expect(cwd).toContain('autoFocus = true')
    expect(branch).toContain('autoFocus = true')
  })
})
