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
type SetupContext = Pick<PluginContext, 'actions'> & {
  settings: Pick<PluginContext['settings'], 'get'>;
  data?: PluginContext['data'];
  health?: PluginContext['health'];
};

export default function setup(ctx: SetupContext): void {
  const urlOf = (values: Record<string, unknown> | undefined): string => {
    const draft = typeof values?.serverUrl === 'string' ? values.serverUrl.trim() : '';
    return draft || ctx.settings.get().serverUrl?.trim() || '';
  };

  ctx.actions?.register('connect', async () => {
    const message = await connectSessionService(ctx);
    return { message };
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

    const runtimeUrl = typeof values?.runtimeUrl === 'string' ? values.runtimeUrl.trim() : '';
    await registerSessionServiceMachine(url, {
      machineId: crypto.randomUUID(),
      machineName: name,
      ...(runtimeUrl ? { runtimeUrl } : {}),
    });
    const machines = await listSessionServiceMachines(url);
    return {
      value: name,
      options: machines.map((machine) => ({ value: machine.value, label: machine.label })),
      message: `已创建「${name}」，已选中。`,
    };
  });

  if (ctx.data || ctx.health) {
    let previous: { text?: unknown } | undefined;
    try {
      const value = ctx.data?.documents.read<{ connection?: { text?: unknown } }>('status').value;
      previous = value?.connection;
    } catch {
      // A broken status document is treated as absent and rebuilt below.
    }
    if (previous?.text !== '已连接' && previous?.text !== '正在连接') {
      void connectSessionService(ctx).catch(() => undefined);
    }
  }
}

type ConnectionContext = {
  settings: Pick<PluginContext['settings'], 'get'>;
  data?: NonNullable<PluginContext['data']>;
  health?: NonNullable<PluginContext['health']>;
};

export async function connectSessionService(ctx: ConnectionContext): Promise<string> {
  const { serverUrl, machineName, runtimeUrl } = ctx.settings.get();
  const url = serverUrl?.trim();
  const name = machineName?.trim();
  if (!url) {
    reportConnection(ctx, { level: 'warn', text: '未配置' });
    return '未填写服务地址，保持本地模式。';
  }
  if (!name) {
    reportConnection(ctx, { level: 'warn', text: '待选择本机' });
    throw new Error('请选择本机名称后再连接。');
  }

  reportConnection(ctx, { level: 'warn', text: '正在连接' });
  try {
    await ensureSessionServiceRegistered({
      url,
      machineName: name,
      runtimeUrl: runtimeUrl?.trim() || '',
      token: '',
    });
    await listSessionServiceMachines(url);
    reportConnection(ctx, { level: 'ok', text: '已连接' });
    return '已连接会话服务，本机名称与运行地址登记成功。';
  } catch (error) {
    reportConnection(ctx, { level: 'error', text: '连接失败' });
    throw error;
  }
}

function reportConnection(
  ctx: ConnectionContext,
  state: { level: 'ok' | 'warn' | 'error'; text: string },
): void {
  try {
    ctx.data?.documents.write('status', {
      connection: {
        text: state.text,
        tone: state.level,
      },
    });
  } catch {
    // Status is an observation surface; a locked/broken file must not break registration.
  }
  try {
    ctx.health?.report({
      issueKey: 'connection',
      level: state.level,
      message: state.text,
    });
  } catch {
    // Health is optional in lightweight/plugin-action hosts.
  }
}
