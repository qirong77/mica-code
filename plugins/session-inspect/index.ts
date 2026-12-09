import type { MicaPlugin, PluginContext } from '@packages/mica-plugin/index.js';
import { SessionInspectTool, type SessionSource } from './SessionInspectTool.js';

export { SessionInspectTool } from './SessionInspectTool.js';
export type { SessionSource } from './SessionInspectTool.js';

/**
 * 按会话 id 读任意一条已落盘会话的内容。
 *
 * 能力面只有一件：`ctx.historicalSessions`（宿主的只读会话投影）。插件不碰存储实现，
 * 也不接管任何会话进程——它和 subagent 那条「驱动」链路是两件事，见 `SessionInspectTool`
 * 里的分工说明。
 *
 * 宿主没提供这份投影（一次性动作、老版本宿主）时不注册工具：模型看不到 `session_inspect`，
 * 也就不会反复调用一个注定失败的入口。
 */
const plugin: MicaPlugin = {
  id: 'session-inspect',
  name: 'Session Inspect',
  required: false,
  setup(ctx: PluginContext) {
    const historical = ctx.historicalSessions;
    if (!historical || !ctx.tools) return;

    const source: SessionSource = {
      async get(id) {
        // `get` 在能力面里是可选的：只有 `listRecent` 的宿主仍能按完整 id 从列表里找。
        return historical.get ? await historical.get(id) : null;
      },
      async listRecent(limit) {
        return await historical.listRecent({ limit });
      },
    };

    const tool = ctx.tools.register(new SessionInspectTool(source), { icon: '🔎' });
    ctx.onDispose(() => tool.dispose());
  },
};

export default function setup(ctx: PluginContext): void {
  plugin.setup(ctx);
}
