import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { createElement } from '../../../../../node_modules/react/index.js'
import { renderToStaticMarkup } from '../../../../../node_modules/react-dom/server.node.js'
import { ArcoAction } from '@mica-config-ui/web'
import { browserCountBadge } from './browser-control'
import { terminalIconBadge } from './terminal-control'

const source = readFileSync(new URL('./App.jsx', import.meta.url), 'utf8')
// 浏览器按钮搬进了 BrowserWindowsButton：窗口一多，它仍然是顶栏上的同一枚图标，
// 所以几何断言跟着它走，而不是留在 App.jsx 里。
const browserSource = readFileSync(new URL('./BrowserWindowsButton.jsx', import.meta.url), 'utf8')
const actionsOf = (text) =>
  Array.from(text.matchAll(/<ArcoAction\b[\s\S]*?<\/ArcoAction>/g), ([action]) => action)

const cases = [
  {
    name: 'terminal panel toggle',
    action: () =>
      actionsOf(source).find((value) => value.includes('onClick={toggleActiveTerminal}'))
  }
]

// 带计数的两枚动作（终端窗口、浏览器）跟着同一行右侧的 git 变更量走：数字写在按钮里、
// 图标右边，`iconOnly` 因此不成立。挂在盒子右下角外面会被 32px 高的顶栏切掉底边
// （下面的内容区是定位元素，画在顶栏之上）。
const counted = [
  {
    name: 'controlled terminal',
    action: () =>
      actionsOf(source).find((value) =>
        value.includes('onClick={() => toggleTerminalControl(terminal)}')
      )
  },
  {
    name: 'browser windows',
    action: () => actionsOf(browserSource).find((value) => value.includes('aria-haspopup="menu"'))
  }
]

describe('App header icon actions', () => {
  test('keeps the window-control cluster out of the mobile header', () => {
    const start = source.lastIndexOf('<header', source.indexOf('data-header-actions'))
    const header = source.slice(start, source.indexOf('</header>', start))
    const marker = header.indexOf('data-header-actions')
    const actions = header.slice(marker, header.lastIndexOf('</div>'))
    expect(marker).toBeGreaterThanOrEqual(0)
    for (const action of [
      'PluginHeaderEntries',
      'activeTerminals.map',
      'BrowserWindowsButton',
      'toggleActiveTerminal',
      'openProjectEditor'
    ]) {
      expect(actions).toContain(action)
    }
    expect(header.slice(0, header.indexOf('data-header-actions'))).toContain(
      'aria-label="会话列表"'
    )
  })

  for (const { name, action: find } of cases) {
    test(`${name} uses Arco icon-only geometry in idle and pressed states`, () => {
      const action = find()
      expect(action).toBeDefined()
      expect(action).toMatch(/\siconOnly\s/)
      const className = action.match(/className="([^"]+)"/)?.[1]
      expect(className).toContain('size-6')
      expect(className).toContain('place-items-center')

      for (const pressed of [false, true]) {
        for (const badge of ['', '1']) {
          const html = renderToStaticMarkup(
            createElement(
              ArcoAction,
              { iconOnly: true, className, 'aria-pressed': pressed },
              createElement('svg', { width: 14, height: 14 }),
              badge ? createElement('span', { className: 'absolute' }, badge) : null
            )
          )
          expect(html).toContain('arco-btn-icon-only')
          expect(html).toContain(pressed ? 'arco-btn-secondary' : 'arco-btn-text')
          expect(html).toContain(`aria-pressed="${pressed}"`)
          expect(html).not.toContain('<span></span>')
        }
      }
    })
  }

  for (const { name, action: find } of counted) {
    test(`${name} keeps the count inside a 24px row instead of overflowing it`, () => {
      const action = find()
      expect(action).toBeDefined()
      expect(action).toContain('iconOnly={!badge}')
      // 有计数：图标与数字同一行、按钮自己长高到 24px；没有计数：退回 24px 见方的图标位。
      expect(action).toContain('flex h-6 shrink-0 items-center justify-center gap-1 px-1')
      expect(action).toContain('grid size-6 shrink-0 place-items-center')
      // 角标不再挂在盒子外面：那正是被顶栏底边切掉一半的那个写法。
      expect(action).not.toContain('absolute -bottom-0.5')
      expect(action).not.toContain('text-[8px]')
    })
  }

  test('empty control badges do not create a second grid item through Arco string children', () => {
    for (const [action, badgeOf] of [
      [
        actionsOf(source).find((value) =>
          value.includes('onClick={() => toggleTerminalControl(terminal)}')
        ),
        terminalIconBadge
      ],
      [
        actionsOf(browserSource).find((value) => value.includes('aria-haspopup="menu"')),
        browserCountBadge
      ]
    ]) {
      // 两个角标实现在「没内容」时都必须给空串：空串会被 Arco 当成第二格内容。
      // 浏览器那枚有一扇窗口就写 1（见 browser-control 的 browserCountBadge），
      // 所以「没有内容」指的是没有窗口；终端是列表里的序号，一扇时不写。
      expect(badgeOf([], { id: 'one' })).toBe('')
      expect(action).toContain('{badge ? (')
      expect(action).toContain(') : null}')
      expect(action).not.toContain('{badge && (')
    }
  })

  test('locks the header window controls in share view', () => {
    const start = source.lastIndexOf('<header', source.indexOf('data-header-actions'))
    const header = source.slice(start, source.indexOf('</header>', start))
    expect(header.match(/disabled=\{shareView\}/g)?.length).toBeGreaterThanOrEqual(4)
    expect(header).toContain('disabled={shareView}')
  })

  test('share link document title follows the session title', () => {
    expect(source).toContain('document.title = shareSessionTitle')
    expect(source).toContain('activeSessionRow?.title || activeNode?.text')
  })
})
