import { registerBundledSkill, type MicaPlugin, type PluginContext } from '@packages/mica-plugin/index.js';
import { ControlTool, TERMINAL_OWNER_ENV, TERMINAL_URL_ENV } from '@packages/mica-control/index.js';
import SKILL_MD from './skill/SKILL.md' with { type: 'text' };

const PLUGIN_ID = 'terminal-control';

const TOOL_DESCRIPTION = [
  'Mica 内置真实终端（node-pty + 登录 shell）：新开会话、写输入、发按键、改尺寸、按条件等待输出、读当前屏幕、显示 / 隐藏 / 关闭窗口。',
  '不带 action 调用返回动作与参数清单（先读它，不要猜动作名）；带 action + params 执行对应操作。一次性命令仍用 run_shell。',
].join(' ');

const plugin: MicaPlugin = {
  id: PLUGIN_ID,
  name: 'Terminal Control',
  version: '1.0.0',
  priority: 56,
  required: false,
  setup(ctx: PluginContext) {
    const baseUrl = String(process.env[TERMINAL_URL_ENV] || '').trim();
    if (!baseUrl) {
      if (ctx.desktop) {
        ctx.health.report({
          issueKey: 'dependency:service',
          level: 'warn',
          message: '没有终端服务地址',
          hint: '这个能力由 Mica Code 桌面应用的主进程提供；从桌面端开会话才会注入 MICA_TERMINAL_URL。',
        });
      }
      return;
    }

    const tool = new ControlTool({
      name: 'terminal_control',
      title: '终端控制',
      description: TOOL_DESCRIPTION,
      baseUrl,
      docsPath: '/docs',
      owner: String(process.env[TERMINAL_OWNER_ENV] || '').trim(),
      label: '终端控制服务',
      onFailure: (message) =>
        ctx.health.report({
          issueKey: 'dependency:terminal',
          level: 'error',
          message: `终端控制请求失败：${message}`,
          hint: '确认 Mica Code 桌面应用仍在运行；重启应用可恢复主进程服务。',
        }),
      onSuccess: () => ctx.health.clear('dependency:terminal'),
    });

    // 真实终端是「偶尔用、但一用就要一串约定」的能力：工具定义 + 每轮纪律都挂在提示词里，
    // 大部分会话一次都用不到。所以纪律搬进随包 skill（`skill/SKILL.md`，装配时落盘到
    // `$MICA_HOME/terminal-control`），工具挂在它名下——本会话读过这条 skill，工具才进工具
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
        hint: '检查 $MICA_HOME 是否可写；terminal_control 要等这条 skill 落盘之后才可用。',
      });
      return;
    }

    const registration = ctx.tools?.register(tool, { icon: '🖥️', skill: gateSkill });
    if (!registration) {
      ctx.health.report({
        issueKey: 'dependency:tools',
        level: 'warn',
        message: '当前宿主没有工具能力面，无法注册 terminal_control',
      });
    }

    ctx.health.clear('dependency:service');
    ctx.logger.info('terminal-control:ready', { baseUrl });
  },
};

export default function setup(ctx: PluginContext): void {
  plugin.setup(ctx);
}

