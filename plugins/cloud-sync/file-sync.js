import { hostname } from 'node:os';
import { join } from 'node:path';
import { acquireProcessLock } from '@packages/mica-common/processLock.js';
import { ensureMachineIdentity, resolveMicaHome } from '@packages/mica-config/index.js';
import { createDocumentTracker, createSyncClient, emptyReport, emptyState, syncOnce } from '@packages/mica-sync/index.js';
import { openSyncCheckpoints, readSyncState } from './sync-checkpoints.js';

export function createFileSync(ctx, account) {
  const home = resolveMicaHome();
  const stateFile = join(ctx.dataDirectory, 'state.json');
  const stop = new AbortController();
  let running = null;
  let transfer = null;
  let lastReport = null;
  let displayAccount;
  let machineId;
  let trackingAccount;
  let tracker;
  let registration;

  function publishSources(state) {
    if (!ctx.sessionList) return;
    const rows = [];
    for (const [key, doc] of Object.entries(state?.documents ?? {})) {
      if (doc.sourceMachineId && !doc.deleted && key.startsWith('sessions/') && key.endsWith('.json')) {
        rows.push({ sessionId: key.slice('sessions/'.length, -5), sourceMachineId: doc.sourceMachineId });
      }
    }
    ctx.sessionList.sources(rows);
  }

  function enabled() {
    return (ctx.settings.get().syncEnabled ?? 'true') === 'true';
  }

  function cancelIfChanged() {
    if (!transfer && !tracker && !ctx.sessionList) return;
    let current = null;
    try {
      current = account();
    } catch { /* Invalid settings revoke an in-flight request. */ }
    const active = enabled();
    if (transfer && (!active || current !== transfer.account)) transfer.controller.abort();
    if (tracker && (!active || current !== trackingAccount)) {
      tracker.close();
      tracker = trackingAccount = undefined;
    }
    if (!active || registration?.account !== current) registration = undefined;
    if (ctx.sessionList && displayAccount !== current) {
      displayAccount = current;
      let saved;
      if (current) {
        try { saved = readSyncState(stateFile); } catch { /* The sync task reports invalid checkpoints. */ }
      }
      machineId ??= ensureMachineIdentity().id;
      publishSources(saved?.machineId === machineId && saved?.accountId === current?.keys.accountId && saved?.serverUrl === current?.serverUrl ? saved : null);
    }
  }

  async function performSync(manual) {
    const current = enabled() && account();
    if (!current) return emptyReport('idle');
    const { serverUrl, keys } = current;
    // Several desktop runtimes may share a MICA_HOME. Only one may advance this cursor.
    const release = acquireProcessLock(stateFile);
    if (!release) return emptyReport('idle');
    const controller = new AbortController();
    transfer = { account: current, controller };
    const signal = AbortSignal.any([stop.signal, controller.signal]);
    const checkActive = () => {
      cancelIfChanged();
      signal.throwIfAborted();
    };
    try {
      const client = createSyncClient({
        serverUrl, token: keys.token, signal,
        fetchImpl: (url, init) => {
          checkActive();
          return fetch(url, init);
        },
      });
      machineId ??= ensureMachineIdentity().id;
      const machineName = hostname().replace(/\.local$/, '') || machineId;
      const register = manual || registration?.account !== current || registration.name !== machineName || Date.now() >= registration.expires;
      if (register) await client.verifyPassword('combined');
      checkActive();
      const identity = { machineId, serverUrl, accountId: keys.accountId };
      const checkpoints = openSyncCheckpoints(stateFile, identity, emptyState({ machineId, serverUrl, spaceId: 'default' }));
      if (trackingAccount !== current) {
        tracker?.close();
        tracker = createDocumentTracker(home);
        trackingAccount = current;
      }
      const result = await syncOnce({
        home, state: checkpoints.state, machineId, machineName, tracker, checkActive,
        client: { ...client, async handshake(machine) {
          if (!register) return;
          await client.handshake(machine);
          // Every v2 request authenticates. A periodic registration refreshes the
          // device heartbeat without writing machines.json on every idle poll.
          registration = { account: current, name: machineName, expires: Date.now() + 10 * 60_000 };
        } },
        progress: (progress) => ctx.sessionList?.progress(progress),
        checkpoint: (next, batch) => {
          checkActive();
          checkpoints.save(next);
          if (batch?.sessionListChanged) ctx.sessionList?.changed();
          if (batch?.sources) ctx.sessionList?.sources(batch.sources);
        },
      });
      checkActive();
      if (result.report.outcome === 'error' || result.report.outcome === 'offline') registration = undefined;
      checkpoints.save(result.state);
      if (result.report.sessionsChanged) ctx.sessionList?.changed();
      return result.report;
    } catch (error) {
      registration = undefined;
      if (signal.aborted) return emptyReport('idle');
      throw error;
    } finally {
      transfer = null;
      release();
      ctx.sessionList?.progress(null);
    }
  }

  function sync(manual = false) {
    stop.signal.throwIfAborted();
    running ??= performSync(manual).catch((error) => ({ ...emptyReport('error'), message: error.message }))
      .then((report) => {
        lastReport = report;
        if (stop.signal.aborted) return report;
        if (report.outcome === 'error' || report.outcome === 'offline') {
          ctx.health.report({ issueKey: 'sync', level: 'error', message: report.message || '同步失败', hint: '请在插件设置中核对服务器地址与密码。' });
        } else if (report.outcome === 'pending' && report.message) {
          ctx.health.report({ issueKey: 'sync', level: 'warn', message: report.message, hint: '同步进度已保留。发生冲突的版本可在本机 backups/cloud-sync-conflicts/ 中核对。' });
        } else if (report.outcome === 'ok' && ctx.health.read('sync')) ctx.health.clear('sync');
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
        const state = readSyncState(stateFile);
        return { machine: { id: state?.machineId || '' }, cursor: state?.cursor ?? 0, lastSyncAt: state?.lastSyncAt ?? null, lastReport };
      }
      if (action === 'testConnection') {
        const current = account();
        if (!current) throw new Error('请填写服务器地址和密码');
        await createSyncClient({ serverUrl: current.serverUrl, token: current.keys.token, signal: stop.signal }).verifyPassword('combined');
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
