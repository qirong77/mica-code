import { defineLanguageFacet, Language, languageDataProp, syntaxTree } from '@codemirror/language'
import { Facet } from '@codemirror/state'
import { parser } from '@lezer/markdown'
import { activeFileMention } from '@packages/mica-file-mentions/rank.js'
import { imageReferenceAt, looksLikePath, splitTextByCapabilityRefs } from './chat-paths'

// Only the Markdown parser is needed here. Keep code samples opaque, including fenced quotes.
const data = defineLanguageFacet()
const mention = /@("(?:[^"\\\n]|\\.)+"|[^\s@"`<>，。；、！？（）]+)(?=\s|$|[，。；、！？（）])/y
const markdown = parser.configure({
  props: [languageDataProp.add({ Document: data })],
  defineNodes: ['FileMention'],
  parseInline: [
    {
      name: 'ComposerReference',
      before: 'Link',
      parse(cx, next, pos) {
        if (next === 64 /* @ */) {
          if (!activeFileMention(cx.slice(Math.max(cx.offset, pos - 1), pos + 1))) return -1
          mention.lastIndex = pos - cx.offset
          const match = mention.exec(cx.text)
          if (!match) return -1
          const path = match[1]
          if (!looksLikePath(path) && !/\.[\w-]+$/.test(path) && !path.startsWith('"')) return -1
          return cx.addElement(cx.elt('FileMention', pos, pos + match[0].length))
        }
        // Mica's [Image](/Application Support/…) extension allows unquoted whitespace.
        if (next !== 91 && next !== 33) return -1
        const image = imageReferenceAt(cx.text, pos - cx.offset)
        if (!image || !/\s/.test(image[2])) return -1
        const start = pos + image[0].indexOf('](') + 2
        return cx.addElement(
          cx.elt('Image', pos, pos + image[0].length, [
            cx.elt('URL', start, start + image[2].length)
          ])
        )
      }
    }
  ]
})

export const composerMarkdown = new Language(data, markdown, [], 'markdown')
export const composerCommands = Facet.define({ combine: (values) => values[0] })

// Only a plugin completion inserting its own slash word declares a prefix. The rest
// of the draft (including subcommands) belongs to the plugin when the user sends it.
export function leadingCommand(text, completions) {
  const match = /^(\s*)(\/[^\s/]+)(?=\s)/.exec(text)
  if (!match) return null
  const label = match[2]
  const key = label.toLowerCase()
  const item = completions.find(
    ({ name, insert }) => `/${name}`.toLowerCase() === key && insert.trim().toLowerCase() === key
  )
  if (!item) return null
  const from = match[1].length
  const to = from + label.length
  return { kind: 'command', label, from, to, labelEnd: to - 1, target: item.description || label }
}

function basename(path) {
  return (
    path
      .replace(/[\\/]+$/, '')
      .split(/[\\/]/)
      .pop() || path
  )
}

function reference(node, doc) {
  const { from, to, name } = node
  const raw = doc.sliceString(from, to)
  if (raw.includes('\n')) return null
  if (name === 'FileMention') {
    let target = raw.slice(1)
    if (target.startsWith('"')) {
      try {
        target = JSON.parse(target)
      } catch {
        return null
      }
    }
    return { from, to, kind: 'file', target, label: `@${basename(target)}`, labelEnd: to - 1 }
  }
  const url = node.getChild('URL')
  if (!url) return null
  const labelEnd = raw.lastIndexOf('](', url.from - from)
  if (labelEnd < 0) return null
  const label = raw.slice(raw.startsWith('!') ? 2 : 1, labelEnd)
  const target = doc.sliceString(url.from, url.to).replace(/^<(.+)>$/, '$1')
  if (!target) return null
  const [capability] = splitTextByCapabilityRefs(raw)
  const span = { from, to, target, label, labelEnd: from + labelEnd }
  if (capability?.type === 'capability') {
    return { ...span, kind: capability.kind, target: capability.target }
  }
  if (name === 'Image' || imageReferenceAt(raw, 0)) {
    const filename = target.startsWith('data:') ? '图片' : basename(target)
    return { ...span, kind: 'image', label: !label || label === 'Image' ? filename : label }
  }
  return label.trim() ? { ...span, kind: 'link' } : null
}

const formats = {
  InlineCode: 'code',
  StrongEmphasis: 'strong',
  Emphasis: 'emphasis',
  CodeBlock: 'pre',
  FencedCode: 'pre',
  QuoteMark: 'punctuation',
  HeaderMark: 'punctuation'
}

// Cache source offsets for the viewport. Moving the caret never reparses the document.
export function composerSpans(state, viewport = { from: 0, to: state.doc.length }) {
  const spans = []
  const commands = state.facet(composerCommands)
  if (commands?.length) {
    const prefix = leadingCommand(state.sliceDoc(0, viewport.to), commands)
    if (prefix && prefix.to >= viewport.from) spans.push(prefix)
  }
  syntaxTree(state).iterate({
    ...viewport,
    enter(cursor) {
      const { name, from, to } = cursor
      if (name === 'Link' || name === 'Image' || name === 'FileMention') {
        const span = reference(cursor.node, state.doc)
        if (span) spans.push(span)
        return false
      }
      const kind = formats[name]
      if (!kind || from === to) return
      const inline = kind === 'code' || kind === 'strong' || kind === 'emphasis'
      const delimiter = inline ? cursor.node.firstChild.to - from : 0
      spans.push({ from, to, kind, delimiter })
      if (kind === 'pre' || kind === 'code') return false
    }
  })
  return spans
}

export function editingSpan(span, selection) {
  return selection.from < span.to && selection.to > span.from
}
