import { useEffect, useRef, useState } from 'react'
import { Button } from '@mica-config-ui/web'
import { IconFileText, IconPhoto } from '@tabler/icons-react'
import { ModalMeta, ModalShell } from './chat-modal'
import { filePreviewKind } from './file-preview'
import { ImageFilePreview } from './FilePreviewView'
import { editorOptions, fileName, languageFor, loadMonaco } from './monaco'

const PREVIEW_SCHEME = 'mica-preview://'

/** 只读 Monaco 文本预览：不写回文件，需要编辑时再点「在编辑器中打开」。 */
function TextPreviewEditor({ path, content, line, column }) {
  const hostRef = useRef(null)
  const [failed, setFailed] = useState('')

  useEffect(() => {
    let disposed = false
    let editor = null
    let model = null
    setFailed('')

    void (async () => {
      try {
        const monaco = await loadMonaco()
        if (disposed || !hostRef.current) return
        const uri = monaco.Uri.parse(`${PREVIEW_SCHEME}${encodeURIComponent(path)}`)
        model =
          monaco.editor.getModel(uri) ?? monaco.editor.createModel(content, languageFor(path), uri)
        if (model.getValue() !== content) model.setValue(content)
        editor = monaco.editor.create(hostRef.current, {
          ...editorOptions,
          model,
          readOnly: true,
          domReadOnly: true,
          wordWrap: 'on'
        })
        const lineNumber = Math.max(1, Number(line) || 1)
        const columnNumber = Math.max(1, Number(column) || 1)
        if (line) {
          editor.setPosition({ lineNumber, column: columnNumber })
          editor.revealLineInCenter(lineNumber)
        } else {
          editor.setScrollTop(0)
        }
      } catch (error) {
        if (!disposed) setFailed(error?.message || String(error))
      }
    })()

    return () => {
      disposed = true
      editor?.dispose()
      model?.dispose()
    }
  }, [path, content, line, column])

  if (failed) {
    return (
      <div className="chat-file-preview-message is-error" role="alert">
        无法加载编辑器：{failed}
      </div>
    )
  }
  return <div ref={hostRef} className="chat-file-preview-editor" />
}

/**
 * 主对话里的文件链接弹窗。
 *
 * 以前点路径 / markdown 文件链接会整块切到主区编辑器视图（文件树 + 终端一起让位），
 * 和对话里其它内容（图片预览、工具详情、任务详情）的弹窗手感不一致。这里只做快速
 * 预览：文本是只读 Monaco（带行定位），SVG / 图片直接渲染，需要改动再进入完整编辑器。
 */
export function FilePreviewModal({ target, onClose, onOpenInEditor }) {
  const path = target?.path || ''
  const line = target?.line ?? null
  const column = target?.column ?? null
  const kind = filePreviewKind(path)
  const [view, setView] = useState(
    kind === 'svg' ? 'preview' : kind === 'text' ? 'source' : 'preview'
  )
  const [text, setText] = useState({
    loading: kind === 'text',
    content: '',
    error: ''
  })
  const wantsText = kind === 'text' || (kind === 'svg' && view === 'source')

  useEffect(() => {
    if (!path || !wantsText) {
      setText({ loading: false, content: '', error: '' })
      return undefined
    }
    let disposed = false
    setText({ loading: true, content: '', error: '' })
    window.mica.files.read(path).then(
      (result) => {
        if (disposed) return
        setText({ loading: false, content: result?.content ?? '', error: '' })
      },
      (error) => {
        if (disposed) return
        setText({ loading: false, content: '', error: error?.message || String(error) })
      }
    )
    return () => {
      disposed = true
    }
  }, [path, wantsText])

  if (!path) return null

  const showingImage = kind === 'image' || (kind === 'svg' && view === 'preview')
  const kindLabel =
    kind === 'image'
      ? '图片预览'
      : kind === 'svg'
        ? view === 'preview'
          ? 'SVG 预览'
          : 'SVG 源码'
        : '只读预览'
  const Icon = kind === 'image' || kind === 'svg' ? IconPhoto : IconFileText

  return (
    <ModalShell
      title={fileName(path)}
      icon={<Icon size={14} />}
      subtitle={path}
      meta={
        <ModalMeta
          items={[
            kindLabel,
            line ? `第 ${line}${column ? ` 行第 ${column} 列` : ' 行'}` : null,
            kind === 'text' ? '在完整编辑器中可修改' : null
          ]}
        />
      }
      className="chat-modal-file-preview"
      onClose={onClose}
      actions={
        <>
          {kind === 'svg' ? (
            <Button
              size="compact"
              variant="ghost"
              onClick={() => setView((current) => (current === 'preview' ? 'source' : 'preview'))}
            >
              {view === 'preview' ? '查看源码' : '预览'}
            </Button>
          ) : null}
          <Button
            size="compact"
            variant="ghost"
            onClick={() => onOpenInEditor?.(path, line ? { line, column } : {})}
          >
            在编辑器中打开
          </Button>
        </>
      }
    >
      <div className="chat-file-preview-stage">
        {showingImage ? (
          <ImageFilePreview path={path} alt={fileName(path)} />
        ) : text.loading ? (
          <div className="chat-file-preview-message" role="status">
            正在打开…
          </div>
        ) : text.error ? (
          <div className="chat-file-preview-message is-error" role="alert">
            无法打开文件：{text.error}
          </div>
        ) : (
          <TextPreviewEditor path={path} content={text.content} line={line} column={column} />
        )}
      </div>
    </ModalShell>
  )
}
