import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { acquireProcessLock } from '@packages/mica-common/processLock.js';
import { ensureMachineIdentity, resolveMicaHome } from '@packages/mica-config/index.js';
import { createSyncClient, emptyReport, emptyState, syncOnce } from '@packages/mica-sync/index.js';

export function createFileSync(ctx, account) {
  const home = resolveMicaHome();
  const stateFile = join(ctx.dataDirectory, 'state.json');
  const stop = new AbortController();
  let running = null;
  let transfer = null;
  let lastReport = null;

  function readState() {
    if (!existsSync(stateFile)) return null;
    const saved = JSON.parse(readFileSync(stateFile, 'utf8'));
    if (saved?.version !== 1 || !saved.documents || typeof saved.documents !== 'object') {
      throw new Error('本机同步进度文件无效');
    }
    return saved;
  }

  function enabled() {
    return (ctx.settings.get().syncEnabled ?? 'true') === 'true';
  }

  function cancelIfChanged() {
    if (!transfer) return;
    try {
      if (enabled() && account() === transfer.account) return;
    } catch {
      // Invalidated settings revoke an already running transfer too.
    }
    transfer.controller.abort();
  }

  async function performSync() {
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
      await client.verifyPassword('combined');
      checkActive();
      const id = ensureMachineIdentity().id;
      const saved = readState();
      const state = saved?.serverUrl === serverUrl && saved.accountId === keys.accountId && saved.machineId === id
        ? saved : emptyState({ machineId: id, serverUrl, spaceId: 'default' });
      const result = await syncOnce({
        home, state, client, encryptionKey: keys.encryptionKey,
        machineId: id, machineName: hostname().replace(/\.local$/, '') || id, checkActive,
      });
      checkActive();
      const temp = `${stateFile}.${process.pid}.tmp`;
      writeFileSync(temp, `${JSON.stringify({ ...result.state, accountId: keys.accountId })}\n`, { mode: 0o600 });
      renameSync(temp, stateFile);
      return result.report;
    } catch (error) {
      if (signal.aborted) return emptyReport('idle');
      throw error;
    } finally {
      transfer = null;
      release();
    }
  }

  function sync() {
    stop.signal.throwIfAborted();
    running ??= performSync().catch((error) => ({ ...emptyReport('error'), message: error.message }))
      .then((report) => {
        lastReport = report;
        if (stop.signal.aborted) return report;
        if (report.outcome === 'error' || report.outcome === 'offline') {
          ctx.health.report({ issueKey: 'sync', level: 'error', message: report.message || '同步失败', hint: '请在插件设置中核对服务器地址与密码。' });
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
      return { outcome: stop.signal.aborted ? 'cancelled' : report.outcome === 'ok' ? 'success' : report.outcome === 'idle' ? 'skipped' : 'failure', code: 'sync.ticked' };
    },
  });

  return {
    cancelIfChanged,
    async request(action) {
      stop.signal.throwIfAborted();
      if (action === 'syncNow') return { report: await sync() };
      if (action === 'status') {
        const state = readState();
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
    },
  };
}
