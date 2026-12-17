import { ensureSessionTags } from './seed.js';

/**
 * 桌面运行时的后台入口：不建窗口、没有动作，只在宿主启动时把默认标签写出来。
 *
 * 只靠会话宿主的 setup 的话，第一次装上要等某个 app-server 跑起来菜单里才有「标签」；
 * 这里让桌面运行时一启动就把默认标签表落到插件数据目录（与会话宿主共用同一把锁，
 * 已有的文件不动）。没有这个需求时 `ctx.health` 的故障上报也只在写失败时出现。
 */
export default function createSessionTagsLauncher(ctx) {
  ensureSessionTags(ctx.dataDirectory, (message) => {
    ctx.health?.report?.({
      issueKey: 'session-tags:seed',
      level: 'error',
      message: `标签文件初始化失败：${message}`,
      hint: `标签文件：${ctx.dataDirectory}`,
    });
  });
  return {
    request() {
      throw new Error('会话标签没有常驻动作');
    },
    dispose() {},
  };
}
