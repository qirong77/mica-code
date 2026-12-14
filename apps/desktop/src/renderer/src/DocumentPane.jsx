import { useCallback, useEffect, useRef, useState } from 'react'
import { IconFileText, IconX } from '@tabler/icons-react'
import { ArcoAction } from '@mica-config-ui/web'
import { editorOptions, fileName, languageFor, loadMonaco } from './monaco'

/**
 * Recent 里的文本文件在主区（对话右侧那块）的编辑器。
 *
 * 它占的是**对话区**，不是整窗：左侧会话列表照旧在那儿，点另一条会话就回来聊天。
 * 之所以不复用编辑器视图（`view === 'files'`）：那一层是铺满整窗的 `fixed inset-0`，
 * 打开一份笔记会把侧栏一起盖住，用户就找不到刚点的那一行了。
 *
 * 文件读写仍走现成的那条链路（`files:read` / `files:write`，带版本校验），所以外部
 * 改了这份文件时保存会失败并提示，而不是覆盖别人的内容。
 */

const NOTE_SCHEME = 'mica-note://'
const AUTOSAVE_DELAY_MS = 700

export function DocumentPane({ doc, onClose }) {
  const hostRef = useRef(null)
  const editorRef = useRef(null)
  const modelRef = useRef(null)
  // 上一次落盘的内容与磁盘版本：都只在这里保存，判断「要不要写」不看 React 状态，
  // 卸载 / 切文件时同步判断才不会漏掉最后一段输入。
  const savedContentRef = useRef('')
  const versionRef = useRef(null)
  const queueRef = useRef(Promise.resolve())
  const timerRef = useRef(null)
  const [state, setState] = useState({ loading: true, dirty: false, saving: false, error: '' })

  const persist = useCallback((path, content) => {
    // 写盘串行：两次自动保存同时发出时，后一个的期望版本会先于前一个的结果失效
    queueRef.current = queueRef.current.then(async () => {
      setState((current) => ({ ...current, saving: true }))
      try {
        const result = await window.mica.files.write(path, content, versionRef.current)
        versionRef.current = result?.version ?? versionRef.current
        setState((current) => ({
          ...current,
          saving: false,
          dirty: modelRef.current ? modelRef.current.getValue() !== content : false,
          error: ''
        }))
      } catch (error) {
        setState((current) => ({
          ...current,
          saving: false,
          error: error?.message || '保存失败'
        }))
      }
    })
    return queueRef.current
  }, [])

  /** 把 model 里还没落盘的内容写掉；返回时只是「已经排进队列」，不等结果。 */
  const flush = useCallback(() => {
    const model = modelRef.current
    const path = doc?.path
    if (!model || !path) return
    if (timerRef.current) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    const content = model.getValue()
    if (content === savedContentRef.current) return
    savedContentRef.current = content
    void persist(path, content)
  }, [doc?.path, persist])

  useEffect(() => {
    const path = doc?.path
    if (!path) return undefined
    let disposed = false
    let subscription = null
    savedContentRef.current = ''
    versionRef.current = null
    setState({ loading: true, dirty: false, saving: false, error: '' })

    void (async () => {
      try {
        const [monaco, result] = await Promise.all([loadMonaco(), window.mica.files.read(path)])
        if (disposed || !hostRef.current) return
        versionRef.current = result?.version ?? null
        savedContentRef.current = result?.content ?? ''
        // monaco 的 model 是按 URI 注册的全局资源：同一个文件再打开一次要复用，
        // 换个 scheme 前缀也避免和编辑器视图里的 `file://` model 撞名。
        const uri = monaco.Uri.parse(`${NOTE_SCHEME}${encodeURIComponent(path)}`)
        const model =
          monaco.editor.getModel(uri) ??
          monaco.editor.createModel(result?.content ?? '', languageFor(path), uri)
        if (model.getValue() !== savedContentRef.current) model.setValue(savedContentRef.current)
        modelRef.current = model
        const editor = monaco.editor.create(hostRef.current, {
          ...editorOptions,
          model,
          readOnly: false
        })
        editorRef.current = editor
        editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => flush())
        subscription = model.onDidChangeContent(() => {
          setState((current) => (current.dirty ? current : { ...current, dirty: true }))
          if (timerRef.current) clearTimeout(timerRef.current)
          timerRef.current = setTimeout(() => {
            timerRef.current = null
            flush()
          }, AUTOSAVE_DELAY_MS)
        })
        setState({ loading: false, dirty: false, saving: false, error: '' })
        editor.layout()
      } catch (error) {
        if (disposed) return
        setState({
          loading: false,
          dirty: false,
          saving: false,
          error: error?.message || '打不开这份文件'
        })
      }
    })()

    return () => {
      disposed = true
      flush()
      subscription?.dispose()
      editorRef.current?.dispose()
      editorRef.current = null
      modelRef.current?.dispose()
      modelRef.current = null
    }
  }, [doc?.path, flush])

  return (
    <section className="flex min-h-0 flex-1 flex-col overflow-hidden bg-canvas">
      <header className="flex h-8 shrink-0 items-center gap-2 border-b border-line bg-panel px-3 text-xs text-nav-fg">
        <IconFileText size={13} className="shrink-0 text-fg-muted" />
        <span className="min-w-0 truncate font-medium text-fg-strong">
          {doc?.name || fileName(doc?.path || '')}
        </span>
        <span className="min-w-0 flex-1 truncate text-[11px] text-fg-dim" title={doc?.path}>
          {doc?.path}
        </span>
        <span className="shrink-0 text-[11px] text-fg-dim">
          {state.error ? state.error : state.saving ? '保存中…' : state.dirty ? '未保存' : '已保存'}
        </span>
        <ArcoAction
          type="button"
          iconOnly
          title="回到对话"
          aria-label="回到对话"
          className="grid size-6 shrink-0 place-items-center"
          onClick={() => {
            flush()
            onClose?.()
          }}
        >
          <IconX size={14} />
        </ArcoAction>
      </header>
      {state.loading ? <p className="p-3 text-xs text-fg-dim">正在打开…</p> : null}
      <div ref={hostRef} className="min-h-0 flex-1" />
    </section>
  )
}
