/**
 * 配置页里对外的枚举文案。
 *
 * 这些值来自运行时（`configured` / `loaded` / `built-in`…），中文界面直接显示原文会显得
 * 像没做完；翻译只发生在展示层，数据与判断逻辑仍然用原始枚举值。
 */

export const SETTINGS_LABELS = {
  search: 'Search settings',
  fieldHelp: (name: string) => `${name}说明`,
  modelHint: '填上这个服务商提供的模型名，至少一个才能发消息。',
  modelPlaceholder: '模型名，回车添加',
  results: 'Settings results',
  noResults: 'No matching settings',
  retry: 'Try “model”, proxy, or MCP',
  theme: 'Interface theme',
};

export const TIMING_SORT_OPTIONS = [
  { value: 'time', label: '按时间' },
  { value: 'duration', label: '按耗时' },
];

export const ROLE_LABELS = {
  description: '默认系统提示词始终保留；Role 追加在其后，同属系统提示词，不替换默认正文',
  defaultPrompt: '默认系统提示词',
  readOnly: '只读',
  defaultTag: '默认',
  setDefault: '设为默认',
  listLabel: '角色列表',
};

export const CAPABILITY_LABELS = {
  description: {
    prompts: '拖动调整顺序，展开编辑正文。更改从所有会话的下一轮开始生效。',
    tools: '选择默认启用的工具。未单独设置的会话跟随这里的选择。',
    skills: '默认注入只影响提示词中的技能索引。关闭后仍可用 / 选择或点名加载。',
    mcpServers: '未单独设置的会话使用默认启用的服务器。连接状态来自当前会话。',
  },
  plugins: 'Plugins',
  prompts: '提示词控制',
  tools: 'Tools',
  skills: 'Skills',
  mcpServers: 'MCP servers',
  defaultEnabled: '默认启用',
  defaultInjected: '默认注入',
  onlyDisabled: '只看关闭项',
  noneDisabled: '没有关闭项',
  noRuntime: '在桌面端打开一条会话后，可在这里查看这一轮实际拼装的提示词与每段的来源。',
  restore: '恢复原文',
  injection: '提示词注入',
};

export function promptSectionLabel(id: string, fallback: string): string {
  const labels: Record<string, string> = {
    system: '默认系统提示词',
    role: '追加 Role',
    'project-instructions': '项目说明',
    skills: 'Skills 索引',
    context: '环境信息',
  };
  return labels[id] ?? fallback;
}

/** 宿主段落直接显示能力名；插件段落用真实名称说明来源。 */
export function promptSectionSourceLabel(
  pluginId: string | undefined,
  pluginName: string | null,
  title: string,
): string | null {
  if (!pluginId || pluginId.startsWith('builtin.')) return null;
  const source = pluginName?.trim() || pluginId;
  return source.toLocaleLowerCase() === title.trim().toLocaleLowerCase() ? null : source;
}

export function capabilitySourceLabel(pluginId?: string, pluginName?: string): string {
  if (!pluginId || pluginId.startsWith('builtin.')) return '内置';
  return `插件 ${pluginName?.trim() || pluginId}`;
}

const MCP_STATUS_LABEL: Record<string, string> = {
  connected: '已连接',
  connecting: '连接中',
  configured: '已配置',
  failed: '连接失败',
};

const PLUGIN_STATE_LABEL: Record<string, string> = {
  enabled: '已启用',
  disabled: '已停用',
  failed: '加载失败',
};

type TagTone = 'default' | 'green' | 'red' | 'blue';

export function mcpStatusLabel(status: string | undefined): string {
  return (status && MCP_STATUS_LABEL[status]) || '未知';
}

export function mcpStatusTone(status: string | undefined): TagTone {
  if (status === 'connected') return 'green';
  if (status === 'failed') return 'red';
  if (status === 'connecting') return 'blue';
  return 'default';
}

/** 插件状态只有三种：启用、停用、加载失败。加载失败的细节看 `error`。 */
export function pluginStateLabel(state: string | undefined): string {
  return (state && PLUGIN_STATE_LABEL[state]) || '未知';
}

/** `plugin-status.json` 里的机器值不上屏，统一翻成中文。 */
export function pluginLoadStatusLabel(status: string | undefined): string {
  if (status === 'loaded') return '已加载';
  if (status === 'failed') return '加载失败';
  if (status === 'skipped') return '已跳过';
  return '尚未加载';
}

/**
 * 装配记录来自哪个宿主。
 *
 * 两个宿主能兑现的能力不同（TUI 没有 `desktop`，桌面宿主没有终端输入框），所以「已跳过」
 * 必须连宿主一起读，否则会被当成插件坏了。
 */
export function pluginHostLabel(host: string | undefined): string {
  if (host === 'tui') return 'TUI';
  if (host === 'app-server') return '会话宿主（app-server）';
  return host ?? '';
}

/** 插件运行条件的状态；「未知」是探测不到（例如浏览器宿主），不是「没开」。 */
export function desktopCheckStatusLabel(status: string | undefined): string {
  if (status === 'granted') return '已开启';
  if (status === 'denied') return '未开启';
  return '未知';
}

/** 官方插件随产品分发（编译进产物），用户插件装在 `$MICA_HOME/plugins`。 */
export function pluginSourceLabel(source: string | undefined): string {
  return source === 'official' ? '官方' : '用户';
}

/** MCP server 的连接方式：`stdio` 是本地进程，`http` 是远端地址。 */
export function mcpTypeLabel(type: string | undefined): string {
  if (type === 'stdio') return '本地进程';
  if (type === 'http') return 'HTTP';
  return type || '未知';
}

/**
 * provider 协议的人读名称。
 *
 * 表单里要给人看，所以用厂商自己的叫法而不是配置里的下划线枚举值；未知值原样返回，
 * 免得以后新增协议被显示成「未知」。
 */
export function providerProtocolLabel(protocol: string | undefined): string {
  if (protocol === 'openai_chat_completions') return 'Chat Completions';
  if (protocol === 'openai_responses') return 'Responses';
  if (protocol === 'anthropic_messages') return 'Anthropic Messages';
  if (protocol === 'google_generative_ai') return 'Google Generative AI';
  return protocol || '未知';
}
