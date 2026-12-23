import { describe, expect, it } from 'bun:test'
import {
  QUICK_PICK_GAP,
  QUICK_PICK_MARGIN,
  anchoredCaretQuickPickStyle,
  anchoredQuickPickStyle
} from './quick-pick-anchor'

const viewport = { viewportWidth: 1440, viewportHeight: 900 }
// 底栏按钮：底部对齐，24px 高
const leftButton = { left: 12, right: 160, top: 876, bottom: 900 }
const rightButton = { left: 1100, right: 1420, top: 876, bottom: 900 }

describe('anchoredQuickPickStyle', () => {
  it('anchors a start-aligned panel above the button on the left', () => {
    const style = anchoredQuickPickStyle({ rect: leftButton, ...viewport, align: 'start' })
    expect(style.left).toBe(12)
    expect(style.right).toBeUndefined()
    // 面板底边落在按钮上方 GAP 处
    expect(style.bottom).toBe(900 - 876 + QUICK_PICK_GAP)
    expect(style.maxHeight).toBe(360)
  })

  it('anchors an end-aligned panel above the button on the right', () => {
    const style = anchoredQuickPickStyle({ rect: rightButton, ...viewport, align: 'end' })
    expect(style.right).toBe(1440 - 1420)
    expect(style.left).toBeUndefined()
    expect(style.maxWidth).toBe(1420 - QUICK_PICK_MARGIN)
    expect(style.maxHeight).toBe(360)
  })

  it('shrinks below the height cap when there is less space above the button', () => {
    const style = anchoredQuickPickStyle({
      rect: { left: 12, right: 160, top: 280, bottom: 304 },
      viewportWidth: 1440,
      viewportHeight: 304
    })
    expect(style.maxHeight).toBe(280 - QUICK_PICK_GAP - QUICK_PICK_MARGIN)
  })

  it('keeps the panel inside the viewport when the button hugs an edge', () => {
    const start = anchoredQuickPickStyle({
      rect: { left: 0, right: 80, top: 876, bottom: 900 },
      ...viewport,
      align: 'start'
    })
    expect(start.left).toBe(QUICK_PICK_MARGIN)
    const end = anchoredQuickPickStyle({
      rect: { left: 1360, right: 1440, top: 876, bottom: 900 },
      ...viewport,
      align: 'end'
    })
    expect(end.right).toBe(QUICK_PICK_MARGIN)
  })

  it('fits between the viewport edges when neither side of the button can fit a list', () => {
    const style = anchoredQuickPickStyle({
      rect: { left: 10, right: 120, top: 60, bottom: 84 },
      viewportWidth: 1440,
      viewportHeight: 90,
      align: 'start'
    })
    expect(style.top).toBe(QUICK_PICK_MARGIN)
    expect(style.maxHeight).toBe(90 - 2 * QUICK_PICK_MARGIN)
    expect(style.maxWidth).toBeGreaterThanOrEqual(240)
  })

  it('shifts a right-edge toolbar trigger inward and opens below it when space is available', () => {
    const style = anchoredQuickPickStyle({
      rect: { left: 233, right: 305, top: 40, bottom: 72 }, viewportWidth: 320, viewportHeight: 600
    })
    expect(style.top).toBe(72 + QUICK_PICK_GAP)
    expect(style.left + style.maxWidth).toBe(320 - QUICK_PICK_MARGIN)
    expect(style.maxWidth).toBe(240)
  })

  it('returns null without a measurable anchor or viewport', () => {
    expect(anchoredQuickPickStyle({ rect: null, ...viewport })).toBeNull()
    expect(
      anchoredQuickPickStyle({ rect: leftButton, viewportWidth: 0, viewportHeight: 0 })
    ).toBeNull()
  })
})

describe('anchoredCaretQuickPickStyle', () => {
  // 输入框在窗口底部，光标位于这一行末尾附近
  const caretNearBottom = { left: 80, right: 81, top: 820, bottom: 842 }

  it('opens just above the caret instead of jumping to the top of the screen', () => {
    const style = anchoredCaretQuickPickStyle({
      rect: caretNearBottom,
      viewportWidth: 1440,
      viewportHeight: 900
    })
    expect(style.left).toBe(80)
    expect(style.bottom).toBe(900 - 820 + QUICK_PICK_GAP)
    expect(style.top).toBeUndefined()
    expect(style.maxHeight).toBe(360)
    expect(style.maxWidth).toBe(1440 - 80 - QUICK_PICK_MARGIN)
  })

  it('flips below the caret when there is not enough room above it', () => {
    const style = anchoredCaretQuickPickStyle({
      rect: { left: 80, right: 81, top: 60, bottom: 82 },
      viewportWidth: 1440,
      viewportHeight: 900
    })
    expect(style.top).toBe(82 + QUICK_PICK_GAP)
    expect(style.bottom).toBeUndefined()
    expect(style.maxHeight).toBe(360)
  })

  it('keeps the panel aligned to the caret but shifts it inward near the right edge', () => {
    const style = anchoredCaretQuickPickStyle({
      rect: { left: 1320, right: 1321, top: 820, bottom: 842 },
      viewportWidth: 1440,
      viewportHeight: 900
    })
    // 640 的浮层要完整放下，左边缘收到 1440 - 8 - 640
    expect(style.left).toBe(792)
    expect(style.maxWidth).toBe(640)
  })

  it('fits a narrow viewport with the same margins', () => {
    const style = anchoredCaretQuickPickStyle({
      rect: { left: 120, right: 121, top: 500, bottom: 522 },
      viewportWidth: 320,
      viewportHeight: 600
    })
    expect(style.left).toBe(QUICK_PICK_MARGIN)
    expect(style.maxWidth).toBe(320 - 2 * QUICK_PICK_MARGIN)
    expect(style.bottom).toBe(600 - 500 + QUICK_PICK_GAP)
  })

  it('prefers the larger side when neither side is tall enough', () => {
    const style = anchoredCaretQuickPickStyle({
      rect: { left: 40, right: 41, top: 80, bottom: 102 },
      viewportWidth: 800,
      viewportHeight: 190
    })
    // 上方 64px，下方 74px，翻到下方并贴着光标
    expect(style.maxHeight).toBe(74)
    expect(style.top).toBe(102 + QUICK_PICK_GAP)
  })

  it('returns null without a measurable caret or viewport', () => {
    expect(anchoredCaretQuickPickStyle({ rect: null, viewportWidth: 1440, viewportHeight: 900 })).toBeNull()
    expect(anchoredCaretQuickPickStyle({ rect: caretNearBottom, viewportWidth: 0, viewportHeight: 0 })).toBeNull()
  })
})
