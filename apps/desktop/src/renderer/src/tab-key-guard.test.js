import { describe, expect, it } from 'bun:test'
import { installTabKeyGuard, shouldSwallowTab, tabDefaultAllowed } from './tab-key-guard'

/** 只需要 `closest` 的假元素：命中选择器时返回自己，否则 null。 */
function fakeTarget(matches) {
  return { closest: (selector) => (matches(selector) ? {} : null) }
}

const press = (extra = {}) => ({ key: 'Tab', target: fakeTarget(() => false), ...extra })

describe('global Tab guard', () => {
  it('swallows plain Tab outside input areas', () => {
    expect(shouldSwallowTab(press())).toBe(true)
  })

  it('swallows Shift+Tab as well', () => {
    expect(shouldSwallowTab(press({ shiftKey: true }))).toBe(true)
  })

  it('leaves other keys alone', () => {
    expect(shouldSwallowTab(press({ key: 'Enter' }))).toBe(false)
  })

  it('ignores Tab with a modifier, which belongs to the OS or outer window', () => {
    expect(shouldSwallowTab(press({ metaKey: true }))).toBe(false)
    expect(shouldSwallowTab(press({ ctrlKey: true }))).toBe(false)
    expect(shouldSwallowTab(press({ altKey: true }))).toBe(false)
  })

  it('leaves Tab to the IME while composing', () => {
    expect(shouldSwallowTab(press({ isComposing: true }))).toBe(false)
  })

  it('does not re-handle an already prevented Tab', () => {
    expect(shouldSwallowTab(press({ defaultPrevented: true }))).toBe(false)
  })

  it('keeps Tab inside the terminal and the editor', () => {
    const terminal = fakeTarget((selector) => selector.includes('.xterm'))
    const editor = fakeTarget((selector) => selector.includes('.monaco-editor'))
    for (const target of [terminal, editor]) {
      expect(shouldSwallowTab(press({ target }))).toBe(false)
    }
  })

  it('does not wave Tab through for contenteditable, which is the CodeMirror composer', () => {
    // 对话输入框的正文（`.cm-content`）本身就是 contenteditable，按它放行等于不设防。
    const composer = fakeTarget((selector) => selector === '[contenteditable="true"]')
    expect(shouldSwallowTab(press({ target: composer }))).toBe(true)
  })

  it('respects the explicit opt-in marker', () => {
    expect(tabDefaultAllowed(fakeTarget((selector) => selector.includes('data-tab-default')))).toBe(
      true
    )
  })

  it('preventDefaults the captured keydown without stopping propagation', () => {
    const handlers = []
    const target = {
      addEventListener: (type, handler, capture) => handlers.push({ type, handler, capture }),
      removeEventListener: (type, handler) => {
        const index = handlers.findIndex((entry) => entry.handler === handler)
        if (index >= 0) handlers.splice(index, 1)
      }
    }
    const uninstall = installTabKeyGuard(target)
    expect(handlers).toHaveLength(1)
    expect(handlers[0].capture).toBe(true)

    let prevented = 0
    let stopped = 0
    const event = press({
      preventDefault: () => {
        prevented += 1
      },
      stopPropagation: () => {
        stopped += 1
      }
    })
    handlers[0].handler(event)
    expect(prevented).toBe(1)
    expect(stopped).toBe(0)

    uninstall()
    expect(handlers).toHaveLength(0)
  })
})
