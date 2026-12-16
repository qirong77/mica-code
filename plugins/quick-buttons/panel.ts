import type {
  PluginPanelActionResult,
  PluginPanelHandler,
  PluginPanelMenu,
  PluginPanelView,
  PluginPanelViewShortcut,
} from '@packages/mica-plugin/index.js';
import { openInControlledBrowser, type FetchLike } from './browser.js';
import type { QuickButton } from './buttons.js';
import {
  EMPTY_PROJECT_QUICK_BUTTONS,
  composeSelectorLabel,
  parseSelectionKey,
  selectedOption,
  selectionActionKey,
  selectorMenuName,
  selectorShortcutId,
  type ProjectQuickButtons,
  type QuickSelector,
  type QuickSelectorOption,
} from './project.js';

/**
 * 这一排按钮的运行期来源。
 *
 * 用户那边没有「快捷按钮」这个面板：清单里 `desktop.panel.menu: false` 把它从输入框
 * 左下角「＋」菜单里拿掉了，面板只作为**按钮的来源**存在（`dynamicShortcuts`）——内容全由
 * 模型通过 `quick_buttons` 与项目配置（`.mica/quick-buttons.json`）决定，用户只需要点。
 * 所以这里的 `view()` 只给按钮，不给表单。
 *
 * 三种入口：
 * - 模型给的链接按钮（会话状态）：点一下打开地址；
 * - 项目配置里的链接按钮（项目文件）：同一种按钮，跟着目录走；
 * - 项目配置里的选择器（`selectors`）：输入框上方一颗「需求：xxx」的胶囊，悬停/点击展开
 *   一层菜单（`view.menus`），选一个把选中值写回本会话状态——下一轮提示词里就带着它。
 *
 * `view()` 会被反复调用（宿主每 30 秒、每次动作后、工具跑完时），所以它只读本会话状态与
 * 一个很小的项目配置文件、不碰网络；真正发请求的只有点击。
 */

export type PanelDeps = {
  read(): QuickButton[];
  /** 项目配置（按 cwd 现读）；没给或读不到就是没有。 */
  readProject?: () => ProjectQuickButtons;
  /** 选择器的选中值（本会话状态）。 */
  readSelections?: () => Record<string, string>;
  /** 把一次选择写回本会话状态；没给时选择动作会明确拒绝。 */
  writeSelection?: (selectorId: string, value: string) => void;
  /** 打开受控浏览器用；测试里换掉。 */
  openBrowser?: typeof openInControlledBrowser;
  fetchImpl?: FetchLike;
  /** 当前会话的归属（`MICA_BROWSER_OWNER` 的兜底来源）。 */
  owner?: string;
};

export const RUN_ACTION = 'run';
export const SELECT_ACTION = 'select';

/** 与宿主 `PluginPanel.ts` 的 `MAX_VIEW_SHORTCUTS` 对齐：一排视图按钮最多 8 枚。 */
const VIEW_SHORTCUT_LIMIT = 8;

/** 项目配置的按钮在视图里的 id / 动作 key 前缀：与模型给的按钮分开认。 */
const PROJECT_BUTTON_PREFIX = 'cfg-';
const PROJECT_BUTTON_KEY_PREFIX = 'cfg:';

function projectOf(deps: PanelDeps): ProjectQuickButtons {
  try {
    return deps.readProject?.() ?? EMPTY_PROJECT_QUICK_BUTTONS;
  } catch {
    return EMPTY_PROJECT_QUICK_BUTTONS;
  }
}

function selectionsOf(deps: PanelDeps): Record<string, string> {
  try {
    return deps.readSelections?.() ?? {};
  } catch {
    return {};
  }
}

function buttonPreview(button: QuickButton) {
  return {
    title: button.label,
    text: button.description || button.url,
    note: button.url,
  };
}

/** 一个选择器的菜单：一列选项（＋可选的状态列），当前项打勾。 */
function selectorMenu(selector: QuickSelector, selected: QuickSelectorOption | null, note: string): PluginPanelMenu {
  const hasDetail = selector.options.some((option) => Boolean(option.detail));
  const columns = [
    { key: 'label', label: selector.label, grow: true },
    ...(hasDetail ? [{ key: 'detail', label: '状态' }] : []),
  ];
  const rows = selector.options.map((option) => {
    const isSelected = selected?.value === option.value;
    return {
      key: selectionActionKey(selector.id, option.value),
      action: SELECT_ACTION,
      cells: {
        label: {
          text: `${isSelected ? '✓ ' : ''}${option.label}`,
          ...(isSelected ? { tone: 'accent' as const } : {}),
        },
        ...(hasDetail ? { detail: { text: option.detail || '' } } : {}),
      },
    };
  });
  const emptyNote = selector.options.length === 0 ? note : '';
  return {
    columns,
    rows,
    ...(emptyNote ? { note: emptyNote } : {}),
  };
}

export function createPanelHandler(deps: PanelDeps): PluginPanelHandler {
  return {
    view(): PluginPanelView {
      const buttons = deps.read();
      const project = projectOf(deps);
      const selections = selectionsOf(deps);

      const menus: Record<string, PluginPanelMenu> = {};
      const selectorShortcuts: PluginPanelViewShortcut[] = [];
      const selectorItems: Array<{ key: string; label: string; value: string }> = [];
      for (const selector of project.selectors) {
        const selected = selectedOption(selector, selections);
        selectorShortcuts.push({
          id: selectorShortcutId(selector.id),
          label: composeSelectorLabel(selector, selected?.label ?? ''),
          menu: selectorMenuName(selector.id),
          key: selector.id,
          style: {
            icon: selector.icon || 'clipboard-list',
            ...(selected ? {} : { color: 'accent' as const }),
          },
        });
        menus[selectorMenuName(selector.id)] = selectorMenu(
          selector,
          selected,
          selector.description || '项目配置里没有可选项',
        );
        selectorItems.push({
          key: `pick:${selector.id}`,
          label: composeSelectorLabel(selector, selected?.label ?? ''),
          value: selected
            ? [selected.value, selected.detail].filter(Boolean).join(' · ')
            : selector.description || '还没选',
        });
      }

      const modelShortcuts: PluginPanelViewShortcut[] = buttons.map((button) => ({
        id: button.id,
        label: button.label,
        action: RUN_ACTION,
        key: button.id,
        // 悬停卡片就是这条按钮的说明：叫什么、这个页面是干什么的、点开去哪。
        preview: buttonPreview(button),
      }));
      const projectShortcuts: PluginPanelViewShortcut[] = project.buttons.map((button) => ({
          id: `${PROJECT_BUTTON_PREFIX}${button.id}`,
          label: button.label,
          action: RUN_ACTION,
          key: `${PROJECT_BUTTON_KEY_PREFIX}${button.id}`,
          preview: buttonPreview(button),
      }));
      // 选择器排最前：宿主的视图按钮总数有上限（8 枚），不能让模型那一排把项目配置的
      // 选择胶囊挤掉——它一直在，模型按钮是随时会被整排换掉的。
      const shortcuts = [...selectorShortcuts, ...modelShortcuts, ...projectShortcuts].slice(
        0,
        VIEW_SHORTCUT_LIMIT,
      );

      const entryCount = buttons.length + project.buttons.length;
      const partCounts: string[] = [];
      if (entryCount > 0) partCounts.push(`${entryCount} 个入口`);
      if (project.selectors.length > 0) partCounts.push(`${project.selectors.length} 个选择项`);

      const items = [
        ...buttons.map((button) => ({
          key: button.id,
          label: button.label,
          value: button.description ? `${button.url} · ${button.description}` : button.url,
        })),
        ...project.buttons.map((button) => ({
          key: `${PROJECT_BUTTON_KEY_PREFIX}${button.id}`,
          label: button.label,
          value: button.description ? `${button.url} · ${button.description}` : button.url,
        })),
        ...selectorItems,
      ];

      return {
        title: '快捷按钮',
        subtitle:
          partCounts.length > 0 ? `${partCounts.join(' · ')} · 只在当前会话显示` : '还没有入口',
        shortcuts,
        ...(Object.keys(menus).length > 0 ? { menus } : {}),
        // 抽屉不是维护界面：只把当前这一排摊开给人看一眼（从「设置 → 插件」进来时），
        // 增删都交给模型与项目配置。所以这里没有输入框，也没有清空 / 删除动作。
        sections: [
          {
            title: '当前入口',
            subtitle: '由模型与项目配置维护',
            items,
            empty: '这一排现在是空的。想要入口就跟模型说一句要打开哪个页面，或在项目里配 .mica/quick-buttons.json。',
          },
        ],
      };
    },

    async action(input): Promise<PluginPanelActionResult> {
      const action = String(input.action || '');
      if (action === RUN_ACTION) return runButton(deps, String(input.key || ''));
      if (action === SELECT_ACTION) return selectOption(deps, String(input.key || ''));
      return { outcome: 'declined', code: 'unknown_action', message: `不认识的动作：${input.action}` };
    },
  };
}

/** 点了一枚按钮：只做一件事——打开它的地址。 */
async function runButton(deps: PanelDeps, key: string): Promise<PluginPanelActionResult> {
  const button = findButton(deps, key);
  if (!button) return { outcome: 'declined', code: 'button_removed', message: '这个按钮已经换掉了' };

  const open = deps.openBrowser ?? openInControlledBrowser;
  const result = await open({
    url: button.url,
    label: button.label,
    owner: deps.owner,
    fetchImpl: deps.fetchImpl,
  });
  if (result.ok) return { message: '已在受控浏览器打开' };
  // 受控浏览器不可用（CLI / 还没起来）时退回系统浏览器：用户点的是「打开这个页面」，
  // 用什么打开是次要的；只在旁边说明一句。
  return {
    outcome: 'partial',
    code: 'browser_fallback',
    openExternal: button.url,
    message: `受控浏览器打不开，已交给系统浏览器：${result.error}`,
  };
}

/** 会话里的按钮按 id 找，项目配置的按钮用 `cfg:` 前缀分开认。 */
function findButton(deps: PanelDeps, key: string): QuickButton | null {
  if (key.startsWith(PROJECT_BUTTON_KEY_PREFIX)) {
    const id = key.slice(PROJECT_BUTTON_KEY_PREFIX.length);
    return projectOf(deps).buttons.find((button) => button.id === id) ?? null;
  }
  return deps.read().find((entry) => entry.id === key) ?? null;
}

/** 在菜单里点了一个选项：把这个选择器在本会话里的选中值换掉。 */
function selectOption(deps: PanelDeps, key: string): PluginPanelActionResult {
  const parsed = parseSelectionKey(key);
  if (!parsed) return { outcome: 'declined', code: 'unknown_option', message: '不认识的选择项' };
  const selector = projectOf(deps).selectors.find((entry) => entry.id === parsed.selectorId);
  if (!selector) {
    return { outcome: 'declined', code: 'selector_missing', message: '这个选择项已经不在项目配置里了' };
  }
  const option = selector.options.find((entry) => entry.value === parsed.value);
  if (!option) {
    return { outcome: 'declined', code: 'option_removed', message: '这个选项已经换掉了，重新打开菜单看看' };
  }
  if (!deps.writeSelection) {
    return { outcome: 'declined', code: 'selection_unavailable', message: '这个宿主不能保存选择' };
  }
  try {
    deps.writeSelection(selector.id, option.value);
  } catch (error) {
    return {
      outcome: 'error',
      code: 'selection_save_failed',
      message: `选择没有保存：${error instanceof Error ? error.message : String(error)}`,
    };
  }
  return {
    outcome: 'success',
    code: 'selection_saved',
    message: `${selector.label}：${option.label}（下一轮起按它来）`,
  };
}
