export default function ChatComposer({
  value,
  placeholder,
  readOnly = false,
  disabled = false,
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
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="on"
        autoComplete="off"
        aria-label="对话输入"
        onChange={(event) => onChange?.(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return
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
