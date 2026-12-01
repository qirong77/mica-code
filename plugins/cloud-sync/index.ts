import type { PluginContext } from '@packages/mica-plugin/index.js';

/**
 * mica-cloud：JSON 文件同步 + 设备注册（没有页面）。
 *
 * 两件事都由随包桌面启动器（`launcher.js`）自动跑：设置里填好服务器地址和密码就同步、
 * 就登记设备，清掉凭据就停下——没有开关，也没有「连接 / 断开」按钮。所以后端在
 * 这里什么都不注册，只留一条启动日志，让 `plugin-status.json` 与插件日志能回答
 * 「它到底装上了没有」。
 */
export default function setup(ctx: Pick<PluginContext, 'logger'>): void {
  ctx.logger.info('cloud-sync:ready', {});
}
