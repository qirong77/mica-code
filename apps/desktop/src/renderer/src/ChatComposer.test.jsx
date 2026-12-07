import { describe, expect, it } from 'bun:test'
import { Children, createElement } from 'react'
import { readFileSync } from 'node:fs'
import { renderToStaticMarkup } from 'react-dom/server'
import ChatComposer from './ChatComposer'

const textareaOf = (props) => Children.toArray(ChatComposer(props).props.children)[0]

describe('ChatComposer', () => {
  it('renders native text and placeholder without a custom cursor', () => {
    const textareaRef = { current: null }
    const props = { value: 'hello\n你好 👩‍💻', placeholder: 'Write here', textareaRef }
    const tree = ChatComposer(props)
    const textarea = textareaOf(props)

    expect(tree.type).toBe('div')
    expect(tree.props.className).toBe('chat-composer-input')
    expect(textarea.type).toBe('textarea')
    expect(textarea.props).toMatchObject({
      ref: textareaRef,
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
      '<div class="chat-composer-input"><textarea placeholder="Write here" rows="1" spellCheck="false" autoCapitalize="off" autoCorrect="on" autoComplete="off" aria-label="对话输入">hello\n你好 👩‍💻</textarea></div>'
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

  it('keeps the focused composer border subordinate to the accent color', () => {
    const css = readFileSync(new URL('../assets/main-chat.css', import.meta.url), 'utf8')
    const rule = css.match(/\.main-chat \.chat-composer:focus-within\s*\{([^}]+)\}/)?.[1]
    expect(rule).toContain(
      'border-color: color-mix(in srgb, var(--color-accent) 55%, var(--color-line-strong));'
    )
    expect(rule).not.toMatch(/border-color:\s*var\(--color-accent\)/)
  })

  it('forwards the current textarea value as a string', () => {
    const values = []
    const textarea = textareaOf({ value: '', onChange: (value) => values.push(value) })

    textarea.props.onChange({ currentTarget: { value: '新的草稿\nnext line' } })
    expect(values).toEqual(['新的草稿\nnext line'])
  })

  it('forwards ordinary keys unchanged and leaves composition keys to the native input', () => {
    const events = []
    const textarea = textareaOf({ value: '', onKeyDown: (event) => events.push(event) })
    const enter = { key: 'Enter', keyCode: 13, nativeEvent: { isComposing: false } }
    const shiftEnter = { ...enter, shiftKey: true }
    const arrow = { key: 'ArrowDown', keyCode: 40, nativeEvent: { isComposing: false } }

    for (const event of [enter, shiftEnter, arrow]) textarea.props.onKeyDown(event)
    textarea.props.onKeyDown({ ...enter, nativeEvent: { isComposing: true } })
    textarea.props.onKeyDown({ ...enter, keyCode: 229 })

    expect(events).toEqual([enter, shiftEnter, arrow])
    expect(events[0]).toBe(enter)
  })

  it('passes focus and paste handlers directly to the textarea', () => {
    const onFocus = () => {}
    const onPaste = () => {}
    const textarea = textareaOf({ value: '', onFocus, onPaste })

    expect(textarea.props.onFocus).toBe(onFocus)
    expect(textarea.props.onPaste).toBe(onPaste)
  })
})
