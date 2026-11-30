import { hostname } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { ensureMachineIdentity } from '@packages/mica-config/index.js';
import { createRemoteClient, createSyncClient, deriveSpaceKeys, normalizeSyncServerUrl } from '@packages/mica-sync/index.js';
import { createFileSync } from './file-sync.js';
import { readRecord } from './remote-conversations.js';
import { resolveRuntimeExecutable } from './remote-host.js';
import { createRemoteWorkspaces, offlineConversation, offlineDevices } from './remote-workspaces.js';

const disconnected = '远程工作区未连接，请在插件设置中连接服务器';
const messageOf = (error) => error?.message || String(error);

export default function createLauncher(ctx) {
  const file = join(ctx.dataDirectory, 'data.json');
  let active = null;
  let invalid = null;
  let savingInvalid = null;
  let cleanup = Promise.resolve();
  let cachedAccount = null;
  let machineId;
  let disposed = false;

  function account() {
    const raw = ctx.settings.get();
    const password = raw.password?.trim();
    if (!password || !raw.serverUrl?.trim()) {
      cachedAccount = null;
      return null;
    }
    const serverUrl = normalizeSyncServerUrl(raw.serverUrl);
    if (cachedAccount?.serverUrl !== serverUrl || cachedAccount.password !== password) {
      cachedAccount = { serverUrl, password, keys: deriveSpaceKeys(password, 'default') };
    }
    return cachedAccount;
  }

  const fileSync = createFileSync(ctx, account);

  function workspaces() {
    const paths = String(ctx.settings.get()?.remoteWorkspaces ?? '').split(/\r?\n/)
      .map((path) => path.trim()).filter((path) => path.length <= 1024 && isAbsolute(path));
    return [...new Set(paths.map((path) => resolve(path)))].slice(0, 16);
  }

  function stop() {
    if (!active) return;
    const retiring = active;
    active = null;
    // Abort polls and execution synchronously. Wait for the old registration to retire
    // before publishing a replacement, including a reconnect to the very same account.
    const removal = retiring.service.dispose({ unregister: true });
    cleanup = Promise.all([cleanup, removal]).then(() => {
      if (ctx.health?.read?.('unregister')) ctx.health.clear('unregister');
    }, (error) => {
      ctx.health?.report({ issueKey: 'unregister', level: 'error', message: `本机已断开，服务器注销未确认。${messageOf(error)}` });
    });
  }

  function invalidate(intent, text) {
    if (!intent?.serverUrl || !intent.accountId || !intent.requestId) return;
    invalid = { requestId: intent.requestId, text };
    if (savingInvalid) return;
    // A later settings action wins over any delayed failure or credential change.
    savingInvalid = (async () => {
      const { value, version } = await ctx.readData();
      if (value?.requestId === intent.requestId && value.serverUrl === intent.serverUrl && value.accountId === intent.accountId) {
        await ctx.writeData({ requestId: intent.requestId, connectionState: { text, tone: 'error' } }, { expectedVersion: version });
      }
    })().catch((error) => {
      ctx.health?.report({ issueKey: 'connection-state', level: 'error', message: messageOf(error) });
    }).finally(() => { savingInvalid = null; });
  }

  function reconcile(includeOffline = false) {
    let identity = null;
    let intent = null;
    if (disposed) return { identity, error: disconnected };
    try {
      const saved = readRecord(file, null);
      intent = saved?.version === 1 && saved.serverUrl && saved.accountId && saved.requestId ? saved : null;
      if (!intent) {
        stop();
        if (!includeOffline) return { identity, error: disconnected };
      }
      let current;
      try { current = account(); } catch (error) {
        invalidate(intent, messageOf(error));
        throw error;
      }
      if (active && (current !== active.account || intent?.requestId !== active.requestId)) stop();
      if (!current) {
        invalidate(intent, disconnected);
        return { identity, error: disconnected };
      }
      const { serverUrl, keys } = current;
      machineId ??= ensureMachineIdentity().id;
      identity = { dataDirectory: ctx.dataDirectory, machineId, serverUrl, accountId: keys.accountId };
      if (!intent) return { identity, error: saved?.connectionState?.text || disconnected };
      if (intent.machineId !== machineId || intent.serverUrl !== serverUrl || intent.accountId !== keys.accountId || invalid?.requestId === intent.requestId) {
        stop();
        const error = invalid?.requestId === intent.requestId ? invalid.text : disconnected;
        invalidate(intent, error);
        return { identity, error };
      }
      if (!active) {
        const options = {
          serverUrl, token: keys.token,
          fetchImpl: async (url, init) => {
            const response = await fetch(url, init);
            if ((response.status === 401 || response.status === 403) && active?.requestId === intent.requestId) {
              invalidate(intent, '服务器拒绝了密码，请在插件设置中重新连接');
              stop();
            }
            return response;
          },
        };
        const priorCleanup = cleanup;
        const requestId = intent.requestId;
        const service = createRemoteWorkspaces({
          ...identity,
          name: hostname().replace(/\.local$/, '') || machineId,
          encryptionKey: keys.encryptionKey,
          client: createRemoteClient(options),
          verifyPassword: async (signal) => {
            await priorCleanup;
            signal.throwIfAborted();
            await createSyncClient({ ...options, signal }).verifyPassword('combined');
          },
          isCurrent: () => {
            if (disposed || active?.requestId !== requestId) return false;
            try {
              const saved = readRecord(file, null);
              return account() === current && saved?.version === 1 && saved.requestId === requestId
                && saved.machineId === machineId && saved.serverUrl === serverUrl && saved.accountId === keys.accountId;
            } catch {
              return false;
            }
          },
          workspaces,
          executable: resolveRuntimeExecutable,
        });
        active = { account: current, requestId, service };
      }
      return { service: active.service, identity };
    } catch (error) {
      stop();
      return { identity, error: messageOf(error) };
    }
  }

  // Settings must still revoke a live host while another task is waiting for HTTP.
  const settingsTask = ctx.background.register({
    id: 'connection', every: 500, immediate: true,
    run: ({ signal }) => {
      if (disposed || signal.aborted) return;
      fileSync.cancelIfChanged();
      reconcile().service?.maintain();
    },
  });
  const relayTask = ctx.background.register({
    id: 'remote', every: () => workspaces().length ? 500 : 2_000, immediate: true,
    run: async ({ signal }) => { if (!disposed && !signal.aborted) await reconcile().service?.tick(); },
  });

  return {
    async request(action, input = {}, { signal } = {}) {
      if (disposed) throw new Error('远程工作区插件已停用');
      signal?.throwIfAborted();
      if (action === 'syncNow' || action === 'status' || action === 'testConnection') return fileSync.request(action);
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('工作区动作参数必须是对象');
      if (action === 'openSettings') return ctx.control('settings');
      const { service, identity, error } = reconcile(true);
      if (!service) {
        if (action === 'remoteDevices') return offlineDevices(identity, error);
        if (action === 'remoteOpen' || action === 'remotePoll') return offlineConversation(identity, input, error);
        throw new Error(error);
      }
      const result = await service.request(action, input, { signal });
      const latest = reconcile(true);
      if (latest.service !== service) {
        if (action === 'remoteDevices') return offlineDevices(latest.identity, latest.error || '工作区连接已变更，请刷新');
        throw new Error('工作区连接设置已变更');
      }
      return result;
    },
    async dispose() {
      disposed = true;
      settingsTask.dispose();
      relayTask.dispose();
      stop();
      cachedAccount = null;
      await Promise.all([fileSync.dispose(), cleanup, savingInvalid]);
    },
  };
}
