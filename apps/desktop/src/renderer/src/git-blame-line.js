import { relativeTime } from './git-blame'

function oneLine(value, limit) {
  const chars = Array.from(
    String(value || '')
      .replace(/\s+/gu, ' ')
      .trim()
  )
  return chars.length > limit
    ? `${chars
        .slice(0, limit - 1)
        .join('')
        .trimEnd()}…`
    : chars.join('')
}

export function currentLineBlameText(entry, now = Date.now()) {
  if (!entry || entry.error) return ''
  if (entry.uncommitted) return '未提交的更改'
  const author = oneLine(entry.author, 48)
  const when = relativeTime(entry.time, now)
  if (!author || !when) return ''
  return [`${author}，${when}`, oneLine(entry.summary, 96)].filter(Boolean).join(' • ')
}

export function savedFilePath(tab, model) {
  if (
    !tab ||
    tab.model !== model ||
    model.uri.scheme !== 'file' ||
    tab.virtual ||
    tab.saving ||
    tab.loading ||
    model.getAlternativeVersionId() !== tab.savedVersion
  )
    return null
  return tab.diskPath
}

/**
 * 光标停在哪一行，就在那一行尾画一段「作者，时间 • 提交说明」。
 * `prepare(model, line)` 返回 `null` 表示这一行没有可查的 blame；否则返回
 * `(expectedText) => Promise<entry>`，按当前行文本核对结果，避免给过期的行贴标签。
 * 装饰属于编辑器，不属于文档 / 剪贴板 / 撤销历史。
 */
export function createLineBlameController({ editor, cursorStops, prepare, delayMs = 200 }) {
  const decorations = editor.createDecorationsCollection()
  let timer
  let generation = 0
  let activeLine = null
  let disposed = false

  function refresh() {
    if (disposed) return
    const request = ++generation
    clearTimeout(timer)
    decorations.clear()
    const model = editor.getModel()
    const line = editor.getPosition()?.lineNumber
    activeLine = line
    if (!model || !line) return
    const load = prepare(model, line)
    if (!load) return
    const isCurrent = () =>
      request === generation &&
      editor.getModel() === model &&
      editor.getPosition()?.lineNumber === line
    timer = setTimeout(async () => {
      if (!isCurrent()) return
      const column = model.getLineMaxColumn(line)
      // Avoid sending enormous/minified lines to the host just for a hint.
      if (column > 16_384) return
      let entry
      try {
        entry = await load(model.getLineContent(line))
      } catch {
        return // unavailable repository, connection, etc.: no UI error for optional blame
      }
      if (!isCurrent()) return
      const text = currentLineBlameText(entry)
      if (!text) return
      decorations.set([
        {
          range: {
            startLineNumber: line,
            startColumn: column,
            endLineNumber: line,
            endColumn: column
          },
          options: {
            showIfCollapsed: true,
            after: {
              content: `   ${text}`,
              inlineClassName: 'mica-current-line-blame',
              cursorStops
            }
          }
        }
      ])
    }, delayMs)
  }

  const subscriptions = [
    editor.onDidChangeCursorPosition(({ position }) => {
      if (position.lineNumber !== activeLine) refresh()
    }),
    editor.onDidChangeModel(refresh),
    editor.onDidChangeModelContent(refresh)
  ]
  refresh()
  return {
    refresh,
    dispose() {
      disposed = true
      ++generation
      clearTimeout(timer)
      for (const subscription of subscriptions) subscription.dispose()
      decorations.clear()
    }
  }
}

/** 普通文件编辑器：按文件路径读工作区那份的 blame。 */
export function createCurrentLineBlameController({
  editor,
  cursorStops,
  read,
  getPath,
  delayMs = 200
}) {
  return createLineBlameController({
    editor,
    cursorStops,
    delayMs,
    prepare(model, line) {
      const path = getPath(model)
      if (!path) return null
      return (expectedText) => read(path, { line, expectedText })
    }
  })
}
