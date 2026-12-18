import { isolateHistory } from '@codemirror/commands'
import { syntaxTree } from '@codemirror/language'
import { Facet } from '@codemirror/state'
import { Decoration, ViewPlugin, WidgetType, keymap } from '@codemirror/view'
import { composerCommands, composerSpans, editingSpan } from './composer-markdown'

// The host spans belong to CodeMirror. Their contents are React portals in the same
// Arco provider as the chat toolbar, with one lifecycle for the entire composer.
export const composerTags = Facet.define({ combine: (values) => values[0] })

class ReferenceWidget extends WidgetType {
  constructor(span, render) {
    super()
    this.span = span
    this.render = render
  }

  eq(other) {
    const a = this.span
    const b = other.span
    return (
      a.kind === b.kind &&
      a.label === b.label &&
      a.target === b.target &&
      a.labelEnd - a.from === b.labelEnd - b.from
    )
  }

  toDOM(view) {
    const { kind, from, labelEnd } = this.span
    const chip = view.dom.ownerDocument.createElement('span')
    chip.className = `composer-ref composer-${kind}`
    this.render(chip, this.span)
    chip.addEventListener('mousedown', (event) => {
      if (event.button !== 0 || view.state.readOnly) return
      event.preventDefault()
      // The same widget can move as the user types before it. Resolve its current
      // position at click time instead of remounting every tag on each keystroke.
      const anchor = view.posAtDOM(chip) + labelEnd - from
      view.focus()
      view.dispatch({
        selection: { anchor },
        userEvent: 'select.pointer',
        scrollIntoView: true
      })
    })
    return chip
  }

  destroy(chip) {
    this.render(chip, null)
  }
}

class CommandHint extends WidgetType {
  constructor(text) {
    super()
    this.text = text
  }

  eq(other) {
    return this.text === other.text
  }

  toDOM(view) {
    const hint = view.dom.ownerDocument.createElement('span')
    hint.className = 'cm-placeholder'
    hint.style.pointerEvents = 'none'
    hint.textContent = this.text
    return hint
  }
}

function active(span, state) {
  const selection = state.selection.main
  // A path is open-ended. Don't shorten it while the user is still typing @src/foo.ts.
  return (
    editingSpan(span, selection) ||
    (span.kind === 'file' && selection.head === span.to && span.to === state.doc.length)
  )
}

export function composerDecorations(state, spans, focused) {
  const ranges = []
  const mark = (from, to, name) => {
    if (from < to) ranges.push(Decoration.mark({ class: name }).range(from, to))
  }
  for (const span of spans) {
    const { from, to, kind, delimiter } = span
    const editing = focused && active(span, state)
    if (span.target) {
      if (!editing) {
        ranges.push(
          Decoration.replace({
            widget: new ReferenceWidget(span, state.facet(composerTags))
          }).range(from, to)
        )
        if (
          kind === 'command' &&
          span.target !== span.label &&
          state.doc.length === to + 1 &&
          state.sliceDoc(to) === ' '
        ) {
          ranges.push(
            Decoration.widget({ widget: new CommandHint(span.target), side: 1 }).range(to + 1)
          )
        }
      } else {
        mark(from, to, `composer-source composer-${kind}`)
        if (kind !== 'file' && kind !== 'command')
          mark(from + 1, span.labelEnd, 'composer-source-label')
      }
    } else {
      mark(from, to, `composer-${kind}`)
      if (!delimiter) continue
      const punctuation = editing
        ? Decoration.mark({ class: 'composer-punctuation' })
        : Decoration.replace({})
      ranges.push(punctuation.range(from, from + delimiter), punctuation.range(to - delimiter, to))
    }
  }
  return Decoration.set(ranges, true)
}

const preview = ViewPlugin.fromClass(
  class {
    constructor(view) {
      this.spans = composerSpans(view.state, view.viewport)
      this.decorations = composerDecorations(view.state, this.spans, view.hasFocus)
    }

    update(update) {
      const { view, state, startState } = update
      if (view.compositionStarted) {
        this.pending = true
        this.decorations = this.decorations.map(update.changes)
        return
      }
      if (
        this.pending ||
        update.docChanged ||
        update.viewportChanged ||
        state.facet(composerCommands) !== startState.facet(composerCommands) ||
        syntaxTree(state) !== syntaxTree(startState)
      ) {
        this.pending = false
        this.spans = composerSpans(state, view.viewport)
      } else if (!update.selectionSet && !update.focusChanged) return
      this.decorations = composerDecorations(state, this.spans, view.hasFocus)
    }
  },
  {
    decorations: (plugin) => plugin.decorations,
    eventObservers: {
      compositionend(_event, view) {
        queueMicrotask(() => {
          if (this.pending && view.plugin(preview) === this) view.update([])
        })
      }
    }
  }
)

// Keep arrow keys character-based. atomicRanges would skip past the source on entry.
export function referenceAction(state, spans, key) {
  const { empty, head } = state.selection.main
  if (state.readOnly || !empty) return null
  for (const span of spans) {
    if (!span.target) continue
    if (active(span, state)) {
      if (key === 'Escape') {
        const anchor = span.kind === 'file' && span.to === state.doc.length ? span.from : span.to
        return { selection: { anchor }, scrollIntoView: true }
      }
      continue
    }
    const { from, to, kind } = span
    const afterCompletion =
      (kind === 'skill' || kind === 'mcp' || kind === 'file' || kind === 'command') &&
      head === to + 1 &&
      state.sliceDoc(to, head) === ' '
    if (
      (key === 'Backspace' && (head === to || afterCompletion)) ||
      (key === 'Delete' && head === from)
    ) {
      return {
        changes: {
          from,
          to:
            afterCompletion || (kind === 'command' && state.sliceDoc(to, to + 1) === ' ')
              ? to + 1
              : to
        },
        selection: { anchor: from },
        scrollIntoView: true,
        annotations: isolateHistory.of('full'),
        userEvent: 'delete'
      }
    }
  }
  return null
}

export const composerPreview = [
  preview,
  keymap.of(
    ['Escape', 'Backspace', 'Delete'].map((key) => ({
      key,
      run(view) {
        const plugin = view.plugin(preview)
        if (!plugin || plugin.pending) return false
        const spec = referenceAction(view.state, plugin.spans, key)
        if (!spec) return false
        view.dispatch(spec)
        return true
      }
    }))
  )
]
