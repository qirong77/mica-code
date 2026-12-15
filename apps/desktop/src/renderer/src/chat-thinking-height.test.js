import { describe, expect, it } from 'bun:test'
import {
  THINKING_MIN_HEIGHT,
  clampThinkingHeight,
  nextThinkingViewportHeight,
  thinkingAutoMax,
  thinkingDragMax
} from './chat-thinking-height'

/**
 * 思考块的高度上限跟着对话区可用高度走：窗口矮、底部计划 / 后台任务高的时候
 * 它自己缩小，不能写死成 dvh。
 */
describe('thinking pane height', () => {
  it('scales the auto cap with the transcript viewport', () => {
    // 量不到时用最大上限，不按 0 处理。
    expect(thinkingAutoMax(0)).toBe(420)
    expect(thinkingAutoMax(null)).toBe(420)
    // 很矮的对话区：42% 低于下限，抬到 84px（约四行）。
    expect(thinkingAutoMax(100)).toBe(84)
    expect(thinkingAutoMax(300)).toBe(122)
    // 截图里那种 455px 的对话区：约 8 行。
    expect(thinkingAutoMax(455)).toBe(182)
    expect(thinkingAutoMax(900)).toBe(334)
    // 再高也不超过 420px。
    expect(thinkingAutoMax(2000)).toBe(420)
  })

  it('lets drag go a little past the auto cap but keeps room for the reply', () => {
    expect(thinkingDragMax(0)).toBe(560)
    expect(thinkingDragMax(455)).toBe(346)
    expect(thinkingDragMax(900)).toBe(560)
  })

  it('keeps the cap stable while the composer grows a line at a time', () => {
    // 输入框长高 20–60px、或底部停靠区多一行，思考区不应该跟着逐像素伸缩。
    expect(thinkingAutoMax(455)).toBe(thinkingAutoMax(475))
    expect(thinkingAutoMax(890)).toBe(thinkingAutoMax(910))
    expect(thinkingDragMax(455)).toBe(thinkingDragMax(500))
  })

  it('holds the viewport height through sub-step changes so the cap never flips at a boundary', () => {
    // 759 / 760 正好跨在取整边界上：直接按实测高度算，上限会在 274 与 304 之间
    // 来回跳 30px（状态行出现/消失、停靠区多一行就够触发）。
    expect(thinkingAutoMax(759)).not.toBe(thinkingAutoMax(760))
    // 死区：不到一个步长的变化沿用上一次的高度，上限不再翻档。
    const held = nextThinkingViewportHeight(760, 759)
    expect(held).toBe(760)
    expect(thinkingAutoMax(held)).toBe(thinkingAutoMax(760))
    expect(nextThinkingViewportHeight(0, 700)).toBe(700)
    expect(nextThinkingViewportHeight(760, 0)).toBe(760)
    // 真正的布局变化（≥ 一个步长）照旧采用新高度。
    expect(nextThinkingViewportHeight(760, 600)).toBe(600)
    expect(nextThinkingViewportHeight(600, 760)).toBe(760)
  })

  it('clamps a drag between the minimum and the drag cap', () => {
    expect(clampThinkingHeight(400, 328)).toBe(328)
    expect(clampThinkingHeight(10, 328)).toBe(THINKING_MIN_HEIGHT)
    expect(clampThinkingHeight(180, 328)).toBe(180)
    // 量不到上限时退回拖动上限，而不是把高度夹成 0。
    expect(clampThinkingHeight(180, 0)).toBe(180)
  })
})
