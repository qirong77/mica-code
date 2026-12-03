import { ensureSessionServiceRegistered } from '@packages/mica-config/sessionServiceConfig.js';
import type { PluginContext } from '@packages/mica-plugin/index.js';

/** Register the explicit settings action only; setup never connects or changes storage mode. */
export default function setup(ctx: Pick<PluginContext, 'actions'> & { settings: Pick<PluginContext['settings'], 'get'> }): void {
  ctx.actions?.register('connect', async () => {
    const { serverUrl, machineName } = ctx.settings.get();
    const url = serverUrl?.trim();
    if (!url) return { message: '未填写服务地址，保持本地模式。' };

    const name = machineName?.trim();
    if (!name) throw new Error('请填写本机名称后再连接。');
    await ensureSessionServiceRegistered({ url, machineName: name, token: '' });
    return { message: '已连接会话服务，本机名称登记成功。' };
  });
}
