import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'

const css = readFileSync(new URL('../assets/main-chat.css', import.meta.url), 'utf8')

describe('ask card options', () => {
  it('spaces stacked options and keeps the custom input on its own row', () => {
    const answers = css.match(/\.chat-ask-answers\s*\{([^}]*)\}/)?.[1]
    expect(answers).toMatch(/display:\s*flex/)
    expect(answers).toMatch(/flex-direction:\s*column/)
    expect(answers).toMatch(/gap:\s*6px/)
  })

  it('uses compact bordered rows instead of full-width oversized blocks', () => {
    const option = css.match(/\.main-chat \.chat-ask-option\s*\{([^}]*)\}/)?.[1]
    expect(option).toMatch(/padding:\s*7px 9px/)
    expect(option).toMatch(/border:\s*1px solid var\(--color-line\)/)
    expect(option).toMatch(/border-radius:\s*7px/)
    expect(option).toMatch(/background:\s*var\(--color-canvas\)/)
    expect(css).toMatch(
      /\.chat-ask-option-label\s*\{[^}]*font-weight:\s*600/,
    )
    expect(css).toMatch(
      /\.chat-ask-option-desc\s*\{[^}]*font-size:\s*11\.5px/,
    )
  })

  it('gives two and three choices their own wide-screen grid with an 8px gap', () => {
    expect(css).toMatch(
      /\.chat-ask-answers:has\(> \.chat-ask-option:nth-child\(2\)\):not\(:has\(> \.chat-ask-option:nth-child\(3\)\)\)\s*\{[^}]*grid-template-columns:\s*repeat\(2, minmax\(0, 1fr\)\)/,
    )
    expect(css).toMatch(
      /\.chat-ask-answers:has\(> \.chat-ask-option:nth-child\(3\)\):not\(:has\(> \.chat-ask-option:nth-child\(4\)\)\)\s*\{[^}]*grid-template-columns:\s*repeat\(3, minmax\(0, 1fr\)\)/,
    )
    expect(css).toMatch(
      /\.chat-ask-answers \.chat-ask-input-row\s*\{\s*grid-column:\s*1 \/ -1/,
    )
  })
})
