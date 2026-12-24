/**
 * 可点击行上的文字拖选：行内文字允许框选复制，但「拖完松手」的那次 click
 * 不该把行动作触发掉（点目录就切目录、点会话就跳会话，选区也就没了）。
 *
 * - `clickCameFromTextSelection(event)`：鼠标 click 且当前选区非空、且与被点
 *   元素相交时返回 true，调用方直接 return 不执行行动作。键盘 / 辅助技术触发
 *   的 click（detail === 0）不受选区影响；选区完全在别处时也不拦截。
 * - `hasTextSelectionWithin(node)`：选区是否非空且触及某个元素。
 *
 * 与行样式配套：`.mica-picker-row` / `.mica-menu-item` 已放开 `user-select: text`，
 * 没有这层 CSS 时这里永远不会命中。
 */
export function hasTextSelectionWithin(node: Node | null | undefined): boolean {
  if (!node) return false;
  const selection = node.ownerDocument?.defaultView?.getSelection?.();
  return Boolean(selection && !selection.isCollapsed && selection.containsNode(node, true));
}

export function clickCameFromTextSelection(event: {
  detail?: number;
  currentTarget: unknown;
}): boolean {
  if (!event || event.detail === 0) return false;
  return hasTextSelectionWithin(event.currentTarget as Node | null);
}

/**
 * 选择器行拖选后的键盘归还：mousedown 落在行上会把焦点从搜索框挪到行（或 body），
 * 但在 mouseup 时直接 `input.focus()` 会清掉刚框出的选区（Chromium 行为），点击也随之
 * 不再被 `clickCameFromTextSelection` 拦住。所以焦点不在松手时还，改在下一次键入时还：
 * - 带修饰键的快捷键（Cmd/Ctrl+C 复制等）不拦，选区先用上；
 * - 方向键：聚焦后把同一次 keydown 重放给搜索框，走它原生的上下移动高亮路径；
 * - 可打印字符：聚焦后用 insertText 写入（原事件在按钮上没有默认插入，不会重复）；
 * - Enter / Tab / Escape 不接管（按钮原生激活、焦点遍历与关闭各走原路）。
 *
 * 只在焦点还停在列表里（或落在 body 上，div 行 mousedown 的情形）时接管。
 * 返回 true 表示这次按键已处理，调用方应 preventDefault。
 */
export function refocusPickerInputOnKeyDown(
  event: KeyboardEvent,
  input: HTMLElement | null,
  list: HTMLElement | null,
): boolean {
  if (!input || !list || event.metaKey || event.ctrlKey || event.altKey) return false;
  if (event.key === 'Escape' || event.key === 'Tab' || event.key === 'Enter') return false;
  const active = list.ownerDocument.activeElement;
  if (active === input) return false;
  if (active && active !== list.ownerDocument.body && !list.contains(active)) return false;
  if (event.key.startsWith('Arrow')) {
    input.focus();
    input.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: event.key,
        code: event.code,
        bubbles: true,
        cancelable: true,
      }),
    );
    return true;
  }
  if (event.key.length === 1) {
    input.focus();
    list.ownerDocument.execCommand('insertText', false, event.key);
    return true;
  }
  return false;
}
