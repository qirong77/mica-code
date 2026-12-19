import { describe, expect, it } from 'bun:test'
import {
  CHAT_ACTION_COMMIT,
  CHAT_ACTION_QUICK_COMPACT,
  chatActionShortcut,
  chatShortcutBlockedTarget,
  chatShortcutLabel
} from './chat-shortcuts'

const keyEvent = (overrides = {}) => ({
  key: 'g',
  code: 'KeyG',
  metaKey: false,
  ctrlKey: false,
  shiftKey: true,
  altKey: false,
  repeat: false,
  isComposing: false,
  keyCode: 0,
  ...overrides
})

const fakeTarget = ({ chat = false, blocked = '', editable = false } = {}) => ({
  closest(selector) {
    if (blocked && selector.includes(blocked)) return {}
    if (chat && selector === '.chat-view') return {}
    if (editable && selector.includes('textarea')) return {}
    return null
  }
})

describe('chatActionShortcut', () => {
  it('binds ⇧⌘G / ⇧⌘E on macOS', () => {
    expect(chatActionShortcut(keyEvent({ metaKey: true }), 'darwin')).toBe(CHAT_ACTION_COMMIT)
    expect(chatActionShortcut(keyEvent({ key: 'e', code: 'KeyE', metaKey: true }), 'darwin')).toBe(
      CHAT_ACTION_QUICK_COMPACT
    )
  })

  it('binds Ctrl+Shift on other platforms and keeps the two modifiers apart', () => {
    expect(chatActionShortcut(keyEvent({ ctrlKey: true }), 'win32')).toBe(CHAT_ACTION_COMMIT)
    expect(chatActionShortcut(keyEvent({ metaKey: true }), 'win32')).toBeNull()
    expect(chatActionShortcut(keyEvent({ ctrlKey: true }), 'darwin')).toBeNull()
    expect(chatActionShortcut(keyEvent({ metaKey: true, ctrlKey: true }), 'darwin')).toBeNull()
  })

  it('falls back to event.key when code is missing, and rejects non-shortcut keys', () => {
    expect(chatActionShortcut(keyEvent({ key: 'G', code: '' }), 'darwin')).toBeNull()
    expect(chatActionShortcut(keyEvent({ key: 'G', code: '', metaKey: true }), 'darwin')).toBe(
      CHAT_ACTION_COMMIT
    )
    expect(chatActionShortcut(keyEvent({ key: 'E', code: '', metaKey: true }), 'darwin')).toBe(
      CHAT_ACTION_QUICK_COMPACT
    )
    expect(
      chatActionShortcut(keyEvent({ key: 'x', code: 'KeyX', metaKey: true }), 'darwin')
    ).toBeNull()
  })

  it('ignores repeats, extra modifiers and IME composition', () => {
    expect(chatActionShortcut(keyEvent({ metaKey: true, repeat: true }), 'darwin')).toBeNull()
    expect(chatActionShortcut(keyEvent({ metaKey: true, altKey: true }), 'darwin')).toBeNull()
    expect(chatActionShortcut(keyEvent({ metaKey: true, shiftKey: false }), 'darwin')).toBeNull()
    expect(chatActionShortcut(keyEvent({ metaKey: true, isComposing: true }), 'darwin')).toBeNull()
    expect(chatActionShortcut(keyEvent({ metaKey: true, keyCode: 229 }), 'darwin')).toBeNull()
  })
})

describe('chatShortcutLabel', () => {
  it('shows the platform-specific menu hint', () => {
    expect(chatShortcutLabel(CHAT_ACTION_COMMIT, 'darwin')).toBe('⇧⌘G')
    expect(chatShortcutLabel(CHAT_ACTION_QUICK_COMPACT, 'darwin')).toBe('⇧⌘E')
    expect(chatShortcutLabel(CHAT_ACTION_COMMIT, 'linux')).toBe('Ctrl+Shift+G')
    expect(chatShortcutLabel('session-menu:unknown:action', 'darwin')).toBe('')
  })
})

describe('chatShortcutBlockedTarget', () => {
  it('allows the chat view, unfocused body and plain sidebar buttons', () => {
    expect(chatShortcutBlockedTarget(fakeTarget({ chat: true }))).toBe(false)
    expect(chatShortcutBlockedTarget(fakeTarget())).toBe(false)
    expect(chatShortcutBlockedTarget(fakeTarget({ editable: true, chat: true }))).toBe(false)
  })

  it('leaves terminal, editor, dialogs, config overlay and outside inputs alone', () => {
    for (const blocked of [
      '.xterm',
      '.monaco-editor',
      '[role="dialog"]',
      '[data-mica-config-modal]',
      '.config-page-overlay'
    ]) {
      expect(chatShortcutBlockedTarget(fakeTarget({ chat: true, blocked }))).toBe(true)
    }
    expect(chatShortcutBlockedTarget(fakeTarget({ chat: false, editable: true }))).toBe(true)
  })
})
