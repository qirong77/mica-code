import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const renderer = resolve(dirname(fileURLToPath(import.meta.url)))
const source = (file) => readFileSync(resolve(renderer, file), 'utf8')

describe('file receipts in the message footer', () => {
  it('opens the receipts from a compact label next to Fork instead of a card above the reply', () => {
    const files = source('TurnFiles.jsx')
    expect(files).toContain('chat-message-files')
    expect(files).toContain('<ArcoPopover')
    expect(files).toContain('<IconFileDiff size={14}')
    expect(files).toContain("files'} changed")
    expect(files).toContain('Files changed this turn')
    expect(files).not.toContain('📒')
    expect(files).toContain("trigger={['click']}")
    expect(files).not.toContain("trigger={['hover', 'click']}")
    expect(files).not.toContain('previewLimit')
    const chat = source('ChatView.jsx')
    expect(chat).toContain('<TurnFiles files={files} />')
    expect(chat).not.toContain('<TurnFiles files={message.recordedFiles} />')
    expect(chat.indexOf('<IconGitFork size={15} />')).toBeLessThan(
      chat.indexOf('<TurnFiles files={files} />')
    )
  })

  it('keeps the footer visible while the receipt popover is open', () => {
    const css = source('../assets/main-chat.css')
    expect(css).toContain(':has(.chat-message-files.is-open) > .chat-message-footer')
    expect(css).toContain(
      '.main-chat .chat-message-assistant[data-latest-reply] > .chat-message-footer'
    )
  })

  it('uses the portal-safe chat font at a compact size', () => {
    const chatCss = source('../assets/main-chat.css')
    const appCss = source('../assets/app.css')
    expect(appCss).toMatch(/--reading-font:\s*-apple-system/)
    expect(chatCss).toMatch(/\.turn-files\s*\{[^}]*font-family:\s*var\(--reading-font\)/)
    expect(chatCss).toMatch(/\.turn-files\s*\{[^}]*font-size:\s*12px/)
    expect(chatCss).not.toContain('font: var(--chat-log-font-size)/1.5')
  })
})
