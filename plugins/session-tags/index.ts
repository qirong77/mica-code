import { resolveMicaHome } from '@packages/mica-config/brand.js';
import type { PluginContext } from '@packages/mica-plugin/index.js';
import { pluginDataDir } from '@packages/mica-plugin/sessionAnnotations.js';
import { DEFAULT_SESSION_TAGS, SESSION_TAGS_NAME, ensureSessionTags } from './seed.js';

export { DEFAULT_SESSION_TAGS, SESSION_TAGS_NAME };

/**
 * 会话标签：侧栏会话行右键「标签」二级菜单里的那组选项。
 *
 * 落盘走插件系统的通用「会话行标记」格式（`plugin-data/session-tags/session-annotations.json`），
 * 宿主因此不需要认识「标签」这个概念：它只按 options 的颜色在会话行画点、按 options 的名字
 * 生成右键二级菜单。打标、新增、删除都走宿主的通用标注能力（`stats:set-annotation` /
 * `stats:replace-annotations`），插件这边只负责第一次运行时把默认标签写出来。
 *
 * 已有文件（哪怕标签被删空、或用户手改坏了）一律不动：删空后再长回来，用户会以为删不掉。
 * 不给模型任何入口——标签是用户自己的分类习惯，不注册 tool、也不往提示词里塞东西。
 */
export const SESSION_TAGS_PLUGIN_ID = 'session-tags';

export default function setupSessionTags(ctx: PluginContext): void {
  const home = ctx.paths?.config ?? resolveMicaHome();
  const pluginId = ctx.pluginId || SESSION_TAGS_PLUGIN_ID;
  const seeded = ensureSessionTags(pluginDataDir(home, pluginId), (message) => {
    ctx.logger.warn('session-tags:seed-failed', { message });
  });
  if (seeded) {
    ctx.logger.info('session-tags:seeded', { options: DEFAULT_SESSION_TAGS.length });
  }
}
