import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { acquireProcessLock } from '@packages/mica-common/processLock.js';
import { ensureMachineIdentity, resolveMicaHome } from '@packages/mica-config/index.js';
import { createSyncClient, deriveSpaceKeys, emptyReport, emptyState, normalizeSyncServerUrl, syncOnce } from '@packages/mica-sync/index.js';

/** The desktop host owns this backend for exactly as long as the plugin is enabled. */
export default function createLauncher(ctx) {
  const home = resolveMicaHome();
  const stateFile = join(ctx.dataDirectory, 'state.json');
  const stop = new AbortController();
  let running = null;
  let lastReport = null;
  let cached = null;

  function credentials() {
    const { serverUrl, password } = ctx.settings.get();
    if (!serverUrl?.trim() || !password?.trim()) return null;
    return { serverUrl: normalizeSyncServerUrl(serverUrl), password: password.trim() };
  }

  function readState() {
    if (!existsSync(stateFile)) return null;
    const saved = JSON.parse(readFileSync(stateFile, 'utf8'));
    if (saved?.version !== 1 || !saved.documents || typeof saved.documents !== 'object') {
      throw new Error('本机同步进度文件无效');
    }
    return saved;
  }

  async function performSync() {
    const current = credentials();
    if (!current) return emptyReport('idle');
    if (cached?.password !== current.password) cached = { password: current.password, keys: deriveSpaceKeys(current.password, 'default') };
    const { keys } = cached;
    const client = createSyncClient({ serverUrl: current.serverUrl, token: keys.token, signal: stop.signal });
    const checkActive = () => {
      stop.signal.throwIfAborted();
      const latest = credentials();
      if (latest?.serverUrl !== current.serverUrl || latest.password !== current.password) throw new Error('同步设置已更改');
    };
    // Several desktop runtimes may share a MICA_HOME. Only one may advance this cursor.
    const release = acquireProcessLock(stateFile);
    if (!release) return emptyReport('idle');
    try {
      await client.verifyPassword('sync');
      checkActive();
      const id = ensureMachineIdentity().id;
      const saved = readState();
      const state = saved?.serverUrl === current.serverUrl && saved.accountId === keys.accountId && saved.machineId === id
        ? saved : emptyState({ machineId: id, serverUrl: current.serverUrl, spaceId: 'default' });
      const result = await syncOnce({
        home, state, client, encryptionKey: keys.encryptionKey,
        machineId: id, machineName: hostname().replace(/\.local$/, '') || id, checkActive,
      });
      checkActive();
      const temp = `${stateFile}.${process.pid}.tmp`;
      writeFileSync(temp, `${JSON.stringify({ ...result.state, accountId: keys.accountId })}\n`, { mode: 0o600 });
      renameSync(temp, stateFile);
      return result.report;
    } finally {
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
          ctx.health.report({ issueKey: 'sync', level: 'error', message: report.message || '同步失败', hint: '请在 Cloud Sync 设置中核对服务器地址与密码。' });
        } else if (report.outcome === 'ok' && ctx.health.read('sync')) ctx.health.clear('sync');
        return report;
      }).finally(() => { running = null; });
    return running;
  }

  const task = ctx.background.register({
    id: 'sync', immediate: true,
    every: () => (ctx.settings.get().password ? 60_000 : 2_000),
    run: async () => {
      const report = await sync();
      return { outcome: stop.signal.aborted ? 'cancelled' : report.outcome === 'ok' ? 'success' : report.outcome === 'idle' ? 'skipped' : 'failure', code: 'sync.ticked' };
    },
  });

  return {
    async request(action) {
      stop.signal.throwIfAborted();
      if (action === 'syncNow') return { report: await sync() };
      if (action === 'status') {
        const state = readState();
        return { machine: { id: state?.machineId || '' }, cursor: state?.cursor ?? 0, lastSyncAt: state?.lastSyncAt ?? null, lastReport };
      }
      if (action === 'testConnection') {
        const current = credentials();
        if (!current) throw new Error('请填写服务器地址和密码');
        const { token } = deriveSpaceKeys(current.password, 'default');
        await createSyncClient({ serverUrl: current.serverUrl, token, signal: stop.signal }).verifyPassword('sync');
        return { ok: true };
      }
      throw new Error(`未知同步动作：${action}`);
    },
    async dispose() {
      stop.abort();
      task.dispose();
      await running;
      cached = null;
    },
  };
}
