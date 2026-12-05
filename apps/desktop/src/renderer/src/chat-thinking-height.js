/**
 * 思考块的高度：默认跟着内容，最高占对话区可用高度的一小半。
 *
 * 这里的数只描述「读起来舒服」的范围：太矮时一行字像一条缝，太高时会把回复顶出
 * 视野。可用高度由调用方从 `.chat-scroll` 量出来——计划 / 后台任务变高、窗口变矮，
 * 上限跟着一起降，不写死成 dvh。拖动只改当前这一轮，换一轮、换会话都回到自动值，
 * 免得某一次拉高之后，每一轮的短思考都跟着留一大片空白。
 */
export const THINKING_MIN_HEIGHT = 72
export const THINKING_MAX_RATIO = 0.38
export const THINKING_MIN_AUTO = 84
export const THINKING_MAX_AUTO = 420
export const THINKING_DRAG_RATIO = 0.72
export const THINKING_DRAG_MAX = 560

function measured(value) {
  return Number.isFinite(value) && value > 0 ? value : 0
}

/** 自动上限：对话区高度的 38%，夹在 84–420px 之间；量不到时用上限值。 */
export function thinkingAutoMax(viewportHeight) {
  const height = measured(viewportHeight)
  if (!height) return THINKING_MAX_AUTO
  return Math.round(
    Math.min(THINKING_MAX_AUTO, Math.max(THINKING_MIN_AUTO, height * THINKING_MAX_RATIO))
  )
}

/** 拖动上限：比自动上限再高一些，但仍给回复留位置。 */
export function thinkingDragMax(viewportHeight) {
  const height = measured(viewportHeight)
  if (!height) return THINKING_DRAG_MAX
  return Math.round(
    Math.min(THINKING_DRAG_MAX, Math.max(THINKING_MIN_HEIGHT, height * THINKING_DRAG_RATIO))
  )
}

/** 一次拖动之后的高度：不低过最小高度，也不超过拖动上限。 */
export function clampThinkingHeight(height, maxHeight) {
  const top = Math.max(THINKING_MIN_HEIGHT, measured(maxHeight) || THINKING_DRAG_MAX)
  const value = Number.isFinite(height) ? height : THINKING_MIN_HEIGHT
  return Math.round(Math.min(top, Math.max(THINKING_MIN_HEIGHT, value)))
}
