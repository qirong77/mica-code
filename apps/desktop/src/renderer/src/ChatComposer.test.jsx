import { describe, expect, it } from 'bun:test'
import { Children, createElement } from 'react'
import { readFileSync } from 'node:fs'
import { renderToStaticMarkup } from 'react-dom/server'
import ChatComposer from './ChatComposer'

const textareaOf = (props) =>
  Children.toArray(ChatComposer({ ...props, isMobile: true }).props.children)[0]

describe('ChatComposer', () => {
  it('mounts the desktop editor into a single empty host without exposing duplicate draft text', () => {
    const props = {
      value: '你好 [skill:demo](/a)',
      placeholder: 'Write here',
      composerRef: { current: null }
    }
    expect(renderToStaticMarkup(createElement(ChatComposer, props))).toBe(
      '<div class="chat-composer-input"></div>'
    )
    expect(ChatComposer(props).props.value).toBe(props.value)
  })

  it('keeps native text, selection and the placeholder on phones', () => {
    const composerRef = { current: null }
    const props = {
      value: 'hello\n你好 👩‍💻',
      placeholder: 'Write here',
      composerRef,
      isMobile: true
    }
    const tree = ChatComposer(props)
    const textarea = textareaOf(props)

    expect(tree.type).toBe('div')
    expect(tree.props.className).toBe('chat-composer-input')
    expect(textarea.type).toBe('textarea')
    expect(textarea.props).toMatchObject({
      ref: composerRef,
      value: props.value,
      placeholder: props.placeholder,
      rows: 1,
      spellCheck: false,
      autoCapitalize: 'off',
      autoCorrect: 'on',
      autoComplete: 'off',
      'aria-label': '对话输入'
    })
    expect(renderToStaticMarkup(createElement(ChatComposer, props))).toBe(
      '<div class="chat-composer-input"><textarea placeholder="Write here" rows="1" enterKeyHint="enter" spellCheck="false" autoCapitalize="off" autoCorrect="on" autoComplete="off" aria-label="对话输入">hello\n你好 👩‍💻</textarea></div>'
    )
    const empty = renderToStaticMarkup(createElement(ChatComposer, { ...props, value: '' }))
    expect(empty).toContain('placeholder="Write here"')
    expect(empty).toContain('</textarea></div>')
  })

  it('disables the textarea for sessions owned by another machine', () => {
    const textarea = textareaOf({ value: '', disabled: true })
    expect(textarea.props.disabled).toBe(true)
    const css = readFileSync(new URL('../assets/main-chat.css', import.meta.url), 'utf8')
    expect(css).toMatch(
      /\.main-chat \.chat-composer-input > textarea:disabled \{[^}]*cursor: default;[^}]*caret-color: transparent;/
    )
    expect(css).toMatch(
      /\.main-chat \.chat-composer-input > textarea \{[^}]*font-weight: inherit;[^}]*caret-color: auto;/
    )
  })

  it('uses only a subtle neutral border while editing, without a focus halo or layout shift', () => {
    const css = readFileSync(new URL('../assets/main-chat.css', import.meta.url), 'utf8')
    const focus = css.match(/\.chat-composer:has\(\.chat-composer-input :focus\)\s*\{([^}]+)\}/)?.[1]
    expect(focus).toContain('border-color: var(--color-line)')
    expect(focus).not.toMatch(/--color-accent|box-shadow|outline|border-width|padding|margin/)
    // 输入区自己不画 outline：卡里再套一圈线就是框里套框。
    expect(css).toMatch(/\.chat-composer-input > textarea:focus-visible \{[^}]*outline: none;/)
  })

  it('uses the renderer fg-faint for the desktop placeholder, not Arco text-3', () => {
    const css = readFileSync(new URL('../assets/main-chat.css', import.meta.url), 'utf8')
    // 亮色外观把 Arco 的 --color-text-3 抬到 fg-soft，借过来占位提示几乎和正文一样黑。
    expect(css).toMatch(
      /\.main-chat \.chat-composer-input \.cm-placeholder \{[^}]*color: var\(--color-fg-faint\);/
    )
    expect(css).not.toMatch(/\.cm-placeholder \{[^}]*--color-text-3/)
  })

  it('sizes the native caret to the text, padding the line for the old spacing', () => {
    const css = readFileSync(new URL('../assets/main-chat.css', import.meta.url), 'utf8')
    // Chromium 的原生光标高度就是行盒高度：line-height 1.8 时空输入框里的光标
    // 比占位字高一大截。行距改由 .cm-line 的上下 padding 撑开。
    expect(css).toMatch(
      /\.main-chat \.chat-composer-input \.cm-editor \{[^}]*font: var\(--composer-font-size\)\/1\.4 /
    )
    expect(css).toMatch(/\.main-chat \.chat-composer-input \.cm-line \{[^}]*padding: 0\.2em 0;/)
  })

  it('keeps editable code backgrounds in the native caret paint order', () => {
    const css = readFileSync(new URL('../assets/main-chat.css', import.meta.url), 'utf8')
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    for (const kind of ['code', 'pre', 'source']) {
      const styles = rules
        .filter(([, selector]) => selector.includes(`.composer-${kind}`))
        .map(([, , body]) => body)
        .join('\n')
      expect(styles).toContain('vertical-align:')
      expect(styles).not.toMatch(/position:\s*(relative|absolute|fixed|sticky)/)
    }
  })

  it('forwards the current textarea value as a string', () => {
    const values = []
    const textarea = textareaOf({ value: '', onChange: (value) => values.push(value) })

    textarea.props.onChange({ currentTarget: { value: '新的草稿\nnext line' } })
    expect(values).toEqual(['新的草稿\nnext line'])
  })

  it('forwards desktop shortcuts before the editor keymap, except during composition', () => {
    const events = []
    const textarea = ChatComposer({ value: '', onKeyDown: (event) => events.push(event) })
    const enter = { key: 'Enter', keyCode: 13, nativeEvent: { isComposing: false } }
    const shiftEnter = { ...enter, shiftKey: true }
    const arrow = { key: 'ArrowDown', keyCode: 40, nativeEvent: { isComposing: false } }

    for (const event of [enter, shiftEnter, arrow]) textarea.props.onKeyDown(event)
    textarea.props.onKeyDown({ ...enter, nativeEvent: { isComposing: true } })
    textarea.props.onKeyDown({ ...enter, keyCode: 229 })

    expect(events).toEqual([enter, shiftEnter, arrow])
    expect(events[0]).toBe(enter)
  })

  it('blocks send, paste and drops in a disabled desktop composer', () => {
    const events = []
    const handle = () => events.push('edit')
    const input = ChatComposer({
      disabled: true,
      onKeyDown: handle,
      onPaste: handle,
      onDrop: handle
    })
    input.props.onKeyDown({ key: 'Enter', nativeEvent: {} })
    input.props.onDrop({ preventDefault: () => events.push('blocked') })
    expect(input.props.onPaste).toBeUndefined()
    expect(events).toEqual(['blocked'])
  })

  it('keeps mobile Enter native and only forwards an explicit keyboard shortcut', () => {
    const events = []
    const textarea = textareaOf({ isMobile: true, onKeyDown: (event) => events.push(event) })
    const enter = { key: 'Enter', keyCode: 13, nativeEvent: { isComposing: false } }
    expect(textarea.props.enterKeyHint).toBe('enter')
    textarea.props.onKeyDown(enter)
    textarea.props.onKeyDown({ ...enter, shiftKey: true })
    textarea.props.onKeyDown({ ...enter, ctrlKey: true, keyCode: 229 })
    expect(events).toHaveLength(0)
    const shortcut = { ...enter, metaKey: true }
    textarea.props.onKeyDown(shortcut)
    expect(events).toEqual([shortcut])
  })

  it('passes focus and paste handlers directly to the textarea', () => {
    const onFocus = () => {}
    const onPaste = () => {}
    const textarea = textareaOf({ value: '', onFocus, onPaste })

    expect(textarea.props.onFocus).toBe(onFocus)
    expect(textarea.props.onPaste).toBe(onPaste)
  })
})
