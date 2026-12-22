/**
 * 内置会话标签的云端同步。
 *
 * 标签现在是产品自带的能力（不再是插件），数据在 `$MICA_HOME/session-tags.json`；云端模式下
 * 它和项目分组一样是账号级的：整份文档放进会话服务的 `app_settings`（key `session-tags`，
 * 走通用设置接口与 revision/CAS，不需要改云端数据库的表或代码）。
 *
 * 两台机器可能各自改过标签（本机加了标签、另一台删了一个标签、各给不同会话打了标），
 * 所以首次见到远端文档与 409 冲突都做三方合并，而不是整份覆盖：
 * - options 按 id 合并（label / color 字段级三方合并，一边新增的保留，一边删除的生效）；
 * - assignments 按「会话 × 标签」的存在性做布尔三方合并（一边删、另一边加互不干扰）；
 * - 还没有共同祖先时：刚预置的默认标签让位于远端（新机器不会把 待办/稍后/参考 缝回去），
 *   其余情况取并集。
 */
import { createCloudDocumentSync } from './cloud-document-sync.js'
import {
  BUILTIN_TAGS_PROVIDER_ID,
  createBuiltinTagsDocument,
  notifyAnnotationsChanged
} from './session-annotations.js'
import { mergeSessionTags } from '@packages/mica-plugin/sessionTags.js'

export { mergeSessionTags }

/** app_settings 里这份文档的 key（符合服务端的 `[a-z][a-z0-9-]{0,63}`）。 */
export const CLOUD_SESSION_TAGS_KEY = 'session-tags'

/**
 * 桌面运行时在云端模式下创建并 `start()`：15s 拉一次、本地改完 800ms 后推一次。
 * 第一台有标签的机器在服务端还没有这份文档时会主动把本机这份推上去。
 */
export function createCloudSessionTagsSync(options = {}) {
  return createCloudDocumentSync({
    document: createBuiltinTagsDocument(),
    notify: () => notifyAnnotationsChanged(BUILTIN_TAGS_PROVIDER_ID),
    ...options,
    key: CLOUD_SESSION_TAGS_KEY,
    merge: mergeSessionTags,
    mergeOnFirstPull: true,
    pushWhenRemoteMissing: true
  })
}
