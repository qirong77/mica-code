/**
 * APP 里禁用 Tab 的焦点遍历。
 *
 * 这个界面不用 Tab 做键盘导航：对话输入框是 CodeMirror（`standardKeymap` 不绑 Tab），
 * 按钮、列表和表单控件也都不自己处理 Tab，于是按一下 Tab 就走浏览器默认行为——焦点
 * 跳到下一个控件，看起来像「顺手选中了某个东西」。所以在 window 的捕获阶段把 Tab 的
 * 默认行为统一关掉。
 *
 * 只 `preventDefault()`，**不 stopPropagation**：各页面自己需要 Tab 的功能（composer
 * 运行中排队发送、空闲 Shift+Tab 开角色选择器、补全列表选中候选、菜单失焦关闭、
 * DateField 提交日期）都是各自 keydown 里跑的，照旧收到事件。
 *
 * 例外只留给「Tab 真的有功能」的输入区：xterm 终端（Tab 要作为 `\t` 发给 PTY 做补全）、
 * Monaco 编辑器（Tab 缩进），以及显式标了 `data-tab-default="allow"` 的元素。新增这类
 * 区域时给根节点加标记，不要在这里按业务加分支。
 *
 * 不要按 `[contenteditable="true"]` 放行：对话输入框是 CodeMirror，它的正文本身就是
 * contenteditable，按这个放行等于把本守卫唯一的用途（输入框里按 Tab 不跳焦点）放掉。
 */
export const TAB_DEFAULT_SELECTOR =
  '.xterm, .monaco-editor, [data-tab-default="allow"]'

/** target 落在需要真正收到 Tab 的输入区里吗。 */
export function tabDefaultAllowed(target) {
  const closest = typeof target?.closest === 'function' ? target.closest.bind(target) : null
  if (!closest) return false
  return Boolean(closest(TAB_DEFAULT_SELECTOR))
}

/**
 * 这次 keydown 要不要吃掉 Tab 的默认行为。
 *
 * - 只认不带修饰键的 Tab / Shift+Tab：⌘Tab、Ctrl+Tab 之类由系统或外层窗口处理；
 * - 输入法组合期间的 Tab 是选候选词，必须留给输入法；
 * - 已经有处理器 `preventDefault()` 过的（例如先跑的捕获阶段处理器）不再重复处理。
 */
export function shouldSwallowTab(event) {
  if (!event || event.key !== 'Tab') return false
  if (event.altKey || event.ctrlKey || event.metaKey) return false
  if (event.isComposing || event.defaultPrevented) return false
  return !tabDefaultAllowed(event.target)
}

/** 装一次即可（`main.jsx`）。返回卸载函数，测试里用来收尾。 */
export function installTabKeyGuard(target = globalThis.window) {
  if (!target?.addEventListener) return () => {}
  const onKeyDown = (event) => {
    if (shouldSwallowTab(event)) event.preventDefault()
  }
  target.addEventListener('keydown', onKeyDown, true)
  return () => target.removeEventListener('keydown', onKeyDown, true)
}
