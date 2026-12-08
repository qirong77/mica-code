import type { MicaPlugin, PluginContext } from '@packages/mica-plugin/index.js';
import { ControlTool, TERMINAL_OWNER_ENV, TERMINAL_URL_ENV } from '@packages/mica-control/index.js';

const PLUGIN_ID = 'terminal-control';

/**
 * 写给模型的终端纪律。
 *
 * 终端控制以前是 MCP server（工具名 `control`），模型常常改去用 osascript 驱动
 * Terminal.app，或者用 run_shell + sleep 假装交互。插件工具的这一步把「什么时候该用
 * 真实 PTY」说清楚，同时保留 run_shell 对一次性命令的优势。
 */
export const TERMINAL_PROMPT = [
  '需要交互式终端时优先使用 `terminal_control`：真实 PTY + 登录 shell，可以读当前屏幕、写输入、发按键 / Ctrl+C、等特定输出。TUI、REPL、SSH 登录、需要保持会话状态的命令都走它。',
  '一次性命令仍用 `run_shell`（更快、输出更直接）；不要用 `run_shell` 里反复 sleep / 轮询来模拟交互终端，也不要用 osascript / AppleScript 驱动 Terminal.app。',
  '不要用 shell / curl 直接请求 `/remote/terminal` 接口来绕过这个工具：归属、会话隔离与结果格式都由工具统一处理。',
  '第一次操作前先不带 `action` 调用一次 `terminal_control`，读返回的 actions 与 guide；随后用 `action` + `params` 执行，不要猜 action 名或参数名。',
  '`waitFor` 的 `idleMs` 只表示这段时间没有新输出，不代表命令结束或成功；要判断退出码，按 guide 里的唯一标记做法读实际结果。',
].join('\n');

const TOOL_DESCRIPTION = [
  'Mica 内置真实终端（node-pty + 登录 shell）：新开会话、写输入、发按键、改尺寸、按条件等待输出、读当前屏幕、显示 / 隐藏 / 关闭窗口。',
  '需要交互式 shell、TUI、REPL、SSH 登录或保持会话状态的命令时优先用它；一次性命令仍用 run_shell。不要用 osascript 驱动 Terminal.app，也不要用 run_shell + sleep 模拟交互。',
  '不带 action 调用返回动作与参数清单；带 action + params 执行对应操作。',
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

    const registration = ctx.tools?.register(tool, { icon: '🖥️' });
    if (!registration) {
      ctx.health.report({
        issueKey: 'dependency:tools',
        level: 'warn',
        message: '当前宿主没有工具能力面，无法注册 terminal_control',
      });
    }

    ctx.prompt?.section({
      id: 'usage',
      label: 'Terminal Control',
      order: 21,
      render: () => TERMINAL_PROMPT,
    });
    ctx.health.clear('dependency:service');
    ctx.logger.info('terminal-control:ready', { baseUrl });
  },
};

export default function setup(ctx: PluginContext): void {
  plugin.setup(ctx);
}

