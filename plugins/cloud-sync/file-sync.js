import { join } from 'node:path';
import { acquireProcessLock } from '@packages/mica-common/processLock.js';
import { ensureMachineIdentity, readMachineSelfIds, resolveMicaHome } from '@packages/mica-config/index.js';
import { createPluginDataApi } from '@packages/mica-plugin/PluginData.js';
import { createDocumentTracker, createSealedSyncClient, emptyReport, emptyState, syncOnce } from '@packages/mica-sync/index.js';
import { openSyncCheckpoints, readSyncState } from './sync-checkpoints.js';
import { syncPriorityKeys } from './active-sessions.js';
import { applyMachineNickname, machineNicknameStatus } from './machine-name.js';

const PROGRESS_INTERVAL = 500;
const LIVE_LEASE = 5_000;
const WAITING = '等待同步';

function summarize(report) {
  const [text, tone] = {
    ok: ['同步完成', 'ok'],
    pending: ['本轮未完成，等待重试', 'warn'],
    offline: ['同步服务不可达', 'error'],
    error: ['同步失败', 'error'],
  }[report.outcome];
  const counts = [
    ['上传', report.uploaded], ['下载', report.downloaded], ['删除', report.deleted],
    ['冲突', report.conflicts], ['跳过', report.skipped],
  ].filter(([, count]) => count).map(([label, count]) => `${label} ${count}`);
  // Detailed errors (including paths or server text) stay in the existing health report.
  return { text: [text, ...(counts.length ? counts : report.outcome === 'ok' ? ['无变化'] : [])].join(' · '), tone };
}

export function createFileSync(ctx, account) {
  const home = resolveMicaHome();
  let statusDocument;
  try { statusDocument = createPluginDataApi(home, ctx.pluginId).documents; }
  catch { /* Status storage is optional. */ }
  const stateFile = join(ctx.dataDirectory, 'sealed-v3-state.json');
  const legacyStateFile = join(ctx.dataDirectory, 'state.json');
  const stop = new AbortController();
  let running = null;
  let transfer = null;
  /** 本轮两个方向各处理到第几项：下载与上传并行，状态行要同时说得清两边。 */
  let counts = { pull: 0, push: 0 };
  let lastResult;
  let quietConfig;
  let retryQuietAt = -Infinity;
  let machineId;
  let trackingAccount;
  let tracker;
  let registration;

  function writeStatus(syncState, current) {
    const result = lastResult?.account === current ? lastResult : null;
    try {
      return statusDocument?.write('status', {
        syncState,
        lastSyncResult: result?.summary ?? '尚未同步',
        lastSyncAt: result?.at ?? '—',
      }).ok;
    } catch { return false; }
  }

  function configuration() {
    const active = enabled();
    let current = null;
    let error;
    try { current = account(); } catch (cause) { error = cause; }
    return { current, error, mode: !active ? 'paused' : error ? 'invalid' : current ? 'ready' : 'missing' };
  }

  function publishQuiet(config) {
    if (!statusDocument) return;
    if (quietConfig?.current === config.current && quietConfig.mode === config.mode) return;
    if (!transfer && Date.now() < retryQuietAt) return;
    let release;
    try {
      // Use the same non-blocking lease as the actual sync. Another launcher
      // holding it owns the published progress and will see the settings change.
      retryQuietAt = Date.now() + PROGRESS_INTERVAL;
      if (!transfer && !(release = acquireProcessLock(stateFile))) return;
      const state = {
        ready: WAITING,
        paused: { text: '已暂停', tone: 'warn' },
        missing: { text: '待配置服务器地址和密码', tone: 'warn' },
        invalid: { text: '同步配置无效', tone: 'error' },
      }[config.mode];
      if (writeStatus(state, config.current)) {
        quietConfig = config;
        retryQuietAt = -Infinity;
      }
    } catch { /* Optional projection; do not fail while obtaining its lease. */ }
    finally { release?.(); }
  }

  function publishLive() {
    const now = Date.now();
    const { text, publishedText, writtenAt } = transfer;
    const phase = (value) => value?.split(' · ')[0];
    if (phase(text) === phase(publishedText) && now - writtenAt < (text === publishedText ? LIVE_LEASE / 2 : PROGRESS_INTERVAL)) return;
    transfer.writtenAt = now;
    transfer.publishedText = text;
    writeStatus({ text, expiresAt: now + LIVE_LEASE }, transfer.account);
  }

  function settleStatus(report, config) {
    if (report && report.outcome !== 'idle') {
      lastResult = { account: config.current, report, summary: summarize(report), at: new Date().toISOString() };
      writeStatus(WAITING, config.current);
    } else if (stop.signal.aborted && !transfer.controller.signal.aborted) {
      writeStatus({ text: '同步已取消', expiresAt: Date.now() + LIVE_LEASE }, config.current);
    }
  }

  function enabled() {
    return process.env.MICA_SESSION_SERVICE_URL === undefined && (ctx.settings.get().syncEnabled ?? 'true') === 'true';
  }

  function reconcileStatus(config) {
    if (lastResult?.account !== config.current) lastResult = undefined;
    if (transfer && (config.mode !== 'ready' || config.current !== transfer.account)) transfer.controller.abort();
    if (stop.signal.aborted) return;
    if (transfer && !transfer.controller.signal.aborted) publishLive();
    else publishQuiet(config);
  }

  function cancelIfChanged() {
    const config = configuration();
    const { current } = config;
    const active = config.mode === 'ready';
    reconcileStatus(config);
    if (tracker && (!active || current !== trackingAccount)) {
      tracker.close();
      tracker = trackingAccount = undefined;
    }
    if (!active || registration?.account !== current) registration = undefined;
  }

  async function performSync(manual) {
    const config = configuration();
    const { current } = config;
    if (lastResult?.account !== current) lastResult = undefined;
    if (config.mode !== 'ready') {
      publishQuiet(config);
      if (config.mode === 'invalid') throw config.error;
      return emptyReport('idle');
    }
    const { serverUrl, keys } = current;
    // Several desktop runtimes may share a MICA_HOME. Only one may advance this cursor.
    const release = acquireProcessLock(stateFile);
    if (!release) return emptyReport('idle');
    const controller = new AbortController();
    transfer = {
      account: current, controller,
      text: '正在检查同步变化', writtenAt: -Infinity,
    };
    counts = { pull: 0, push: 0 };
    quietConfig = config;
    const signal = AbortSignal.any([stop.signal, controller.signal]);
    const checkActive = () => {
      cancelIfChanged();
      signal.throwIfAborted();
    };
    let report;
    try {
      publishLive();
      const client = createSealedSyncClient({
        serverUrl, token: keys.token, encryptionKey: keys.encryptionKey, signal,
        fetchImpl: (url, init) => {
          checkActive();
          return fetch(url, init);
        },
      });
      machineId ??= ensureMachineIdentity().id;
      const previousMachineIds = readMachineSelfIds().filter((id) => id !== machineId);
      // 昵称写进 machine.json 后，握手、机器清单和侧栏提示都跟着换名字。
      // 账号内重名不生效：名字是全账号唯一的展示身份，重复了就分不清是哪台电脑。
      const nickname = machineNicknameStatus(ctx.settings.get().machineName);
      if (nickname.owner) {
        ctx.health.report({
          issueKey: 'machine-name',
          level: 'warn',
          message: `昵称「${nickname.wanted}」已被另一台电脑（${nickname.owner.name}）使用，本机仍叫「${nickname.applied}」`,
          hint: '在插件设置里换一个本机昵称；设备列表与侧栏提示都按这个名字区分机器。',
        });
      } else if (ctx.health.read?.('machine-name')) {
        ctx.health.clear('machine-name');
      }
      const machineName = applyMachineNickname(ctx.settings.get().machineName);
      const register = manual || registration?.account !== current || registration.name !== machineName || Date.now() >= registration.expires;
      if (register) await client.verifyPassword('combined');
      checkActive();
      // Do not bootstrap an empty replacement store from stale offline copies.
      const legacy = readSyncState(legacyStateFile);
      if (legacy && (!legacy.accountId || legacy.accountId === keys.accountId)) {
        throw new Error('本机保留了旧账号的同步检查点；不会把旧副本上传到新库。请保留原数据，使用新账号与经核对的文件启用加密同步。');
      }
      const identity = { machineId, serverUrl, accountId: keys.accountId };
      const checkpoints = openSyncCheckpoints(stateFile, identity, emptyState({ machineId, serverUrl, spaceId: 'default' }));
      if (trackingAccount !== current) {
        tracker?.close();
        tracker = createDocumentTracker(home);
        trackingAccount = current;
      }
      const result = await syncOnce({
        home, state: checkpoints.state, machineId, previousMachineIds, machineName, tracker, checkActive,
        managedDocuments: ctx.sessionList?.documents,
        priority: () => syncPriorityKeys(home),
        client: { ...client, async handshake(machine) {
          if (!register) return;
          await client.handshake(machine);
          // Every v3 request authenticates. A periodic registration refreshes the
          // device heartbeat without writing machines.json on every idle poll.
          registration = { account: current, name: machineName, expires: Date.now() + 10 * 60_000 };
        } },
        progress: (progress) => {
          counts[progress.direction] = progress.count;
          const { pull, push } = counts;
          transfer.text =
            pull && push ? `正在同步 · 下载 ${pull} 项 · 上传 ${push} 项`
            : pull ? `正在下载 · 已完成 ${pull} 项`
            : push ? `正在上传 · 已完成 ${push} 项`
            : '正在检查同步变化';
          publishLive();
          ctx.sessionList?.progress(progress);
        },
        checkpoint: (next, batch) => {
          checkActive();
          checkpoints.save(next);
          if (batch?.sessionListChanged) ctx.sessionList?.changed();
        },
      });
      checkActive();
      if (result.report.outcome === 'error' || result.report.outcome === 'offline') registration = undefined;
      checkpoints.save(result.state);
      if (result.report.sessionsChanged) ctx.sessionList?.changed();
      if (result.report.metadataChanged) ctx.sessionList?.metadataChanged?.();
      return report = result.report;
    } catch (error) {
      registration = undefined;
      if (!signal.aborted) reconcileStatus(configuration());
      if (signal.aborted) return emptyReport('idle');
      return report = { ...emptyReport('error'), message: error.message };
    } finally {
      settleStatus(report, config);
      transfer = null;
      release();
      ctx.sessionList?.progress(null);
    }
  }

  function sync(manual = false) {
    stop.signal.throwIfAborted();
    running ??= performSync(manual).catch((error) => ({ ...emptyReport('error'), message: error.message }))
      .then((report) => {
        if (stop.signal.aborted) return report;
        if (report.outcome === 'error' || report.outcome === 'offline') {
          // 超时/不可达不是密码问题：别让一句话把用户带偏。
          const timeout = /未响应|aborted/i.test(report.message || '');
          ctx.health.report({
            issueKey: 'sync', level: 'error', message: report.message || '同步失败',
            hint: timeout ? '同步服务暂时没有响应，稍后会自动重试；一直这样就先检查服务器或网络。' : '请在插件设置中核对服务器地址与密码。',
          });
        } else if (report.outcome === 'pending' && report.message) {
          ctx.health.report({ issueKey: 'sync', level: 'warn', message: report.message, hint: '同步进度已保留。发生冲突的版本可在本机 backups/cloud-sync-conflicts/ 中核对。' });
        } else if (ctx.health.read('sync')) {
          // 已经恢复（哪怕还没跑完一整轮）：上面那条错误不该继续挂着。
          ctx.health.clear('sync');
        }
        return report;
      }).finally(() => { running = null; });
    return running;
  }

  const task = ctx.background.register({
    id: 'sync', immediate: true,
    every: () => (enabled() && ctx.settings.get().password ? 60_000 : 2_000),
    run: async () => {
      const report = await sync();
      return { outcome: stop.signal.aborted ? 'cancelled' : report.outcome === 'ok' ? 'success' : ['idle', 'pending'].includes(report.outcome) ? 'skipped' : 'failure', code: 'sync.ticked' };
    },
  });

  return {
    cancelIfChanged,
    async request(action) {
      stop.signal.throwIfAborted();
      if (action === 'syncNow') return { report: await sync(true) };
      if (action === 'status') {
        const { current } = configuration();
        const saved = readSyncState(stateFile);
        const state = saved?.accountId === current?.keys.accountId && saved?.serverUrl === current?.serverUrl ? saved : null;
        return { machine: { id: state?.machineId || '' }, cursor: state?.cursor ?? 0, lastSyncAt: state?.lastSyncAt ?? null, lastReport: lastResult?.account === current ? lastResult.report : null };
      }
      if (action === 'testConnection') {
        const current = account();
        if (!current) throw new Error('请填写服务器地址和密码');
        await createSealedSyncClient({ serverUrl: current.serverUrl, token: current.keys.token, encryptionKey: current.keys.encryptionKey, signal: stop.signal }).verifyPassword('combined');
        return { ok: true };
      }
      throw new Error(`未知同步动作：${action}`);
    },
    async dispose() {
      stop.abort();
      task.dispose();
      await running;
      tracker?.close();
    },
  };
}
