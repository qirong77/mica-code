import {
  ensureSessionServiceRegistered,
  listSessionServiceMachines,
  registerSessionServiceMachine,
} from '@packages/mica-config/sessionServiceConfig.js';
import type { PluginContext } from '@packages/mica-plugin/index.js';

/**
 * mica-server 插件的配置动作。
 *
 * 「本机名称」在页面上是个动态下拉：候选项来自服务端已经登记过的机器（`machines`），
 * 最后一项是「＋ 新建…」，走 `create-machine`——先登记到服务端，再由用户在下拉里挑。
 * 两个动作都读页面草稿里的服务地址，不依赖「已经保存」。
 */
export default function setup(ctx: Pick<PluginContext, 'actions'> & { settings: Pick<PluginContext['settings'], 'get'> }): void {
  const urlOf = (values: Record<string, unknown> | undefined): string => {
    const draft = typeof values?.serverUrl === 'string' ? values.serverUrl.trim() : '';
    return draft || ctx.settings.get().serverUrl?.trim() || '';
  };

  ctx.actions?.register('connect', async () => {
    const { serverUrl, machineName } = ctx.settings.get();
    const url = serverUrl?.trim();
    if (!url) return { message: '未填写服务地址，保持本地模式。' };

    const name = machineName?.trim();
    if (!name) throw new Error('请选择本机名称后再连接。');
    await ensureSessionServiceRegistered({ url, machineName: name, token: '' });
    return { message: '已连接会话服务，本机名称登记成功。' };
  });

  /** 下拉候选：服务端登记过的机器；连不上就明确报错，不假装「没有机器」。 */
  ctx.actions?.register('machines', async ({ values }) => {
    const url = urlOf(values);
    if (!url) return { options: [], message: '先填写会话服务地址' };
    const machines = await listSessionServiceMachines(url);
    return { options: machines.map((machine) => ({ value: machine.value, label: machine.label })) };
  });

  /** 「＋ 新建…」：登记一台新机器，返回建好的名称供下拉选中。 */
  ctx.actions?.register('create-machine', async ({ values }) => {
    const url = urlOf(values);
    if (!url) throw new Error('先填写会话服务地址');
    const name = typeof values?.createName === 'string' ? values.createName.trim() : '';
    if (!name) throw new Error('机器名称不能为空');

    await registerSessionServiceMachine(url, { machineId: crypto.randomUUID(), machineName: name });
    const machines = await listSessionServiceMachines(url);
    return {
      value: name,
      options: machines.map((machine) => ({ value: machine.value, label: machine.label })),
      message: `已创建「${name}」，已选中。`,
    };
  });
}
