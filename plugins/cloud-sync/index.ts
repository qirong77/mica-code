import { randomUUID } from 'node:crypto';
import { ensureMachineIdentity } from '@packages/mica-config/index.js';
import type { PluginContext } from '@packages/mica-plugin/index.js';
import { createSyncClient, deriveSpaceKeys, normalizeSyncServerUrl } from '@packages/mica-sync/index.js';

export default function setup(ctx: Pick<PluginContext, 'settings' | 'data' | 'actions'>) {
  const data = ctx.data;
  if (!data || !ctx.actions) return;

  ctx.actions.register('connect', async ({ values }) => {
    const settings = { ...ctx.settings.get(), ...values };
    const serverUrl = normalizeSyncServerUrl(settings.serverUrl ?? '');
    const password = (settings.password ?? '').trim();
    const { token, accountId } = deriveSpaceKeys(password, 'default');
    const machineId = ensureMachineIdentity().id;
    const requestId = randomUUID();
    const attempt = data.write({ requestId, connectionState: '正在验证密码' });
    if (!attempt.ok) throw new Error(attempt.error);
    try {
      // A click may arrive before the settings form's debounced save.
      ctx.settings.set(values);
      await createSyncClient({ serverUrl, token, timeoutMs: 10_000 }).verifyPassword('combined');
      const current = ctx.settings.get();
      if (normalizeSyncServerUrl(current.serverUrl ?? '') !== serverUrl || current.password?.trim() !== password) {
        throw new Error('连接设置已更改，请用当前设置连接');
      }
      const confirmed = data.write({ version: 1, requestId, serverUrl, accountId, machineId, connectionState: `已验证 · ${serverUrl}` }, { expectedVersion: attempt.version });
      if (!confirmed.ok) throw new Error('连接请求已被更新，请查看当前连接状态');
      return { message: '密码已验证。可从聊天框旁的「设备」选择工作区。' };
    } catch (error) {
      const message = error instanceof Error ? error.message : '无法连接服务器';
      data.write({ requestId, connectionState: { text: message, tone: 'error' } }, { expectedVersion: attempt.version });
      throw error;
    }
  });

  ctx.actions.register('disconnect', () => {
    // Replacing an outstanding attempt also invalidates its late authentication response.
    const result = data.write({ requestId: randomUUID(), connectionState: '已断开' });
    if (!result.ok) throw new Error(result.error);
    return { message: '本机已断开工作区连接。' };
  });
}
