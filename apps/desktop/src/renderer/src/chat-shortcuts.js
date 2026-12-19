/**
 * 对话页内的窗口级快捷键（不是系统 `globalShortcut`）。
 *
 * 快捷键只按 action id 派发：宿主动作是 `commit`，插件动作是
 * `session-menu:<pluginId>:<action>`（例如快速压缩）。ChatView 拿到 id 后走与右键菜单
 * 同一套动作；要加别的动作时只改这张表，不在按键判定里塞具体插件分支。
 */
export const CHAT_ACTION_COMMIT = 'commit'
export const CHAT_ACTION_QUICK_COMPACT = 'session-menu:session-compact:compact'

export const CHAT_ACTION_SHORTCUTS = Object.freeze([
  Object.freeze({ action: CHAT_ACTION_COMMIT, key: 'g', mac: '⇧⌘G', other: 'Ctrl+Shift+G' }),
  Object.freeze({
    action: CHAT_ACTION_QUICK_COMPACT,
    key: 'e',
    mac: '⇧⌘E',
    other: 'Ctrl+Shift+E'
  })
])

function currentPlatform(platform) {
  if (typeof platform === 'string') return platform
  return globalThis.window?.mica?.platform ?? ''
}

/** 物理键位优先：Shift+字母在部分输入法下会改 `event.key`，`event.code` 仍然是 KeyG / KeyE。 */
function eventKeyLetter(event) {
  const code = typeof event.code === 'string' ? event.code : ''
  if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase()
  const key = typeof event.key === 'string' ? event.key : ''
  return /^[a-z]$/i.test(key) ? key.toLowerCase() : ''
}

/**
 * 按下的事件命中哪个 chat action；没命中返回 null。
 *
 * macOS 只认 ⇧⌘，其他平台只认 Ctrl+Shift（Mac 上 Ctrl 组合留给输入框自己的控制键）。
 * 组合输入（输入法）期间、长按重复与 Alt/Ctrl 等多余修饰键一律不认。
 */
export function chatActionShortcut(event, platform) {
  if (!event || event.repeat || event.altKey || event.isComposing || event.keyCode === 229)
    return null
  const mac = currentPlatform(platform) === 'darwin'
  if (mac) {
    if (!event.metaKey || event.ctrlKey) return null
  } else if (!event.ctrlKey || event.metaKey) {
    return null
  }
  if (!event.shiftKey) return null
  const letter = eventKeyLetter(event)
  if (!letter) return null
  const bound = CHAT_ACTION_SHORTCUTS.find((entry) => entry.key === letter)
  return bound ? bound.action : null
}

/** 右键菜单行尾显示的按键提示；没有绑定返回空串。 */
export function chatShortcutLabel(action, platform) {
  const bound = CHAT_ACTION_SHORTCUTS.find((entry) => entry.action === action)
  if (!bound) return ''
  return currentPlatform(platform) === 'darwin' ? bound.mac : bound.other
}

const BLOCKED_TARGET_SELECTOR =
  '.xterm, .monaco-editor, [role="dialog"], [data-mica-config-modal], .config-page-overlay'
const EDITABLE_TARGET_SELECTOR = 'input, textarea, [contenteditable="true"]'

/**
 * 这个焦点位置是否不该触发对话快捷键：终端、Monaco、弹窗 / 设置页，或对话区之外的
 * 输入框（改名、设置页表单等）。对话区外不可编辑的按钮不算——点完侧栏会话行接着按
 * 快捷键是最常见的路径，不能因为焦点还留在那一行就失效。
 */
export function chatShortcutBlockedTarget(target) {
  if (!target || typeof target.closest !== 'function') return false
  if (target.closest(BLOCKED_TARGET_SELECTOR)) return true
  const editable = target.closest(EDITABLE_TARGET_SELECTOR)
  return Boolean(editable && !target.closest('.chat-view'))
}
