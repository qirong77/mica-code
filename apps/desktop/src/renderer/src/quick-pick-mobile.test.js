import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'

const dialog = readFileSync(new URL('./QuickPickDialog.jsx', import.meta.url), 'utf8')
const mobileCss = readFileSync(new URL('../assets/chat-mobile.css', import.meta.url), 'utf8')
const appCss = readFileSync(new URL('../assets/app.css', import.meta.url), 'utf8')
const machinePicker = readFileSync(
  new URL('../../../../../plugins/mica-server/MachinePicker.jsx', import.meta.url),
  'utf8'
)

describe('mobile quick pick sheets', () => {
  it('drops anchor positioning and portals a sheet on mobile', () => {
    expect(dialog).toContain('useIsMobile(CHAT_MOBILE_QUERY)')
    expect(dialog).toContain('useQuickPickAnchor(anchorRef, { align, enabled: !sheet && !caret && !!anchorRef })')
    expect(dialog).toContain('data-mobile={sheet || undefined}')
    expect(dialog).toContain("is-mobile-sheet")
    expect(dialog).toContain('portal || sheet ? createPortal(content, document.body) : content')
    expect(dialog).toMatch(/<ArcoAction\s+iconOnly\s+className="quick-pick-close"/)
  })

  it('pins the sheet above the keyboard and enlarges touch targets', () => {
    expect(mobileCss).toMatch(
      /\.quick-pick-dialog\.mica-picker-surface\[data-mobile\] \{[^}]*position: fixed/
    )
    expect(mobileCss).toMatch(
      /\.quick-pick-dialog\.mica-picker-surface\[data-mobile\] \{[^}]*var\(--vvh, 100dvh\)/
    )
    expect(mobileCss).toMatch(
      /\.quick-pick-dialog\.mica-picker-surface\[data-mobile\] \{[^}]*border-radius: 16px/
    )
    expect(mobileCss).toMatch(/\.quick-pick-dialog\[data-mobile\] input[^{]*\{[^}]*font-size: 16px/)
    expect(mobileCss).toMatch(
      /\.quick-pick-dialog\[data-mobile\][^{]*:is\(\.quick-pick-option, \.quick-pick-row, \.mica-picker-row\) \{[^}]*min-height: 44px/
    )
    expect(mobileCss).not.toContain('quick-pick-sheet-in')
    expect(mobileCss).toContain('animation: motion-sheet-in var(--motion-base) var(--ease-soft) backwards')
    expect(appCss).toContain('@keyframes motion-sheet-in')
  })

  it('keeps the machine picker compact without the old footer row', () => {
    expect(machinePicker).toContain('quick-pick-machine-search')
    expect(machinePicker).not.toContain('quick-pick-machine-foot')
    expect(machinePicker).not.toContain('quick-pick-machine-close')
    expect(mobileCss).not.toContain('quick-pick-machine-foot')
    expect(mobileCss).not.toContain('quick-pick-machine-close')
  })
})
