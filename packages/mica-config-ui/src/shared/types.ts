import type { TurnTimingRecord } from '@packages/mica-common/turnTiming.js';
import type { RuntimePromptInspection } from '@packages/mica-common/promptControls.js';
import type { ProviderProtocol } from '@packages/mica-config/providerProtocol.js';

export type ConfigWebSection =
  | 'config'
  | 'appearance'
  | 'sessions'
  | 'roles'
  | 'mcp'
  | 'skills'
  | 'capabilities'
  | 'plugins'
  | 'browserControl'
  | 'terminalControl'
  | 'performance';

/**
 * 一条性能/日志记录。字段按需存在：`event` + `scope` 一定有，
 * 其余（ms、lag、long、error…）取决于这条记录来自哪个探针。
 */
export type ConfigWebPerfEvent = {
  at: number;
  level: 'debug' | 'info' | 'warn' | 'error';
  scope: string;
  event: string;
  ms?: number;
  lag?: number;
  long?: number;
  longN?: number;
  dom?: number;
  rows?: number;
  heapMB?: number;
  vis?: number;
  count?: number;
  error?: string;
  /** 采样所属会话（渲染层按可见 ChatView 归到会话上）。 */
  sid?: string;
  /** 内存事件的 RSS（MB）：`scope: 'mem'` 的采样在这里也留一份。 */
  rssMB?: number;
};

/** 按「功能点（scope:event）」聚合的耗时统计，用来回答「哪个功能慢」。 */
export type ConfigWebPerfBucket = {
  scope: string;
  event: string;
  count: number;
  slow: number;
  fails: number;
  avgMs: number;
  maxMs: number;
};

/** 渲染层每秒一个采样点，按时间聚合后的视图。 */
export type ConfigWebPerfTimelinePoint = {
  at: number;
  lag: number;
  long: number;
  longN: number;
  dom: number;
  heapMB?: number;
  /** 可见对话的记录行数（隐藏的 ChatView 不计）。 */
  rows?: number;
  sid?: string;
  pageId?: string;
};

/** 每个进程自己上报的一条内存采样（`startMemorySampler`）。 */
export type ConfigWebPerfMemoryPoint = {
  at: number;
  rssMB: number;
  /** Bun/JSC 不上报（那套 heap 数字不可信），只有 Node/V8 进程有。 */
  heapMB?: number;
  externalMB?: number;
  pid: number;
  /** `runtime` / `main` / `app-server` / `tui`。 */
  host: string;
};

/** 按进程聚合的内存窗口：最后一次、峰值、以及窗口内的增长。 */
export type ConfigWebPerfMemoryProcess = {
  key: string;
  host: string;
  pid: number;
  session?: string;
  samples: number;
  /** 最后一次采样的时刻：退出后的进程仍留在表里，靠它区分「还活着」与「已经没了」。 */
  lastAt: number;
  lastRssMB: number;
  peakRssMB: number;
  lastHeapMB?: number;
  lastExternalMB?: number;
  /** 窗口内首末 RSS 之差（MB）：正数就是在涨。 */
  growthMB: number;
};

export type ConfigWebPerformanceDetails = {
  available: boolean;
  /** 日志目录（`resolveLogDir()`，macOS 是 `~/Library/Logs/mica`，保留 7 天）。 */
  dir: string;
  files: Array<{ name: string; bytes: number; modifiedAt: number }>;
  totals: {
    events: number;
    errors: number;
    warns: number;
    slowCalls: number;
    /** 采样点数与观测时长。 */
    samples: number;
    /** 隐藏窗口的采样数：这类采样没有 lag（定时器被节流），不计入 samples。 */
    hiddenSamples: number;
    spanMs: number;
    /** 进程内存采样条数与观测到的 RSS 峰值（MB）。 */
    memSamples: number;
    peakRssMB: number;
  };
  /** 当前进程内还没落盘的条数。 */
  pending: number;
  buckets: ConfigWebPerfBucket[];
  timeline: ConfigWebPerfTimelinePoint[];
  /** 内存采样时间线（所有进程混在一起，按 `host` + `pid` 区分）。 */
  memory: ConfigWebPerfMemoryPoint[];
  /** 按进程聚合，大的在前。 */
  processes: ConfigWebPerfMemoryProcess[];
  events: ConfigWebPerfEvent[];
};

export type ConfigWebFilePayload = {
  path: string;
  content: string;
};

export type ConfigWebServerInfo = {
  url: string;
  port: number;
  reused: boolean;
};

export type ConfigWebConversationItemType =
  | 'system'
  | 'user'
  | 'assistant'
  | 'tool_call'
  | 'tool_result'
  | 'reasoning'
  | 'unknown';

export type ConfigWebConversationItem = {
  sequence: number;
  type: ConfigWebConversationItemType;
  content: string;
  callId?: string;
  toolName?: string;
  role?: string;
  /** Payload char size when the content itself is not persisted (e.g. encrypted reasoning). */
  sizeHint?: number;
};

export type ConfigWebConversationDetails = {
  providerId: string;
  protocol: ProviderProtocol;
  model: string;
  updatedAt: string;
  items: ConfigWebConversationItem[];
};

export type ConfigWebConversationPage = {
  id: string;
  total: number;
  offset: number;
  limit: number;
  items: ConfigWebConversationItem[];
};

/**
 * 一条会话最近一次请求实际发出的 system prompt。
 *
 * `prompt` 是完整文本（角色提示词 + 项目说明 + skills 索引 + 环境信息 + 插件段落），空串表示
 * 这条会话还没发过请求（旧会话也没有这一份记录）。`rolePrompt` 仅提供当前默认正文与追加 Role
 * 的参考，不是当时发出去的完整提示词。
 */
export type ConfigWebSessionPrompt = {
  prompt: string;
  rolePrompt: string;
};

export type ConfigWebMcpTool = {
  name: string;
  description?: string;
};

export type ConfigWebMcpServer = {
  name: string;
  type: 'http' | 'stdio';
  target: string;
  status: 'configured' | 'connecting' | 'connected' | 'failed';
  configPath: string;
  toolCount: number;
  tools: ConfigWebMcpTool[];
  error?: string;
  cwd?: string;
  envKeys?: string[];
};

export type ConfigWebMcpDetails = {
  path: string;
  /** 整份 `mcpServers` 的原文（没有展开 `${VAR}`），页面按它生成卡片与 JSON 视图。 */
  content: string;
  /** 每个 server 的运行状态：从文件读出条目之后，由探测补上连接与工具信息。 */
  servers: ConfigWebMcpServer[];
};

export type ConfigWebSkill = {
  name: string;
  description: string;
  whenToUse?: string;
  argumentHint?: string;
  baseDir: string;
  content: string;
  editable: boolean;
};

export type ConfigWebSkillsDetails = {
  root: string;
  skills: ConfigWebSkill[];
};

/**
 * 新会话的默认能力。会话自身的开关存在 session snapshot 里，这里只决定
 * 「以后新建会话时哪些默认打开」，不会改写已经存在的会话。
 */
export type ConfigWebCapabilityDefaults = {
  skills: Array<{ name: string; description: string; pluginId?: string; path?: string }>;
  tools: ConfigWebCapabilityTool[];
  mcpServers: string[];
  /** 静态安装目录与上次装配记录；不代表某一会话当前实际加载的插件。 */
  plugins: Array<{
    id: string;
    name: string;
    description?: string;
    state: 'enabled' | 'disabled' | 'failed';
    source: 'official' | 'user';
    loadStatus?: string;
    error?: string;
  }>;
  disabledSkills: string[];
  disabledTools: string[];
  disabledMcpServers: string[];
};

/** 工具入参摘要：详情弹窗要能说清这个工具吃什么，不用去翻源码。 */
export type ConfigWebCapabilityToolParameter = {
  name: string;
  type: string;
  required: boolean;
  description: string;
};

export type ConfigWebCapabilityTool = {
  name: string;
  /** 面向人的名称；调用和禁用仍使用 `name`。 */
  displayName?: string;
  description: string;
  readOnly: boolean;
  parameters: ConfigWebCapabilityToolParameter[];
  /** 工具族：`null` 表示独立工具；有值时面板按组展示与按组开关。 */
  group: { key: string; label: string } | null;
  pluginId?: string;
  source?: string;
  inputSchema?: Record<string, unknown>;
};

/** 由当前会话宿主提供；与新会话默认目录分开，包含真实的工具与提示词快照。 */
export type ConfigWebRuntimeCapabilities = {
  ok?: boolean;
  error?: string;
  selection: {
    version: 1;
    disabledSkills: string[];
    disabledTools: string[];
    disabledMcpServers: string[];
  };
  skills: Array<{ name: string; description: string; pluginId?: string; path?: string }>;
  tools: ConfigWebCapabilityTool[];
  mcpServers: Array<{ name: string; status?: string; error?: string; tools?: unknown[] }>;
  mcpTools?: ConfigWebCapabilityTool[];
  prompt: RuntimePromptInspection;
  plugins: Array<{
    id: string;
    name: string;
    status: string;
    error?: string;
    toolNames: string[];
    skillNames: string[];
    promptSectionIds: string[];
  }>;
};

/** App 把会话级连接作为适配器传入共享配置页；此处只声明纯数据契约。 */
export type ConfigWebCapabilitiesRuntime = {
  /** 同一宿主内稳定的会话身份，供未保存草稿和组件生命周期隔离。 */
  key?: string;
  read(): Promise<ConfigWebRuntimeCapabilities>;
  setSelection(selection: ConfigWebRuntimeCapabilities['selection']): Promise<unknown>;
};

export type ConfigWebPluginSource = 'official' | 'user';
export type ConfigWebPluginState = 'enabled' | 'disabled' | 'failed';
/** 插件设置项，形状与 `plugin.json` 里的 `settings` 声明一一对应。 */
export type ConfigWebPluginSetting = {
  key: string;
  label: string;
  /**
   * `directories` 是一组目录：值仍是一行一个的文本，页面渲染成目录列表 +
   * 系统文件夹选择器（`pickDirectory`）。
   */
  type: 'text' | 'password' | 'textarea' | 'select' | 'number' | 'switch' | 'directories';
  description?: string;
  placeholder?: string;
  options?: { value: string; label: string }[];
  /** `select` 的候选项由插件动作实时返回。 */
  optionsAction?: string;
  /** 动态 `select` 中「新建」项的插件动作。 */
  createAction?: string;
  createLabel?: string;
  default?: string;
  /** 必填项：页面在字段下方据此提示「需要填写」。 */
  required?: boolean;
  /** 这条会话可以单独覆盖（默认值仍由插件设置提供）。 */
  perSession?: boolean;
  /**
   * 属于哪一块面板。`llm` 表示由清单的 `llm` 声明生成，页面把它们收进同一个
   * 「模型接口」面板（带「测试连接」），而不是排进普通设置列表。
   */
  group?: 'llm';
  format?: 'url' | 'number';
  min?: number;
  max?: number;
  /** 数字项的步进（页面的 −/+ 按钮按它走），缺省 1。 */
  step?: number;
  /** 数字项的单位（`k tokens` / `分钟` / `次`）。 */
  unit?: string;
  pattern?: string;
  /** `pattern` 不匹配时给人看的一句话；缺省显示正则本身。 */
  patternMessage?: string;
};

export type ConfigWebPluginSettings = {
  fields: ConfigWebPluginSetting[];
  /** 当前生效值（已按声明过滤、补齐默认值）。 */
  values: Record<string, string>;
  /**
   * 当前值的校验问题。非空表示磁盘上的配置不可用——插件可能因此静默跳过工作，
   * 页面必须把原因显示出来，而不是继续显示「已保存」。
   */
  issues: { key: string; label: string; message: string }[];
};

/**
 * 插件声明的模型接口（清单 `llm`）。
 *
 * 四项配置字段本身仍在 `settings.fields` 里（`group: 'llm'`），这里只放面板需要的
 * 展示与状态：标题、说明，以及「现在到底能不能用」。
 */
export type ConfigWebPluginLlm = {
  label: string;
  description: string;
  /** 生效配置的人读摘要（不含 Key）。 */
  summary: string;
  configured: boolean;
  /** 不复用当前会话模型时这几项必填，页面据此加标记。 */
  required: boolean;
};

/** 「测试连接」的结果：成功给出耗时，失败给出可直接照做的原因。 */
export type ConfigWebPluginLlmTest = {
  ok: boolean;
  message: string;
  latencyMs: number;
  model: string;
  reply?: string;
};

/**
 * 服务商配置试连的入参：就是配置页表单上那四项，改完不必先保存。
 */
export type ConfigWebProviderTestInput = {
  apiBase: string;
  apiKey?: string;
  protocol?: string;
  /** 这次要试的模型名（页面取服务商列表里的第一个）。 */
  model: string;
};

/** 服务商试连的结果：与插件试连同形，因为执行器是同一个。 */
export type ConfigWebProviderTest = ConfigWebPluginLlmTest;

export type ConfigWebPlugin = {
  documentationUrl?: string;
  id: string;
  name: string;
  version: string;
  description: string;
  /**
   * 清单声明的图标名（kebab-case，取值见 `web/pluginIcons.tsx`）。空字符串表示清单没写，
   * 界面用默认图标兜底。
   */
  icon: string;
  author?: string;
  source: ConfigWebPluginSource;
  /** 启用 / 停用 / 加载失败。停用的插件在启动阶段就不会注册。 */
  state: ConfigWebPluginState;
  /** 官方插件是仓库内相对路径（plugins/<id>），用户插件是绝对路径。 */
  location: string;
  entryFile?: string;
  manifestFile: string;
  /** 清单声明了 settings 才有内容；没有声明时 `fields` 为空。 */
  settings: ConfigWebPluginSettings;
  /**
   * 清单里的 `llm` 声明：插件要自己调模型。
   *
   * 面板把 `settings.fields` 里 `group: 'llm'` 的那几项收在一起，配一个「测试连接」，
   * 页面因此只需要认识这一份数据，不用为每个插件各写一套模型表单。
   */
  llm: ConfigWebPluginLlm | null;
  /**
   * 插件依赖的桌面端运行条件（清单 `desktop.checks`）。文案与系统设置入口都来自宿主的
   * 检查目录，插件只声明 id——它跑在 app-server 子进程里，探测不到这些状态。
   */
  desktopChecks: ConfigWebPluginCheck[];
  /**
   * 清单的 `desktop.entry`：这个插件在桌面端侧栏里有一行入口，卡片内容由插件目录里的
   * `desktop.jsx` 渲染。`null` 表示它不占侧栏位置。
   *
   * 只有随包插件会被打包进页面，所以用户插件这一项永远是 null——声明了也画不出来，
   * 页面那边没有它的模块。
   */
  desktopEntry: ConfigWebPluginDesktopEntry | null;
  /**
   * 清单的 `desktop.page`：点侧栏那一行打开的是整页（插件模块的 `Page` 导出），而不是
   * 悬停卡片。只对随包插件有效，理由与 `desktopEntry` 相同。
   */
  desktopPage: ConfigWebPluginDesktopPage | null;
  /** Manifest-declared system shortcut and standalone palette (bundled desktop plugins). */
  desktopLauncher?: { title: string; shortcut: string; width: number; height: number } | null;
  /** 清单 `desktop.composer`：加载随包 `desktop.jsx` 的 `Composer` 控件，用户插件始终为 false。 */
  desktopComposer?: boolean;
  /**
   * 清单声明的运行状态行（清单 `status`）。值来自插件自己写的
   * 插件数据（`data.json`，或 live 行用 `documents/status.json`），宿主不替插件编造；
   * 插件还没写过这个键时为 `null`，页面显示占位。
   */
  status: ConfigWebPluginStatusField[];
  /**
   * 插件自己上报的「有一件事等人点一下」（`data.json` 的 `attention`）。
   *
   * 与 `status` 的区别是**要不要打扰人**：状态行是随时可读的运行事实（通/不通、用了哪个
   * 版本），attention 是「现在做一次动作就能变好」——页面据此在侧栏 Plugins 入口与卡片上
   * 点一个提示点，`action` 指向清单里声明的动作，点一下就地执行。
   *
   * 插件不写这个键就是没有要注意的事；写 `tone: 'ok'` 等同于没有。
   */
  attention: ConfigWebPluginAttention | null;
  /**
   * 清单声明的配置页动作（清单 `actions`）。页面只画按钮，点一下交给插件自己执行——
   * 注册、测试连接这类事不需要会话，所以不用跳去对话里。
   */
  actions: ConfigWebPluginAction[];
  /**
   * 清单的 `desktop.panel`：这个插件在对话右侧有一块面板（插件给数据、宿主渲染）。
   *
   * 与 `desktopEntry` 不同，它对**用户插件同样有效**——面板不需要前端模块，页面那边只按
   * 这份数据画按钮，点开源码在会话的 app-server 里问插件要视图。
   */
  desktopPanel: ConfigWebPluginDesktopPanel | null;
  /**
   * 清单的 `desktop.sessionMenu`：这个插件在**会话右键菜单**里有哪几项。
   *
   * 只声明「菜单上有哪几行」，点了做什么由插件在自己的常驻宿主里注册。列在这里是因为
   * 右键必须同步出菜单：页面从这份数据就能画出来，不必为了「有没有菜单项」去冷启动一个
   * app-server。
   */
  desktopSessionMenu: ConfigWebPluginSessionMenuItem[];
  /** 这个插件今天的日志文件（日志目录下），排查时直接打开。 */
  logFile: string;
  /** 插件自报的最近一次状态（正常 / 待配置 / 出错）；没上报过为 null。 */
  health: ConfigWebPluginHealth | null;
  /** plugin-status.json 记录的上一次装配结果；没被任何宿主装配过时为 undefined。 */
  loadStatus?: 'loaded' | 'failed' | 'skipped' | 'unknown';
  /**
   * 写下那条记录的宿主（`tui` / `app-server`）。
   *
   * 装配结论只对它成立：同一个插件在 TUI 里被跳过、在桌面宿主里正常运行都很正常。
   * 页面必须把宿主说出来，否则读者会把跨宿主的跳过当成插件故障。
   */
  loadHost?: string;
  /** 被跳过时缺的宿主能力（「缺少宿主能力：desktop」）。不是故障，不进 `error`。 */
  skipReason?: string;
  error?: string;
};

/** 桌面端侧栏入口的静态描述：清单只给文案，卡片内容是插件自己的模块。 */
export type ConfigWebPluginDesktopEntry = {
  label: string;
  /** 摆在哪：`header` 是顶栏，其余按侧栏一行画（清单 `desktop.entry.placement`）。 */
  placement?: 'header' | 'sidebar';
};

/** 侧栏入口打开的整页视图（清单 `desktop.page`）：宿主只画标题，内容来自插件模块。 */
export type ConfigWebPluginDesktopPage = {
  title: string;
  route?: string;
  /** 插件目录里的静态页面目录：运行时直接托管它，宿主用同源 iframe 打开。 */
  static?: string;
};

/** 配置页上的一个动作按钮：清单声明文案，插件执行。 */
export type ConfigWebPluginAction = {
  key: string;
  label: string;
  description: string;
  tone: 'primary' | 'neutral' | 'danger';
  requiresSavedSettings?: boolean;
  /** 设置保存成功后自动执行，不在动作区显示按钮。 */
  onSave?: boolean;
};

/**
 * 页面上一个路径的打开结果。
 *
 * 失败要能说清原因（日志文件今天还没写、路径被删了、宿主没有窗口可开），所以不用
 * 布尔值：调用方把 `error` 原样显示给用户，而不是「点了没反应」。
 */
export type ConfigWebPathAction = {
  ok: boolean;
  /** 打开的目标类型，由宿主按文件系统判定（页面从文本上看不出来）。 */
  kind?: 'file' | 'directory';
  path?: string;
  error?: string;
};

/**
 * 系统文件夹选择器的结果。
 *
 * 取消是正常结果（用户点了取消），不是错误，所以与 `ConfigWebPathAction` 分开：
 * 后者只有成功/失败两种，把「没选」混进去就会在界面上冒出一句红色错误。
 */
export type ConfigWebPickDirectory = {
  canceled: boolean;
  path?: string;
  /** 面板打不开时的原因（宿主没有这个能力 / 主进程请求失败）。 */
  error?: string;
};

/** `pickDirectory` 的参数：面板标题与打开时定位到的目录。 */
export type ConfigWebPickDirectoryOptions = {
  title?: string;
  defaultPath?: string;
};

/** 插件动作的返回：一句给人看的结果，外加一条可以直接点开/复制的地址。 */
export type ConfigWebPluginActionResult = {
  message: string;
  link?: string;
  /** 动态 `select` 的最新候选列表。 */
  options?: { value: string; label: string }[];
  /** 新建成功后建议选中的值。 */
  value?: string;
  /**
   * 「这个动作要开一个新会话去做」：宿主开好会话、把提示词放进去（`send: false` 时只放进
   * 输入框等用户自己发），插件自己不碰页面。
   *
   * 浏览器宿主没有会话可开，只把 `message` 显示出来——页面因此必须如实说「在桌面端里点」，
   * 不能假装已经跳过去了。
   */
  newSession?: ConfigWebPluginNewSession;
};

/** 交给新会话的一段提示词（与 `mica-plugin` 的 `PluginNewSession` 同形）。 */
export type ConfigWebPluginNewSession = {
  prompt: string;
  role?: string;
  cwd?: string;
  confirm?: boolean;
  send?: boolean;
};

/** 会话右键菜单里的一项：菜单文案 + 交给插件分派的动作 id。 */
export type ConfigWebPluginSessionMenuItem = {
  label: string;
  action: string;
  /** 这一行的图标名（kebab-case）；省略时回落到插件自己的 `icon`。 */
  icon?: string;
  /** `top` 摆在菜单最上面；省略或 `bottom` 排在宿主自己的项之后、删除之前。 */
  position?: 'top' | 'bottom';
  /** 只在哪一处右键菜单出现（`sidebar` 侧栏会话行 / `chat` 主会话区）；省略＝两处都出。 */
  surface?: 'sidebar' | 'chat';
};

/**
 * 插件上报的一条「注意一下」：页面画提示点，`action` 给了就顺手给一个按钮。
 *
 * 只对**已启用**的插件展示：停用的插件不会运行，它的提示已经过时。
 */
export type ConfigWebPluginAttention = {
  /** 一句话说清楚是什么事（「手机端页面落后，点一下同步」）。 */
  text: string;
  /** 语气：`warn` 是要人决定，`error` 是已经坏了。 */
  tone: 'warn' | 'error';
  /**
   * 清单 `actions` 里声明的动作 key：页面把它渲染成一个就地执行的按钮。
   * 插件没声明过的 key 在数据层就被丢掉——不能凭一个坏值给用户画一个点不动的按钮。
   */
  action: string | null;
};

/** 一条运行状态：清单声明标签与类型，插件提供值。 */
export type ConfigWebPluginStatusField = {
  key: string;
  label: string;
  type: 'text' | 'link';
  live?: boolean;
  /** 过期的快照不能再冒充当前运行状态。 */
  expiresAt?: number;
  /** 插件写下的值；`null` 表示它还没上报过这个键。 */
  value: string | null;
  /**
   * 这一行的语气。插件可以写成 `{ text, tone }` 表达「通/不通」，
   * 页面只按 `ok | warn | error` 上色，不解释语义。
   */
  tone: 'ok' | 'warn' | 'error' | null;
};

/**
 * 对话右侧面板的静态描述。
 *
 * `roles` 是显示条件：只有当前会话的角色命中时才出现（空数组表示任何角色都显示）。
 * 角色属于会话事实，插件不该在页面里自己去猜「现在是不是我要的那个角色」。
 */
export type ConfigWebPluginDesktopPanel = {
  label: string;
  roles: string[];
  /**
   * 「＋」菜单里有没有这一行（清单 `desktop.panel.menu`，缺省＝有）。
   *
   * 只影响那一个入口：抽屉本身、快捷按钮、状态行与设置页里的「打开面板」都不受影响。
   */
  menu?: boolean;
  /** 面板外壳：抽屉（默认）或整窗弹窗（清单 `desktop.panel.display`）。 */
  display?: 'drawer' | 'modal';
  /** 输入框上方那行状态（「这个能力现在生效没有」）是否来自这块面板。 */
  status?: boolean;
  /** 快捷按钮由面板视图在运行期给出（清单 `desktop.panel.dynamicShortcuts`）。 */
  dynamicShortcuts?: boolean;
  /**
   * 点入口时执行哪个动作（清单 `desktop.panel.open`）。
   *
   * 声明了它的面板不需要抽屉：入口直接把动作交给插件，插件回一个弹窗（手机链接的二维码
   * 就是这样）。页面这边只负责不打开抽屉、把动作发出去。
   */
  open?: string;
  /**
   * 输入框上方那排快捷按钮。`action` 直接触发插件动作，`section` 打开面板并展开那一块。
   */
  shortcuts: ConfigWebPluginPanelShortcut[];
};

export type ConfigWebPluginPanelShortcut = {
  /** 快捷按钮的稳定 id：面板视图按它在 `shortcutStates` 里给动态状态（徽标 / 禁用）。 */
  id?: string;
  label: string;
  action?: string;
  section?: string;
  /** 条目来自面板视图的 `menus[menu]`（运行期才知道的内容）。 */
  menu?: string;
  /** 静态菜单条目。 */
  items?: ConfigWebPluginPanelShortcutItem[];
};

export type ConfigWebPluginPanelShortcutItem = {
  label: string;
  action?: string;
  section?: string;
};

/** 一项运行条件的静态描述；此刻是否满足由 `readDesktopChecks()` 另取。 */
export type ConfigWebPluginCheck = {
  id: string;
  label: string;
  description: string;
  /** 系统设置面板地址；没有可打开的面板时为空（例如要用户自己装命令行工具）。 */
  pane?: string;
  /**
   * 宿主能不能替用户主动把这个构建登记进系统设置（目前只有辅助功能有公开 API）。
   *
   * 为真时页面除了「打开设置」还该给一个「请求授权」：ad-hoc / 重新打包过的构建在
   * 系统设置里根本没有对应行，只让用户去勾会勾到上一次构建留下的旧条目。
   */
  requestAccess?: boolean;
};

export type ConfigWebDesktopCheckStatus = {
  id: string;
  status: 'granted' | 'denied' | 'unknown';
  /** 探测到的具体信息，例如 clang 版本；没有可说的为空。 */
  detail: string;
};

export type ConfigWebDesktopChecks = {
  /** 当前宿主能不能真的探测：浏览器宿主不能（TCC 权限属于桌面应用进程）。 */
  supported: boolean;
  platform: string;
  /** 这次运行的是哪一份构建：权限按「路径 + 签名」记，用户要能拿它去系统设置里对行。 */
  app?: { path: string; packaged: boolean };
  checks: ConfigWebDesktopCheckStatus[];
};

/** 插件上报的健康快照，来自 `$MICA_HOME/plugin-health/<id>.json`。 */
export type ConfigWebPluginHealth = {
  level: 'ok' | 'warn' | 'error';
  message: string;
  /** 可选的处理建议，插件自己写。 */
  hint?: string;
  at: string;
};

export type ConfigWebPluginsDetails = {
  /** 用户插件目录（$MICA_HOME/plugins）。 */
  root: string;
  /** 启停状态文件（$MICA_HOME/plugins-state.json）。 */
  statePath: string;
  /** 官方插件在仓库里的目录。 */
  officialDir: string;
  plugins: ConfigWebPlugin[];
};

export type ConfigWebSession = {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  cwd: string;
  turnState: 'running' | 'completed' | 'aborted' | 'error';
  providerId: string;
  model: string;
  role: string;
};

export type ConfigWebSessionUsage = {
  inputTokens: number;
  cachedInputTokens?: number;
  outputTokens: number;
  totalTokens: number;
};

/** Lightweight session header; heavy payloads are loaded lazily via separate endpoints. */
export type ConfigWebSessionDetails = ConfigWebSession & {
  fileSizeBytes: number;
  messageCount: number;
  usageCount: number;
  contextWindowSize?: number;
  lastUsage?: ConfigWebSessionUsage;
  /**
   * 最近若干轮的时间去向（新的在后）。就几十 KB 上限，跟着详情一起给，界面不必为
   * 「耗时」页签再单独发一次请求；没有记录表示这条会话还没跑过（或早于本字段）。
   */
  turnTimings?: TurnTimingRecord[];
};

export type ConfigWebContextEntry = {
  sequence: number;
  type: ConfigWebConversationItemType;
  label: string;
  tokens: number;
  preview: string;
  images?: number;
  referenceOnly?: boolean;
};

/**
 * 上下文占用的类别。所有协议共用 Pi Message[]：assistant content 包含 text / thinking /
 * toolCall，工具结果使用 role: 'toolResult'。
 *
 * `envelope` 是运行时为每条消息的角色和分隔符预留的 token。
 */
export type ConfigWebContextKind =
  | 'user'
  | 'assistant'
  | 'reasoning'
  | 'tool_call'
  | 'tool_result'
  | 'image'
  | 'envelope'
  | 'other';

export type ConfigWebContextCategory = {
  kind: ConfigWebContextKind;
  count: number;
  chars: number;
  tokens: number;
};

/**
 * 一次模型请求实际携带的工具定义的精简估算。MCP 工具仍是工具定义的一部分，
 * `server` 只用于在 Context 详情里向下钻取，不应再作为一份独立的总量相加。
 */
export type ConfigWebContextToolSchema = {
  name: string;
  source: 'mcp' | 'other';
  server?: string;
  tokens: number;
};

export type ConfigWebContextToolCall = {
  tokens: number;
  id?: string;
  name?: string;
  arguments?: string;
};

/** 逐条明细：一条持久化消息贡献的体积。`parts` 是它按类别拆开的字符数。 */
export type ConfigWebContextItem = {
  /** 1-based，按持久化顺序；排序后仍能指回原位置。 */
  sequence: number;
  kind: ConfigWebContextKind;
  chars: number;
  tokens: number;
  parts: Partial<Record<ConfigWebContextKind, number>>;
  partTokens: Partial<Record<ConfigWebContextKind, number>>;
  content?: string;
  role?: string;
  name?: string;
  toolCallId?: string;
  toolCalls?: ConfigWebContextToolCall[];
  cleared?: boolean;
  truncated?: boolean;
  hasImage?: boolean;
  imageCount?: number;
  mediaCount?: number;
  encryptedChars?: number;
};

/** 最近一次请求的 input 已被 compact / 裁剪作废时，作废原因与两个数字。 */
export type ConfigWebContextStaleInput = {
  inputTokens: number;
  reason: 'compacted' | 'truncated';
  compactedAt?: string;
  compactedTokens?: number;
  recordedMessages?: number;
  currentMessages?: number;
};

export type ConfigWebContextTurn = {
  /** 1-based turn number; 0 for a session without any user message. */
  index: number;
  userSequence: number;
  userPreview: string;
  conversationTokens: number;
  toolTokens: number;
  thinkingTokens: number;
  totalTokens: number;
  /** Real input tokens at the end of this turn, from the retained assistant response. */
  contextTokens?: number;
  cachedInputTokens?: number;
  usageRequests: number;
  entries: ConfigWebContextEntry[];
};

export type ConfigWebContextAnalysis = {
  providerId: string;
  model: string;
  contextWindowSize?: number;
  imageCount: number;
  turnCount: number;
  totals: {
    conversationTokens: number;
    toolTokens: number;
    thinkingTokens: number;
    totalTokens: number;
  };
  turns: ConfigWebContextTurn[];
  /** Snapshot message sizes from the runtime estimator. */
  messageChars: number;
  messageTokens: number;
  clearedResults: number;
  categories: ConfigWebContextCategory[];
  items: ConfigWebContextItem[];
  currentContextUsage: { totalTokens: number; estimated: boolean };
  /** Absent when the prompt was reconstructed for display only. */
  systemPromptTokens?: number;
  staleInput: ConfigWebContextStaleInput | null;
  /** Signed difference between the current total and the estimated sources. */
  overheadTokens: number;
  /** 最近一次请求携带的工具定义估算；缺失表示旧快照 / 尚未记录，不能用当前工具集补齐。 */
  toolSchemas?: ConfigWebContextToolSchema[];
};

export type ConfigWebSessionOption = {
  id: string;
  title: string;
  updatedAt: string;
  /** 列表里用来区分同名会话：工作目录末两级、模型、状态各占一行信息。 */
  cwd?: string;
  model?: string;
  turnState?: string;
  sizeBytes?: number;
};

export type ConfigWebSessionsDetails = {
  root: string;
  sessions: ConfigWebSessionOption[];
};

export type ConfigWebRole = {
  name: string;
  content: string;
  builtIn: boolean;
  path?: string;
};

export type ConfigWebRolesDetails = {
  root: string;
  defaultRole: string;
  roles: ConfigWebRole[];
};

export type ConfigWebBrowserControlEndpointParam = {
  name: string;
  in: string;
  required: boolean;
  description: string;
};

export type ConfigWebBrowserControlEndpoint = {
  id: string;
  method: string;
  path: string;
  summary: string;
  params: ConfigWebBrowserControlEndpointParam[];
  returns?: string;
  example?: string;
};

export type ConfigWebBrowserControlBrowser = {
  id: string;
  owner: string | null;
  label: string;
  title: string;
  url: string;
  visible: boolean;
  loading: boolean;
  activeTabId: string | null;
  tabs: Array<{ id: string; title: string; url: string; active: boolean }>;
};

/** 受控浏览器服务的完整视图：能力文档 + 当前窗口列表。只有桌面运行时提供。 */
export type ConfigWebBrowserControlDetails = {
  available: boolean;
  serviceUrl: string | null;
  /** agent 接入用的 MCP 端点（`/mcp/browser`），会话启动时写进 `--mcp-config`。 */
  mcpUrl: string | null;
  /** MCP 工具名（固定单工具 `control`）。 */
  toolName: string;
  version: number;
  error: string | null;
  browsers: ConfigWebBrowserControlBrowser[];
  endpoints: ConfigWebBrowserControlEndpoint[];
  /** 完整人读文档（markdown 源文）。 */
  markdown: string;
  /** 写给 agent 的技能文档源文。 */
  /** 环境变量名：agent 用 `url` 拿地址、用 `owner` 认领归属。 */
  envVars: { url: string; owner: string };
};

export type ConfigWebBrowserControlWindowInput = {
  url?: string;
  label?: string;
  owner?: string;
  show?: boolean;
};

export type ConfigWebBrowserControlWindowTarget = {
  id: string;
  focus?: boolean;
};

/**
 * 终端控制里的一个会话：真实 PTY + 登录 shell，窗口按需挂在应用后台。
 * 字段与 `apps/desktop/src/host/terminal-control-core.js` 的归一化结果一一对应。
 */
export type ConfigWebTerminalControlSession = {
  id: string;
  owner: string | null;
  label: string;
  cwd: string;
  shell: string;
  cols: number;
  rows: number;
  createdAt: string | null;
  updatedAt: string | null;
  running: boolean;
  exitCode: number | null;
  signal: string | null;
  windowVisible: boolean;
  outputSeq: number;
  truncated: boolean;
};

/** 终端控制服务的完整视图：能力文档 + 当前会话列表。只有桌面运行时提供。 */
export type ConfigWebTerminalControlDetails = {
  available: boolean;
  serviceUrl: string | null;
  /** agent 接入用的 MCP 端点（`/mcp/terminal`），会话启动时写进 `--mcp-config`。 */
  mcpUrl: string | null;
  /** MCP 工具名（固定单工具 `control`）。 */
  toolName: string;
  version: number;
  error: string | null;
  sessions: ConfigWebTerminalControlSession[];
  /** 与受控浏览器共用同一份端点描述形状（两份服务从各自的端点目录生成文档）。 */
  endpoints: ConfigWebBrowserControlEndpoint[];
  /** 完整人读文档（markdown 源文）。 */
  markdown: string;
  /** 环境变量名：agent 用 `url` 拿地址、用 `owner` 认领归属。 */
  envVars: { url: string; owner: string };
};
