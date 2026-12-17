/**
 * 项目分组（Projects）的云端同步。
 *
 * 分组和排序原本只存在 `userData/session-projects.json` 里——换台机器就没了。云端模式下
 * 把这份文档整份放进会话服务的 `app_settings`（key `projects`），两台机器看到同一套分组。
 *
 * 本地文件仍然是读写入口（页面、锁、合并逻辑都不用改），这里做的是「拉 + 推」：
 * - 定时拉：服务端文档变了，用 `document.replace` 写回本地（带上本地哈希做乐观校验）；
 * - 本地改完推：`document.read()` 编码出来整份 PUT 上去，带 revision 做冲突检测；
 * - 冲突（409）：基于上一次已确认的远端版本做三方合并，再用新 revision 自动重试；
 *   不能直接以服务端为准，否则另一台机器的拖动会把本机刚画出的结果静默吃掉。
 */
import { createHash } from 'node:crypto';
import {
  readSessionServiceSetting,
  sessionServiceConfig,
  writeSessionServiceSetting,
} from '@packages/mica-config/sessionServiceConfig.js';
import { mergeProjects } from './session-projects-sync.js';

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
  // The remote snapshot that `revision` describes. Keep it separate from the
  // local document: the local file is optimistically edited before the PUT
  // completes, so it cannot serve as the merge base after a 409.
  let baseBytes = null;
  let baseKnown = false;
  let dirty = false;
  let pushing = false;
  let pullTimer = null;
  let pushTimer = null;
  // A pull started before a local edit must never publish its older remote
  // snapshot over the edit. This is especially easy to hit on startup: the
  // first pull and the first drag/new-group action can overlap.
  let localGeneration = 0;
  let applyingRemote = false;

  const MAX_CONFLICT_RETRIES = 3;

  const url = () => resolveUrl();

  function remoteBytesOf(stored) {
    const encoded = stored?.value?.bytes;
    if (typeof encoded !== 'string') return null;
    return Buffer.from(encoded, 'base64');
  }

  function bytesOf(value) {
    return value == null ? null : Buffer.from(value);
  }

  function schedulePush(delay = pushDelayMs) {
    if (pushTimer) clearTimeout(pushTimer);
    pushTimer = setTimeout(() => {
      pushTimer = null;
      void push();
    }, delay);
    if (typeof pushTimer?.unref === 'function') pushTimer.unref();
  }

  async function pull({ allowDuringPush = false } = {}) {
    const base = url();
    if (!base) return false;
    const generation = localGeneration;
    const stored = await readSetting(base, CLOUD_PROJECTS_KEY).catch(() => null);
    if (!stored) return false;
    const remote = remoteBytesOf(stored);
    if (!remote) return false;
    // Two reads can overlap (startup + interval). A response carrying an older
    // server revision must not roll back a newer snapshot that already landed.
    if (stored.revision < revision) return false;
    revision = stored.revision;
    baseBytes = Buffer.from(remote);
    baseKnown = true;
    const local = document.read();
    // A local write happened while the request was in flight. Keep the local
    // document and let its scheduled push carry it to the service instead of
    // making the sidebar briefly show the old remote tree. The remote bytes
    // still become the merge base for that push.
    if (dirty || generation !== localGeneration || (pushing && !allowDuringPush)) return false;
    if (hashOf(local) === hashOf(remote)) return false;
    applyingRemote = true;
    try {
      return document.replace(remote, hashOf(local));
    } finally {
      applyingRemote = false;
    }
  }

  async function push() {
    const base = url();
    if (!base || pushing) return false;
    const generation = localGeneration;
    const initialLocal = bytesOf(document.read());
    pushing = true;
    try {
      // Startup pull is intentionally asynchronous. If the user drags before
      // it finishes, establish a merge base before the first PUT so a first
      // 409 cannot mistake the current remote document for the base and drop
      // an unrelated edit from the other computer.
      if (!baseKnown) {
        const stored = await readSetting(base, CLOUD_PROJECTS_KEY);
        if (stored) {
          const remote = remoteBytesOf(stored);
          if (remote) {
            revision = stored.revision;
            baseBytes = Buffer.from(remote);
            baseKnown = true;
          }
        }
      }
      let firstAttempt = true;
      for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt += 1) {
        // Keep the first snapshot from before the asynchronous baseline read.
        // A newer local edit is scheduled independently and must not make the
        // already-started push silently change payload underneath its caller.
        const local = firstAttempt && initialLocal ? initialLocal : bytesOf(document.read());
        firstAttempt = false;
        if (!local) return false;
        const sentRevision = revision;
        try {
          revision = await writeSetting(base, CLOUD_PROJECTS_KEY, {
            bytes: local.toString('base64'),
            hash: hashOf(local),
          }, sentRevision);
          // The value may have changed while PUT was in flight. In that case
          // the finally block schedules a second PUT, and this sent snapshot
          // is still the correct merge base for it.
          baseBytes = Buffer.from(local);
          baseKnown = true;
          dirty = localGeneration !== generation || hashOf(document.read()) !== hashOf(local);
          return true;
        } catch (error) {
          if (!(error instanceof Error) || error.message !== 'conflict') return false;
          if (attempt === MAX_CONFLICT_RETRIES) {
            // Keep the optimistic local document and try again later instead
            // of silently replacing it with the remote value.
            schedulePush();
            return false;
          }

          // A conflict needs the exact remote revision and the last
          // acknowledged remote bytes as a three-way merge base. A plain
          // pull() would discard the optimistic local edit.
          const stored = await readSetting(base, CLOUD_PROJECTS_KEY);
          const remote = remoteBytesOf(stored);
          if (!stored || !remote) return false;
          if (stored.revision < sentRevision) continue;

          const current = bytesOf(document.read());
          const merged = mergeProjects(baseBytes ?? remote, current, remote);
          const mergedBytes = bytesOf(merged.bytes);
          const currentHash = hashOf(current);

          revision = stored.revision;
          baseBytes = Buffer.from(remote);
          baseKnown = true;

          // If the merge changed the optimistic view, publish that change to
          // the renderer immediately. The next loop writes it with the new
          // revision. If the document changed during the conflict read,
          // mergeProjects() receives the newer document and never rolls it
          // back to the stale snapshot that caused this retry.
          if (currentHash !== hashOf(mergedBytes)) {
            applyingRemote = true;
            let replaced = false;
            try {
              replaced = document.replace(mergedBytes, currentHash);
            } finally {
              applyingRemote = false;
            }
            if (!replaced) continue;
            notify();
          }

          // The remote document already is the merged result; no write is
          // needed. Otherwise the next iteration retries the merged document.
          if (hashOf(mergedBytes) === hashOf(remote)) {
            dirty = false;
            return true;
          }
        }
      }
      return false;
    } catch {
      return false;
    } finally {
      pushing = false;
      // A second local edit may have landed while the PUT was in flight. The
      // timer for it can have fired while `pushing` was true, so make sure a
      // follow-up PUT is scheduled rather than silently dropping that edit.
      if (localGeneration !== generation && !pushTimer) {
        schedulePush();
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
      dirty = true;
      schedulePush();
    },
    pull,
    push,
  };
}
