import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { clickCameFromTextSelection, Input, refocusPickerInputOnKeyDown } from '@mica-config-ui/web'
import { FileIcon } from './FileIcon'
import { createSearchRequestId } from './search-request'

const modes = {
  files: { label: '快速打开', placeholder: '按名称搜索工作区文件', method: 'find', limit: 100 },
  text: { label: '全文搜索', placeholder: '在工作区中搜索文本', method: 'search', limit: 200 }
}

const isAbsolute = (value) => /^(?:[A-Za-z]:[\\/]|[\\/]{1,2})/.test(value)
const resolvePath = (root, value) => {
  const path = String(value || '')
  if (!path || isAbsolute(path) || !root) return path
  const separator = String(root).includes('\\') ? '\\' : '/'
  return `${String(root).replace(/[\\/]+$/, '')}${separator}${path.replace(/^[\\/]+/, '')}`
}
const relativePath = (root, value) => {
  const path = String(value || '')
  const base = String(root || '').replace(/[\\/]+$/, '')
  if (!base) return path
  const lower = path.toLocaleLowerCase()
  const rootLower = base.toLocaleLowerCase()
  if (lower === rootLower) return path.split(/[\\/]/).at(-1) || path
  if (!lower.startsWith(`${rootLower}/`) && !lower.startsWith(`${rootLower}\\`)) return path
  return path.slice(base.length + 1)
}
const positiveInteger = (value) => {
  const number = Number.parseInt(value, 10)
  return Number.isFinite(number) && number > 0 ? number : 1
}
const responseItems = (response) => {
  if (Array.isArray(response)) return response
  for (const key of ['results', 'files', 'items', 'matches'])
    if (Array.isArray(response?.[key])) return response[key]
  return []
}
const flattenTextItems = (items) =>
  items.flatMap((item) =>
    item && typeof item === 'object' && Array.isArray(item.matches)
      ? item.matches.map((match) => ({ ...item, ...match, matches: undefined }))
      : [item]
  )

/** 结果行按 VS Code 的样子拆成「文件名 + 目录」两段：名字常亮，目录暗一档。 */
const splitPath = (value) => {
  const path = String(value || '')
  const index = path.lastIndexOf('/')
  if (index < 0) return { name: path, directory: '' }
  return { name: path.slice(index + 1), directory: path.slice(0, index) }
}

function matchIndexes(text, query, fuzzy) {
  const source = String(text).toLocaleLowerCase()
  const needle = String(query).trim().toLocaleLowerCase()
  if (!needle) return []
  if (fuzzy) {
    const output = []
    let from = 0
    for (const character of needle.replace(/\s+/g, '')) {
      const index = source.indexOf(character, from)
      if (index < 0) return []
      output.push(index)
      from = index + 1
    }
    return output
  }
  const output = []
  let from = 0
  while (from < source.length) {
    const index = source.indexOf(needle, from)
    if (index < 0) break
    for (let offset = 0; offset < needle.length; offset += 1) output.push(index + offset)
    from = index + needle.length
  }
  return output
}

function Highlight({ text, query, fuzzy = false }) {
  const value = String(text || '')
  const indexes = useMemo(() => new Set(matchIndexes(value, query, fuzzy)), [fuzzy, query, value])
  if (!indexes.size) return value
  const chunks = []
  let start = 0
  let marked = indexes.has(0)
  for (let index = 1; index <= value.length; index += 1) {
    const next = index < value.length && indexes.has(index)
    if (index < value.length && next === marked) continue
    const textChunk = value.slice(start, index)
    chunks.push(marked ? <mark key={start}>{textChunk}</mark> : textChunk)
    start = index
    marked = next
  }
  return chunks
}

function normalize(item, root, mode) {
  const source = typeof item === 'string' ? { path: item } : item
  if (!source || typeof source !== 'object') return null
  const candidate =
    source.path ||
    source.filePath ||
    source.absolutePath ||
    source.file ||
    source.relativePath ||
    source.relative
  const path = resolvePath(root, candidate)
  if (!path) return null
  const display = String(
    source.relativePath || source.relative || source.displayPath || relativePath(root, path)
  )
  return mode === 'files'
    ? { path, relativePath: display }
    : {
        path,
        relativePath: display,
        line: positiveInteger(source.line ?? source.lineNumber),
        column: positiveInteger(source.column ?? source.columnNumber),
        preview: String(source.preview ?? source.lineText ?? source.text ?? source.content ?? '')
      }
}

export function QuickSearch({ getRoot, openFile, closeActiveFile, disabled = false }) {
  const inputRef = useRef(null)
  const listRef = useRef(null)
  // 行上拖选过之后焦点停在行按钮上：下一次键入时才还给搜索框（同 CwdPicker）。
  useEffect(() => {
    const onKey = (event) => {
      if (refocusPickerInputOnKeyDown(event, inputRef.current, listRef.current)) event.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  const requestRef = useRef(0)
  const [open, setOpen] = useState(false)
  const [mode, setMode] = useState('files')
  const [query, setQuery] = useState('')
  const [results, setResults] = useState([])
  const [selected, setSelected] = useState(-1)
  const [message, setMessage] = useState('')
  const [summary, setSummary] = useState('')
  const [busy, setBusy] = useState(false)
  const config = modes[mode]

  const hide = useCallback(() => {
    requestRef.current += 1
    setOpen(false)
    setResults([])
    setSelected(-1)
    setBusy(false)
  }, [])
  const show = useCallback((nextMode) => {
    requestRef.current += 1
    setMode(nextMode)
    setQuery('')
    setResults([])
    setSelected(-1)
    setMessage(nextMode === 'text' ? '输入文本以搜索当前工作区' : '输入文件名以搜索工作区文件')
    setSummary('')
    setOpen(true)
    requestAnimationFrame(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    })
  }, [])

  useEffect(() => {
    const keydown = (event) => {
      if (disabled) return
      if (!(event.metaKey || event.ctrlKey) || event.altKey) return
      const key = event.key.toLocaleLowerCase()
      if (key === 'p' && !event.shiftKey) {
        event.preventDefault()
        event.stopPropagation()
        show('files')
      } else if (key === 'f' && event.shiftKey) {
        event.preventDefault()
        event.stopPropagation()
        show('text')
      } else if (key === 'w' && !event.shiftKey) {
        if (open) {
          event.preventDefault()
          event.stopPropagation()
          hide()
        } else if (closeActiveFile()) {
          event.preventDefault()
          event.stopPropagation()
        }
      }
    }
    window.addEventListener('keydown', keydown, true)
    return () => window.removeEventListener('keydown', keydown, true)
  }, [closeActiveFile, disabled, hide, open, show])

  useEffect(() => {
    if (!open) return undefined
    if (!query.trim()) {
      requestRef.current += 1
      setResults([])
      setSelected(-1)
      setMessage(mode === 'text' ? '输入文本以搜索当前工作区' : '输入文件名以搜索工作区文件')
      setSummary('')
      setBusy(false)
      return undefined
    }
    const request = ++requestRef.current
    const searchId = createSearchRequestId()
    let activeRoot = ''
    const timer = window.setTimeout(
      async () => {
        try {
          const root = await getRoot()
          activeRoot = root || ''
          if (request !== requestRef.current) return
          if (!root) {
            setResults([])
            setSelected(-1)
            setMessage('请先打开一个工作区文件夹')
            setSummary('')
            setBusy(false)
            return
          }
          const method = window.mica.files[config.method]
          if (typeof method !== 'function') {
            setMessage('当前版本不支持工作区搜索')
            setBusy(false)
            return
          }
          setBusy(true)
          setResults([])
          setSelected(-1)
          setMessage(mode === 'files' ? '正在搜索文件…' : '正在搜索工作区…')
          setSummary('')
          const response = await method(root, query.trim(), { requestId: searchId })
          if (request !== requestRef.current) return
          const raw = responseItems(response)
          const items = mode === 'text' ? flattenTextItems(raw) : raw
          const normalized = items.map((item) => normalize(item, root, mode)).filter(Boolean)
          const totalValue = Number(response?.total ?? response?.count)
          const total =
            Number.isFinite(totalValue) && totalValue >= normalized.length
              ? totalValue
              : normalized.length
          const visible = normalized.slice(0, config.limit)
          setResults(visible)
          setSelected(visible.length ? 0 : -1)
          setMessage(visible.length ? '' : '没有找到匹配结果')
          setSummary(
            total > visible.length || visible.length === config.limit
              ? `${visible.length} 项，共 ${total} 项`
              : `${visible.length} 个结果`
          )
        } catch (error) {
          if (request === requestRef.current) {
            setResults([])
            setSelected(-1)
            setMessage(error?.message ? `搜索失败：${error.message}` : '搜索失败，请稍后重试')
          }
        } finally {
          if (request === requestRef.current) setBusy(false)
        }
      },
      mode === 'files' && !query ? 0 : 160
    )
    return () => {
      clearTimeout(timer)
      // 全文搜索是整棵工作区的扫盘：关掉浮层或改了查询就该停下，别让它继续抢 IO
      if (activeRoot && mode === 'text') window.mica.files.cancelSearch?.(activeRoot, searchId)
    }
  }, [config.limit, config.method, getRoot, mode, open, query])

  useEffect(() => {
    if (selected >= 0)
      document.getElementById(`quick-result-${selected}`)?.scrollIntoView({ block: 'nearest' })
  }, [selected])

  const openSelected = useCallback(() => {
    const result = results[selected]
    if (!result) return
    const opening =
      mode === 'text'
        ? openFile(result.path, { line: result.line, column: result.column })
        : openFile(result.path)
    Promise.resolve(opening).catch((error) => console.error('open search result failed', error))
    hide()
  }, [hide, mode, openFile, results, selected])

  if (!open) return null
  return (
    <div
      className="quick-pick-overlay z-[12000]"
      onClick={(event) => event.target === event.currentTarget && hide()}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-label={config.label}
        aria-busy={busy}
        className="quick-pick-panel"
      >
        <div className="quick-pick-head">
          <Input
            ref={(instance) => { inputRef.current = instance?.dom ?? null }}
            value={query}
            placeholder={config.placeholder}
            aria-label={config.placeholder}
            aria-controls="quick-search-results"
            aria-autocomplete="list"
            aria-activedescendant={selected >= 0 ? `quick-result-${selected}` : ''}
            autoComplete="off"
            spellCheck={false}
            height={28}
            style={{ fontSize: 13 }}
            onChange={setQuery}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return
              if (event.key === 'Escape') {
                event.preventDefault()
                event.stopPropagation()
                hide()
              } else if (['ArrowDown', 'ArrowUp'].includes(event.key)) {
                event.preventDefault()
                event.stopPropagation()
                if (results.length)
                  setSelected((value) =>
                    value < 0
                      ? 0
                      : (value + (event.key === 'ArrowDown' ? 1 : -1) + results.length) %
                        results.length
                  )
              } else if (event.key === 'Enter') {
                event.preventDefault()
                event.stopPropagation()
                openSelected()
              }
            }}
          />
        </div>
        <div
          ref={listRef}
          role="listbox"
          aria-label="搜索结果"
          id="quick-search-results"
          className="quick-pick-list"
        >
          {!!results.length &&
            results.map((result, index) => {
              const { name, directory } = splitPath(result.relativePath || result.path)
              return (
                <button
                  id={`quick-result-${index}`}
                  key={`${result.path}-${result.line || ''}-${index}`}
                  type="button"
                  role="option"
                  aria-selected={selected === index}
                  tabIndex={-1}
                  className={`quick-pick-row${mode === 'text' ? ' is-multiline' : ''}${
                    selected === index ? ' is-selected' : ''
                  }`}
                  onMouseEnter={(event) => {
                    if ((event.buttons & 1) === 0) setSelected(index)
                  }}
                  onClick={(event) => {
                    if (clickCameFromTextSelection(event)) return
                    setSelected(index)
                    const opening =
                      mode === 'text'
                        ? openFile(result.path, { line: result.line, column: result.column })
                        : openFile(result.path)
                    Promise.resolve(opening).catch(console.error)
                    hide()
                  }}
                >
                  <FileIcon name={name} className="quick-pick-row-icon" width={15} height={15} />
                  <span className="quick-pick-row-main">
                    <span className="quick-pick-row-title">
                      <Highlight text={name} query={query} fuzzy={mode === 'files'} />
                    </span>
                    {directory && (
                      <span className="quick-pick-row-path">
                        <Highlight text={directory} query={query} fuzzy={mode === 'files'} />
                      </span>
                    )}
                  </span>
                  {mode === 'text' && (
                    <span className="quick-pick-row-meta">
                      {result.line}:{result.column}
                    </span>
                  )}
                  {mode === 'text' && (
                    <span className="quick-pick-row-detail">
                      <Highlight text={result.preview} query={query} />
                    </span>
                  )}
                </button>
              )
            })}
          {message && <p className="quick-pick-empty">{message}</p>}
        </div>
        <footer className="quick-pick-status">
          <span>{summary || config.label}</span>
          <span>↑↓ 选择 · Enter 打开 · Esc 关闭</span>
        </footer>
      </section>
    </div>
  )
}
