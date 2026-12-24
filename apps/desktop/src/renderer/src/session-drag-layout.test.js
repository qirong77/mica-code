import { expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { SessionTree } from './SessionTree'

const css = readFileSync(new URL('../assets/session-tree.css', import.meta.url), 'utf8')

it('keeps the drag hint out of layout and pointer hit testing', () => {
  const source = readFileSync(new URL('./SessionTree.jsx', import.meta.url), 'utf8')
  const hint = source.match(/\{drag && !searching && \(\s*<p className="([^"]+)"/)
  expect(hint).not.toBeNull()
  const classes = hint[1].split(/\s+/)
  expect(classes).toContain('absolute')
  expect(classes).toContain('pointer-events-none')
  expect(classes).toContain('bottom-0')
  expect(css).toMatch(/\[data-dragging\] :is\([^)]*\)\s*\{[^}]*transition-property: opacity/)
})

it('keeps selection, expansion and fixed child drag restrictions on the rendered rows', () => {
  const tree = renderToStaticMarkup(
    createElement(SessionTree, {
      sessions: [
        { id: 'root', title: 'Parent' },
        { id: 'child', parentSessionId: 'root', title: 'Child' }
      ],
      pins: {},
      projects: {
        groups: [{ id: 'group', name: 'A project' }],
        assignments: { root: 'group' }
      },
      sortOrder: {},
      draftTabs: [],
      openBySession: { root: 'tab' },
      activeSessionId: 'root',
      unread: {}
    })
  )
  const row = (id) => tree.match(new RegExp(`<div [^>]*data-reveal-key="s:${id}"[^>]*>`))?.[0]
  expect(row('root')).toContain('role="treeitem"')
  expect(row('root')).toContain('aria-selected="true"')
  expect(row('root')).toContain('aria-expanded="true"')
  expect(row('root')).toContain('bg-active')
  expect(row('root')).toContain('draggable="true"')
  expect(row('child')).toContain('aria-selected="false"')
  expect(row('child')).toContain('draggable="false"')
  expect(tree).toContain('aria-label="A project 分组操作"')
  expect(tree).toContain('session-group-actions')
})

it('only floats actions on hover-capable desktops, with keyboard focus and no width animation', () => {
  const desktop = css.split('(hover: hover) and (pointer: fine)')[1]
  expect(desktop).toContain('.session-tree-scroll:not([data-mobile])')
  expect(desktop).toMatch(/\.session-group-actions\s*\{[^}]*position: absolute/)
  expect(css).toContain(':has(button:focus-visible)')
  expect(css).not.toMatch(/transition:[^;]*\b(all|width|padding|margin|gap)\b/)
})
