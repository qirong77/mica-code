import { join } from 'node:path';
import type { PluginContext } from '@packages/mica-plugin/index.js';
import { resolveMicaHome } from '@packages/mica-config/index.js';
import { createPanelHandler } from './Panel.js';
import { createRemoteContext } from './Remote.js';
import { createNoopScope, createScope } from './Scope.js';
import { createPromptSection } from './Prompt.js';

/**
 * `ssh`：维护远端服务器清单，并把用户手动添加到会话的机器告知模型。
 *
 * 面板的「测试连接」沿用系统 OpenSSH 的认证配置；模型不会通过这个插件执行远程命令。
 *
 * 数据都在 `$MICA_HOME/plugin-data/ssh/`：`data.json` 主机清单、`known_hosts` 固定的
 * 主机指纹、`panel.json` 面板草稿与上次连接结果、`secrets.json`
 * 密码（0600 明文，只有插件自己读——模型只看到别名，见 `Secrets.ts`）。
 *
 * 「已连接哪几台」跟着会话走：面板里「添加到会话」那一列是本次会话的集合（存会话快照，
 * 见 `Scope.ts`），「自动添加到会话」是新会话的初值。SSH 插件不注册任何模型工具。
 */

const PLUGIN_ID = 'ssh';

export default function setup(ctx: PluginContext): void {
  const dataDir = join(ctx.paths?.config ?? resolveMicaHome(), 'plugin-data', ctx.pluginId ?? PLUGIN_ID);
  const remote = createRemoteContext({ dataDir });
  const dataFile = join(dataDir, 'data.json');

  const scope = ctx.sessionState ? createScope(ctx.sessionState) : createNoopScope();

  ctx.prompt?.section({
    label: '会话服务器',
    id: 'ssh',
    // 排在项目说明之后：主机清单是会变的内容，前面稳定的前缀不跟着它失效。
    order: 60,
    render: createPromptSection(dataFile, scope),
  });

  const panel = ctx.desktop?.panel?.(
    createPanelHandler({
      ctx: remote,
      dataFile,
      scope,
    }),
  );
  if (panel) ctx.onDispose(() => panel.dispose());

}
