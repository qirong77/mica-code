/**
 * 项目分组（Projects）的云端同步。
 *
 * 分组和排序原本只存在 `userData/session-projects.json` 里——换台机器就没了。云端模式下
 * 把这份文档整份放进会话服务的 `app_settings`（key `projects`），两台机器看到同一套分组。
 * 拉取、推送与 409 三方合并的通用逻辑在 `cloud-document-sync.js`；这里只给出 key 与
 * 项目分组的合并规则。
 */
import { createCloudDocumentSync } from './cloud-document-sync.js';
import { mergeProjects } from './session-projects-sync.js';

/** app_settings 里这份文档的 key。 */
export const CLOUD_PROJECTS_KEY = 'projects';

export function createCloudProjectsSync(options) {
  return createCloudDocumentSync({
    ...options,
    key: CLOUD_PROJECTS_KEY,
    merge: mergeProjects,
  });
}
