import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArcoAction } from '@mica-config-ui/web'
import {
  IconArrowDown,
  IconArrowUp,
  IconCheck,
  IconChevronLeft,
  IconChevronRight,
  IconExternalLink,
  IconLayoutColumns,
  IconLayoutList,
  IconRefresh,
  IconX
} from '@tabler/icons-react'
import { FileSystemIcon } from './FileIcon'
import { codeColor, codeLabel, stagedCode, statusColor, statusLabel, worktreeCode } from './git-decorations'
import { createGitDiffSession, gitDiffKey } from './git-diff-session'
import { blameRequest } from './git-blame'
import { createLineBlameController } from './git-blame-line'
import { bindBlameModel, blameMetaOf, configureBlame } from './git-blame-hover'
import { editorOptions, fileName, languageFor } from './monaco'
import { monaco } from './monaco-runtime'
import { useSharedState } from './ui-state'

// 悬停的 blame 只在这一层绑定读取实现：别的页面不需要知道 `git:blame` 的调用形状。
configureBlame((meta, options) => window.mica.git.blame(meta.cwd, meta.path, options))

const ACTION =
  'inline-flex h-6 shrink-0 items-center justify-center gap-1 px-1.5'

function Action({ title, children, ...props }) {
  return (
    <ArcoAction title={title} aria-label={title} className={ACTION} {...props}>
      {children}
    </ArcoAction>
  )
}

/** Loaded only through FilesView's lazy boundary, including the Monaco runtime. */
export function GitDiffEditor({
  cwd,
  file,
  onClose,
  onPreviousFile,
  onNextFile,
  previousFile,
  nextFile,
  filePosition,
  onOpenFile,
  onToggleReviewed,
  reviewed = false,
  comparisonLabel = ''
}) {
  const hostRef = useRef(null)
  const editorRef = useRef(null)
  const sessionRef = useRef(null)
  const retryRef = useRef(0)
  // 已经登记过 blame 的模型元信息：标签（原始 / 修改后）随选择变化，悬停里要跟着更新。
  const blameMetasRef = useRef([])
  const [layout, setLayout] = useSharedState('gitDiffLayout', 'side')
  const [narrow, setNarrow] = useState(false)
  const [retry, setRetry] = useState(0)
  const [result, setResult] = useState(null)
  const [diffCount, setDiffCount] = useState(null)
  const [loadingHint, setLoadingHint] = useState(false)
  const sideBySide = layout !== 'inline' && !narrow
  const key = gitDiffKey(cwd, file)
  const current = result?.key === key
  const phase = !file || !cwd ? 'empty' : current ? result.phase : 'loading'
  const busy = phase === 'loading' || (current && result.refreshing)
  const ready = phase === 'ready'
  const sectionCode = file?.section &&
    (file.section === 'staged' ? stagedCode(file.code) : worktreeCode(file.code))
  const base = file?.base
  const options = base && typeof base === 'object' ? base : {}
  const originalLabel =
    (current && result.originalLabel) ||
    options.originalLabel ||
    options.label ||
    options.ref ||
    comparisonLabel ||
    'HEAD'
  const modifiedLabel =
    (current && result.modifiedLabel) ||
    options.modifiedLabel ||
    ((options.mode || base) === 'staged' ? '暂存区（Index）' : '工作区（Working Tree）')

  // 悬停里的「这一侧是哪份内容」跟着这次比较走：同一个模型在换基线后仍然存在，
  // 标签必须重写，否则会拿上一次比较的标题。
  useEffect(() => {
    for (const meta of blameMetasRef.current) {
      if (file?.path && meta.path !== file.path) continue
      meta.sourceLabel =
        meta.side === 'original' ? `原始 · ${originalLabel}` : `修改后 · ${modifiedLabel}`
    }
  }, [file?.path, modifiedLabel, originalLabel])

  useLayoutEffect(() => {
    const host = hostRef.current
    const editor = monaco.editor.createDiffEditor(host, {
      ...editorOptions,
      readOnly: true,
      originalEditable: false,
      renderSideBySide: true,
      // The observer controls both the layout and its labels at the same breakpoint.
      useInlineViewWhenSpaceIsLimited: false,
      renderSideBySideInlineBreakpoint: 600,
      ignoreTrimWhitespace: false,
      renderMarginRevertIcon: false,
      renderGutterMenu: false
    })
    editorRef.current = editor
    // 光标在哪一侧的哪一行，就在那一行尾显示这一行的作者、时间与提交说明（与普通
    // 文件编辑器的当前行 blame 一致）；两侧各自按模型登记的 blame 口径去查。
    const lineBlameControllers = [editor.getOriginalEditor(), editor.getModifiedEditor()].map(
      (sideEditor) =>
        createLineBlameController({
          editor: sideEditor,
          cursorStops: monaco.editor.InjectedTextCursorStops.None,
          prepare(model, line) {
            const meta = blameMetaOf(model)
            const request = meta && blameRequest(meta.blame, line)
            if (!request) return null
            return (expectedText) =>
              window.mica.git.blame(meta.cwd, meta.path, { ...request, expectedText })
          }
        })
    )
    const session = createGitDiffSession({
      editor,
      readFile: (directory, path, base) => window.mica.git.file(directory, path, base),
      createModel: (content, path, info = {}) => {
        const model = monaco.editor.createModel(content, languageFor(path))
        if (info.blame) {
          const meta = { ...info, path, sourceLabel: '' }
          if (blameMetasRef.current.length > 64) blameMetasRef.current = []
          blameMetasRef.current.push(meta)
          bindBlameModel(monaco, model, meta)
        }
        return model
      },
      onChange: (next) => {
        setResult(next)
        setDiffCount(next.phase === 'ready' ? (editor.getLineChanges()?.length ?? null) : null)
      }
    })
    sessionRef.current = session
    const subscription = editor.onDidUpdateDiff(() => {
      if (editor.getModel()) setDiffCount(editor.getLineChanges()?.length ?? null)
    })
    const resize = () => {
      const width = host.getBoundingClientRect().width
      setNarrow(width > 0 && width < 600)
      editor.layout()
    }
    const observer = new ResizeObserver(resize)
    observer.observe(host)
    resize()
    return () => {
      observer.disconnect()
      subscription.dispose()
      for (const controller of lineBlameControllers) controller.dispose()
      session.dispose()
      editor.dispose()
      editorRef.current = null
      sessionRef.current = null
    }
  }, [])

  useEffect(() => {
    editorRef.current?.updateOptions({ renderSideBySide: sideBySide })
    editorRef.current?.layout()
  }, [sideBySide])

  useLayoutEffect(() => {
    const force = retry !== retryRef.current
    retryRef.current = retry
    void sessionRef.current?.select(cwd, file, { force })
  }, [cwd, file, retry])

  useEffect(() => {
    if (!busy) return undefined
    const timer = window.setTimeout(() => setLoadingHint(true), 150)
    return () => window.clearTimeout(timer)
  }, [busy, key, retry])

  useLayoutEffect(() => setLoadingHint(false), [busy, key, retry])

  const openFile = () => onOpenFile?.(file)
  const navigateDiff = (direction) => {
    editorRef.current?.goToDiff(direction)
    editorRef.current?.focus()
  }

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col bg-canvas text-fg">
      {file && (
        <>
          <header className="flex h-[35px] shrink-0 items-center gap-2 border-b border-line px-3 text-[12px]">
            <FileSystemIcon name={file.path} className="size-4" />
            <span
              className="min-w-0 max-w-[45%] truncate font-medium text-fg-strong"
              title={file.path}
            >
              {fileName(file.path)}
            </span>
            <span
              className="shrink-0 font-mono text-[11px]"
              style={{ color: sectionCode ? codeColor(sectionCode) : statusColor(file.status) }}
            >
              {sectionCode ? codeLabel(sectionCode) : statusLabel(file.status)}
            </span>
            <span className="min-w-0 flex-1 truncate text-[11px] text-fg-muted" title={file.path}>
              {file.path}
            </span>
            {onClose && (
              <Action iconOnly title="关闭比较" onClick={onClose}>
                <IconX size={14} />
              </Action>
            )}
          </header>
          <div className="flex min-h-8 shrink-0 flex-wrap items-center gap-0.5 border-b border-line px-2 text-[11px]">
            <Action
              iconOnly
              title={previousFile ? `Previous file · ${previousFile.path}` : 'Previous file'}
              disabled={!previousFile || !onPreviousFile}
              onClick={onPreviousFile}
            >
              <IconChevronLeft size={14} />
            </Action>
            {filePosition && (
              <span className="shrink-0 px-1 tabular-nums text-fg-muted" role="status">
                <span className="sr-only">{comparisonLabel} file position </span>
                {filePosition}
              </span>
            )}
            <Action
              iconOnly
              title={nextFile ? `Next file · ${nextFile.path}` : 'Next file'}
              disabled={!nextFile || !onNextFile}
              onClick={onNextFile}
            >
              <IconChevronRight size={14} />
            </Action>
            <span className="mx-1 h-3.5 border-l border-line" aria-hidden="true" />
            <Action
              iconOnly
              title="上一处差异"
              disabled={!ready || !diffCount}
              onClick={() => navigateDiff('previous')}
            >
              <IconArrowUp size={14} />
            </Action>
            <Action
              iconOnly
              title="下一处差异"
              disabled={!ready || !diffCount}
              onClick={() => navigateDiff('next')}
            >
              <IconArrowDown size={14} />
            </Action>
            <span className="px-1 tabular-nums text-fg-muted" role="status" aria-live="polite">
              {ready
                ? diffCount === null
                  ? '计算差异…'
                  : diffCount
                    ? `${diffCount} 处差异`
                    : '无文本差异'
                : ''}
            </span>
            <span
              className="min-w-0 flex-1 truncate px-1 text-fg-muted"
              title={
                comparisonLabel
                  ? `${comparisonLabel}\n光标所在行显示作者、提交与时间，悬停查看详情`
                  : ''
              }
            >
              {comparisonLabel}
            </span>
            <Action iconOnly title="刷新差异" disabled={busy} onClick={() => setRetry((value) => value + 1)}>
              <IconRefresh size={14} />
            </Action>
            {onToggleReviewed && (
              <Action
                title={reviewed ? '标为未阅' : '标为已阅'}
                aria-pressed={reviewed}
                disabled={!ready || busy}
                onClick={() => onToggleReviewed(file)}
              >
                <IconCheck size={14} className={reviewed ? 'text-git-added' : ''} />
                <span>{reviewed ? '已阅' : '标为已阅'}</span>
              </Action>
            )}
            {onOpenFile && (
              <Action
                iconOnly
                title="打开工作区文件"
                onClick={openFile}
                disabled={file.status === 'deleted'}
              >
                <IconExternalLink size={14} />
              </Action>
            )}
            <Action
              iconOnly
              title={layout === 'inline' ? '切换为双列比较' : '切换为内联比较'}
              aria-pressed={layout === 'inline'}
              onClick={() => setLayout(layout === 'inline' ? 'side' : 'inline')}
            >
              {layout === 'inline' ? <IconLayoutColumns size={14} /> : <IconLayoutList size={14} />}
            </Action>
          </div>
          <div className="flex shrink-0 border-b border-line bg-panel text-[11px] text-fg-muted">
            {sideBySide ? (
              <>
                <div
                  className="min-w-0 flex-1 truncate border-r border-line px-3 py-1"
                  title={`原始版本：${originalLabel}`}
                >
                  原始版本 · {originalLabel}
                </div>
                <div
                  className="min-w-0 flex-1 truncate px-3 py-1"
                  title={`修改版本：${modifiedLabel}`}
                >
                  修改版本 · {modifiedLabel}
                </div>
              </>
            ) : (
              <div
                className="min-w-0 truncate px-3 py-1"
                title={`${originalLabel} → ${modifiedLabel}`}
              >
                {originalLabel} → {modifiedLabel} · 内联比较
              </div>
            )}
          </div>
        </>
      )}
      <div className="relative min-h-0 flex-1" aria-busy={busy}>
        <div
          ref={hostRef}
          className={`absolute inset-0 ${
            ready || (phase === 'loading' && result?.hasModel) ? '' : 'invisible'
          } ${phase === 'loading' ? 'pointer-events-none' : ''}`}
          aria-hidden={!ready}
        />
        {busy && loadingHint && (
          <div
            className="absolute right-3 top-2 z-10 flex max-w-[calc(100%-24px)] items-center gap-2 rounded bg-panel px-2 py-1 text-[11px] text-fg-muted shadow"
            role="status"
          >
            <IconRefresh size={14} className="shrink-0 animate-spin" />
            <span className="truncate">正在加载 {fileName(file.path)} 的差异…</span>
          </div>
        )}
        {!['ready', 'loading'].includes(phase) && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 overflow-auto bg-canvas p-6 text-center text-[12px] text-fg-muted">
            {phase === 'empty' && <p>选择一个文件以查看差异</p>}
            {phase === 'binary' && (
              <>
                <FileSystemIcon name={file.path} className="size-8" />
                <p className="max-w-full break-all text-fg-strong">{file.path}</p>
                <p>这是二进制文件，无法显示文本差异。</p>
                {onOpenFile && file.status !== 'deleted' && (
                  <Action title="打开工作区文件" onClick={openFile}>
                    <IconExternalLink size={14} /> 打开文件
                  </Action>
                )}
              </>
            )}
            {phase === 'error' && (
              <>
                <p className="text-fg-strong">无法加载 {fileName(file.path)} 的差异</p>
                <p className="max-w-full select-text break-words text-danger" role="alert">
                  {result.error}
                </p>
                <Action title="重新加载差异" onClick={() => setRetry((value) => value + 1)}>
                  <IconRefresh size={14} /> 重试
                </Action>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
