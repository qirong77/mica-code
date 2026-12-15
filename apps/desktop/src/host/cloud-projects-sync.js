/**
 * 项目分组（Projects）的云端同步。
 *
 * 分组和排序原本只存在 `userData/session-projects.json` 里——换台机器就没了。云端模式下
 * 把这份文档整份放进会话服务的 `app_settings`（key `projects`），两台机器看到同一套分组。
 *
 * 本地文件仍然是读写入口（页面、锁、合并逻辑都不用改），这里做的是「拉 + 推」：
 * - 定时拉：服务端文档变了，用 `document.replace` 写回本地（带上本地哈希做乐观校验）；
 * - 本地改完推：`document.read()` 编码出来整份 PUT 上去，带 revision 做冲突检测；
 * - 冲突（409）：以服务端为准重拉一次，别让两台机器互相覆盖。
 */
import { createHash } from 'node:crypto';
import {
  readSessionServiceSetting,
  sessionServiceConfig,
  writeSessionServiceSetting,
} from '@packages/mica-config/sessionServiceConfig.js';

/** app_settings 里这份文档的 key。 */
export const CLOUD_PROJECTS_KEY = 'projects';

const hashOf = (bytes) => (bytes ? createHash('sha256').update(bytes).digest('hex') : null);

export function createCloudProjectsSync({
  document,
  notify,
  pullMs = 15_000,
  pushDelayMs = 800,
  // Tests inject these; production resolves the live Session Service config.
  resolveUrl = () => sessionServiceConfig().url,
  readSetting = readSessionServiceSetting,
  writeSetting = writeSessionServiceSetting,
}) {
  let revision = 0;
  let pushing = false;
  let pullTimer = null;
  let pushTimer = null;
  // A pull started before a local edit must never publish its older remote
  // snapshot over the edit. This is especially easy to hit on startup: the
  // first pull and the first drag/new-group action can overlap.
  let localGeneration = 0;
  let applyingRemote = false;

  const url = () => resolveUrl();

  async function pull({ allowDuringPush = false } = {}) {
    const base = url();
    if (!base) return false;
    const generation = localGeneration;
    const stored = await readSetting(base, CLOUD_PROJECTS_KEY).catch(() => null);
    if (!stored) return false;
    // A local write happened while the request was in flight. Keep the local
    // document and let its scheduled push carry it to the service instead of
    // making the sidebar briefly show the old remote tree.
    if (generation !== localGeneration || (pushing && !allowDuringPush)) return false;
    const remote = stored.value;
    if (!remote || typeof remote.bytes !== 'string') return false;
    // Two reads can overlap (startup + interval). A response carrying an older
    // server revision must not roll back a newer snapshot that already landed.
    if (stored.revision < revision) return false;
    revision = stored.revision;
    const local = document.read();
    if (hashOf(local) === remote.hash) return false;
    applyingRemote = true;
    try {
      return document.replace(Buffer.from(remote.bytes, 'base64'), hashOf(local));
    } finally {
      applyingRemote = false;
    }
  }

  async function push() {
    const base = url();
    if (!base || pushing) return false;
    const generation = localGeneration;
    const local = document.read();
    if (!local) return false;
    pushing = true;
    try {
      revision = await writeSetting(base, CLOUD_PROJECTS_KEY, {
        bytes: Buffer.from(local).toString('base64'),
        hash: hashOf(local),
      }, revision);
      return true;
    } catch (error) {
      // 另一台机器先写过：以服务端为准重拉，避免两边互相覆盖。
      if (error instanceof Error && error.message === 'conflict') {
        const changed = await pull({ allowDuringPush: true }).catch(() => false);
        if (changed) notify();
      }
      return false;
    } finally {
      pushing = false;
      // A second local edit may have landed while the PUT was in flight. The
      // timer for it can have fired while `pushing` was true, so make sure a
      // follow-up PUT is scheduled rather than silently dropping that edit.
      if (localGeneration !== generation && !pushTimer) {
        pushTimer = setTimeout(() => {
          pushTimer = null;
          void push();
        }, pushDelayMs);
        if (typeof pushTimer?.unref === 'function') pushTimer.unref();
      }
    }
  }

  return {
    start() {
      void pull()
        .then((changed) => { if (changed) notify(); })
        .catch(() => {});
      pullTimer ??= setInterval(() => {
        void pull()
          .then((changed) => { if (changed) notify(); })
          .catch(() => {});
      }, pullMs);
      if (typeof pullTimer?.unref === 'function') pullTimer.unref();
    },
    stop() {
      if (pullTimer) clearInterval(pullTimer);
      if (pushTimer) clearTimeout(pushTimer);
      pullTimer = null;
      pushTimer = null;
    },
    /** 本地刚改过：攒一下再推，避免拖拽时每一步都发请求。 */
    schedule() {
      if (applyingRemote) return;
      localGeneration += 1;
      if (pushTimer) clearTimeout(pushTimer);
      pushTimer = setTimeout(() => {
        pushTimer = null;
        void push();
      }, pushDelayMs);
      if (typeof pushTimer?.unref === 'function') pushTimer.unref();
    },
    pull,
    push,
  };
}
