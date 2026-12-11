import type { PluginPanelActionResult, PluginPanelHandler, PluginPanelView } from '@packages/mica-plugin/index.js';
import { openInControlledBrowser, type FetchLike } from './browser.js';
import type { QuickButton } from './buttons.js';

/**
 * 这一排按钮的运行期来源。
 *
 * 用户那边没有「快捷按钮」这个面板：清单里 `desktop.panel.menu: false` 把它从输入框
 * 左下角「＋」菜单里拿掉了，面板只作为**按钮的来源**存在（`dynamicShortcuts`）——内容全由
 * 模型通过 `quick_buttons` 决定，用户只需要点。所以这里的 `view()` 只给按钮，不给分区、
 * 不给表单；`action()` 只认一个动作：打开这个地址。
 *
 * `view()` 会被反复调用（宿主每 30 秒、每次动作后、工具跑完时），所以它只读会话里那份
 * 状态、不碰网络；真正发请求的只有点击。
 */

export type PanelDeps = {
  read(): QuickButton[];
  /** 打开受控浏览器用；测试里换掉。 */
  openBrowser?: typeof openInControlledBrowser;
  fetchImpl?: FetchLike;
  /** 当前会话的归属（`MICA_BROWSER_OWNER` 的兜底来源）。 */
  owner?: string;
};

export const RUN_ACTION = 'run';

export function createPanelHandler(deps: PanelDeps): PluginPanelHandler {
  return {
    view(): PluginPanelView {
      const buttons = deps.read();
      return {
        title: '快捷按钮',
        subtitle: buttons.length > 0 ? `${buttons.length} 个入口 · 只在当前会话显示` : '还没有入口',
        shortcuts: buttons.map((button) => ({
          id: button.id,
          label: button.label,
          action: RUN_ACTION,
          key: button.id,
          // 悬停卡片就是这条按钮的说明：叫什么、这个页面是干什么的、点开去哪。
          preview: {
            title: button.label,
            text: button.description || button.url,
            note: button.url,
          },
        })),
        // 抽屉不是维护界面：只把当前这一排摊开给人看一眼（从「设置 → 插件」进来时），
        // 增删都交给模型。所以这里没有输入框，也没有清空 / 删除动作。
        sections: [
          {
            title: '当前入口',
            subtitle: '由模型维护',
            items: buttons.map((button) => ({
              key: button.id,
              label: button.label,
              value: button.description ? `${button.url} · ${button.description}` : button.url,
            })),
            empty: '这一排现在是空的。想要入口就跟模型说一句要打开哪个页面。',
          },
        ],
      };
    },

    async action(input): Promise<PluginPanelActionResult> {
      if (input.action !== RUN_ACTION) {
        return { outcome: 'declined', code: 'unknown_action', message: `不认识的动作：${input.action}` };
      }
      return runButton(deps, String(input.key || ''));
    },
  };
}

/** 点了一枚按钮：只做一件事——打开它的地址。 */
async function runButton(deps: PanelDeps, key: string): Promise<PluginPanelActionResult> {
  const button = deps.read().find((entry) => entry.id === key);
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
