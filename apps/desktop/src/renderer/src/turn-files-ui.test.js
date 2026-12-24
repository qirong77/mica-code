import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const renderer = resolve(dirname(fileURLToPath(import.meta.url)))
const source = (file) => readFileSync(resolve(renderer, file), 'utf8')

describe('file receipts in the message footer', () => {
  it('opens the receipts from an icon next to Fork instead of a card above the reply', () => {
    const files = source('TurnFiles.jsx')
    expect(files).toContain('chat-message-files')
    expect(files).toContain('<ArcoPopover')
    expect(files).toContain('<IconFileDiff size={15}')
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
    expect(source('../assets/main-chat.css')).toContain(
      ':has(.chat-message-files.is-open) > .chat-message-footer'
    )
  })
})
