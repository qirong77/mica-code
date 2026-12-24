import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { ArcoAction, clickCameFromTextSelection, Input, refocusPickerInputOnKeyDown } from '@mica-config-ui/web'
import { IconFolder, IconFolderOpen, IconSearch } from '@tabler/icons-react'
import { normalizeCwd, rankCwdMatches, splitCwd } from './cwd-recents'
import { pickDirectory } from './pick-directory'
import { QuickPickDialog } from './QuickPickDialog'

/**
 * 项目目录选择器：最近路径做快选，具体路径走系统原生面板。
 *
 * 列表分两段：最上面一条「选择文件夹…」直接开系统原生选择器，下面是最近用过的路径。
 * 宿主没有原生通道时（纯浏览器），这里在面板里明确提示不可用，不再退回自绘目录浏览。
 */
export function CwdPicker({
  cwd,
  invalid,
  recent = [],
  onClose,
  onApply,
  anchorRef = null,
  anchorAlign = 'end',
  error = '',
  busy = false,
  // 标题不再画在头部（只留搜索图标），名字靠 aria-label 保留给读屏与测试。
  ariaLabel = '选择项目目录',
  autoFocus = true
}) {
  const [value, setValue] = useState(cwd || '')
  const [query, setQuery] = useState('')
  const [highlight, setHighlight] = useState(0)
  // 原生面板不可用时留在面板里的说明；用户再点一次会重新尝试。
  const [folderError, setFolderError] = useState('')
  // onApply 会先乐观更新页面再把校验交给宿主；这里只保留极短的点击保护，避免
  // 同一枚按钮在事件边界内被重复触发。失败时由宿主回滚并通过通知提示。
  const [pending, setPending] = useState(false)
  const disabled = busy || pending
  const inputRef = useRef(null)
  const listRef = useRef(null)
  const selectedRef = useRef(null)
  const listId = useId()
  useEffect(() => {
    const onKey = (event) => {
      if (event.key === 'Escape' && !event.isComposing && event.keyCode !== 229) onClose()
      // 行上拖选过之后焦点停在行按钮上：下一次键入时才还给搜索框（松手时还会被 focus 清掉选区）。
      else if (refocusPickerInputOnKeyDown(event, inputRef.current, listRef.current)) event.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  useEffect(() => {
    if (autoFocus) inputRef.current?.focus()
  }, [autoFocus])
  // 还没有任何记录时至少把当前目录列出来，面板不至于空着
  const entries = useMemo(() => {
    if (recent.length > 0) return recent
    const current = normalizeCwd(cwd)
    return current ? [{ path: current }] : []
  }, [recent, cwd])
  const matches = useMemo(() => rankCwdMatches(entries, query), [entries, query])
  useEffect(() => setHighlight(0), [query])
  const activeIndex = Math.min(highlight, Math.max(0, matches.length - 1))
  const activeItem = matches[activeIndex] || null
  useEffect(() => {
    selectedRef.current?.scrollIntoView({ block: 'nearest', container: 'nearest' })
  }, [activeIndex, activeItem?.path])
  const currentDir = normalizeCwd(cwd)
  const apply = async (path) => {
    if (disabled) return
    setPending(true)
    try {
      const ok = await onApply(path)
      // onApply 的 true 只表示选择已经接住，不代表远端校验已经结束。
      // 后台失败由调用方回滚并提示，不能让用户再等一次网络往返才看到切换。
      // 选完收起时告诉调用方「不是取消」：别把焦点送回触发按钮，否则键盘那次提交
      // 会让路径按钮亮起一圈焦点描边，看着像还停在选择器里。
      if (ok !== false) onClose({ applied: true })
    } finally {
      setPending(false)
    }
  }
  const submit = () => {
    const next = value.trim()
    if (next) apply(next)
  }
  const moveHighlight = (step) => {
    if (matches.length === 0) return
    setHighlight((index) => Math.min(Math.max(index + step, 0), matches.length - 1))
  }
  const chooseFolder = async () => {
    if (disabled) return
    setFolderError('')
    const result = await pickDirectory({ title: '选择工作目录', defaultPath: cwd })
    if (result.path) {
      void apply(result.path)
      return
    }
    // 用户点取消时什么都不做；只有「这台机器上没有原生面板」才在面板里说明。
    if (result.error) setFolderError('当前宿主没有系统文件夹选择器')
  }
  const activateActive = () => {
    if (activeItem) apply(activeItem.path)
  }

  return (
    <QuickPickDialog
      title=""
      icon={<IconSearch size={15} />}
      anchorRef={anchorRef}
      align={anchorAlign}
      aria-label={ariaLabel}
      aria-busy={disabled}
      onBackdrop={onClose}
      zIndex={11000}
      headerExtra={
        <Input
          ref={(instance) => {
            inputRef.current = instance?.dom ?? null
          }}
          value={query}
          spellCheck={false}
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={activeItem ? `${listId}-${activeIndex}` : undefined}
          aria-label="搜索路径"
          placeholder="搜索最近用过的路径"
          height={28}
          style={{ fontSize: 13 }}
          onChange={setQuery}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return
            if (event.key === 'ArrowDown') {
              event.preventDefault()
              moveHighlight(1)
            } else if (event.key === 'ArrowUp') {
              event.preventDefault()
              moveHighlight(-1)
            } else if (event.key === 'Enter' && activeItem) {
              event.preventDefault()
              activateActive()
            }
          }}
        />
      }
    >
      {invalid && (
        <div className="quick-pick-notice">当前目录不存在或已被移动，请选择正确的项目目录。</div>
      )}
      {(error || folderError) && (
        <div role="alert" className="quick-pick-notice text-danger">
          {error || folderError}
        </div>
      )}
      <div
        ref={listRef}
        className="quick-pick-list"
        role="listbox"
        aria-label="项目目录"
        id={listId}
      >
        <div className="quick-pick-section">
          <span className="quick-pick-section-title">最近路径</span>
        </div>
        <button
          type="button"
          className="quick-pick-option mica-picker-row"
          disabled={disabled}
          onClick={(event) => {
            if (clickCameFromTextSelection(event)) return
            void chooseFolder()
          }}
        >
          <IconFolderOpen size={15} />
          <span className="mica-picker-label">选择文件夹…</span>
        </button>
        {matches.map((entry, index) => {
          const { head, tail } = splitCwd(entry.path)
          const name = tail || head || '/'
          const active = index === activeIndex
          const isCurrent = normalizeCwd(entry.path) === currentDir
          return (
            <button
              key={entry.path}
              id={`${listId}-${index}`}
              role="option"
              aria-selected={active}
              tabIndex={-1}
              ref={active ? selectedRef : null}
              type="button"
              title={entry.path}
              disabled={disabled}
              className={`quick-pick-option mica-picker-row${active ? ' is-highlighted' : ''}`}
              // 不再 preventDefault 挡 mousedown：行内路径要能拖选复制；mousedown 会把焦点
              // 从搜索框挪到行上，下一次键入由窗口 keydown 归还（松手时 focus 会清掉选区）。
              // 拖选进行中（buttons 按下）不跟高亮，免得 scrollIntoView 与选区打架。
              onMouseMove={(event) => {
                if ((event.buttons & 1) === 0) setHighlight(index)
              }}
              onClick={(event) => {
                if (clickCameFromTextSelection(event)) return
                void apply(entry.path)
              }}
            >
              <IconFolder size={15} />
              <span className="quick-pick-row-main">
                <span className="mica-picker-label">{name}</span>
                {tail && head && (
                  <span className="quick-pick-summary mica-picker-meta">{head}</span>
                )}
              </span>
              <span className="mica-picker-meta">{isCurrent ? '当前' : ''}</span>
            </button>
          )
        })}
        {matches.length === 0 && <p className="quick-pick-empty">没有匹配的目录</p>}
      </div>
      <footer className="quick-pick-foot">
        <Input
          value={value}
          spellCheck={false}
          aria-label="工作目录完整路径"
          placeholder="输入完整路径，如 /Users/name/project"
          className="min-w-0 flex-1"
          height={24}
          style={{ fontSize: 12 }}
          onChange={setValue}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229) {
              event.preventDefault()
              submit()
            }
          }}
        />
        <ArcoAction
          type="button"
          disabled={disabled || !value.trim()}
          className="shrink-0"
          style={{ height: 24, paddingInline: 8, fontSize: 11 }}
          onClick={submit}
        >
          {disabled ? '切换中…' : '应用'}
        </ArcoAction>
      </footer>
    </QuickPickDialog>
  )
}
