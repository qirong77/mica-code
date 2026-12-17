import { join } from 'node:path';
import { resolveMicaHome } from '@packages/mica-config/brand.js';
import { registerBundledSkill, type PluginContext } from '@packages/mica-plugin/index.js';
import { SCHEDULE_DATA_FILE } from './store.js';
import SKILL_MD from './skill/SKILL.md' with { type: 'text' };

/**
 * `schedule`：这台机器上的一份本地排期。
 *
 * 它不属于任何聊天工具——数据就在 `$MICA_HOME/plugin-data/schedule/data.json`，两个入口改
 * 同一份：桌面端整页甘特图（拖条、建任务、写备注），和 `/plugin/schedule/api`（用户跟模型
 * 说一句「把联调推到下周」，模型按需读文档再调）。页面与接口都由宿主装配。
 *
 * 排期不常用，不该以常驻工具的形式每轮随请求发 schema：接口用法随插件落成一条 skill
 * （正文写到 `$MICA_HOME/schedule/SKILL.md`），进 system prompt 的 skill 索引，模型需要时
 * 用 `skill` 工具读它，再照里面的端点和纪律调 HTTP 接口。没有 skills 能力面的宿主不注册。
 */

const PLUGIN_ID = 'schedule';

export default function setup(ctx: PluginContext): void {
  const dataDir = join(ctx.paths?.config ?? resolveMicaHome(), 'plugin-data', ctx.pluginId);
  if (ctx.skills) {
    const bundled = registerBundledSkill(ctx, { dirName: PLUGIN_ID, markdown: SKILL_MD });
    const shadowed = bundled.registration.skipped.map((entry) => entry.name).join('、');
    if (shadowed) {
      // 磁盘上有同名 skill 时优先用磁盘那份：不静默，能力页看到的开关要对得上实际生效的那份。
      ctx.health?.report?.({
        issueKey: 'skill',
        level: 'warn',
        message: `内置 skill 被磁盘上的同名 skill 覆盖（${shadowed}）`,
        hint: '删掉 $MICA_HOME/skills 下的同名目录后重开会话，才会用内置这份。',
      });
    }
  }
  ctx.logger.info('schedule:ready', { file: join(dataDir, SCHEDULE_DATA_FILE) });
}
