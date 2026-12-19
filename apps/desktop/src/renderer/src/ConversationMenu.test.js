import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ConversationMenuRow, conversationMenuPosition, submenuPosition } from './ConversationMenu'

describe('conversationMenuPosition', () => {
  const vw = 1000
  const vh = 800

  test('keeps the pointer anchor when the menu fits', () => {
    expect(conversationMenuPosition(120, 80, 200, 215, vw, vh)).toEqual({ x: 120, y: 80 })
  })

  test('pulls the menu back inside the window instead of overflowing it', () => {
    expect(conversationMenuPosition(950, 700, 200, 215, vw, vh)).toEqual({ x: 796, y: 581 })
  })

  test('a menu taller than the window still starts at the inset', () => {
    expect(conversationMenuPosition(300, 100, 200, 900, vw, vh)).toEqual({ x: 300, y: 4 })
  })

  test('a menu wider than the window still claims the left inset', () => {
    expect(conversationMenuPosition(600, 100, 1200, 215, vw, vh)).toEqual({ x: 4, y: 100 })
  })
})

describe('submenuPosition', () => {
  const anchor = { left: 100, right: 320, top: 200 }

  test('opens against the right edge of the trigger row, top aligned', () => {
    expect(submenuPosition(anchor, 190, 160, 1280, 800)).toEqual({ x: 324, y: 200 })
  })

  test('flips to the left of the trigger row when the right side overflows', () => {
    expect(submenuPosition({ left: 980, right: 1200, top: 100 }, 190, 160, 1280, 800)).toEqual({
      x: 786,
      y: 100
    })
  })

  test('pulls back upward near the bottom edge and clamps to the top inset', () => {
    expect(submenuPosition(anchor, 190, 160, 1280, 300)).toEqual({ x: 324, y: 136 })
    expect(submenuPosition(anchor, 190, 900, 1280, 800)).toEqual({ x: 324, y: 4 })
  })
})

describe('ConversationMenuRow', () => {
  test('renders an optional shortcut hint on the trailing edge', () => {
    const html = renderToStaticMarkup(
      createElement(ConversationMenuRow, { label: 'Commit', hint: '⇧⌘G' })
    )
    expect(html).toContain('Commit')
    expect(html).toContain('⇧⌘G')
    expect(html).not.toContain('hint=')
  })
})
