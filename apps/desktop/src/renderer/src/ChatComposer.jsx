export default function ChatComposer({
  value,
  placeholder,
  readOnly = false,
  disabled = false,
  isMobile = false,
  textareaRef,
  onChange,
  onKeyDown,
  onPaste,
  onFocus,
  onDrop,
  onDragOver
}) {
  return (
    <div className="chat-composer-input">
      <textarea
        ref={textareaRef}
        value={value}
        readOnly={readOnly}
        disabled={disabled}
        placeholder={placeholder}
        rows={1}
        enterKeyHint={isMobile ? 'enter' : undefined}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="on"
        autoComplete="off"
        aria-label="对话输入"
        onChange={(event) => onChange?.(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return
          // 手机软键盘上的回车用于换行。外接键盘仍可按 Cmd/Ctrl + Enter 发送。
          if (isMobile && event.key === 'Enter' && !event.metaKey && !event.ctrlKey) return
          onKeyDown?.(event)
        }}
        onFocus={onFocus}
        onPaste={onPaste}
        onDragOver={onDragOver}
        onDrop={onDrop}
      />
    </div>
  )
}
