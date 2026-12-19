import { isRecord } from '@packages/mica-common/guards.js';
import {
  isPluginSettingType,
  isValidPluginSettingKey,
  type PluginSettingField,
  type PluginSettingOption,
  type PluginSettingType,
} from './PluginSettings.js';
import { pluginLlmSettingFields, type PluginLlmSpec } from './PluginLlm.js';
import { PLUGIN_ACTION_TONES, type PluginActionDeclaration, type PluginActionTone } from './PluginActions.js';
import {
  PLUGIN_PANEL_DISPLAYS,
  PLUGIN_ENTRY_PLACEMENTS,
  PLUGIN_ENTRY_POSITIONS,
  isDesktopCheckId,
  isPluginEntryPosition,
  isPluginEntryPlacement,
  isValidPluginPanelShortcutId,
  shortcutStyleOf,
  type DesktopCheckId,
  type PluginDesktopEntry,
  type PluginDesktopLauncher,
  type PluginDesktopPage,
  type PluginDesktopPanel,
  type PluginEntryPlacement,
  type PluginEntryPosition,
  type PluginPanelDisplay,
  type PluginPanelShortcut,
  type PluginPanelShortcutItem,
} from './PluginDesktop.js';
import type { PluginSessionMenuItem } from './PluginSessionMenu.js';
import { readPluginCompletions, type PluginCompletion } from './PluginCompletions.js';
import { isPluginPageRoute } from '@packages/mica-web-shared/app-paths.js';

/**
 * 插件包的清单（`plugin.json`）。
 *
 * 一个插件是一个目录，而不是一个散落的 `.js` 文件——这样它才能带上入口、资源（样式、
 * 文档、图标）、依赖声明和版本身份，和浏览器扩展的组织方式一致：
 *
 * ```
 * ~/.mica/plugins/my-plugin/
 *   plugin.json     ← 清单（本文件的解析对象）
 *   index.js        ← 入口，default 导出 setup(ctx)
 *   styles.css      ← 资源，由清单的 assets 声明
 * ```
 *
 * 没有清单的文件不会被当成插件：插件形态只有一种，加载器不去猜。
 */

export const PLUGIN_MANIFEST_FILE = 'plugin.json';

/** 清单没有声明 `main` 时按这个顺序找入口。 */
export const PLUGIN_ENTRY_CANDIDATES = ['index.js', 'index.mjs'] as const;

/** 当前支持的能力版本；插件清单里的 `mica.apiVersion` 必须与此一致。 */
export const PLUGIN_API_VERSION = 1;

export type PluginManifest = {
  id: string;
  name: string;
  version: string;
  description: string;
  /**
   * 界面代表插件的图标名。
   *
   * 取值是界面图标名字（kebab-case）：`mascot-<名字>` 取 `mica-config-ui/web/pluginIconAssets.ts`
   * 里的整彩 SVG 资源（官方插件都用这一形态，源文件在 `web/icon-assets/`），其余按
   * `web/pluginIcons.tsx` 的 lucide 线性表解析。空字符串表示由界面用默认图标兜底：
   * 插件页与桌面端的插件菜单都读这一份。
   */
  icon: string;
  author?: string;
  /** HTTPS guide linked directly from the plugin's settings. */
  documentationUrl?: string;
  /** 入口文件，相对插件目录。 */
  main: string;
  /** 随包独立 MCP 模块 mcp.ts，挂载到应用现有端口的 /plugin/<id>/mcp。 */
  mcp?: boolean;
  /** MCP 只在这些会话角色下接入；省略或空数组表示所有角色。 */
  mcpRoles?: string[];
  /** 随包只读 web.ts 模块，挂载到现有端口的 /plugins/<id>/api/<query>。 */
  web?: boolean;
  /** 随包 api.ts 模块，挂载到应用现有端口的 /plugin/<id>/api（任意方法的机读 HTTP 接口）。 */
  api?: boolean;
  /** 除入口与清单外随插件一起分发的资源文件，相对插件目录。 */
  assets: string[];
  /** 必须在之前 setup 的插件 id。 */
  dependencies: string[];
  /** setup 失败是否应中断启动。内置插件通常为 true，用户插件为 false。 */
  required: boolean;
  /** 加载顺序，小的先执行。 */
  priority: number;
  /**
   * 清单声明默认停用：装好之后先不装配，用户在插件页手动启用才生效。
   *
   * 给体积大、要下载运行时资产或涉及敏感能力的插件用——不想要的人什么都不用装、
   * 也不占界面入口。用户启用过一次之后由 `plugins-state.json` 的 `enabled` 记住。
   */
  defaultDisabled?: boolean;
  apiVersion: number;
  /**
   * 插件自己的配置项。声明之后配置页会渲染对应表单，值存在
   * `$MICA_HOME/plugin-settings/<id>.json`，插件经 `ctx.settings.get()` 读。
   */
  settings: PluginSettingField[];
  /**
   * 插件要自己调模型时的声明（起标题、写提交说明）。
   *
   * 四个配置字段已经展开进 `settings`（`group: 'llm'`），这里只留声明本身：页面用它
   * 生成面板标题、说明、是否允许「跟随主配置」，插件用 `ctx.llm` 拿到解析好的配置。
   */
  llm: PluginLlmSpec | null;
  /**
   * 插件运行所需的宿主能力。
   *
   * 以前插件在 setup 里 `if (!ctx.tools) throw`，宿主少给一项就等于插件启动失败，
   * `required` 插件甚至会拖垮整个启动。声明成清单数据后，注册阶段就能比对能力并
   * **跳过**（附原因），故障是配置页上的一条状态，而不是一次崩溃。
   */
  requires: PluginRequirement[];
  /**
   * 插件依赖的桌面端运行条件。声明式数据：宿主负责探测状态，并在插件自己的设置页里
   * 展示「开了没有 / 去哪里开」——插件代码只跑在 app-server 子进程里，探测不到这些。
   */
  desktopChecks: DesktopCheckId[];
  /**
   * 桌面端侧栏入口（清单 `desktop.entry`）。声明了就有一行入口，卡片内容由插件目录里的
   * `desktop.jsx` 渲染；没声明（null）的插件在侧栏里不占位置。
   */
  desktopEntry: PluginDesktopEntry | null;
  /**
   * 桌面端整页视图（清单 `desktop.page`）。声明了点侧栏那一行打开整页而不是卡片，
   * 组件来自插件目录 `desktop.jsx` 的 `Page` 导出。
   */
  desktopPage: PluginDesktopPage | null;
  /**
   * 输入框内的插件控件（清单 `desktop.composer`）。只有随包插件可以提供前端模块，
   * 控件来自插件目录 `desktop.jsx` 的 `Composer` 命名导出；默认不加载。
   */
  desktopComposer: boolean;
  /** 允许受信桌面运行时页面访问本机插件数据（清单 `desktop.clientData`），默认关闭。 */
  desktopClientData: boolean;
  /** 独立桌面浮窗（清单 `desktop.launcher`），只有随包插件可提供模块。 */
  desktopLauncher: PluginDesktopLauncher | null;
  /** Start the bundled launcher.js backend without creating a launcher window. */
  desktopBackground?: boolean;
  /** Allow a bundled background to request a turn in a fresh session. */
  desktopBackgroundSessions?: boolean;
  /**
   * 页面要展示的运行状态字段（清单 `status`）。
   *
   * 只声明「显示什么」，值由插件自己写进 `$MICA_HOME/plugin-data/<id>/data.json`——配置页
   * 不导入插件代码，也不认识任何具体插件，按 key 取值渲染。插件没写过的 key 显示占位。
   */
  status: PluginStatusField[];
  /**
   * 配置页上的动作按钮（清单 `actions`）。声明了就有一排按钮，点下去由插件实现的
   * `ctx.actions` 处理器执行——不需要会话，也不跳去别处。
   */
  actions: PluginActionDeclaration[];
  /**
   * 对话右侧的面板（清单 `desktop.panel`）。声明了就有一块面板，内容由插件经
   * `ctx.desktop.panel()` 给数据、宿主渲染——用户插件也能用，不依赖前端模块。
   */
  desktopPanel: PluginDesktopPanel | null;
  /**
   * 会话右键菜单里的动作项（清单 `desktop.sessionMenu`）。清单只声明「菜单上有哪几行」，
   * 点了做什么由插件经 `ctx.desktop.sessionMenu()` 注册的处理器决定。
   *
   * 声明在清单里是因为右键要同步出菜单：页面从配置页那份插件数据就能列出这些项，
   * 不需要为了「有没有菜单项」冷启动一个 app-server。
   */
  desktopSessionMenu: PluginSessionMenuItem[];
  /**
   * 随插件分发的 skill（清单 `skills`），每条是相对插件目录的路径。
   *
   * 目录里直接有 `SKILL.md` 就是一条 skill；否则把它当容器，扫它下面一层的子目录。
   * 宿主负责读成注册表要的形状，插件不用再写 `ctx.skills.register()`，也不用把正文抄到
   * `$MICA_HOME`：**编辑插件目录里的文件就是编辑 skill**。磁盘上 `~/.mica/skills` 里的
   * 同名 skill 仍然优先（用户覆盖内置那一份的规则不变）。
   */
  skills: string[];
  /**
   * 随插件分发的「角色」（清单 `roles`），每条是相对插件目录的路径（目录或单个 `.md`）。
   *
   * 与 `skills` 同一套读法，区别在注入方式：插件角色是**追加**在通用系统提示词后面
   * （`<role>` 段），不替换 `<system>`。用户改角色就改插件目录里的文件；输入框的角色
   * 切换与 `/role` 都从 `$MICA_HOME/plugin-roles` 的索引里读到它。
   */
  roles: string[];
  /**
   * 输入框 `/` 列表里的条目（清单 `completions`）。
   *
   * 选中只往输入框插一段文本，不执行动作——`/` 本来就是补全，不是命令面板。宿主在**没有
   * 会话宿主**的时候也要能列出来，所以它写在清单里、由扫描清单的一方直接读，不经过插件
   * 运行期注册。
   */
  completions: PluginCompletion[];
};

export type PluginStatusField = {
  /** 状态文件里的键名。 */
  key: string;
  /** 页面上的标签。 */
  label: string;
  /** `link` 渲染成可点开的地址；`text` 就是一行字。 */
  type: PluginStatusType;
  /** 读独立的 documents/status.json，详情可见时自动刷新。 */
  live?: boolean;
};

export const PLUGIN_STATUS_TYPES = ['text', 'link'] as const;
export type PluginStatusType = (typeof PLUGIN_STATUS_TYPES)[number];

/**
 * 宿主可以向插件提供的能力面。取值来自 `PluginContext` 的可选字段，新增能力时两处同步。
 */
export const PLUGIN_REQUIREMENTS = [
  'actions',
  'agent',
  'ask',
  'background',
  'commands',
  'data',
  'desktop',
  'events',
  'git',
  'hooks',
  'historicalSessions',
  'llm',
  'operations',
  'prompt',
  'runtime',
  'session',
  'sessionMenu',
  'sessionSettings',
  'models',
  'sessionState',
  'settings',
  'skills',
  'subagents',
  'tools',
  'ui',
] as const;

export type PluginRequirement = (typeof PLUGIN_REQUIREMENTS)[number];

export function isPluginRequirement(value: unknown): value is PluginRequirement {
  return typeof value === 'string' && (PLUGIN_REQUIREMENTS as readonly string[]).includes(value);
}

export type PluginManifestParseResult = { ok: true; manifest: PluginManifest } | { ok: false; error: string };

const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)*$/;
/** 图标名要进界面图标表查：写错了界面只能回退成默认图标，不如解析阶段就报出来。 */
const PLUGIN_ICON_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * 解析并校验 `plugin.json` 的内容。
 *
 * 清单是插件的唯一身份来源，所以校验从严：字段缺失、id 不合法、入口越界都会得到一条
 * 可读的错误，直接显示在配置页上，而不是等到导入时抛一个栈。
 */
export function parsePluginManifest(input: unknown): PluginManifestParseResult {
  if (!isRecord(input)) return { ok: false, error: 'plugin.json 的根节点必须是对象' };

  const id = readString(input.id)?.trim();
  if (!id) return { ok: false, error: '缺少 id' };
  if (!PLUGIN_ID_PATTERN.test(id)) {
    return { ok: false, error: `id 只能由小写字母、数字、"." "_" "-" 组成，且以字母或数字开头：${id}` };
  }

  const name = readString(input.name)?.trim();
  if (!name) return { ok: false, error: '缺少 name' };

  const rawVersion = readString(input.version)?.trim();
  if (!rawVersion) return { ok: false, error: '缺少 version' };
  if (!VERSION_PATTERN.test(rawVersion)) {
    return { ok: false, error: `version 需要形如 1.0.0：${rawVersion}` };
  }

  const description = readString(input.description)?.trim() ?? '';
  const author = readString(input.author)?.trim() || undefined;
  let documentationUrl: string | undefined;
  if (input.documentationUrl !== undefined) {
    try {
      const url = new URL(String(input.documentationUrl));
      if (url.protocol !== 'https:' || url.username || url.password) throw new Error();
      documentationUrl = url.href;
    } catch {
      return { ok: false, error: 'documentationUrl 必须是 HTTPS 文档地址' };
    }
  }

  const icon = readString(input.icon)?.trim() ?? '';
  if (icon && !PLUGIN_ICON_PATTERN.test(icon)) {
    return { ok: false, error: `icon 只能由小写字母、数字与 "-" 组成：${icon}` };
  }

  const main = (readString(input.main)?.trim() || PLUGIN_ENTRY_CANDIDATES[0]).replace(/^\.\//, '');
  if (!isSafePluginRelativePath(main)) {
    return { ok: false, error: `main 必须是插件目录内的相对路径：${main}` };
  }

  const assets = readStringList(input.assets, 'assets');
  if (!assets.ok) return assets;
  for (const asset of assets.value) {
    if (!isSafePluginRelativePath(asset)) {
      return { ok: false, error: `assets 只能是插件目录内的相对路径：${asset}` };
    }
  }

  if (input.mcp !== undefined && typeof input.mcp !== 'boolean') {
    return { ok: false, error: 'mcp 必须是布尔值' };
  }
  const mcpRoles = readRoleNames(input.mcpRoles, 'mcpRoles');
  if (!mcpRoles.ok) return mcpRoles;
  if (input.web !== undefined && typeof input.web !== 'boolean') {
    return { ok: false, error: 'web 必须是布尔值' };
  }
  if (input.api !== undefined && typeof input.api !== 'boolean') {
    return { ok: false, error: 'api 必须是布尔值' };
  }

  const dependencies = readStringList(input.dependencies, 'dependencies');
  if (!dependencies.ok) return dependencies;

  const apiVersion = readApiVersion(input.mica);
  if (typeof apiVersion === 'string') return { ok: false, error: apiVersion };

  const settings = readSettings(input.settings);
  if (!settings.ok) return settings;

  const llm = readLlm(input.llm);
  if (!llm.ok) return llm;
  // `llm` 声明展开成普通设置字段：存储、校验、按会话覆盖都只有一条路径，
  // 页面则按 `group: 'llm'` 把它们收进同一个面板（带「测试」按钮）。
  const llmFields = llm.value ? pluginLlmSettingFields(llm.value) : [];
  for (const field of llmFields) {
    if (settings.value.some((declared) => declared.key === field.key)) {
      return { ok: false, error: `settings 不能重复声明 llm 的字段：${field.key}` };
    }
  }

  const requires = readRequires(input.requires);
  if (!requires.ok) return requires;

  const desktop = readDesktop(input.desktop, name);
  if (!desktop.ok) return desktop;
  if (id === 'pages' && desktop.value.page?.route !== undefined) {
    return { ok: false, error: '插件 id pages 不能声明自定义页面 route：该前缀由宿主保留' };
  }
  const shortcutSetting = desktop.value.launcher?.shortcutSetting;
  if (shortcutSetting && ![...settings.value, ...llmFields].some((field) => field.key === shortcutSetting)) {
    return {
      ok: false,
      error: `desktop.launcher.shortcutSetting 必须是清单里已声明的设置键：${shortcutSetting}`,
    };
  }

  const status = readStatus(input.status);
  if (!status.ok) return status;

  const actions = readActions(input.actions);
  if (!actions.ok) return actions;

  const skills = readSkillDirs(input.skills);
  if (!skills.ok) return skills;

  const roles = readRolePaths(input.roles);
  if (!roles.ok) return roles;

  const completions = readPluginCompletions(input.completions);
  if (!completions.ok) return completions;

  return {
    ok: true,
    manifest: {
      id,
      name,
      version: rawVersion,
      description,
      icon,
      author,
      ...(documentationUrl ? { documentationUrl } : {}),
      main,
      mcp: input.mcp === true,
      ...(mcpRoles.value.length > 0 ? { mcpRoles: mcpRoles.value } : {}),
      ...(input.web !== undefined ? { web: input.web } : {}),
      ...(input.api !== undefined ? { api: input.api === true } : {}),
      assets: assets.value,
      dependencies: dependencies.value,
      required: input.required === true,
      priority: typeof input.priority === 'number' && Number.isFinite(input.priority) ? input.priority : 0,
      ...(input.defaultDisabled === true ? { defaultDisabled: true } : {}),
      apiVersion,
      settings: [...settings.value, ...llmFields],
      llm: llm.value ?? null,
      requires: requires.value,
      desktopChecks: desktop.value.checks,
      desktopEntry: desktop.value.entry,
      desktopPage: desktop.value.page,
      desktopComposer: desktop.value.composer,
      desktopClientData: desktop.value.clientData,
      desktopLauncher: desktop.value.launcher,
      ...(desktop.value.background ? { desktopBackground: true } : {}),
      ...(desktop.value.backgroundSessions ? { desktopBackgroundSessions: true } : {}),
      status: status.value,
      actions: actions.value,
      desktopPanel: desktop.value.panel,
      desktopSessionMenu: desktop.value.sessionMenu,
      skills: skills.value,
      roles: roles.value,
      completions: completions.value,
    },
  };
}

function readRolePaths(input: unknown): { ok: true; value: string[] } | { ok: false; error: string } {
  return readBundlePaths(input, 'roles');
}

function readRoleNames(input: unknown, field: string): { ok: true; value: string[] } | { ok: false; error: string } {
  if (input === undefined) return { ok: true, value: [] };
  if (!Array.isArray(input)) return { ok: false, error: `${field} 必须是数组` };
  const roles: string[] = [];
  for (const item of input) {
    if (typeof item !== 'string' || !item.trim()) return { ok: false, error: `${field} 里只能放非空角色名` };
    const role = item.trim();
    if (!roles.includes(role)) roles.push(role);
  }
  return { ok: true, value: roles };
}

function readSkillDirs(input: unknown): { ok: true; value: string[] } | { ok: false; error: string } {
  return readBundlePaths(input, 'skills');
}

/**
 * `skills` / `roles`：随插件分发的正文目录。
 *
 * 只收相对路径：绝对路径能让一份插件指向机器上任意目录，`..` 则能爬出插件目录——两者都
 * 让「这个插件带了什么」变得不可读，而 `plugin.json` 存在的意义正是这一点。
 */
function readBundlePaths(
  input: unknown,
  field: 'skills' | 'roles',
): { ok: true; value: string[] } | { ok: false; error: string } {
  if (input === undefined) return { ok: true, value: [] };
  if (!Array.isArray(input)) return { ok: false, error: `${field} 必须是数组` };
  const dirs: string[] = [];
  for (const entry of input) {
    if (typeof entry !== 'string' || !entry.trim()) {
      return { ok: false, error: `${field} 里的每一项都必须是非空字符串` };
    }
    const value = entry.trim();
    // 与 `main` / `assets` 共用同一份越界判定：绝对路径、UNC（`\\host\share`）、`..`
    // 都在解析阶段挡掉，而不是等到读目录时才在磁盘上乱走。
    if (!isSafePluginRelativePath(value)) {
      // 两种越界给各自的说法：写成一句话，用户分不清是写成了绝对路径，还是爬出了目录。
      const error = value.split(/[\\/]/).includes('..')
        ? `${field} 不能指向插件目录之外：${value}`
        : `${field} 只能是插件目录内的相对路径：${value}`;
      return { ok: false, error };
    }
    if (!dirs.includes(value)) dirs.push(value);
  }
  return { ok: true, value: dirs };
}

/**
 * `llm` 声明：插件要一个模型接口，字段由 `pluginLlmSettingFields` 统一生成。
 *
 * 校验从严与 settings 一致——面板完全按这份声明显示，写错的字段会让页面渲染出一个
 * 不可用的表单，不如在加载阶段就报错。
 */
function readLlm(input: unknown): { ok: true; value: PluginLlmSpec | null } | { ok: false; error: string } {
  if (input === undefined) return { ok: true, value: null };
  if (!isRecord(input)) return { ok: false, error: 'llm 必须是对象' };

  for (const key of ['label', 'description', 'modelPlaceholder', 'baseUrlPlaceholder'] as const) {
    const value = input[key];
    if (value !== undefined && typeof value !== 'string') {
      return { ok: false, error: `llm.${key} 必须是字符串` };
    }
  }
  for (const key of ['required', 'reuseByDefault'] as const) {
    if (input[key] !== undefined && typeof input[key] !== 'boolean') {
      return { ok: false, error: `llm.${key} 必须是布尔值` };
    }
  }

  return {
    ok: true,
    value: {
      label: typeof input.label === 'string' && input.label.trim() ? input.label.trim() : undefined,
      description:
        typeof input.description === 'string' && input.description.trim() ? input.description.trim() : undefined,
      // 三态：没写 = 跟随内核默认（复用会话模型），写 false 才是「先用自己的接口」。
      // 归一成布尔会把「没表态」变成「明确关」，默认值就此失效。
      reuseByDefault: typeof input.reuseByDefault === 'boolean' ? input.reuseByDefault : undefined,
      modelPlaceholder:
        typeof input.modelPlaceholder === 'string' && input.modelPlaceholder.trim()
          ? input.modelPlaceholder.trim()
          : undefined,
      baseUrlPlaceholder:
        typeof input.baseUrlPlaceholder === 'string' && input.baseUrlPlaceholder.trim()
          ? input.baseUrlPlaceholder.trim()
          : undefined,
      required: input.required === true,
    },
  };
}

/**
 * `desktop` 段：运行条件（`checks`）与侧栏入口（`entry`）。
 *
 * 校验从严的理由与设置项一致：设置页与侧栏完全按这份声明显示，检查项 id 写错就等于
 * 永远显示不出一行状态——用户在配置页看到一条可读的错误，比看到一个缺项的面板强。
 */
function readDesktop(
  input: unknown,
  pluginName: string,
):
  | {
      ok: true;
      value: {
        checks: DesktopCheckId[];
        entry: PluginDesktopEntry | null;
        page: PluginDesktopPage | null;
        composer: boolean;
        clientData: boolean;
        background?: boolean;
        backgroundSessions?: boolean;
        launcher: PluginDesktopLauncher | null;
        panel: PluginDesktopPanel | null;
        sessionMenu: PluginSessionMenuItem[];
      };
    }
  | { ok: false; error: string } {
  if (input === undefined) {
    return {
      ok: true,
      value: {
        checks: [],
        entry: null,
        page: null,
        composer: false,
        clientData: false,
        launcher: null,
        panel: null,
        sessionMenu: [],
      },
    };
  }
  if (!isRecord(input)) return { ok: false, error: 'desktop 必须是对象' };
  if (input.background !== undefined && typeof input.background !== 'boolean') {
    return { ok: false, error: 'desktop.background 必须是布尔值' };
  }
  if (input.backgroundSessions !== undefined && typeof input.backgroundSessions !== 'boolean') {
    return { ok: false, error: 'desktop.backgroundSessions 必须是布尔值' };
  }
  const background = input.background === true;
  const backgroundSessions = input.backgroundSessions === true;
  if (backgroundSessions && !background) {
    return { ok: false, error: 'desktop.backgroundSessions 需要声明 desktop.background: true' };
  }

  if (input.composer !== undefined && typeof input.composer !== 'boolean') {
    return { ok: false, error: 'desktop.composer 必须是布尔值' };
  }
  const composer = input.composer === true;
  if (input.clientData !== undefined && typeof input.clientData !== 'boolean') {
    return { ok: false, error: 'desktop.clientData 必须是布尔值' };
  }
  const clientData = input.clientData === true;
  const launcher = readDesktopLauncher(input.launcher);
  if (!launcher.ok) return launcher;

  const rawChecks = input.checks;
  const checks: DesktopCheckId[] = [];
  if (rawChecks !== undefined) {
    if (!Array.isArray(rawChecks)) return { ok: false, error: 'desktop.checks 必须是数组' };
    for (const check of rawChecks) {
      if (!isDesktopCheckId(check)) {
        return { ok: false, error: `desktop.checks 里有未知检查项：${String(check)}` };
      }
      if (!checks.includes(check)) checks.push(check);
    }
  }

  const panel = readDesktopPanel(input.panel, pluginName);
  if (!panel.ok) return panel;
  const sessionMenu = readSessionMenu(input.sessionMenu);
  if (!sessionMenu.ok) return sessionMenu;
  const rawEntry = input.entry;
  if (rawEntry === undefined) {
    const page = readDesktopPage(input.page, pluginName);
    if (!page.ok) return page;
    const pageShortcut = openPageShortcutError(panel.value, page.value);
    if (pageShortcut) return { ok: false, error: pageShortcut };
    return {
      ok: true,
      value: {
        checks,
        entry: null,
        page: page.value,
        composer,
        clientData,
        background,
        backgroundSessions,
        launcher: launcher.value,
        panel: panel.value,
        sessionMenu: sessionMenu.value,
      },
    };
  }
  if (!isRecord(rawEntry)) return { ok: false, error: 'desktop.entry 必须是对象' };
  const rawLabel = rawEntry.label;
  if (rawLabel !== undefined && typeof rawLabel !== 'string') {
    return { ok: false, error: 'desktop.entry.label 必须是字符串' };
  }
  // 侧栏那一行只有一行的宽度：文案留空的退化成语义（用插件名）而不是画一行空白。
  const label = typeof rawLabel === 'string' && rawLabel.trim() ? rawLabel.trim() : pluginName;
  const rawPlacement = rawEntry.placement;
  if (rawPlacement !== undefined && !isPluginEntryPlacement(rawPlacement)) {
    return {
      ok: false,
      error: `desktop.entry.placement 只能是 ${PLUGIN_ENTRY_PLACEMENTS.join(' / ')}`,
    };
  }
  const placement: PluginEntryPlacement = isPluginEntryPlacement(rawPlacement) ? rawPlacement : 'sidebar';
  const rawPosition = rawEntry.position;
  if (rawPosition !== undefined && !isPluginEntryPosition(rawPosition)) {
    return {
      ok: false,
      error: `desktop.entry.position 只能是 ${PLUGIN_ENTRY_POSITIONS.join(' / ')}`,
    };
  }
  const position: PluginEntryPosition = isPluginEntryPosition(rawPosition) ? rawPosition : 'default';
  const page = readDesktopPage(input.page, label);
  if (!page.ok) return page;
  const pageShortcut = openPageShortcutError(panel.value, page.value);
  if (pageShortcut) return { ok: false, error: pageShortcut };
  return {
    ok: true,
    value: {
      checks,
      entry: { label, placement, ...(position === 'top' ? { position } : {}) },
      page: page.value,
      composer,
      clientData,
      background,
      backgroundSessions,
      launcher: launcher.value,
      panel: panel.value,
      sessionMenu: sessionMenu.value,
    },
  };
}

/**
 * `openPage` 按钮必须有页面可开。
 *
 * 没写 `desktop.page` 时宿主打开的是「这个插件没有整页」，按钮点了毫无反应；与其让用户
 * 对着一个永远没动静的按钮，不如在清单里报错。
 */
function openPageShortcutError(
  panel: PluginDesktopPanel | null,
  page: PluginDesktopPage | null,
): string {
  if (page) return '';
  const opened = (panel?.shortcuts ?? []).filter((shortcut) => shortcut.openPage);
  return opened.length > 0
    ? `desktop.panel.shortcuts「${opened[0].label}」声明了 openPage，但没有 desktop.page 可打开`
    : '';
}

/**
 * `desktop.page`：把入口做成整页而不是悬停卡片。
 *
 * 标题与可选地址来自清单；页面长什么样是插件的事。
 * `true` 是最常见的写法，等价于「标题取侧栏那一行」；没有侧栏入口时取插件名。
 */
function readDesktopPage(
  input: unknown,
  entryLabel: string,
): { ok: true; value: PluginDesktopPage | null } | { ok: false; error: string } {
  if (input === undefined) return { ok: true, value: null };
  if (typeof input === 'boolean') {
    return input ? { ok: true, value: { title: entryLabel } } : { ok: true, value: null };
  }
  if (!isRecord(input)) return { ok: false, error: 'desktop.page 必须是对象或 true' };
  const rawTitle = input.title;
  if (rawTitle !== undefined && typeof rawTitle !== 'string') {
    return { ok: false, error: 'desktop.page.title 必须是字符串' };
  }
  const title = typeof rawTitle === 'string' && rawTitle.trim() ? rawTitle.trim() : entryLabel;
  if (input.route !== undefined && !isPluginPageRoute(input.route)) {
    return { ok: false, error: 'desktop.page.route 必须为 1–64 位字母数字、下划线或短横线，不能是 api / pages' };
  }
  // 静态页面目录：只收插件目录里的一个路径段。多段 / `..` / 绝对路径都会让页面托管
  // 变成任意目录浏览，所以在清单这一层就拒绝，而不是等运行时去判断。
  if (input.static !== undefined) {
    const raw = input.static;
    if (typeof raw !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(raw.trim())) {
      return { ok: false, error: 'desktop.page.static 必须是插件目录里的一个目录名' };
    }
  }
  return {
    ok: true,
    value: {
      title,
      ...(input.route !== undefined ? { route: input.route } : {}),
      ...(typeof input.static === 'string' ? { static: input.static.trim() } : {}),
    },
  };
}

/** Launcher 必须声明标题；尺寸只接受有限数字，再限制到宿主支持的窗口范围。 */
function readDesktopLauncher(
  input: unknown,
): { ok: true; value: PluginDesktopLauncher | null } | { ok: false; error: string } {
  if (input === undefined) return { ok: true, value: null };
  if (!isRecord(input)) return { ok: false, error: 'desktop.launcher 必须是对象' };
  if (typeof input.title !== 'string' || !input.title.trim()) {
    return { ok: false, error: 'desktop.launcher.title 必须是非空字符串' };
  }
  if (input.shortcut !== undefined && (typeof input.shortcut !== 'string' || !input.shortcut.trim())) {
    return { ok: false, error: 'desktop.launcher.shortcut 必须是非空字符串' };
  }
  if (input.background !== undefined && typeof input.background !== 'boolean') {
    return { ok: false, error: 'desktop.launcher.background 必须是布尔值' };
  }
  if (input.focusOnShow !== undefined && typeof input.focusOnShow !== 'boolean') {
    return { ok: false, error: 'desktop.launcher.focusOnShow 必须是布尔值' };
  }
  if (
    input.shortcutSetting !== undefined &&
    (typeof input.shortcutSetting !== 'string' || !input.shortcutSetting.trim())
  ) {
    return { ok: false, error: 'desktop.launcher.shortcutSetting 必须是非空字符串' };
  }
  for (const key of ['width', 'height'] as const) {
    if (input[key] !== undefined && (typeof input[key] !== 'number' || !Number.isFinite(input[key]))) {
      return { ok: false, error: `desktop.launcher.${key} 必须是有限数字` };
    }
  }
  if (
    input.webContent !== undefined &&
    (!isRecord(input.webContent) ||
      !Number.isInteger(input.webContent.top) ||
      (input.webContent.top as number) < 0 ||
      (input.webContent.top as number) > 512)
  ) {
    return { ok: false, error: 'desktop.launcher.webContent.top 必须是 0–512 的整数' };
  }
  return {
    ok: true,
    value: {
      title: input.title.trim(),
      shortcut: typeof input.shortcut === 'string' ? input.shortcut.trim() : 'Alt+Space',
      width: typeof input.width === 'number' ? Math.min(1000, Math.max(400, input.width)) : 720,
      height: typeof input.height === 'number' ? Math.min(800, Math.max(160, input.height)) : 480,
      background: input.background === true,
      focusOnShow: input.focusOnShow !== false,
      ...(typeof input.shortcutSetting === 'string' ? { shortcutSetting: input.shortcutSetting.trim() } : {}),
      ...(isRecord(input.webContent) ? { webContent: { top: input.webContent.top as number } } : {}),
    },
  };
}

/**
 * `desktop.sessionMenu`：会话右键菜单里的动作项。
 *
 * 每项必须有文案与动作 id——只给文案的菜单项点了没反应，只给 id 的在菜单上看不出来，
 * 两种都是清单错误。动作 id 在同一插件里必须唯一，否则两个菜单项会跑到同一个分支。
 *
 * `position` 决定这一行摆在哪：`top` 是菜单最上方，省略（或 `bottom`）排在宿主自己的项
 * 之后、删除之前。只认这两个值，写别的一律当清单错误——静默落到默认位置会让插件作者
 * 以为它生效了。
 *
 * `icon` 与清单顶层的 `icon` 同一个字符集（界面图标表里的 kebab-case 名称），但按行生效：
 * 一个插件有好几项时，共用插件图标就分不出哪一行是哪件事。不认识的名称不算清单错误——
 * 图标表是界面约定、会演进，页面回落到插件图标即可。
 *
 * `surface` 限定这一行出现在哪一处右键菜单（侧栏会话行 / 主会话区），省略是两处都出；
 * 与 `position` 一样只认枚举值，写别的当清单错误。
 */
function readSessionMenu(input: unknown): { ok: true; value: PluginSessionMenuItem[] } | { ok: false; error: string } {
  if (input === undefined) return { ok: true, value: [] };
  if (!Array.isArray(input)) return { ok: false, error: 'desktop.sessionMenu 必须是数组' };
  const items: PluginSessionMenuItem[] = [];
  for (const entry of input) {
    if (!isRecord(entry)) return { ok: false, error: 'desktop.sessionMenu 的每一项必须是对象' };
    const label = readString(entry.label)?.trim();
    const action = readString(entry.action)?.trim();
    if (!label) return { ok: false, error: 'desktop.sessionMenu 项缺少 label' };
    if (!action) return { ok: false, error: `desktop.sessionMenu「${label}」缺少 action` };
    if (items.some((item) => item.action === action)) {
      return { ok: false, error: `desktop.sessionMenu 有重复的 action：${action}` };
    }
    let icon = '';
    if (entry.icon !== undefined) {
      const value = readString(entry.icon);
      if (value === undefined) {
        return { ok: false, error: `desktop.sessionMenu「${label}」的 icon 必须是字符串` };
      }
      // 空字符串与顶层 `icon` 一致：等于没写，回落到插件图标。
      icon = value.trim();
      if (icon && !PLUGIN_ICON_PATTERN.test(icon)) {
        return { ok: false, error: `desktop.sessionMenu「${label}」的 icon 只能由小写字母、数字与 "-" 组成` };
      }
    }
    let position: 'top' | 'bottom' | undefined;
    if (entry.position !== undefined) {
      const value = readString(entry.position)?.trim();
      if (value !== 'top' && value !== 'bottom') {
        return { ok: false, error: `desktop.sessionMenu「${label}」的 position 只能是 top 或 bottom` };
      }
      position = value;
    }
    let surface: 'sidebar' | 'chat' | undefined;
    if (entry.surface !== undefined) {
      const value = readString(entry.surface)?.trim();
      if (value !== 'sidebar' && value !== 'chat') {
        return { ok: false, error: `desktop.sessionMenu「${label}」的 surface 只能是 sidebar 或 chat` };
      }
      surface = value;
    }
    items.push({
      label,
      action,
      ...(icon ? { icon } : {}),
      ...(position ? { position } : {}),
      ...(surface ? { surface } : {}),
    });
  }
  return { ok: true, value: items };
}

/**
 * `desktop.panel`：对话右侧那块面板。
 *
 * `roles` 是显示条件——只有这些角色下的会话才出现。写成字符串数组是因为角色名就是
 * `$MICA_HOME/role/<name>.md` 的文件名，插件与用户看到的是同一个值。
 */
function readDesktopPanel(
  input: unknown,
  pluginName: string,
): { ok: true; value: PluginDesktopPanel | null } | { ok: false; error: string } {
  if (input === undefined) return { ok: true, value: null };
  if (typeof input === 'boolean') {
    // `"panel": true` 是最常见的写法，语义就是「一块面板，任何角色都显示」。
    return input
      ? {
          ok: true,
          value: {
            label: pluginName,
            roles: [],
            menu: true,
            display: 'drawer',
            status: false,
            plan: false,
            submenu: false,
            tag: false,
            planTrigger: true,
            dynamicShortcuts: false,
            shortcuts: [],
          },
        }
      : { ok: true, value: null };
  }
  if (!isRecord(input)) return { ok: false, error: 'desktop.panel 必须是对象或 true' };
  const rawLabel = input.label;
  if (rawLabel !== undefined && typeof rawLabel !== 'string') {
    return { ok: false, error: 'desktop.panel.label 必须是字符串' };
  }
  const rawRoles = input.roles;
  const roles: string[] = [];
  if (rawRoles !== undefined) {
    if (!Array.isArray(rawRoles)) return { ok: false, error: 'desktop.panel.roles 必须是数组' };
    for (const role of rawRoles) {
      if (typeof role !== 'string' || !role.trim()) {
        return { ok: false, error: 'desktop.panel.roles 里只能放角色名' };
      }
      if (!roles.includes(role.trim())) roles.push(role.trim());
    }
  }
  const label = typeof rawLabel === 'string' && rawLabel.trim() ? rawLabel.trim() : pluginName;
  const display = readPanelDisplay(input.display);
  if (!display.ok) return display;
  const open = input.open;
  if (open !== undefined && !isValidPluginPanelShortcutId(open)) {
    return {
      ok: false,
      error: 'desktop.panel.open 必须是动作 id（1–64 位小写字母、数字、点、下划线或短横线，且以字母或数字开头）',
    };
  }
  if (input.status !== undefined && typeof input.status !== 'boolean') {
    return { ok: false, error: 'desktop.panel.status 必须是布尔值' };
  }
  if (input.plan !== undefined && typeof input.plan !== 'boolean') {
    return { ok: false, error: 'desktop.panel.plan 必须是布尔值' };
  }
  if (input.submenu !== undefined && typeof input.submenu !== 'boolean') {
    return { ok: false, error: 'desktop.panel.submenu 必须是布尔值' };
  }
  if (input.tag !== undefined && typeof input.tag !== 'boolean') {
    return { ok: false, error: 'desktop.panel.tag 必须是布尔值' };
  }
  if (input.planTrigger !== undefined && typeof input.planTrigger !== 'boolean') {
    return { ok: false, error: 'desktop.panel.planTrigger 必须是布尔值' };
  }
  if (input.menu !== undefined && typeof input.menu !== 'boolean') {
    return { ok: false, error: 'desktop.panel.menu 必须是布尔值' };
  }
  if (input.dynamicShortcuts !== undefined && typeof input.dynamicShortcuts !== 'boolean') {
    return { ok: false, error: 'desktop.panel.dynamicShortcuts 必须是布尔值' };
  }
  const shortcuts = readPanelShortcuts(input.shortcuts);
  if (!shortcuts.ok) return shortcuts;
  return {
    ok: true,
    value: {
      label,
      roles,
      ...(typeof open === 'string' ? { open } : {}),
      display: display.value,
      status: input.status === true,
      plan: input.plan === true,
      submenu: input.submenu === true,
      tag: input.tag === true,
      planTrigger: input.planTrigger !== false,
      menu: input.menu !== false,
      dynamicShortcuts: input.dynamicShortcuts === true,
      shortcuts: shortcuts.value,
    },
  };
}

/** `desktop.panel.display`：不写默认抽屉，写错直接拒绝（猜一个会画成另一种形态）。 */
function readPanelDisplay(input: unknown): { ok: true; value: PluginPanelDisplay } | { ok: false; error: string } {
  if (input === undefined) return { ok: true, value: 'drawer' };
  if (typeof input !== 'string' || !PLUGIN_PANEL_DISPLAYS.includes(input as PluginPanelDisplay)) {
    return {
      ok: false,
      error: `desktop.panel.display 只能是 ${PLUGIN_PANEL_DISPLAYS.join(' / ')}`,
    };
  }
  return { ok: true, value: input as PluginPanelDisplay };
}

/**
 * `desktop.panel.shortcuts`：输入框上方那排按钮。
 *
 * 每个按钮是 `action` / `section` / `items`（静态菜单）/ `menu`（条目来自视图）之一。
 * 只给标签的按钮在页面上点不动，所以这种清单错误直接拒绝。
 */
function readPanelShortcuts(input: unknown): { ok: true; value: PluginPanelShortcut[] } | { ok: false; error: string } {
  if (input === undefined) return { ok: true, value: [] };
  if (!Array.isArray(input)) return { ok: false, error: 'desktop.panel.shortcuts 必须是数组' };
  const shortcuts: PluginPanelShortcut[] = [];
  const ids = new Set<string>();
  for (const entry of input) {
    if (!isRecord(entry)) return { ok: false, error: 'desktop.panel.shortcuts 的每一项必须是对象' };
    const label = readString(entry.label)?.trim();
    if (!label) return { ok: false, error: 'desktop.panel.shortcuts 项缺少 label' };
    const id = entry.id;
    if (id !== undefined && !isValidPluginPanelShortcutId(id)) {
      return {
        ok: false,
        error: `desktop.panel.shortcuts「${label}」的 id 必须为 1–64 位小写字母、数字、点、下划线或短横线，且以字母或数字开头`,
      };
    }
    if (typeof id === 'string') {
      if (ids.has(id)) return { ok: false, error: `desktop.panel.shortcuts 的 id 重复：${id}` };
      ids.add(id);
    }
    const action = readString(entry.action)?.trim();
    const section = readString(entry.section)?.trim();
    const menu = readString(entry.menu)?.trim();
    const items = readShortcutItems(entry.items, label);
    if (!items.ok) return items;
    // `openPage` 只认 `true`：写成 `false` 等于没写，写在别的形态旁边就是清单错误
    // （宿主不知道该开页面还是跑动作）。
    if (entry.openPage !== undefined && typeof entry.openPage !== 'boolean') {
      return {
        ok: false,
        error: `desktop.panel.shortcuts「${label}」的 openPage 必须是布尔值`,
      };
    }
    const openPage = entry.openPage === true;
    // `menu` 只决定悬停看到什么，`section` / `action` 决定点击做什么，所以这两个可以并存：
    // 「设置」这类按钮点开面板改配置，悬停时想先看一眼现在写了什么。其余组合仍然是错的。
    const kinds = [action, section, menu, items.value, openPage].filter(Boolean).length;
    if (kinds === 0) {
      return {
        ok: false,
        error: `desktop.panel.shortcuts「${label}」需要 action、section、items、menu 或 openPage`,
      };
    }
    const coexists = Boolean(menu && section && !action && !items.value);
    if (kinds > 1 && !coexists) {
      return {
        ok: false,
        error: `desktop.panel.shortcuts「${label}」只能给 action、section、items、menu、openPage 中的一种（menu 可额外配 section）`,
      };
    }
    const style = shortcutStyleOf(entry.style);
    shortcuts.push({
      label,
      ...(typeof id === 'string' ? { id } : {}),
      ...(action ? { action } : {}),
      ...(section ? { section } : {}),
      ...(menu ? { menu } : {}),
      ...(items.value ? { items: items.value } : {}),
      ...(openPage ? { openPage: true } : {}),
      ...(style ? { style } : {}),
    });
  }
  return { ok: true, value: shortcuts };
}

/** 静态菜单条目：每项都是 action 或 section，二者必居其一。 */
function readShortcutItems(
  input: unknown,
  parent: string,
): { ok: true; value?: PluginPanelShortcutItem[] } | { ok: false; error: string } {
  if (input === undefined) return { ok: true };
  if (!Array.isArray(input) || input.length === 0) {
    return { ok: false, error: `desktop.panel.shortcuts「${parent}」的 items 必须是非空数组` };
  }
  const items: PluginPanelShortcutItem[] = [];
  for (const entry of input) {
    if (!isRecord(entry)) {
      return { ok: false, error: `desktop.panel.shortcuts「${parent}」的 items 项必须是对象` };
    }
    const label = readString(entry.label)?.trim();
    if (!label) {
      return { ok: false, error: `desktop.panel.shortcuts「${parent}」的 items 项缺少 label` };
    }
    const action = readString(entry.action)?.trim();
    const section = readString(entry.section)?.trim();
    if (!action === !section) {
      return {
        ok: false,
        error: `desktop.panel.shortcuts「${parent}」的 items「${label}」需要且只能给 action 或 section`,
      };
    }
    items.push({ label, ...(action ? { action } : {}), ...(section ? { section } : {}) });
  }
  return { ok: true, value: items };
}

/**
 * 运行状态字段声明（清单 `status`）。
 *
 * 只声明「页面上哪几行、叫什么、能不能点」，值由插件自己写进
 * `$MICA_HOME/plugin-data/<id>/data.json`——宿主管不到插件的运行态，也不该替它编造。
 */
function readStatus(input: unknown): { ok: true; value: PluginStatusField[] } | { ok: false; error: string } {
  if (input === undefined) return { ok: true, value: [] };
  if (!Array.isArray(input)) return { ok: false, error: 'status 必须是数组' };

  const fields: PluginStatusField[] = [];
  const seen = new Set<string>();
  for (const raw of input) {
    if (!isRecord(raw)) return { ok: false, error: 'status 的每一项必须是对象' };
    const key = typeof raw.key === 'string' ? raw.key.trim() : '';
    if (!key) return { ok: false, error: 'status 缺少 key' };
    if (seen.has(key)) return { ok: false, error: `status 的 key 重复：${key}` };
    seen.add(key);
    if (typeof raw.label !== 'string' || !raw.label.trim()) {
      return { ok: false, error: `status.${key} 缺少 label` };
    }
    const type = raw.type ?? 'text';
    if (type !== 'text' && type !== 'link') {
      return { ok: false, error: `status.${key} 的 type 只能是 text 或 link` };
    }
    if (raw.live !== undefined && typeof raw.live !== 'boolean') {
      return { ok: false, error: `status.${key} 的 live 必须是布尔值` };
    }
    fields.push({ key, label: raw.label.trim(), type, ...(raw.live === true ? { live: true } : {}) });
  }
  return { ok: true, value: fields };
}

/**
 * 配置页动作（清单 `actions`）。
 *
 * 只声明按钮长什么样：实现由插件在 `setup` 里经 `ctx.actions.register(key, handler)` 提供。
 * key 必须唯一——页面按 key 找处理器，重复的 key 会让一个按钮永远没反应。
 */
function readActions(input: unknown): { ok: true; value: PluginActionDeclaration[] } | { ok: false; error: string } {
  if (input === undefined) return { ok: true, value: [] };
  if (!Array.isArray(input)) return { ok: false, error: 'actions 必须是数组' };

  const actions: PluginActionDeclaration[] = [];
  const seen = new Set<string>();
  for (const raw of input) {
    if (!isRecord(raw)) return { ok: false, error: 'actions 的每一项必须是对象' };
    const key = typeof raw.key === 'string' ? raw.key.trim() : '';
    if (!key) return { ok: false, error: 'actions 缺少 key' };
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(key)) {
      return { ok: false, error: `actions 的 key 只能用小写字母、数字、点、下划线与短横线：${key}` };
    }
    if (seen.has(key)) return { ok: false, error: `actions 的 key 重复：${key}` };
    seen.add(key);
    if (typeof raw.label !== 'string' || !raw.label.trim()) {
      return { ok: false, error: `actions.${key} 缺少 label` };
    }
    const tone = raw.tone ?? 'neutral';
    if (!PLUGIN_ACTION_TONES.includes(tone as PluginActionTone)) {
      return {
        ok: false,
        error: `actions.${key} 的 tone 只能是 ${PLUGIN_ACTION_TONES.join(' / ')}`,
      };
    }
    const description = typeof raw.description === 'string' ? raw.description.trim() : '';
    if (raw.requiresSavedSettings !== undefined && typeof raw.requiresSavedSettings !== 'boolean') {
      return { ok: false, error: `actions.${key} 的 requiresSavedSettings 必须是布尔值` };
    }
    if (raw.onSave !== undefined && typeof raw.onSave !== 'boolean') {
      return { ok: false, error: `actions.${key} 的 onSave 必须是布尔值` };
    }
    actions.push({
      key,
      label: raw.label.trim(),
      description,
      tone: tone as PluginActionTone,
      ...(raw.requiresSavedSettings === true ? { requiresSavedSettings: true } : {}),
      ...(raw.onSave === true ? { onSave: true } : {}),
    });
  }
  return { ok: true, value: actions };
}

/**
 * 设置字段声明。
 *
 * 校验从严的理由与清单其余部分一样：页面完全按这份声明渲染表单，key 写错、类型不认识
 * 都会让用户填了也不生效，所以在解析阶段就报出来。
 */
function readSettings(input: unknown): { ok: true; value: PluginSettingField[] } | { ok: false; error: string } {
  if (input === undefined) return { ok: true, value: [] };
  if (!Array.isArray(input)) return { ok: false, error: 'settings 必须是数组' };

  const fields: PluginSettingField[] = [];
  const seen = new Set<string>();
  for (const entry of input) {
    if (!isRecord(entry)) return { ok: false, error: 'settings 的每一项必须是对象' };
    const key = readString(entry.key)?.trim();
    if (!key) return { ok: false, error: 'settings 项缺少 key' };
    if (!isValidPluginSettingKey(key)) {
      return { ok: false, error: `settings.key 只能由字母、数字、"_" 组成，且以字母开头：${key}` };
    }
    if (seen.has(key)) return { ok: false, error: `settings.key 重复：${key}` };
    seen.add(key);

    const label = readString(entry.label)?.trim();
    if (!label) return { ok: false, error: `settings.${key} 缺少 label` };
    if (!isPluginSettingType(entry.type)) {
      return { ok: false, error: `settings.${key} 的 type 不受支持：${String(entry.type)}` };
    }

    // select 的候选项可以静态写死（options），也可以交给插件动作动态给（optionsAction）。
    const optionsAction = readString(entry.optionsAction)?.trim() || undefined;
    const options = entry.type === 'select' && !optionsAction ? readSettingOptions(entry.options, key) : undefined;
    if (options && !options.ok) return options;
    if (entry.type !== 'select' && optionsAction) {
      return { ok: false, error: `settings.${key} 只有 select 能用 optionsAction` };
    }

    const format = readFormat(entry.format, key);
    if (!format.ok) return format;
    const defaultValue = readString(entry.default) ?? undefined;
    const defaultProblem = validateDefault(entry.type, defaultValue, options?.value, key);
    if (defaultProblem) return { ok: false, error: defaultProblem };

    fields.push({
      key,
      label,
      type: entry.type,
      description: readString(entry.description)?.trim() || undefined,
      placeholder: readString(entry.placeholder)?.trim() || undefined,
      options: options?.value,
      optionsAction,
      createAction: optionsAction ? readString(entry.createAction)?.trim() || undefined : undefined,
      createLabel: optionsAction ? readString(entry.createLabel)?.trim() || undefined : undefined,
      default: defaultValue,
      required: entry.required === true ? true : undefined,
      format: format.value,
      min: readFiniteNumber(entry.min),
      max: readFiniteNumber(entry.max),
      step: readFiniteNumber(entry.step),
      unit: readString(entry.unit)?.trim() || undefined,
      pattern: readString(entry.pattern)?.trim() || undefined,
      patternMessage: readString(entry.patternMessage)?.trim() || undefined,
      perSession: entry.perSession === true ? true : undefined,
    });
  }
  return { ok: true, value: fields };
}

function readSettingOptions(
  input: unknown,
  key: string,
): { ok: true; value: PluginSettingOption[] } | { ok: false; error: string } {
  if (!Array.isArray(input) || input.length === 0) {
    return { ok: false, error: `settings.${key} 是 select，必须声明 options` };
  }
  const options: PluginSettingOption[] = [];
  for (const entry of input) {
    if (!isRecord(entry)) return { ok: false, error: `settings.${key}.options 的每一项必须是对象` };
    const value = readString(entry.value)?.trim();
    if (!value) return { ok: false, error: `settings.${key}.options 缺少 value` };
    options.push({ value, label: readString(entry.label)?.trim() || value });
  }
  return { ok: true, value: options };
}

/** `format` 只认这两个值：写错的话页面会按「没有约束」渲染，等于悄悄放宽校验。 */
function readFormat(
  input: unknown,
  key: string,
): { ok: true; value: PluginSettingField['format'] } | { ok: false; error: string } {
  if (input === undefined) return { ok: true, value: undefined };
  if (input === 'url' || input === 'number') return { ok: true, value: input };
  return { ok: false, error: `settings.${key}.format 只能是 url 或 number：${String(input)}` };
}

function readFiniteNumber(input: unknown): number | undefined {
  return typeof input === 'number' && Number.isFinite(input) ? input : undefined;
}

/**
 * 默认值也要能通过同一套校验，否则「清空字段」会把一个非法默认值写进配置，
 * 而用户什么都没做。
 */
function validateDefault(
  type: PluginSettingType,
  value: string | undefined,
  options: PluginSettingOption[] | undefined,
  key: string,
): string | null {
  if (value === undefined || value === '') return null;
  if (type === 'select' && options && !options.some((option) => option.value === value)) {
    return `settings.${key}.default 不在 options 里：${value}`;
  }
  if (type === 'number' && !Number.isFinite(Number(value))) {
    return `settings.${key}.default 必须是数字：${value}`;
  }
  if (type === 'switch' && value !== 'true' && value !== 'false') {
    return `settings.${key}.default 只能是 true / false：${value}`;
  }
  return null;
}

function readRequires(input: unknown): { ok: true; value: PluginRequirement[] } | { ok: false; error: string } {
  if (input === undefined) return { ok: true, value: [] };
  if (!Array.isArray(input)) return { ok: false, error: 'requires 必须是数组' };
  const values: PluginRequirement[] = [];
  for (const entry of input) {
    if (!isPluginRequirement(entry)) {
      return {
        ok: false,
        error: `requires 里有未知能力：${String(entry)}（可用：${PLUGIN_REQUIREMENTS.join(' / ')}）`,
      };
    }
    if (!values.includes(entry)) values.push(entry);
  }
  return { ok: true, value: values };
}

/**
 * 插件目录内的相对路径：不能是绝对路径，也不能靠 `..` 跳出插件目录。
 *
 * 加载器会按清单里的 `main` / `assets` 读文件，越界路径等于让清单决定去读插件目录之外的
 * 内容；这里在解析阶段就挡掉，而不是在读取时再判断。
 */
export function isSafePluginRelativePath(value: string): boolean {
  if (!value || value.startsWith('/') || value.startsWith('\\')) return false;
  if (/^[A-Za-z]:[\\/]/.test(value)) return false;
  return value.split(/[\\/]/).every((segment) => segment !== '..' && segment.length > 0);
}

function readApiVersion(input: unknown): number | string {
  if (input === undefined) return PLUGIN_API_VERSION;
  if (!isRecord(input)) return 'mica 必须是对象';
  const raw = input.apiVersion;
  if (raw === undefined) return PLUGIN_API_VERSION;
  if (typeof raw !== 'number' || !Number.isInteger(raw)) return 'mica.apiVersion 必须是整数';
  if (raw !== PLUGIN_API_VERSION) return `不支持的插件能力版本：${raw}（当前为 ${PLUGIN_API_VERSION}）`;
  return raw;
}

function readStringList(input: unknown, field: string): { ok: true; value: string[] } | { ok: false; error: string } {
  if (input === undefined) return { ok: true, value: [] };
  if (!Array.isArray(input)) return { ok: false, error: `${field} 必须是字符串数组` };
  const value: string[] = [];
  for (const entry of input) {
    if (typeof entry !== 'string' || !entry.trim()) return { ok: false, error: `${field} 里不能有空值` };
    value.push(entry.trim());
  }
  return { ok: true, value };
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}
