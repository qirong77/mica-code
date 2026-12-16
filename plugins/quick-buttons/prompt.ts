/**
 * `quick_buttons` 的策略说明。
 *
 * 只在桌面宿主里渲染（那里才有输入框上方那一排）：TUI / `mica exec` 里按钮没有落点，
 * 模型照着这段去建按钮只会得到一句「这个宿主没有按钮」。
 *
 * 除了链接按钮，还有一块「当前选择」：用户在输入框上方胶囊菜单里选中的项（例如这个项目
 * 的「当前需求」）。它来自项目配置 `selectors` 与用户这一下点击，每轮随段落重算——这是
 * 模型知道「他正在做哪一个」的地方，不需要用户再在消息里说一遍。
 */

export type QuickPromptSelection = {
  /** 选择器的名字（「需求」）。 */
  selector: string;
  /** 选中的选项显示名。 */
  label: string;
  /** 选项的 value（需求 slug / 分支名这类稳定标识）。 */
  value: string;
  /** 选项右边那一列说明（状态这类），没有就不写。 */
  detail?: string;
};

export function renderQuickButtonsPrompt({ selections = [] }: { selections?: QuickPromptSelection[] } = {}): string {
  const lines = [
    '## 快捷按钮',
    '',
    '用户要打开某个页面（网页、本地服务、刚生成的报告站点）时，用 `quick_buttons` 在输入框上方放一个入口：`label` 是动作（≤12 字），`url` 是 http/https 地址，`description` 是悬停时那句话（这个页面是干什么的）。',
    '这一排只放「打开一个链接」；不要用它承载执行、提交、删除这类动作，也不要把它当待办清单。一次给整排（最多 6 个），任务变了就重新给一排，不需要了传空数组收起。',
    '生成文件或 Markdown、构建或测试完成时，先说结论与关键数字，默认不建按钮——只有确实有一个值得打开的页面时才放。',
  ];
  const chosen = Array.isArray(selections)
    ? selections.filter((item) => item && item.selector && item.value && item.label)
    : [];
  if (chosen.length > 0) {
    lines.push(
      '',
      '## 当前选择',
      '',
      '用户在输入框上方选中的项（由用户点选，以这里为准；不要再去问他做的是哪一个）：',
      ...chosen.map((item) => {
        const detail = item.detail ? ` · ${item.detail}` : '';
        return `- ${item.selector}：${item.label}（${item.value}）${detail}`;
      }),
    );
  }
  return lines.join('\n');
}
