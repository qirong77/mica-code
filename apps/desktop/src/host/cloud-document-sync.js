/**
 * 账号级 JSON 文档的云端同步（会话服务 `app_settings` 里的一个 key + revision/CAS）。
 *
 * 本地文件仍然是读写入口（页面、锁、合并逻辑都不用改），这里做的是「拉 + 推」：
 * - 定时拉：服务端文档变了，用 `document.replace` 写回本地（带上本地哈希做乐观校验）；
 * - 本地改完推：`document.read()` 编码出来整份 PUT 上去，带 revision 做冲突检测；
 * - 冲突（409）：基于上一次已确认的远端版本做三方合并，再用新 revision 自动重试；
 *   不能直接以服务端为准，否则另一台机器的修改会把本机刚做出的结果静默吃掉。
 *
 * 具体同步哪份文档、冲突怎么合并由调用方给出：`key` 决定 `app_settings` 的行，
 * `merge(base, local, remote)` 返回 `{ bytes, conflict }`。项目分组（`cloud-projects-sync.js`）
 * 与会话标签（`cloud-session-tags-sync.js`）各用一份。
 */
import { createHash } from 'node:crypto';
import { logger } from './log.js';
import {
  readSessionServiceSetting,
  sessionServiceConfig,
  writeSessionServiceSetting,
} from '@packages/mica-config/sessionServiceConfig.js';

const hashOf = (bytes) => (bytes ? createHash('sha256').update(bytes).digest('hex') : null);

export function createCloudDocumentSync({
  key,
  merge,
  document,
  notify,
  pullMs = 15_000,
  pushDelayMs = 800,
  // 首次见到远端文档（还没有共同祖先）时不直接覆盖本地：先 merge(null, local, remote)，
  // 把合并结果写回本地再推上去。项目分组保持「以服务端快照为准」，只有需要的文档打开。
  mergeOnFirstPull = false,
  // 确认服务端还没有这份文档（读到空，不是读失败）时，启动拉取后先把本地这份推上去：
  // 第一台升级的机器不必等用户改一次标签才把数据放进云端。
  pushWhenRemoteMissing = false,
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
  // 上一次拉取确认服务端没有这份文档（读失败不算，不能据此把本地推上去覆盖别人）。
  let remoteAbsent = false;
  let incompatibleUrl = null;

  const MAX_CONFLICT_RETRIES = 3;

  function pauseIfIncompatible(base, error) {
    if (error?.code !== 'unsupported_wire_version' || incompatibleUrl === base || resolveUrl() !== base) return;
    // Keep the local edits. Polling the same endpoint every 15s cannot repair
    // a protocol mismatch; a new runtime/target can negotiate afresh.
    incompatibleUrl = base;
    remoteAbsent = false;
    logger('runtime').warn('document-sync.paused', { key, code: error.code });
  }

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

  /** 本地刚改过：攒一下再推，避免拖拽时每一步都发请求。 */
  function schedule() {
    if (applyingRemote) return;
    localGeneration += 1;
    dirty = true;
    schedulePush();
  }

  async function pull({ allowDuringPush = false } = {}) {
    const base = resolveUrl();
    if (!base || base === incompatibleUrl) return false;
    const generation = localGeneration;
    let stored;
    try {
      stored = await readSetting(base, key);
    } catch (error) {
      pauseIfIncompatible(base, error);
      return false;
    }
    if (base === incompatibleUrl || base !== resolveUrl()) return false;
    if (!stored) {
      remoteAbsent = true;
      return false;
    }
    remoteAbsent = false;
    const remote = remoteBytesOf(stored);
    if (!remote) return false;
    // Two reads can overlap (startup + interval). A response carrying an older
    // server revision must not roll back a newer snapshot that already landed.
    if (stored.revision < revision) return false;
    const hadBase = baseKnown;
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
    if (mergeOnFirstPull && !hadBase && local) {
      let merged;
      try {
        merged = merge(null, local, remote);
      } catch {
        return false;
      }
      const mergedBytes = bytesOf(merged?.bytes);
      if (!mergedBytes) return false;
      applyingRemote = true;
      let replaced = false;
      try {
        replaced = document.replace(mergedBytes, hashOf(local));
      } finally {
        applyingRemote = false;
      }
      if (!replaced) return false;
      // 并集比远端多出来的部分要推上去；schedule() 同时把 dirty 立起来，
      // 防止推送完成前的下一次拉取又用旧远端盖回来。
      if (hashOf(mergedBytes) !== hashOf(remote)) schedule();
      return true;
    }
    applyingRemote = true;
    try {
      return document.replace(remote, hashOf(local));
    } finally {
      applyingRemote = false;
    }
  }

  async function push() {
    const base = resolveUrl();
    if (!base || base === incompatibleUrl || pushing) return false;
    const generation = localGeneration;
    const initialLocal = bytesOf(document.read());
    pushing = true;
    try {
      // Startup pull is intentionally asynchronous. If the user drags before
      // it finishes, establish a merge base before the first PUT so a first
      // 409 cannot mistake the current remote document for the base and drop
      // an unrelated edit from the other computer.
      if (!baseKnown) {
        const stored = await readSetting(base, key);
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
        if (base === incompatibleUrl || base !== resolveUrl()) return false;
        // Keep the first snapshot from before the asynchronous baseline read.
        // A newer local edit is scheduled independently and must not make the
        // already-started push silently change payload underneath its caller.
        const local = firstAttempt && initialLocal ? initialLocal : bytesOf(document.read());
        firstAttempt = false;
        if (!local) return false;
        const sentRevision = revision;
        try {
          revision = await writeSetting(base, key, {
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
          if (!(error instanceof Error) || error.message !== 'conflict') throw error;
          if (attempt === MAX_CONFLICT_RETRIES) {
            // Keep the optimistic local document and try again later instead
            // of silently replacing it with the remote value.
            schedulePush();
            return false;
          }

          // A conflict needs the exact remote revision and the last
          // acknowledged remote bytes as a three-way merge base. A plain
          // pull() would discard the optimistic local edit.
          const stored = await readSetting(base, key);
          const remote = remoteBytesOf(stored);
          if (!stored || !remote) return false;
          if (stored.revision < sentRevision) continue;

          const current = bytesOf(document.read());
          const merged = merge(baseBytes ?? remote, current, remote);
          const mergedBytes = bytesOf(merged.bytes);
          const currentHash = hashOf(current);

          revision = stored.revision;
          baseBytes = Buffer.from(remote);
          baseKnown = true;

          // If the merge changed the optimistic view, publish that change to
          // the renderer immediately. The next loop writes it with the new
          // revision. If the document changed during the conflict read,
          // merge() receives the newer document and never rolls it back to
          // the stale snapshot that caused this retry.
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
    } catch (error) {
      pauseIfIncompatible(base, error);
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

  function pullAndNotify() {
    return pull()
      .then((changed) => {
        if (changed) notify();
        if (pushWhenRemoteMissing && remoteAbsent && revision === 0 && !baseKnown && !dirty && !pushing) {
          remoteAbsent = false;
          void push();
        }
        return changed;
      })
      .catch(() => false);
  }

  return {
    start() {
      void pullAndNotify();
      pullTimer ??= setInterval(() => {
        void pullAndNotify();
      }, pullMs);
      if (typeof pullTimer?.unref === 'function') pullTimer.unref();
    },
    stop() {
      if (pullTimer) clearInterval(pullTimer);
      if (pushTimer) clearTimeout(pushTimer);
      pullTimer = null;
      pushTimer = null;
    },
    schedule,
    pull,
    push,
  };
}
