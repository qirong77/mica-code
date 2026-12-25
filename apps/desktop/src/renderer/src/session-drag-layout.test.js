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

it('aligns document, draft and nested session names in one icon column, selecting only visible content', () => {
  const props = {
    sessions: [
      { id: 'parent', title: 'Parent' },
      { id: 'child', parentSessionId: 'parent', title: 'Child' }
    ],
    documents: [{ id: 'note.md', name: 'Note', path: '/notes/note.md', updatedAt: Date.now() }],
    pins: {},
    projects: { groups: [], assignments: {} },
    sortOrder: {},
    draftTabs: [{ id: 'draft', text: 'Draft' }],
    openBySession: { parent: 'tab' },
    activeSessionId: 'parent',
    unread: {}
  }
  const render = (activeDocumentId) =>
    renderToStaticMarkup(createElement(SessionTree, { ...props, activeDocumentId }))
  const tree = render('note.md')
  const rows = tree.match(/<div role="treeitem"[^>]*>[\s\S]*?<\/div>/g) || []
  expect(rows).toHaveLength(4)
  for (const row of rows) expect(row.match(/session-row-icon/g)).toHaveLength(1)
  expect(tree.match(/aria-selected="true"/g)).toHaveLength(1)
  expect(rows.find((row) => row.includes('aria-selected="true"'))).toContain('>Note<')
  const parent = rows.find((row) => row.includes('data-reveal-key="s:parent"'))
  expect(parent).toMatch(/>Parent<[\s\S]*<button[^>]*aria-expanded="true"/)
  expect(render(null)).toMatch(/aria-selected="true"[^>]*data-reveal-key="s:parent"/)
})

it('shows waiting and running rows first in All, without duplicates or losing the children left behind', () => {
  const props = {
    sessions: [
      { id: 'pin', title: 'Pinned task', remoteRunning: true },
      { id: 'grouped', title: 'Grouped task', awaiting: true },
      { id: 'parent', title: 'Running parent', remoteRunning: true },
      { id: 'child', title: 'Finished child', parentSessionId: 'parent' },
      { id: 'idle', title: 'Finished session' }
    ],
    pins: { pin: 1 },
    projects: { groups: [{ id: 'g', name: 'Team' }], assignments: { grouped: 'g' } },
    sortOrder: {},
    draftTabs: [{ id: 'draft', text: 'Running draft' }],
    openBySession: { parent: 'tab' },
    activeSessionId: 'parent',
    unread: { draft: { running: true } }
  }
  const tree = renderToStaticMarkup(createElement(SessionTree, props))
  const tasks = tree.match(/<section class="session-focus-tasks"[\s\S]*?<\/section>/)?.[0]
  expect(tasks).toContain('Grouped task')
  expect(tasks.indexOf('Grouped task')).toBeLessThan(tasks.indexOf('Pinned task'))
  expect(tasks).toContain('Running draft')
  expect(tasks).toMatch(/aria-selected="true"[^>]*data-reveal-key="s:parent"/)
  expect(tasks).not.toContain('Finished child')
  expect(tree.indexOf('当前任务')).toBeLessThan(tree.indexOf('>Pinned<'))
  for (const key of ['s:pin', 's:grouped', 's:parent', 's:child', 's:idle', 'd:draft']) {
    expect(tree.split(`data-reveal-key="${key}"`)).toHaveLength(2)
  }
  const idle = renderToStaticMarkup(createElement(SessionTree, {
    ...props,
    sessions: props.sessions.map((row) => ({ ...row, remoteRunning: false, awaiting: false })),
    unread: {}
  }))
  expect(idle).not.toContain('session-focus-tasks')
  expect(idle).toMatch(/>Pinned<[\s\S]*Pinned task[\s\S]*>Projects<[\s\S]*Grouped task[\s\S]*>Recent</)
})

it('only floats actions on hover-capable desktops, with keyboard focus and no width animation', () => {
  const desktop = css.split('(hover: hover) and (pointer: fine)')[1]
  expect(desktop).toContain('.session-tree-scroll:not([data-mobile])')
  expect(desktop).toMatch(/\.session-group-actions\s*\{[^}]*position: absolute/)
  expect(css).toContain(':has(button:focus-visible)')
  expect(css).not.toMatch(/transition:[^;]*\b(all|width|padding|margin|gap)\b/)
})
