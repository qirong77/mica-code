import {
  history,
  historyKeymap,
  insertNewline,
  isolateHistory,
  standardKeymap
} from '@codemirror/commands'
import { Compartment, EditorState } from '@codemirror/state'
import { EditorView, keymap, placeholder } from '@codemirror/view'
import { composerCommands, composerMarkdown } from './composer-markdown'
import { composerPreview, composerTags } from './composer-decorations'

const settings = new Compartment()
// Chat shortcuts operate on the selection only. CodeMirror otherwise cuts/copies the entire line.
const noSelection = (_event, view) => view.state.selection.main.empty

function options({ disabled, readOnly, placeholder: hint, commands }) {
  return [
    composerCommands.of(commands),
    EditorState.readOnly.of(Boolean(disabled || readOnly)),
    EditorView.editable.of(!disabled && !readOnly),
    EditorView.contentAttributes.of({
      'aria-label': '对话输入',
      'aria-multiline': 'true',
      'aria-disabled': String(Boolean(disabled)),
      'aria-readonly': String(Boolean(readOnly)),
      spellcheck: 'false',
      autocapitalize: 'off'
    }),
    hint ? placeholder(hint) : []
  ]
}

export function composerState(doc, config, onChange, renderTag) {
  return EditorState.create({
    doc,
    selection: { anchor: doc.length },
    extensions: [
      EditorState.lineSeparator.of('\n'),
      settings.of(options(config)),
      EditorView.lineWrapping,
      EditorView.domEventHandlers({ copy: noSelection, cut: noSelection }),
      composerMarkdown,
      composerTags.of(renderTag),
      composerPreview,
      history(),
      keymap.of([{ key: 'Shift-Enter', run: insertNewline }, ...historyKeymap, ...standardKeymap]),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) onChange(update.state.doc.toString())
      })
    ]
  })
}

// React supplies external drafts. Edits made here (including completion and paste) are
// reported synchronously and echoed back unchanged, preserving selection, IME and undo.
export function createComposerEditor(parent, initial, onChange, renderTag) {
  let config = initial
  const makeState = () => composerState(config.value, config, onChange, renderTag)
  const view = new EditorView({ parent, state: makeState() })
  const clamp = (pos) => Math.min(view.state.doc.length, Math.max(0, pos))
  return {
    get value() {
      return view.state.doc.toString()
    },
    get selectionStart() {
      return view.state.selection.main.from
    },
    get selectionEnd() {
      return view.state.selection.main.to
    },
    focus() {
      if (!config.disabled) view.focus()
    },
    caretRect() {
      const rect = view.coordsAtPos(view.state.selection.main.head)
      return rect ? { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom } : null
    },
    setSelectionRange(start, end) {
      view.dispatch({ selection: { anchor: clamp(start), head: clamp(end) }, scrollIntoView: true })
    },
    replaceDraft(text, caret) {
      if (view.state.readOnly) return
      if (text === this.value) {
        if (caret != null) this.setSelectionRange(caret, caret)
        return
      }
      const { anchor, head } = view.state.selection.main
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: text },
        selection:
          caret == null
            ? { anchor: Math.min(anchor, text.length), head: Math.min(head, text.length) }
            : { anchor: caret },
        annotations: isolateHistory.of('full'),
        scrollIntoView: caret != null,
        userEvent: 'input.complete'
      })
    },
    sync(next) {
      const changed =
        next.placeholder !== config.placeholder ||
        next.commands !== config.commands ||
        next.disabled !== config.disabled ||
        next.readOnly !== config.readOnly
      config = next
      if (next.value !== view.state.doc.toString()) {
        // Restored, remote or sent drafts start a new undo history.
        view.setState(makeState())
      } else if (changed) {
        view.dispatch({ effects: settings.reconfigure(options(next)) })
      }
    },
    measure() {
      view.requestMeasure()
    },
    destroy() {
      view.destroy()
    }
  }
}
