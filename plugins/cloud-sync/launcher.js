import { ensureMachineIdentity } from '@packages/mica-config/index.js';
import { createRemoteClient, createSyncClient, deriveSpaceKeys, normalizeSyncServerUrl } from '@packages/mica-sync/index.js';
import { createFileSync } from './file-sync.js';
import { listWorkspaceProjects } from './remote-history.js';
import { resolveRuntimeExecutable } from './remote-host.js';
import { createRemoteWorkspaces, offlineConversation, offlineDevices } from './remote-workspaces.js';
import { applyMachineNickname } from './machine-name.js';

/**
 * 工作区连接没有开关：设置里填好地址和密码就连上，清掉就停下。
 *
 * 这台电脑能连什么由「凭据是否可用」决定，`$MICA_HOME/plugin-data/cloud-sync/data.json`
 * 只留一行给人看的连接状态（插件详情的「工作区连接」），不记任何凭据，也不再记「要不要连」。
 */
const missing = '在插件设置里填写服务器地址和密码后自动连接工作区';
const messageOf = (error) => error?.message || String(error);

export default function createLauncher(ctx) {
  let active = null;
  let invalid = null;
  let published = null;
  let writing = Promise.resolve();
  let cleanup = Promise.resolve();
  let cachedAccount = null;
  let machineId;
  let nickname;

  /** 昵称变化才写文件；500ms 的巡检不能每次都碰磁盘。 */
  function applyNickname() {
    const wanted = ctx.settings?.get?.()?.machineName ?? '';
    if (wanted === nickname) return;
    nickname = wanted;
    try {
      applyMachineNickname(wanted);
    } catch { /* 昵称只是显示名，写不进去也不该影响连接 */ }
  }
  let disposed = false;

  /** 同一份凭据连失败一次就不再重试；换了地址或密码（key 变了）才重新握手。 */
  const keyOf = (current) => `${current.serverUrl}\n${current.keys.accountId}`;

  /** 只在状态真的变了时落盘，且按顺序写，别让先发的「已连接」盖住后发的错误。 */
  function publish(state) {
    const signature = JSON.stringify(state ?? null);
    if (signature === published) return;
    published = signature;
    // 验证脚本这类宿主只给最小 ctx：没有数据接口就不写状态行。
    if (typeof ctx.writeData !== 'function') return;
    writing = writing
      .then(() => ctx.writeData({ connectionState: state }))
      .catch((error) => {
        ctx.health?.report({ issueKey: 'connection-state', level: 'error', message: messageOf(error) });
      });
  }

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

  /** 这台电脑自己用过的项目：本机会话出现过的目录，最近使用的在前。读不到就当没有。 */
  function workspaces() {
    try {
      machineId ??= ensureMachineIdentity().id;
      return listWorkspaceProjects({ machineId });
    } catch {
      return [];
    }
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

  function invalidate(key, text) {
    if (invalid?.key === key) return;
    invalid = { key, text };
    publish({ text, tone: 'error' });
  }

  function reconcile() {
    if (disposed) return { identity: null, error: 'mica-cloud 插件已停用' };
    let current;
    try {
      current = account();
    } catch (error) {
      stop();
      publish({ text: messageOf(error), tone: 'error' });
      return { identity: null, error: messageOf(error) };
    }
    if (!current) {
      stop();
      // 清掉凭据就是一次彻底断开：下次填回同样的地址和密码应当重新握手。
      invalid = null;
      publish({ text: '待填写服务器地址和密码', tone: 'warn' });
      return { identity: null, error: missing };
    }
    const key = keyOf(current);
    let identity;
    try {
      machineId ??= ensureMachineIdentity().id;
      identity = {
        dataDirectory: ctx.dataDirectory,
        machineId,
        serverUrl: current.serverUrl,
        accountId: current.keys.accountId,
      };
    } catch (error) {
      stop();
      publish({ text: messageOf(error), tone: 'error' });
      return { identity: null, error: messageOf(error) };
    }
    if (invalid?.key === key) {
      stop();
      return { identity, error: invalid.text, key };
    }
    if (active && active.account !== current) stop();
    if (active) return { service: active.service, identity, key };
    try {
      const options = {
        serverUrl: current.serverUrl,
        token: current.keys.token,
        fetchImpl: async (url, init) => {
          const response = await fetch(url, init);
          if ((response.status === 401 || response.status === 403) && active?.key === key) {
            invalidate(key, '服务器拒绝了密码，请在插件设置中核对');
            stop();
          }
          return response;
        },
      };
      const priorCleanup = cleanup;
      const service = createRemoteWorkspaces({
        ...identity,
        // 名字按需现取：在设置里改了昵称，下一次设备登记就用新名字，不用重连。
        name: () => applyMachineNickname(ctx.settings.get().machineName),
        encryptionKey: current.keys.encryptionKey,
        client: createRemoteClient(options),
        verifyPassword: async (signal) => {
          await priorCleanup;
          signal.throwIfAborted();
          await createSyncClient({ ...options, signal }).verifyPassword('combined');
        },
        isCurrent: () => !disposed && active?.key === key && invalid?.key !== key && account() === current,
        workspaces,
        executable: resolveRuntimeExecutable,
      });
      active = { account: current, key, service };
      return { service, identity, key };
    } catch (error) {
      publish({ text: messageOf(error), tone: 'error' });
      return { identity, error: messageOf(error) };
    }
  }

  // Settings must still revoke a live host while another task is waiting for HTTP.
  const settingsTask = ctx.background.register({
    id: 'connection', every: 500, immediate: true,
    run: ({ signal }) => {
      if (disposed || signal.aborted) return;
      // 设置页改了昵称就立刻落到 machine.json：设备登记和机器清单都读这一份。
      applyNickname();
      fileSync.cancelIfChanged();
      reconcile().service?.maintain();
    },
  });
  const relayTask = ctx.background.register({
    id: 'remote', every: () => workspaces().length ? 500 : 2_000, immediate: true,
    run: async ({ signal }) => {
      if (disposed || signal.aborted) return;
      const { service, key } = reconcile();
      if (!service) return;
      try {
        await service.tick();
      } catch (error) {
        // 停用插件、改地址或换密码都会 abort 在途请求：那不是故障，下一轮用新设置重连。
        if (error?.name === 'AbortError' || signal.aborted) return;
        // 密码被拒时 invalidate 已经写过更准确的状态；这里只报告别的原因（离线、服务异常）。
        if (invalid?.key !== key) {
          publish({ text: `工作区连接失败：${messageOf(error)}`, tone: 'error' });
        }
        throw error;
      }
      if (invalid?.key !== key) publish('已连接');
    },
  });

  return {
    async request(action, input = {}, { signal } = {}) {
      if (disposed) throw new Error('mica-cloud 插件已停用');
      signal?.throwIfAborted();
      if (action === 'syncNow' || action === 'status' || action === 'testConnection') return fileSync.request(action);
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('工作区动作参数必须是对象');
      if (action === 'openSettings') return ctx.control('settings');
      const { service, identity, error } = reconcile();
      if (!service) {
        if (action === 'remoteDevices') return offlineDevices(identity, error);
        if (action === 'remoteOpen' || action === 'remotePoll') return offlineConversation(identity, input, error);
        throw new Error(error);
      }
      const result = await service.request(action, input, { signal });
      const latest = reconcile();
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
      await Promise.all([fileSync.dispose(), cleanup, writing]);
    },
  };
}
