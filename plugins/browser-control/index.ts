import { join } from 'node:path';
import { resolveMicaHome } from '@packages/mica-config/index.js';
import type { MicaPlugin, PluginContext } from '@packages/mica-plugin/index.js';
import { BROWSER_OWNER_ENV, BROWSER_URL_ENV, ControlTool } from '@packages/mica-control/index.js';
import { setupCookieSync } from './cookie-sync/setup.js';

const PLUGIN_ID = 'browser-control';

/**
 * 写给模型的浏览器纪律。
 *
 * 受控浏览器以前是一个 MCP server（工具名 `control`），模型经常绕过它去调 Chrome
 * DevTools / Playwright，结果是「登录态不在 Mica 的窗口里、用户看不到窗口、cookie 也
 * 不同步」。把入口换成插件工具 `browser_control` 后，这段 prompt 每轮都在，明确说
 * 清楚这是首选、什么时候才可以换别的工具。
 */
export const BROWSER_PROMPT = [
  '网页任务优先使用 `browser_control` 工具：打开页面、保持登录态、点击 / 输入 / 滚动、读 DOM 或页面文本、截图、查看控制台与网络记录、读写 cookie，都走它。',
  '即使工具列表里同时存在 Chrome DevTools MCP、Playwright、Puppeteer、browser-use 这类工具，也不要绕开 `browser_control`；也不要用 osascript / AppleScript 驱动外部 Chrome。只有用户明确要求操作外部 Chrome，或 `browser_control` 明确报告服务不可用时，才换别的浏览器工具。',
  '不要用 shell / curl 直接请求 `/remote/control` 接口来绕过这个工具：窗口归属、会话隔离与结果格式都由工具统一处理。',
  '第一次操作前先不带 `action` 调用一次 `browser_control`，读返回的 actions 与 guide；随后用 `action` + `params` 执行，不要猜 action 名或参数名。',
  '窗口默认隐藏：截图、点击、输入都在隐藏窗口里完成。不要调用 `showBrowser`，除非用户明确要求把浏览器显示出来。',
  'Chrome 登录态优先由随插件的 Browser Cookie Sync 自动双向同步（需要用户安装扩展）；不要手动导出、导入或复制 cookie，也不要另开外部浏览器登录同一站点。',
].join('\n');

const TOOL_DESCRIPTION = [
  'Mica 受控浏览器（浏览器任务首选）：真实窗口开在 Mica 桌面端里，保持登录态，可导航、点击、输入、按键、滚动、读页面 / cookie / console / network、截图。',
  '任何网页任务都先用它；即使存在 Chrome DevTools / Playwright / Puppeteer 等浏览器工具，也不要绕开它，除非用户明确要求外部 Chrome，或本工具报告服务不可用。',
  '不带 action 调用返回动作与参数清单；带 action + params 执行对应操作。窗口默认隐藏，不要调用 showBrowser，除非用户明确要求演示。',
].join(' ');

const plugin: MicaPlugin = {
  id: PLUGIN_ID,
  name: 'Browser Control',
  version: '1.0.0',
  priority: 55,
  required: false,
  setup(ctx: PluginContext) {
    const configDir = ctx.paths?.config || resolveMicaHome();
    // 扩展、口令与同步状态沿用原 Browser Cookie Sync 的目录：已装好的 Chrome 扩展与
    // 它保存的口令继续有效。插件详情里的状态行另写本插件自己的 data.json。
    // 只在桌面宿主（同步服务要跟着它跑）或一次性动作宿主（配置页点「安装 Chrome 扩展」，
    // 那里没有 tools）里装配；TUI / exec 不需要为了列一个动作去写扩展文件。
    if (ctx.desktop || !ctx.tools) {
      setupCookieSync(ctx, {
        dataDir: join(configDir, 'plugin-data', 'browser-cookie-sync'),
        statusDir: join(configDir, 'plugin-data', PLUGIN_ID),
      });
    }

    const baseUrl = String(process.env[BROWSER_URL_ENV] || '').trim();
    if (!baseUrl) {
      // 桌面宿主里没有地址说明运行时没接上主进程；TUI / exec 里本来就没有这个服务，
      // 不把「别的宿主没有的能力」写成一条待处理的告警。
      if (ctx.desktop) {
        ctx.health.report({
          issueKey: 'dependency:service',
          level: 'warn',
          message: '没有受控浏览器服务地址',
          hint: '这个能力由 Mica Code 桌面应用的主进程提供；从桌面端开会话才会注入 MICA_BROWSER_URL。',
        });
      }
      return;
    }

    const tool = new ControlTool({
      name: 'browser_control',
      title: '受控浏览器',
      description: TOOL_DESCRIPTION,
      baseUrl,
      docsPath: '/browser/docs',
      owner: String(process.env[BROWSER_OWNER_ENV] || '').trim(),
      requireOwner: true,
      label: '受控浏览器服务',
      imageActions: ['screenshot'],
      onFailure: (message) =>
        ctx.health.report({
          issueKey: 'dependency:browser',
          level: 'error',
          message: `受控浏览器请求失败：${message}`,
          hint: '确认 Mica Code 桌面应用仍在运行；重启应用可恢复主进程服务。',
        }),
      onSuccess: () => ctx.health.clear('dependency:browser'),
    });

    const registration = ctx.tools?.register(tool, { icon: '🌐' });
    if (!registration) {
      ctx.health.report({
        issueKey: 'dependency:tools',
        level: 'warn',
        message: '当前宿主没有工具能力面，无法注册 browser_control',
      });
    }

    ctx.prompt?.section({
      id: 'usage',
      label: 'Browser Control',
      order: 20,
      render: () => BROWSER_PROMPT,
    });
    ctx.health.clear('dependency:service');
    ctx.logger.info('browser-control:ready', { baseUrl });
  },
};

export default function setup(ctx: PluginContext): void {
  plugin.setup(ctx);
}

