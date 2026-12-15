import { micaCommands } from '@packages/mica-commands/index.js';
import { formatExecError } from '@packages/mica-common/index.js';
import { officialDefaultDisabledPluginIds, officialPlugins } from '@packages/mica-official-plugins/index.js';
import { loadUserPlugins, micaPlugin, readDisabledPluginIds } from '@packages/mica-plugin/index.js';
import type { PluginNewSession } from '@packages/mica-plugin/index.js';
import { micaRuntime } from '@packages/mica-runtime/index.js';
import { readActiveProviderConfig } from '@packages/mica-config/index.js';
import { createPluginModels } from '../plugins/pluginModels.js';
import { createPluginPaths } from '../plugins/pluginPaths.js';
import { appendPluginUsage } from '../plugins/pluginUsage.js';
import { isAbsolute } from 'node:path';
import { micaSession } from '@packages/mica-session/index.js';
import {
  getPluginHistoricalSession,
  listPluginHistoricalChildren,
  listPluginHistoricalSessions,
} from '../plugins/pluginSessionHistory.js';

/**
 * 一次性执行某个插件的配置页动作（配置页的「注册」「测试连接」这类按钮走这里）。
 *
 * 与 `runPluginCommand` 同一个思路：动作属于插件，内核只把它跑起来。这个进程里没有
 * agent、没有 turn、没有会话——正因为如此，配置页点按钮才不需要先打开一条会话，也不会
 * 把人从设置页拽到对话里。
 *
 * 输出约定（配置页按它解析）：`{ ok: true, message?, link? }` 或 `{ ok: false, code, error }`。
 */

export type PluginActionRunOptions = {
  pluginId: string;
  action: string;
  cwd?: string;
  /** 页面上当前的设置值（可能是还没写盘的草稿）。 */
  values?: Record<string, string>;
};

export type PluginActionRunResult = {
  ok: boolean;
  message?: string;
  link?: string;
  options?: { value: string; label: string }[];
  value?: string;
  /**
   * 「交给一个新会话去做」的交接单（提示词 + 角色 / 目录 / 发不发）。
   *
   * 这个进程不建会话，所以只把它原样交回页面：跳页签、放进输入框、等用户按回车都是页面的事。
   */
  newSession?: PluginNewSession;
  code?: string;
  error?: string;
};

export async function runPluginAction(options: PluginActionRunOptions): Promise<PluginActionRunResult> {
  if (options.cwd !== undefined && !isAbsolute(options.cwd)) {
    return { ok: false, code: 'invalid_cwd', error: '插件动作的 cwd 必须是绝对路径' };
  }
  const paths = createPluginPaths();
  const sessionStore = micaSession.createStore();
  const plugins = new micaPlugin.PluginManager();
  const commands = new micaCommands.CommandRegistry();
  const hooks = new micaPlugin.HookRegistry();
  const events = new micaRuntime.RuntimeEventBus();
  const services = new micaPlugin.ServiceContainer();
  // 只接受清单里声明过的 key：声明与实现写岔了要当场报出来，而不是点了没反应。
  const declared = new Map<string, string[]>();
  const actionKeys = (manifest: NonNullable<(typeof officialPlugins)[number]['manifest']>) => {
    const keys = (manifest.actions ?? []).map((entry) => entry.key);
    for (const field of manifest.settings ?? []) {
      if (field.optionsAction) keys.push(field.optionsAction);
      if (field.createAction) keys.push(field.createAction);
    }
    return [...new Set(keys)];
  };
  for (const plugin of officialPlugins) {
    if (plugin.manifest) declared.set(plugin.id, actionKeys(plugin.manifest));
  }
  const disabled = readDisabledPluginIds({ defaultDisabled: officialDefaultDisabledPluginIds });
  for (const plugin of officialPlugins) {
    if (disabled.has(plugin.id)) continue;
    plugins.register(plugin);
  }
  // 配置页同样列出用户插件，它们的按钮要能点。这里不写 plugin-status.json：
  // 点一次按钮不该改写「插件装没装上」的记录，那是常驻宿主的职责。
  const userPlugins = await loadUserPlugins(plugins, {
    pluginsDir: paths.plugins,
    disabled: [...disabled],
  });
  for (const plugin of userPlugins.plugins) {
    if (!plugin.manifest) continue;
    declared.set(plugin.id, actionKeys(plugin.manifest));
  }

  try {
    await plugins.setupAll(
      {
        paths,
        historicalSessions: {
          listRecent: (historyOptions) => listPluginHistoricalSessions(sessionStore, historyOptions),
          get: (id) => getPluginHistoricalSession(sessionStore, id),
          listChildren: (parentSessionId, historyOptions) =>
            listPluginHistoricalChildren(sessionStore, parentSessionId, historyOptions),
        },
        services,
        hooks,
        commands,
        events,
        // 动作里可能要问一次模型（试连插件自己的模型接口），请求由宿主代发；没有会话，
        // 因此只发请求、不入账。
        pluginModels: createPluginModels({
          resolveMainProvider: (model) => readActiveProviderConfig(model ? { model } : {}),
          // 动作里真的问了一次模型时（不是「测试连接」——那个走 probe，不记账）同样不能漏：
          // 这个进程没有会话，用量仍通过统一的数据协议记成账号级用量。
          record: (entry) =>
            appendPluginUsage({
              pluginId: entry.pluginId,
              purpose: entry.purpose,
              cwd: process.cwd(),
              requests: entry.requests,
              fallbackAt: entry.finishedAt,
            }),
        }),
      },
      // 只装目标插件：这个进程不提供 tools / background 这类能力，无关插件装配进来
      // 只会得到一堆「缺能力」的跳过记录。
      {
        only: [options.pluginId],
        ignoreRequirements: true,
        // 一次点击不该留下常驻进程：常驻任务只登记，不排期。
        backgroundTasks: false,
      },
    );

    if (!declared.get(options.pluginId)?.includes(options.action)) {
      return {
        ok: false,
        code: 'unknown_action',
        error: `插件 ${options.pluginId} 没有声明动作 ${options.action}`,
      };
    }
    if (!plugins.hasPluginAction(options.pluginId, options.action)) {
      const failure = plugins.setupReport().failed.find((entry) => entry.pluginId === options.pluginId);
      return {
        ok: false,
        code: 'action_not_registered',
        error: failure
          ? `插件 ${options.pluginId} 启动失败：${formatExecError(failure.error)}`
          : `插件 ${options.pluginId} 的动作 ${options.action} 在当前宿主里不可用（可能被停用或缺少依赖）`,
      };
    }

    try {
      const result = await plugins.runPluginAction(options.pluginId, options.action, {
        ...(options.cwd ? { cwd: options.cwd } : {}),
        values: options.values ?? {},
      });
      if (!result) return { ok: true };
      const newSession = micaPlugin.normalizePluginNewSession(result.newSession);
      return {
        ok: true,
        ...(result.message ? { message: result.message } : {}),
        ...(result.link ? { link: result.link } : {}),
        ...(Array.isArray(result.options) ? { options: result.options } : {}),
        ...(typeof result.value === 'string' ? { value: result.value } : {}),
        ...(newSession ? { newSession } : {}),
      };
    } catch (error) {
      return { ok: false, code: 'error', error: formatExecError(error) };
    }
  } finally {
    await plugins.disposeAll();
  }
}
