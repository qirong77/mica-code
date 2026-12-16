import type { PluginContext } from '@packages/mica-plugin/index.js';
import {
  QUICK_BUTTONS_STATE_VERSION,
  normalizeQuickButtonsState,
  type QuickButton,
} from './buttons.js';
import { createPanelHandler } from './panel.js';
import { readProjectQuickButtons, resolvedSelections } from './project.js';
import { renderQuickButtonsPrompt, type QuickPromptSelection } from './prompt.js';
import { QuickButtonsTool, type QuickButtonsStore } from './QuickButtonsTool.js';

/**
 * `quick-buttons`：输入框上方那一排「点一下就能打开」的链接，以及项目配置里的选择器胶囊。
 *
 * 三块能力，各自独立：
 *
 * - **工具** `quick_buttons`：模型给整排按钮（本会话的 `pluginState`），全由它决定；
 * - **视图**：按钮由视图在运行期给出（清单 `dynamicShortcuts`），点一下回到插件的 `run`。
 *   项目目录的 `.mica/quick-buttons.json` 里的静态按钮与选择器也由它摊出来（见 `project.ts`）：
 *   选择器是一颗「需求：xxx」的胶囊，悬停/点击展开 `view.menus` 里的选项，选了把选中值写回
 *   本会话状态，并在提示词末尾带上「当前选择」——模型因此知道用户正在做哪一个；
 * - **用户那边没有这个面板**：清单写 `menu: false`，输入框左下角「＋」菜单里看不到它，
 *   也没有维护界面。
 *
 * 工具在所有宿主里都注册：`mica exec` / TUI 里按钮没有落点，但工具结果会把每个地址摊平成
 * 可读的链接——CLI 里这个能力的形态就是那几行。因此清单的 `requires` 不写 `desktop`。
 */

export const QUICK_BUTTONS_PLUGIN_ID = 'quick-buttons';

export default function setupQuickButtons(ctx: PluginContext): void {
  const state = ctx.sessionState;
  if (!state) throw new Error('quick-buttons 需要宿主提供 sessionState');
  if (!ctx.tools) throw new Error('quick-buttons 需要宿主提供 tools');

  const readState = () => normalizeQuickButtonsState(state.get());
  const writeState = (buttons: QuickButton[], selections: Record<string, string>) => {
    state.set({ version: QUICK_BUTTONS_STATE_VERSION, buttons, selections });
  };

  const store: QuickButtonsStore = {
    read: () => readState().buttons,
    // 整排替换按钮，但别把已经在项目选择器里选好的值抹掉。
    write: (buttons: QuickButton[]) => writeState(buttons, readState().selections),
  };

  // 会话的工作目录是项目配置的锚点：每次现读（`/cd` 切目录后跟着换），不缓存成进程 cwd。
  const readCwd = () => {
    try {
      return ctx.session?.describe?.()?.cwd || '';
    } catch {
      return '';
    }
  };
  const readProject = () => readProjectQuickButtons(readCwd());

  const hasPanel = Boolean(ctx.desktop?.panel);
  const tool = ctx.tools.register(new QuickButtonsTool(store, { desktop: hasPanel }), {
    icon: '🔘',
    // 按钮属于这条会话的界面：子代理顺手改一排，用户不知道是谁放的。
    primaryAgentOnly: true,
  });
  ctx.onDispose(() => tool.dispose());

  const panel = ctx.desktop?.panel?.(
    createPanelHandler({
      read: () => readState().buttons,
      readProject,
      readSelections: () => readState().selections,
      writeSelection: (selectorId, value) => {
        const current = readState();
        writeState(current.buttons, { ...current.selections, [selectorId]: value });
      },
    }),
  );
  if (panel) ctx.onDispose(() => panel.dispose());

  const currentSelections = (): QuickPromptSelection[] => {
    const project = readProject();
    return resolvedSelections(project, readState().selections).map(({ selector, option }) => ({
      selector: selector.label,
      label: option.label,
      value: option.value,
      ...(option.detail ? { detail: option.detail } : {}),
    }));
  };

  const section = ctx.prompt?.section({
    id: QUICK_BUTTONS_PLUGIN_ID,
    label: '快捷按钮',
    // 插件段落本来就追加在 base prompt 之后（受影响的只有它们自己这一段之后的部分），
    // 排在动态插件段落之前：这段讲的是「这一轮可以用的手段」，越早越容易被用上。
    order: 70,
    render: () => (hasPanel ? renderQuickButtonsPrompt({ selections: currentSelections() }) : ''),
  });
  if (section) ctx.onDispose(() => section.dispose());

  ctx.logger.info('quick-buttons:ready', { panel: hasPanel });
}
