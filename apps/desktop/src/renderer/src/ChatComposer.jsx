import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  IconFlag3,
  IconFileText,
  IconLink,
  IconPhoto,
  IconPlug,
  IconSparkles
} from '@tabler/icons-react'
import { Tag } from '@mica-config-ui/arco'
import { ChatTooltip } from './chat-hover-tooltip'
import { useLatest } from './hooks'
import { createComposerEditor } from './composer-editor'
import { subscribePluginsDetails } from './plugins-details'

const icons = {
  command: IconFlag3,
  skill: IconSparkles,
  mcp: IconPlug,
  link: IconLink,
  file: IconFileText,
  image: IconPhoto
}

function ReferenceTag({ span: { label, target, kind } }) {
  const Icon = icons[kind]
  return (
    <ChatTooltip text={target} label={`${label} · 点击编辑`}>
      <Tag
        size="small"
        icon={<Icon size={14} stroke={1.7} aria-hidden="true" />}
        color={kind === 'command' || kind === 'link' ? 'blue' : undefined}
      >
        {label}
      </Tag>
    </ChatTooltip>
  )
}

// Pasted drafts and the plugin panel bypass the slash picker. Look up its role-filtered
// source only when a complete prefix appears, and refresh on plugin changes.
function useCommandCompletions(role, enabled) {
  const [catalog, setCatalog] = useState(null)
  useEffect(() => {
    if (!enabled) return
    let request = 0
    const refresh = async () => {
      const current = ++request
      const entries = await window.mica.completions.list(role).catch(() => [])
      if (request === current) setCatalog({ role, entries })
    }
    void refresh()
    const unsubscribe = subscribePluginsDetails(refresh)
    return () => {
      request++
      unsubscribe()
    }
  }, [enabled, role])
  return enabled && catalog?.role === role ? catalog?.entries : undefined
}

function DesktopInput({
  composerRef,
  value,
  placeholder,
  disabled,
  readOnly,
  role,
  onChange,
  ...events
}) {
  const parent = useRef(null)
  const commands = useCommandCompletions(role, /^\s*\/[^/\s]+\s/.test(value))
  const latest = useLatest({ value, placeholder, disabled, readOnly, onChange, commands })
  const [tags, setTags] = useState([])
  useLayoutEffect(() => {
    const portals = new Map()
    let id = 0
    let pending = false
    let disposed = false
    const renderTag = (host, span) => {
      if (disposed) return
      if (span) portals.set(host, createPortal(<ReferenceTag span={span} />, host, ++id))
      else portals.delete(host)
      if (pending) return
      pending = true
      queueMicrotask(() => {
        pending = false
        if (!disposed) setTags(Array.from(portals.values()))
      })
    }
    const editor = createComposerEditor(
      parent.current,
      latest.current,
      (text) => latest.current.onChange?.(text),
      renderTag
    )
    composerRef.current = editor
    return () => {
      disposed = true
      composerRef.current = null
      editor.destroy()
    }
  }, [composerRef, latest])
  useLayoutEffect(() => {
    composerRef.current.sync({ value, placeholder, disabled, readOnly, commands })
  }, [composerRef, value, placeholder, disabled, readOnly, commands])
  useLayoutEffect(() => {
    composerRef.current.measure()
  }, [composerRef, tags])

  // Let the chat handle send, completions and file drops before CodeMirror's keymap
  // and clipboard handlers. Plain text, cursor movement and undo stay in CodeMirror.
  return (
    <>
      <div
        ref={parent}
        className="chat-composer-input"
        onKeyDownCapture={events.onKeyDown}
        onFocus={events.onFocus}
        onPasteCapture={events.onPaste}
        onDragOverCapture={events.onDragOver}
        onDropCapture={events.onDrop}
      />
      {tags}
    </>
  )
}

export default function ChatComposer({
  value = '',
  placeholder,
  readOnly = false,
  disabled = false,
  isMobile = false,
  role,
  composerRef,
  onChange,
  onKeyDown,
  onPaste,
  onFocus,
  onDrop,
  onDragOver
}) {
  const handleKeyDown = (event) => {
    if (disabled || readOnly || event.nativeEvent.isComposing || event.keyCode === 229) return
    // 手机软键盘上的回车用于换行。外接键盘仍可按 Cmd/Ctrl + Enter 发送。
    if (isMobile && event.key === 'Enter' && !event.metaKey && !event.ctrlKey) return
    onKeyDown?.(event)
  }
  if (!isMobile) {
    return (
      <DesktopInput
        role={role}
        composerRef={composerRef}
        value={value}
        placeholder={placeholder}
        readOnly={readOnly}
        disabled={disabled}
        onChange={onChange}
        onKeyDown={handleKeyDown}
        onFocus={onFocus}
        onPaste={disabled || readOnly ? undefined : onPaste}
        onDragOver={onDragOver}
        onDrop={disabled || readOnly ? (event) => event.preventDefault() : onDrop}
      />
    )
  }
  return (
    <div className="chat-composer-input">
      <textarea
        ref={composerRef}
        value={value}
        readOnly={readOnly}
        disabled={disabled}
        placeholder={placeholder}
        rows={1}
        enterKeyHint="enter"
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="on"
        autoComplete="off"
        aria-label="对话输入"
        onChange={(event) => onChange?.(event.currentTarget.value)}
        onKeyDown={handleKeyDown}
        onFocus={onFocus}
        onPaste={onPaste}
        onDragOver={onDragOver}
        onDrop={onDrop}
      />
    </div>
  )
}
