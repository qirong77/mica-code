import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { ensureMachineIdentity, resolveMicaHome } from '@packages/mica-config/index.js';
import {
  classifyDocumentKey,
  createRemoteClient,
  createSyncClient,
  deriveSpaceKeys,
  emptyState,
  syncOnce,
} from '@packages/mica-sync/index.js';
import { resolveRuntimeExecutable } from './remote-host.js';
import { createRemoteWorkspaces } from './remote-workspaces.js';

/**
 * 云同步插件的常驻部分。
 *
 * 同步放在应用自己的启动器里，而不是会话内的 `ctx.background`：会话宿主是随聊天
 * 开关的，而「另一台电脑刚写完的会话要不要现在落地」跟这里有没有打开聊天窗口无关。
 * 插件被停用时宿主会连同这个启动器一起 dispose，循环也就停了。
 *
 * 三条不变量：
 * 1. 口令与派生密钥只在本机内存里，落盘的只有「已同步到哪个游标」。
 * 2. 每台机器一份游标（`plugin-data/cloud-sync/state.json`），它本身不参与同步。
 * 3. 换服务地址 / 换口令 / 换空间名 = 换一个账号，旧游标必须作废，否则会拿 A 的
 *    进度去读 B 的变更列表，漏掉全部历史。
 */

const STATE_VERSION = 1;
const DEFAULT_INTERVAL_MS = 60_000;
const MIN_INTERVAL_MS = 10_000;

const errorText = (error) => (error instanceof Error ? error.message : String(error));

export default function createLauncher(ctx) {
  const home = resolveMicaHome();
  const statePath = join(ctx.dataDirectory, 'state.json');
  let disposed = false;
  let running = null;
  let cachedKeys = null;
  let lastReport = null;
  let lastRunAt = null;
  let state = loadState();

  function loadState() {
    if (!existsSync(statePath)) return emptyState({ machineId: '', serverUrl: '', spaceId: '' });
    try {
      const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
      if (parsed?.version !== STATE_VERSION) return emptyState({ machineId: '', serverUrl: '', spaceId: '' });
      return {
        ...emptyState({ machineId: parsed.machineId ?? '', serverUrl: parsed.serverUrl ?? '', spaceId: parsed.spaceId ?? '' }),
        ...parsed,
        documents: parsed.documents && typeof parsed.documents === 'object' ? parsed.documents : {},
      };
    } catch {
      return emptyState({ machineId: '', serverUrl: '', spaceId: '' });
    }
  }

  function saveState(next) {
    state = next;
    mkdirSync(ctx.dataDirectory, { recursive: true });
    const temp = `${statePath}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(temp, `${JSON.stringify({ ...state, version: STATE_VERSION }, null, 2)}\n`, { mode: 0o600 });
    renameSync(temp, statePath);
  }

  function config() {
    const raw = ctx.settings.get() ?? {};
    const serverUrl = String(raw.serverUrl ?? '').trim();
    const accessKey = String(raw.accessKey ?? '');
    const spaceId = String(raw.spaceId ?? 'default').trim() || 'default';
    const intervalSeconds = Number(raw.syncInterval ?? 60);
    return {
      serverUrl,
      accessKey,
      spaceId,
      autoSync: String(raw.autoSync ?? 'true') !== 'false',
      machineName: String(raw.machineName ?? '').trim() || hostname().replace(/\.local$/, '') || 'Mica machine',
      intervalMs: Number.isFinite(intervalSeconds)
        ? Math.max(MIN_INTERVAL_MS, Math.round(intervalSeconds * 1000))
        : DEFAULT_INTERVAL_MS,
      maxDocumentBytes:
        Number.isFinite(Number(raw.maxDocumentMiB)) && Number(raw.maxDocumentMiB) > 0
          ? Number(raw.maxDocumentMiB) * 1024 * 1024
          : 64 * 1024 * 1024,
      configured: Boolean(serverUrl && accessKey),
    };
  }

  function keysFor(current) {
    const cacheKey = `${current.accessKey}\u0000${current.spaceId}`;
    if (cachedKeys?.cacheKey === cacheKey) return cachedKeys.keys;
    const keys = deriveSpaceKeys(current.accessKey, current.spaceId);
    cachedKeys = { cacheKey, keys };
    return keys;
  }

  function machineId() {
    // 机器身份是「这个数据目录」的身份，和同步账号无关：换账号不该换机器。
    const identity = ensureMachineIdentity();
    return identity.id;
  }

  function report(issue) {
    ctx.health?.report({ issueKey: 'sync', level: 'error', message: issue, hint: '打开 Cloud Sync 查看状态并重试。' });
  }

  function clearReport() {
    if (ctx.health?.read?.('sync')) ctx.health.clear('sync');
  }

  async function performSync({ manual = false } = {}) {
    const current = config();
    if (!current.configured) {
      lastReport = { outcome: 'idle', uploaded: 0, downloaded: 0, deleted: 0, conflicts: 0, skipped: 0, message: '还没有配置同步服务与口令' };
      lastRunAt = new Date().toISOString();
      return lastReport;
    }
    if (!manual && !current.autoSync) {
      lastReport = { outcome: 'idle', uploaded: 0, downloaded: 0, deleted: 0, conflicts: 0, skipped: 0, message: '自动同步已关闭' };
      return lastReport;
    }
    const keys = keysFor(current);
    const id = machineId();
    // 账号变了（换地址 / 换口令 / 换空间名）就作废游标，否则会拿旧进度读新账号的变更。
    const accountChanged = state.accountId !== keys.accountId || state.serverUrl !== current.serverUrl;
    if (accountChanged) {
      saveState({ ...emptyState({ machineId: id, serverUrl: current.serverUrl, spaceId: current.spaceId }), accountId: keys.accountId });
    } else if (state.machineId !== id) {
      saveState({ ...state, machineId: id });
    }
    const client = createSyncClient({ serverUrl: current.serverUrl, token: keys.token });
    const result = await syncOnce({
      home,
      state,
      encryptionKey: keys.encryptionKey,
      client,
      machineId: id,
      machineName: current.machineName,
      maxDocumentBytes: current.maxDocumentBytes,
    });
    saveState({ ...result.state, accountId: keys.accountId });
    lastReport = result.report;
    lastRunAt = new Date().toISOString();
    if (result.report.outcome === 'error') report(result.report.message ?? '同步失败');
    else clearReport();
    return lastReport;
  }

  /** 同一时刻只允许一轮：后台定时与「立即同步」撞上时共用同一次执行。 */
  function runSync(options) {
    if (running) return running;
    running = performSync(options)
      .catch((error) => {
        lastReport = {
          outcome: 'error',
          uploaded: 0,
          downloaded: 0,
          deleted: 0,
          conflicts: 0,
          skipped: 0,
          message: errorText(error),
        };
        lastRunAt = new Date().toISOString();
        report(errorText(error));
        return lastReport;
      })
      .finally(() => {
        running = null;
      });
    return running;
  }

  const task = ctx.background.register({
    id: 'sync',
    // 未配置时不进入快循环：读一眼设置就知道没事可做。
    every: () => (config().configured ? config().intervalMs : DEFAULT_INTERVAL_MS),
    immediate: true,
    run: async ({ signal }) => {
      if (disposed || signal?.aborted) return { outcome: 'cancelled', code: 'sync.stopped' };
      const result = await runSync({ manual: false });
      return { outcome: result?.outcome === 'ok' ? 'success' : 'skipped', code: 'sync.ticked' };
    },
  });

  let remoteService = null;
  let remoteAccount = '';
  function remoteWorkspaces() {
    const value = ctx.settings.get()?.remoteWorkspaces ?? '';
    const paths = String(value).split(/\r?\n/).map((path) => path.trim())
      .filter((path) => path.length <= 1024 && isAbsolute(path));
    return [...new Set(paths.map((path) => resolve(path)))].slice(0, 16);
  }

  function remote() {
    const current = config();
    const keys = current.configured ? keysFor(current) : null;
    const serverUrl = current.serverUrl.replace(/\/+$/, '');
    const account = keys ? JSON.stringify([serverUrl, keys.accountId]) : '';
    if (account !== remoteAccount) {
      remoteService?.dispose();
      remoteService = null;
      remoteAccount = account;
    }
    if (!keys) return null;
    remoteService ??= createRemoteWorkspaces({
      dataDirectory: ctx.dataDirectory, serverUrl, accountId: keys.accountId, machineId: machineId(),
      name: current.machineName, client: createRemoteClient({ serverUrl, token: keys.token }), workspaces: remoteWorkspaces,
      executable: () => String(ctx.settings.get()?.remoteRuntime ?? '').trim() || resolveRuntimeExecutable(),
    });
    return remoteService;
  }

  const remoteTask = ctx.background.register({
    id: 'remote',
    every: () => (remoteWorkspaces().length ? 500 : 5_000),
    immediate: true,
    run: async ({ signal }) => {
      if (disposed || signal.aborted) return;
      await remote()?.tick();
    },
  });

  async function status() {
    const current = config();
    const documents = Object.keys(state.documents ?? {}).length;
    const byKind = { session: 0, config: 0, asset: 0 };
    for (const key of Object.keys(state.documents ?? {})) {
      const kind = classifyDocumentKey(key);
      if (kind) byKind[kind] += 1;
    }
    return {
      plugin: 'cloud-sync',
      version: '0.1.0',
      machine: { id: state.machineId || '', name: current.machineName },
      home,
      statePath,
      configured: current.configured,
      serverUrl: current.serverUrl,
      spaceId: current.spaceId,
      autoSync: current.autoSync,
      intervalSeconds: Math.round(current.intervalMs / 1000),
      maxDocumentMiB: Math.round(current.maxDocumentBytes / (1024 * 1024)),
      syncedDocuments: documents,
      kinds: byKind,
      cursor: state.cursor ?? 0,
      lastSyncAt: state.lastSyncAt ?? null,
      lastRunAt,
      lastError: state.lastError ?? null,
      lastReport,
      pending: Boolean(running),
    };
  }

  async function request(action, input = {}, { signal } = {}) {
    if (disposed) throw new Error('Cloud Sync 已停用');
    signal?.throwIfAborted?.();
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('同步动作参数必须是对象');
    if (action === 'status') return status();
    if (action === 'syncNow') {
      const current = config();
      if (!current.configured) throw new Error('请先在插件设置里填写同步服务地址和口令');
      return { report: await runSync({ manual: true }), status: await status() };
    }
    if (action === 'testConnection') {
      const current = config();
      if (!current.configured) throw new Error('请先在插件设置里填写同步服务地址和口令');
      const keys = keysFor(current);
      const client = createSyncClient({ serverUrl: current.serverUrl, token: keys.token });
      const id = machineId();
      await client.handshake({ id, name: current.machineName, platform: `${process.platform}-${process.arch}` });
      const remote = await client.status();
      return { ok: true, serverUrl: current.serverUrl, remote, accountId: keys.accountId };
    }
    if (action === 'resetCursor') {
      const current = config();
      const keys = current.configured ? keysFor(current) : null;
      saveState({
        ...emptyState({ machineId: machineId(), serverUrl: current.serverUrl, spaceId: current.spaceId }),
        ...(keys ? { accountId: keys.accountId } : {}),
      });
      lastReport = null;
      return { ok: true, status: await status() };
    }
    if (action === 'openSettings') {
      await ctx.control?.('settings').catch?.(() => {});
      return { ok: true };
    }
    if (action.startsWith('remote')) {
      const service = remote();
      if (!service) throw new Error('请先在插件设置里填写同步服务地址和口令');
      return service.request(action, input, { signal });
    }
    throw new Error(`未知同步动作：${action}`);
  }

  return {
    request,
    async dispose() {
      if (disposed) return;
      disposed = true;
      task.dispose();
      remoteTask.dispose();
      remoteService?.dispose();
      await running?.catch(() => {});
    },
  };
}
