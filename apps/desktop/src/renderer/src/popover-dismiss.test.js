import { describe, expect, it } from 'bun:test'
import {
  POINTER_FOCUS_GRACE_MS,
  isInsidePopover,
  isPointerDrivenFocusChange,
  popoverTriggerSelector
} from './popover-dismiss'

/** 够用的假节点：只实现判定真正用到的 closest / contains，属性选择器按属性表匹配 */
function node({ attrs = {}, contains = [] } = {}) {
  return {
    closest: (selector) => {
      const match = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(selector)
      if (!match) return null
      const [, attr, value] = match
      if (!(attr in attrs)) return null
      if (value !== undefined && attrs[attr] !== value) return null
      return { selector }
    },
    contains: (target) => contains.includes(target)
  }
}

describe('popover trigger selector', () => {
  it('scopes to one popover when a name is given', () => {
    expect(popoverTriggerSelector('picker')).toBe('[data-popover-trigger="picker"]')
    expect(popoverTriggerSelector()).toBe('[data-popover-trigger]')
  })
})

describe('isInsidePopover', () => {
  const panel = { contains: (target) => target === 'inside' }

  it('treats missing targets as outside', () => {
    expect(isInsidePopover(null, { popover: panel })).toBe(false)
  })

  it('accepts the panel itself and its trigger button', () => {
    expect(isInsidePopover('inside', { popover: panel })).toBe(true)
    const trigger = node({ attrs: { 'data-popover-trigger': 'picker' } })
    expect(isInsidePopover(trigger, { popover: null, trigger: 'picker' })).toBe(true)
  })

  it('keeps another popover trigger as outside', () => {
    // 一个浮层开着时点另一个触发按钮：它不是这个浮层的触发按钮，先关掉再让它打开自己的面板。
    const other = node({ attrs: { 'data-popover-trigger': 'other' } })
    expect(isInsidePopover(other, { popover: null, trigger: 'picker' })).toBe(false)
    // 不给名字时才按「任意触发按钮」放行（没接 ref 的调用方）
    expect(isInsidePopover(other, { popover: null })).toBe(true)
  })

  it('survives targets without closest', () => {
    expect(isInsidePopover({ nodeType: 3 }, { popover: panel, trigger: 'picker' })).toBe(false)
  })
})

describe('isPointerDrivenFocusChange', () => {
  it('treats a focus change right after a click as pointer driven', () => {
    expect(isPointerDrivenFocusChange({ now: 1000, pointerDownAt: 1000 })).toBe(true)
    expect(
      isPointerDrivenFocusChange({ now: 1000 + POINTER_FOCUS_GRACE_MS, pointerDownAt: 1000 })
    ).toBe(true)
  })

  it('keeps real focus changes (keyboard, programmatic) as their own signal', () => {
    expect(
      isPointerDrivenFocusChange({ now: 1000 + POINTER_FOCUS_GRACE_MS + 1, pointerDownAt: 1000 })
    ).toBe(false)
    expect(isPointerDrivenFocusChange({ now: 1000, pointerDownAt: 0 })).toBe(false)
    expect(isPointerDrivenFocusChange({ now: 999, pointerDownAt: 1000 })).toBe(false)
    expect(isPointerDrivenFocusChange({ now: Number.NaN, pointerDownAt: 1000 })).toBe(false)
  })
})
