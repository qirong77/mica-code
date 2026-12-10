import { join } from 'node:path';
import { resolveMicaHome } from '@packages/mica-config/index.js';
import { registerBundledSkill, type MicaPlugin, type PluginContext } from '@packages/mica-plugin/index.js';
import { BROWSER_OWNER_ENV, BROWSER_URL_ENV, ControlTool } from '@packages/mica-control/index.js';
import { setupCookieSync } from './cookie-sync/setup.js';
import SKILL_MD from './skill/SKILL.md' with { type: 'text' };

const PLUGIN_ID = 'browser-control';

const TOOL_DESCRIPTION = [
  'Mica 受控浏览器（浏览器任务首选）：真实窗口开在 Mica 桌面端里，保持登录态，可导航、点击、输入、按键、滚动、读页面 / cookie / console / network、截图。',
  '不带 action 调用返回动作与参数清单（先读它，不要猜动作名）；带 action + params 执行对应操作。窗口默认隐藏，不要调用 showBrowser，除非用户明确要求演示。',
].join(' ');

const plugin: MicaPlugin = {
  id: PLUGIN_ID,
  name: 'Browser Control',
  version: '1.0.0',
  priority: 55,
  required: false,
  setup(ctx: PluginContext) {
    const configDir = ctx.paths?.config || resolveMicaHome();
    // 扩展、安装记录与状态行都在本插件自己的 data 目录里（`plugin-data/browser-control`）。
    // 只在桌面宿主（同步服务要跟着它跑）或一次性动作宿主（配置页点「安装 Chrome 扩展」，
    // 那里没有 tools 也没有 desktop，是 `requires` 的唯一例外：`mica plugin-action` 用
    // ignoreRequirements 装配目标插件）里装配；TUI / exec 不需要为了列一个动作去写扩展文件。
    if (ctx.desktop || !ctx.tools) {
      setupCookieSync(ctx, { dataDir: join(configDir, 'plugin-data', PLUGIN_ID) });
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

    // 浏览器是「偶尔用、但一用就要一串约定」的能力：工具定义 + 每轮纪律都挂在提示词里，
    // 大部分会话一次都用不到。所以纪律搬进随包 skill（`skill/SKILL.md`，装配时落盘到
    // `$MICA_HOME/browser-control`），工具挂在它名下——本会话读过这条 skill，工具才进工具
    // 列表；索引一直能看到，真正要动手时读一次就够。
    let gateSkill: string;
    try {
      const bundled = registerBundledSkill(ctx, { dirName: PLUGIN_ID, markdown: SKILL_MD });
      gateSkill = bundled.skill.name;
      const shadowed = bundled.registration.skipped.map((entry) => entry.name).join('、');
      if (shadowed) {
        // 磁盘上有同名 skill 时优先用磁盘那份：不静默，能力页看到的开关要对得上实际生效的那份。
        ctx.health.report({
          issueKey: 'skill',
          level: 'warn',
          message: `内置 skill 被磁盘上的同名 skill 覆盖（${shadowed}）`,
          hint: '删掉 $MICA_HOME/skills 下的同名目录后重开会话，才会用内置这份。',
        });
      } else {
        ctx.health.clear('skill');
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.health.report({
        issueKey: 'skill',
        level: 'error',
        message: `skill 落盘失败：${message}`,
        hint: `检查 ${configDir} 是否可写；browser_control 要等这条 skill 落盘之后才可用。`,
      });
      return;
    }

    const registration = ctx.tools?.register(tool, { icon: '🌐', skill: gateSkill });
    if (!registration) {
      ctx.health.report({
        issueKey: 'dependency:tools',
        level: 'warn',
        message: '当前宿主没有工具能力面，无法注册 browser_control',
      });
    }

    ctx.health.clear('dependency:service');
    ctx.logger.info('browser-control:ready', { baseUrl });
  },
};

export default function setup(ctx: PluginContext): void {
  plugin.setup(ctx);
}

