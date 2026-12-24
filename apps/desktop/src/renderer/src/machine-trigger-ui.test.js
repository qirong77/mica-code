import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'

const css = readFileSync(new URL('../assets/app.css', import.meta.url), 'utf8')
const picker = readFileSync(new URL('../../../../../plugins/mica-server/MachinePicker.jsx', import.meta.url), 'utf8')

describe('remote machine trigger', () => {
  it('adds the remote class and explains the state in the accessible name', () => {
    expect(picker).toContain("composer-machine-trigger${remoteMachine ? ' is-remote' : ''}")
    expect(picker).toContain("当前是另一台电脑")
  })

  it('beats the Arco secondary button rule with a scoped accent treatment', () => {
    expect(css).toMatch(
      /\.main-chat \.composer-machine-trigger\.is-remote\s*\{[^}]*font-weight:\s*600/
    )
    expect(css).toMatch(
      /\.main-chat \.composer-machine-trigger\.is-remote\s*\{[^}]*background:\s*var\(--color-accent-subtle\)/
    )
    expect(css).toMatch(
      /\.main-chat\.is-mobile \.chat-workspace-toolbar \.composer-machine-trigger\.is-remote\s*\{[^}]*color:\s*var\(--color-accent\)/
    )
  })
})
