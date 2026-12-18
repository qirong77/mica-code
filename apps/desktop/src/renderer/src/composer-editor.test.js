import { describe, expect, test } from 'bun:test'
import { undo, undoDepth } from '@codemirror/commands'
import { EditorView } from '@codemirror/view'
import { completionInsertText } from './chat-completions'
import { composerDecorations, referenceAction } from './composer-decorations'
import { composerState } from './composer-editor'
import { composerSpans, leadingCommand } from './composer-markdown'
import { prefixPanelDraft } from './plugin-panels'

const commands = [
  { name: 'thread', insert: '/thread ', description: '选择一个 Thread 开始本轮' },
  { name: 'review', insert: '/review ' },
  { name: 'prompt', insert: '请帮我检查…' }
]
const stateOf = (text, props) => composerState(text, { commands, ...props }, () => {})
const select = (state, anchor, head = anchor) => state.update({ selection: { anchor, head } }).state
const act = (state, key) => referenceAction(state, composerSpans(state), key)
function widgets(state, focused = true) {
  const results = []
  const decorations = composerDecorations(state, composerSpans(state), focused)
  decorations.between(0, state.doc.length, (from, to, decoration) => {
    if (decoration.spec.widget) results.push({ from, to, widget: decoration.spec.widget })
  })
  return results
}

describe('desktop composer', () => {
  test('keeps UTF-16 offsets and the exact source including quoting, CRLF and whitespace', () => {
    const raw = completionInsertText({
      kind: 'skill',
      name: 'browser-control',
      path: '/用户/a (1)/SKILL.md'
    })
    const text = `🧩 请用 ${raw}\r\n[mcp:工具](https://example.org/api) [说明](https://a.dev/v(2)) `
    const state = stateOf(text)
    expect(state.sliceDoc()).toBe(text)
    expect(composerSpans(state).map(({ kind, target }) => [kind, target])).toEqual([
      ['skill', '/用户/a (1)/SKILL.md'],
      ['mcp', 'https://example.org/api'],
      ['link', 'https://a.dev/v(2)']
    ])
    const [skill] = widgets(state)
    expect(state.sliceDoc(skill.from, skill.to)).toBe(raw.trim())
    expect(state.sliceDoc(skill.to, skill.to + 1)).toBe(' ')
  })

  test('reveals just the intersected syntax, recloses on blur or Escape, and never records a text edit', () => {
    const state = stateOf('看 [文档](https://a) 和 [skill:test](/path)')
    const [first, second] = composerSpans(state)
    expect(widgets(select(state, first.from))).toHaveLength(2)
    expect(widgets(select(state, first.to))).toHaveLength(2)
    const inside = select(state, first.labelEnd)
    expect(widgets(inside).map((x) => x.from)).toEqual([second.from])
    expect(widgets(inside, false)).toHaveLength(2)
    expect(widgets(select(state, first.from, second.to))).toHaveLength(0)
    const escaped = inside.update(act(inside, 'Escape')).state
    expect(escaped.selection.main.head).toBe(first.to)
    expect(widgets(escaped)).toHaveLength(2)
    expect(escaped.sliceDoc()).toBe(state.sliceDoc())
    expect(undoDepth(escaped)).toBe(0)
  })

  test('preserves incomplete links, escaped examples, inline code and quoted code blocks', () => {
    const state = stateOf(
      '`[skill:a](/x)` \\[not](x) **重点** _强调_\n```ts\n[bad](x) @a.js\n```\n[broken](x'
    )
    expect(widgets(state)).toHaveLength(0)
    expect(composerSpans(state).map((x) => x.kind)).toEqual(['code', 'strong', 'emphasis', 'pre'])
  })

  test('recognizes local images with spaces and file completions, skipping email and plain names', () => {
    const file = completionInsertText({ kind: 'file', path: 'docs/示 例.md' })
    const state = stateOf(
      `[Image](/Application Support/a.png) ${file} @src/index.ts a@b.net @alice`
    )
    expect(composerSpans(state).map((x) => [x.kind, x.label])).toEqual([
      ['image', 'a.png'],
      ['file', '@示 例.md'],
      ['file', '@index.ts']
    ])
    expect(widgets(stateOf('@src/index.ts'))).toHaveLength(0)
    expect(widgets(stateOf('@src/index.ts '))).toHaveLength(1)
  })

  test('deletes one completed reference and its separator as one undoable edit', () => {
    const text = '看 [skill:a](a) [skill:b](b) '
    const before = stateOf(text)
    let state = before.update(act(before, 'Backspace')).state
    expect(state.sliceDoc()).toBe('看 [skill:a](a) ')
    expect(undoDepth(state)).toBe(1)
    expect(
      undo({
        state,
        dispatch: (tr) => {
          state = tr.state
        }
      })
    ).toBe(true)
    expect(state.sliceDoc()).toBe(text)
    expect(act(select(before, 5), 'Backspace')).toBeNull()
    expect(act(select(before, 0, 5), 'Delete')).toBeNull()
    expect(act(stateOf(text + ' '), 'Backspace')).toBeNull()
  })

  test('keeps disabled sessions inert', () => {
    const state = stateOf('[skill:a](a)', { disabled: true })
    expect(state.readOnly).toBe(true)
    expect(state.facet(EditorView.editable)).toBe(false)
    expect(act(state, 'Backspace')).toBeNull()
  })
})

describe('plugin command at the start of a prompt', () => {
  test('only recognizes complete, visible plugin prefixes, with no action dispatch', () => {
    for (const text of ['/thread x', '/thread resume 新要求', '  /THREAD\n细节', '/review src/a.ts']) {
      const prefix = leadingCommand(text, commands)
      expect(text.slice(prefix.from, prefix.to)).toBe(text.trim().split(/\s/)[0])
    }
    for (const text of [
      '/th',
      '/thread',
      '/threads x',
      '/thread/path x',
      '参考 /thread x',
      'a\n/thread x',
      '/prompt x'
    ]) {
      expect(leadingCommand(text, commands)).toBeNull()
    }
    expect(leadingCommand('/thread x', [])).toBeNull()
  })

  test('shows the plugin hint after completion without including it in the text', () => {
    const state = stateOf('/thread ')
    const [prefix, hint] = widgets(state)
    expect(prefix.widget.span.label).toBe('/thread')
    expect(hint.widget.text).toBe(commands[0].description)
    expect(state.sliceDoc()).toBe('/thread ')
    expect(widgets(stateOf('/thread status'))).toHaveLength(1)
  })

  test('preserves a multiline draft and its links on panel insertion and prefix removal', () => {
    const body = '用 [skill:a](/a)\n检查 `hello`'
    const prefix = prefixPanelDraft('/thread', body)
    const state = stateOf(prefixPanelDraft('/thread', prefix))
    expect(state.sliceDoc()).toBe(`/thread ${body}`)
    expect(widgets(state).map((x) => x.widget.span.kind)).toEqual(['command', 'skill'])
    for (const [key, caret] of [
      ['Delete', 0],
      ['Backspace', 8]
    ]) {
      const atEdge = select(state, caret)
      expect(atEdge.update(act(atEdge, key)).state.sliceDoc()).toBe(body)
    }
    expect(act(select(state, 2), 'Backspace')).toBeNull()
  })
})
