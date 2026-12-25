import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { insideHoverPreview, shouldHoverOpen } from './hover-open'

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

  test('触发器内部图标和移到 portal 的列表都算面板内，无需测量矩形', () => {
    const icon = {}
    const trigger = { contains: (node) => node === icon }
    expect(insideHoverPreview(icon, trigger)).toBe(true)
    expect(insideHoverPreview({ closest: (selector) => selector === '.quick-pick-dialog' }, trigger)).toBe(true)
    expect(insideHoverPreview({}, trigger)).toBe(false)
    expect(insideHoverPreview(null, null)).toBe(false)
  })

  test('工作目录、分支、运行电脑和扩展能力都接上悬停预览', () => {
    expect(app).toContain("from './hover-open'")
    expect(app).toContain('cwdHover.hoverProps')
    expect(app).toContain('branchHover.hoverProps')
    expect(app).toContain('cwdHover.pin()')
    expect(app).toContain('branchHover.pin()')
    // 悬停打开的面板不能抢走草稿焦点
    expect(app).toContain('autoFocus={!cwdHover.byHover}')
    expect(app).toContain('autoFocus={!branchHover.byHover}')
    expect(chat).toContain('capabilitiesHover.hoverProps')
    expect(chat).toContain('capabilitiesHover.pin()')
    // 悬停预览只展开列表，不能替用户往草稿里打 `/`
    expect(chat).toContain('previewCapabilityCompletion')
    expect(chat).not.toContain('onPointerEnter={startCapabilityCompletion}')
  })
})
