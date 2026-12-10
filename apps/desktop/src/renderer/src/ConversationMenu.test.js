import { describe, expect, test } from 'bun:test'
import { conversationMenuPosition } from './ConversationMenu'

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
