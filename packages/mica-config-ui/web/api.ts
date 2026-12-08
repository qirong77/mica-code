import type { PromptControls } from '@packages/mica-common/promptControls.js';
import type {
  ConfigWebCapabilityDefaults,
  ConfigWebBrowserControlDetails,
  ConfigWebContextAnalysis,
  ConfigWebConversationItem,
  ConfigWebConversationPage,
  ConfigWebDesktopChecks,
  ConfigWebFilePayload,
  ConfigWebMcpDetails,
  ConfigWebPerformanceDetails,
  ConfigWebPickDirectory,
  ConfigWebPickDirectoryOptions,
  ConfigWebPluginLlmTest,
  ConfigWebPluginActionResult,
  ConfigWebPluginStatusField,
  ConfigWebProviderTest,
  ConfigWebProviderTestInput,
  ConfigWebPluginsDetails,
  ConfigWebPathAction,
  ConfigWebRolesDetails,
  ConfigWebSessionDetails,
  ConfigWebSessionPrompt,
  ConfigWebSessionsDetails,
  ConfigWebSkillsDetails,
  ConfigWebTerminalControlDetails,
} from '../src/shared/types.js';
import { unavailableBrowserControlDetails } from './browserControl.js';
import { unavailableTerminalControlDetails } from './terminalControl.js';

/**
 * 配置页用到的全部数据操作。
 *
 * 页面只认这个接口：浏览器里的实现走 HTTP（apps/config-web），桌面端的实现走运行时 IPC
 * （apps/desktop），所以同一个页面组件能在两个宿主里跑，不需要知道谁在给它数据。
 * `connectHeartbeat` 只有 HTTP 宿主需要（用长连接表示「还有人在看」，没有连接就退出）。
 */
export type ConfigWebClient = {
  readConfigFile(): Promise<ConfigWebFilePayload>;
  writeConfigFile(content: string): Promise<ConfigWebFilePayload>;
  /**
   * 服务商配置的试连：拿表单上那四项发一次最小模型请求。
   *
   * 只有页面用得到，会话级设置里不提供——它测的是全局配置，测出问题会让人误以为是
   * 会话里的值。
   */
  testProvider?(input: ConfigWebProviderTestInput): Promise<ConfigWebProviderTest>;

  readMcpDetails(): Promise<ConfigWebMcpDetails>;
  /** 整份 `mcpServers` 一起写：卡片的改名、增删都落成同一份内容。 */
  writeMcpServers(content: string): Promise<ConfigWebMcpDetails>;

  readSkillsDetails(): Promise<ConfigWebSkillsDetails>;
  createSkill(name: string, content?: string): Promise<ConfigWebSkillsDetails>;
  writeSkill(name: string, content: string): Promise<ConfigWebSkillsDetails>;
  deleteSkill(name: string): Promise<ConfigWebSkillsDetails>;

  readRolesDetails(): Promise<ConfigWebRolesDetails>;
  createRole(name: string, content?: string): Promise<ConfigWebRolesDetails>;
  writeRole(name: string, content: string): Promise<ConfigWebRolesDetails>;
  deleteRole(name: string): Promise<ConfigWebRolesDetails>;
  writeDefaultRole(name: string): Promise<ConfigWebRolesDetails>;

  readCapabilityDefaults(): Promise<ConfigWebCapabilityDefaults>;
  readPromptControls(): Promise<PromptControls>;
  writePromptControls(controls: PromptControls): Promise<PromptControls>;
  writeCapabilityDefaults(input: {
    disabledSkills: string[];
    disabledTools: string[];
    disabledMcpServers: string[];
  }): Promise<ConfigWebCapabilityDefaults>;

  readPluginsDetails(): Promise<ConfigWebPluginsDetails>;
  readPluginStatusRows?(id: string): Promise<ConfigWebPluginStatusField[]>;
  setPluginEnabled?(id: string, enabled: boolean): Promise<ConfigWebPluginsDetails>;
  /** 保存插件设置。与启停不同，写的是设置文件，运行期就能被插件读到。 */
  writePluginSettings?(id: string, values: Record<string, string>): Promise<ConfigWebPluginsDetails>;
  testPluginLlm?(id: string, values?: Record<string, string>): Promise<ConfigWebPluginLlmTest>;
  /**
   * 执行清单声明的配置页动作（`actions`）。
   *
   * 与设置、启停不同，这一步会真的去跑插件代码——注册、探测这类事因此不用跳去对话里，
   * 也不需要会话宿主在线。两个宿主都支持。
   */
  runPluginAction?(
    id: string,
    action: string,
    values?: Record<string, string>,
    cwd?: string,
  ): Promise<ConfigWebPluginActionResult>;
  /**
   * 插件声明的运行条件（辅助功能、屏幕录制等）此刻是否满足。
   *
   * 只有桌面宿主能答：TCC 权限属于有 app 身份的那个进程，浏览器宿主（apps/config-web）
   * 拿不到真实状态，也就不提供这两个方法。
   */
  readDesktopChecks?(): Promise<ConfigWebDesktopChecks>;
  /** 打开某一项对应的系统设置面板。 */
  openDesktopSettings?(pane: string): Promise<{ ok: boolean; error?: string }>;
  /** 请求系统把当前这个构建登记进权限列表（辅助功能）。 */
  requestDesktopAccess?(id: string): Promise<{ ok: boolean; granted?: boolean; error?: string }>;

  /**
   * 页面上显示的一个路径（插件日志、以后别处也用它）怎么打开。
   *
   * 两件事分开问：`revealPath` 交给系统文件管理器（macOS 是 Finder），
   * `openPathInEditor` 交给宿主自己的编辑器。前者是运行时的能力（这台机器上真的有个
   * 窗口），后者是页面所在应用的能力——浏览器宿主两样都没有（打开的是一台机器的文件，
   * 却没有任何界面能显示它），所以两个方法都是可选的，缺了那段路径就只是文字。
   */
  revealPath?(path: string): Promise<ConfigWebPathAction>;
  openPathInEditor?(path: string): Promise<ConfigWebPathAction>;

  /**
   * 打开系统的文件夹选择器（macOS 的打开面板）挑一个目录。
   *
   * 只有桌面宿主做得到：面板属于有 app 身份的那个进程，页面是通过运行时的主进程
   * socket 转过去的。浏览器宿主（apps/config-web）没有这个方法，缺了就由字段自己在
   * 页面上留手动输入的路，而不是给一个点了没反应的按钮。
   */
  pickDirectory?(options?: ConfigWebPickDirectoryOptions): Promise<ConfigWebPickDirectory>;

  /**
   * 受控浏览器（Mica 里那套能真正打开的浏览器）只在桌面运行时里：窗口活在 Electron 主进程，
   * 运行时通过本机 HTTP 服务读写。浏览器宿主（apps/config-web）拿不到这份数据，所以这些方法
   * 是可选的，缺了就不显示这一节。
   *
   * 只有「读详情」一个方法：窗口的开 / 显示 / 隐藏 / 关闭是 agent 经接口与主区顶栏图标做的，
   * 配置页不提供入口（见 `pages/BrowserControlPage.tsx`）。
   */
  readBrowserControlDetails?(): Promise<ConfigWebBrowserControlDetails>;

  /**
   * 终端控制（真实 PTY + 后台窗口）同样只在桌面运行时里：服务由 Electron 主进程提供，
   * 运行时在已有端口上代理 `/remote/terminal/*`。浏览器宿主读不到这份数据，所以方法是
   * 可选的 —— 缺了就由页面给出显式「未开启」，而不是把侧栏条目藏掉。
   *
   * 与受控浏览器一样只有「读详情」：会话由 agent 经接口创建，配置页不提供入口。
   */
  readTerminalControlDetails?(): Promise<ConfigWebTerminalControlDetails>;

  /**
   * 性能与诊断只活在桌面运行时里（数据是运行时写的本地 JSONL），浏览器宿主没有，
   * 所以方法可选：缺了就显示「未开启」，而不是把侧栏条目藏掉。
   */
  readPerformanceDetails?(options?: {
    limit?: number;
    buckets?: number;
    timeline?: number;
    maxBytes?: number;
  }): Promise<ConfigWebPerformanceDetails>;
  clearPerformanceLogs?(): Promise<{ removed: number }>;
  /**
   * 给页面拍一份 V8 堆快照（只有桌面外壳做得到：需要 `webContents`）。
   * 浏览器宿主没有这个方法，按钮据此隐藏。
   */
  takeHeapSnapshot?(options?: { windowId?: number }): Promise<{
    ok: boolean;
    path?: string;
    bytes?: number;
    error?: string;
  }>;

  readSessionsDetails(): Promise<ConfigWebSessionsDetails>;
  readSessionDetails(
    id: string,
    options?: { includeTurnTimings?: boolean },
  ): Promise<ConfigWebSessionDetails>;
  readSessionContent(id: string): Promise<{ content: string }>;
  readSessionConversationPage(
    id: string,
    offset: number,
    limit: number,
    tail?: boolean,
  ): Promise<ConfigWebConversationPage>;
  readSessionItem(id: string, sequence: number): Promise<ConfigWebConversationItem>;
  readSessionContextAnalysis(id: string): Promise<ConfigWebContextAnalysis>;
  /**
   * 这条会话最近一次请求实际发出的 system prompt。
   *
   * 与 `readSessionContent` 一样按需读：提示词可以有几十 KB，不必跟着 2 秒一次的详情轮询。
   */
  readSessionSystemPrompt(id: string): Promise<ConfigWebSessionPrompt>;
  writeSession(id: string, content: string): Promise<unknown>;

  connectHeartbeat?(onEvent?: (event: { type?: string }) => void): { close(): void } | null;
};

let client: ConfigWebClient | null = null;

/** 宿主在挂载页面组件之前注册实现（一个页面只有一个宿主，所以是模块级单例）。 */
export function setConfigWebClient(next: ConfigWebClient | null): void {
  client = next;
}

function requireClient(): ConfigWebClient {
  if (!client) throw new Error('配置页数据源尚未注册：请在渲染前调用 setConfigWebClient()');
  return client;
}

export function readConfigFile(): Promise<ConfigWebFilePayload> {
  return requireClient().readConfigFile();
}

export function writeConfigFile(content: string): Promise<ConfigWebFilePayload> {
  return requireClient().writeConfigFile(content);
}

export function readMcpDetails(): Promise<ConfigWebMcpDetails> {
  return requireClient().readMcpDetails();
}

export function writeMcpServers(content: string): Promise<ConfigWebMcpDetails> {
  return requireClient().writeMcpServers(content);
}

export function readCapabilityDefaults(): Promise<ConfigWebCapabilityDefaults> {
  return requireClient().readCapabilityDefaults();
}

export function readPromptControls(): Promise<PromptControls> {
  return requireClient().readPromptControls();
}

export function writePromptControls(controls: PromptControls): Promise<PromptControls> {
  return requireClient().writePromptControls(controls);
}

export function writeCapabilityDefaults(input: {
  disabledSkills: string[];
  disabledTools: string[];
  disabledMcpServers: string[];
}): Promise<ConfigWebCapabilityDefaults> {
  return requireClient().writeCapabilityDefaults(input);
}

export function readSkillsDetails(): Promise<ConfigWebSkillsDetails> {
  return requireClient().readSkillsDetails();
}

export function writeSkill(name: string, content: string): Promise<ConfigWebSkillsDetails> {
  return requireClient().writeSkill(name, content);
}

export function createSkill(name: string, content = ''): Promise<ConfigWebSkillsDetails> {
  return requireClient().createSkill(name, content);
}

export function deleteSkill(name: string): Promise<ConfigWebSkillsDetails> {
  return requireClient().deleteSkill(name);
}

export function readPluginsDetails(): Promise<ConfigWebPluginsDetails> {
  return requireClient().readPluginsDetails();
}

export function readPluginStatusRows(id: string): Promise<ConfigWebPluginStatusField[]> | undefined {
  return client?.readPluginStatusRows?.(id);
}

/** 启用 / 停用插件：只写本地状态文件，下一次启动生效。 */
export function setPluginEnabled(id: string, enabled: boolean): Promise<ConfigWebPluginsDetails> {
  const current = requireClient();
  if (typeof current.setPluginEnabled !== 'function') throw new Error('当前宿主不支持启停插件');
  return current.setPluginEnabled(id, enabled).then((details) => {
    // 启停是运行期的事：对话页的入口、快捷条、面板都读同一份清单，写盘后让它们立刻重读。
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('mica:plugins-changed', { detail: { id, enabled } }));
    }
    return details;
  });
}

export function supportsPluginToggle(): boolean {
  return typeof client?.setPluginEnabled === 'function';
}

/** 保存插件设置。页面只在插件声明了 `settings` 时才渲染表单。 */
export function writePluginSettings(id: string, values: Record<string, string>): Promise<ConfigWebPluginsDetails> {
  const current = requireClient();
  if (typeof current.writePluginSettings !== 'function') throw new Error('当前宿主不支持插件设置');
  return current.writePluginSettings(id, values);
}

/** 跑一次插件声明的配置页动作；返回插件自己写的一句话和（可能的）一个可点地址。 */
export function runPluginAction(
  id: string,
  action: string,
  values?: Record<string, string>,
  cwd?: string,
): Promise<ConfigWebPluginActionResult> {
  const current = requireClient();
  if (typeof current.runPluginAction !== 'function') throw new Error('当前宿主不支持插件动作');
  return current.runPluginAction(id, action, values, cwd);
}

/**
 * 试连插件声明的模型接口。
 *
 * 不传 `values` 时测磁盘上已保存的配置；传了就测页面当前填的这一份——用户改完
 * 不用先保存再测。
 */
export function testPluginLlm(id: string, values?: Record<string, string>): Promise<ConfigWebPluginLlmTest> {
  const current = requireClient();
  if (typeof current.testPluginLlm !== 'function') throw new Error('当前宿主不支持测试模型接口');
  return current.testPluginLlm(id, values);
}

/**
 * 试连一个服务商：用页面当前填的地址 / Key / 协议 / 模型发一次真实请求。
 *
 * 失败原因由执行器给出（地址不通、Key 不对、协议不匹配、模型名不存在），页面直接显示。
 */
export async function testProvider(input: ConfigWebProviderTestInput): Promise<ConfigWebProviderTest> {
  const current = requireClient();
  if (typeof current.testProvider !== 'function') throw new Error('当前宿主不支持测试服务商连接');
  return current.testProvider(input);
}

export function supportsPluginSettings(): boolean {
  return typeof client?.writePluginSettings === 'function';
}

/**
 * 这个宿主能不能探测插件的运行条件（辅助功能、屏幕录制、命令行工具）。
 *
 * 插件详情页据此决定是显示实时状态还是「需要桌面应用」——不隐藏这一节，否则用户在
 * 浏览器里看到的是一个「什么都没说」的插件页。
 */
export function supportsDesktopChecks(): boolean {
  return typeof client?.readDesktopChecks === 'function';
}

type DesktopChecksClient = ConfigWebClient & Required<Pick<ConfigWebClient, 'readDesktopChecks'>>;

/** 宿主没有探测能力时交回一份显式的「未知」，页面照常渲染。 */
export async function readDesktopChecks(): Promise<ConfigWebDesktopChecks> {
  if (!supportsDesktopChecks()) return Promise.resolve(unavailableDesktopChecks());
  const result = await (requireClient() as DesktopChecksClient).readDesktopChecks();
  // 「宿主提供了这个方法」本身就是支持：探测结果里不带这个标记，这里补上。
  return { ...result, supported: true };
}

function unavailableDesktopChecks(): ConfigWebDesktopChecks {
  return { supported: false, platform: '', checks: [] };
}

/** 打开系统设置面板。宿主做不到时把原因交回给页面，由它显示在那一行下面。 */
export async function openDesktopSettings(pane: string): Promise<{ ok: boolean; error?: string }> {
  const current = client;
  if (typeof current?.openDesktopSettings !== 'function') {
    return { ok: false, error: '当前宿主不支持打开系统设置' };
  }
  return current.openDesktopSettings(pane);
}

/**
 * 请求系统登记当前这个构建（辅助功能）。
 *
 * 与 `openDesktopSettings` 的区别：它让 macOS 把正在运行的进程加进列表并弹窗，用户勾的
 * 才是这一份；只打开面板时，用户勾到的往往是上次打包留下的旧条目。
 */
export async function requestDesktopAccess(
  id: string,
): Promise<{ ok: boolean; granted?: boolean; error?: string }> {
  const current = client;
  if (typeof current?.requestDesktopAccess !== 'function') {
    return { ok: false, error: '当前宿主不支持请求系统授权' };
  }
  return current.requestDesktopAccess(id);
}

/** 宿主能不能在系统文件管理器里显示一个路径。 */
export function supportsPathReveal(): boolean {
  return typeof client?.revealPath === 'function';
}

/** 宿主能不能在自己的编辑器里打开一个路径。 */
export function supportsPathEditor(): boolean {
  return typeof client?.openPathInEditor === 'function';
}

/**
 * 这个宿主有没有系统的文件夹选择器。
 *
 * 桌面宿主有（主进程开面板），浏览器宿主没有——字段据此决定是画「选择文件夹…」
 * 还是只留手动输入的「添加目录」。
 */
export function supportsDirectoryPicker(): boolean {
  return typeof client?.pickDirectory === 'function';
}

/**
 * 打开系统文件夹选择器。用户取消时返回 `{ canceled: true }`，不算错误；
 * 宿主根本没有这个能力时也只回一条错误文案，由调用方决定要不要显示。
 */
export async function pickDirectory(
  options: ConfigWebPickDirectoryOptions = {},
): Promise<ConfigWebPickDirectory> {
  const current = client;
  if (typeof current?.pickDirectory !== 'function') {
    return { canceled: true, error: '当前宿主没有系统的文件夹选择器' };
  }
  return current.pickDirectory(options);
}

/**
 * 在系统文件管理器里显示这个路径（文件会选中它本身）。
 *
 * 目标是文件还是目录由宿主判定：页面看得见的只有一行文本，`/a/b` 到底是不是目录
 * 只有那台机器答得上来。
 */
export async function revealPath(path: string): Promise<ConfigWebPathAction> {
  const current = client;
  if (typeof current?.revealPath !== 'function') {
    return { ok: false, path, error: '当前宿主不能打开系统文件管理器' };
  }
  return current.revealPath(path);
}

/** 在宿主的编辑器里打开这个路径（桌面端会收起设置页、把它放到主区）。 */
export async function openPathInEditor(path: string): Promise<ConfigWebPathAction> {
  const current = client;
  if (typeof current?.openPathInEditor !== 'function') {
    return { ok: false, path, error: '当前宿主没有可以打开文件的编辑器' };
  }
  return current.openPathInEditor(path);
}

/**
 * 这个宿主能不能读到受控浏览器的数据（桌面运行时能，浏览器宿主不能）。
 *
 * 注意它**不再决定侧栏条目是否出现**：这一节的入口默认就在（见 layout/Sidebar.tsx），
 * 拿不到数据时由 `readBrowserControlDetails()` 交回显式「未开启」的详情，页面照常说明白。
 */
export function supportsBrowserControl(): boolean {
  return typeof client?.readBrowserControlDetails === 'function';
}

type BrowserControlClient = ConfigWebClient & Required<Pick<ConfigWebClient, 'readBrowserControlDetails'>>;

/**
 * 读详情。宿主没有这个能力时**不抛错**，而是交回一份显式「未开启」的详情 —— 侧栏条目
 * 默认可见，页面必须能在没有服务的情况下正常渲染并提示未开启。
 */
export function readBrowserControlDetails(): Promise<ConfigWebBrowserControlDetails> {
  if (!supportsBrowserControl()) return Promise.resolve(unavailableBrowserControlDetails());
  return requireBrowserControl().readBrowserControlDetails();
}

function requireBrowserControl(): BrowserControlClient {
  const current = requireClient();
  if (!supportsBrowserControl()) throw new Error('当前宿主不支持受控浏览器');
  return current as BrowserControlClient;
}

/**
 * 这个宿主能不能读到终端控制的数据（桌面运行时能，浏览器宿主不能）。
 * 与 `supportsBrowserControl()` 同理：它不影响侧栏条目，只决定数据从哪来。
 */
export function supportsTerminalControl(): boolean {
  return typeof client?.readTerminalControlDetails === 'function';
}

type TerminalControlClient = ConfigWebClient & Required<Pick<ConfigWebClient, 'readTerminalControlDetails'>>;

/** 读详情。宿主没有这个能力时交回一份显式「未开启」的详情，页面照常渲染。 */
export function readTerminalControlDetails(): Promise<ConfigWebTerminalControlDetails> {
  if (!supportsTerminalControl()) return Promise.resolve(unavailableTerminalControlDetails());
  return requireTerminalControl().readTerminalControlDetails();
}

function requireTerminalControl(): TerminalControlClient {
  const current = requireClient();
  if (!supportsTerminalControl()) throw new Error('当前宿主不支持终端控制');
  return current as TerminalControlClient;
}

/** 这个宿主能不能读到性能数据（桌面运行时能，浏览器宿主不能）。 */
export function supportsPerformance(): boolean {
  return typeof client?.readPerformanceDetails === 'function';
}

type PerformanceClient = ConfigWebClient &
  Required<Pick<ConfigWebClient, 'readPerformanceDetails' | 'clearPerformanceLogs'>>;

/** 宿主没有这个能力时交回一份显式「不可用」的详情，页面照常渲染。 */
export function readPerformanceDetails(options?: {
  limit?: number;
  buckets?: number;
  timeline?: number;
  maxBytes?: number;
}): Promise<ConfigWebPerformanceDetails> {
  if (!supportsPerformance()) return Promise.resolve(unavailablePerformanceDetails());
  return requirePerformance().readPerformanceDetails!(options);
}

export function clearPerformanceLogs(): Promise<{ removed: number }> {
  if (!supportsPerformance()) return Promise.resolve({ removed: 0 });
  return requirePerformance().clearPerformanceLogs();
}

/** 这个宿主能不能拍堆快照（桌面外壳能，浏览器宿主不能）。 */
export function supportsHeapSnapshot(): boolean {
  return typeof client?.takeHeapSnapshot === 'function';
}

export function takeHeapSnapshot(options?: { windowId?: number }): Promise<{
  ok: boolean;
  path?: string;
  bytes?: number;
  error?: string;
}> {
  if (!supportsHeapSnapshot()) {
    return Promise.resolve({ ok: false, error: '只有桌面应用能拍堆快照' });
  }
  return client!.takeHeapSnapshot!(options);
}

function requirePerformance(): PerformanceClient {
  const current = requireClient();
  if (!supportsPerformance()) throw new Error('当前宿主不支持性能诊断');
  return current as PerformanceClient;
}

function unavailablePerformanceDetails(): ConfigWebPerformanceDetails {
  return {
    available: false,
    dir: '',
    files: [],
    totals: {
      events: 0,
      errors: 0,
      warns: 0,
      slowCalls: 0,
      samples: 0,
      hiddenSamples: 0,
      spanMs: 0,
      memSamples: 0,
      peakRssMB: 0,
    },
    pending: 0,
    buckets: [],
    timeline: [],
    memory: [],
    processes: [],
    events: [],
  };
}

export function readSessionsDetails(): Promise<ConfigWebSessionsDetails> {
  return requireClient().readSessionsDetails();
}

export function readSessionDetails(
  id: string,
  options?: { includeTurnTimings?: boolean },
): Promise<ConfigWebSessionDetails> {
  return requireClient().readSessionDetails(id, options);
}

export function readSessionContent(id: string): Promise<{ content: string }> {
  return requireClient().readSessionContent(id);
}

export function readSessionConversationPage(
  id: string,
  offset: number,
  limit: number,
  tail = false,
): Promise<ConfigWebConversationPage> {
  return requireClient().readSessionConversationPage(id, offset, limit, tail);
}

export function readSessionItem(id: string, sequence: number): Promise<ConfigWebConversationItem> {
  return requireClient().readSessionItem(id, sequence);
}

export function readSessionContextAnalysis(id: string): Promise<ConfigWebContextAnalysis> {
  return requireClient().readSessionContextAnalysis(id);
}

export function readSessionSystemPrompt(id: string): Promise<ConfigWebSessionPrompt> {
  return requireClient().readSessionSystemPrompt(id);
}

export function writeSession(id: string, content: string): Promise<unknown> {
  return requireClient().writeSession(id, content);
}

export function readRolesDetails(): Promise<ConfigWebRolesDetails> {
  return requireClient().readRolesDetails();
}

export function writeRole(name: string, content: string): Promise<ConfigWebRolesDetails> {
  return requireClient().writeRole(name, content);
}

export function createRole(name: string, content = ''): Promise<ConfigWebRolesDetails> {
  return requireClient().createRole(name, content);
}

export function deleteRole(name: string): Promise<ConfigWebRolesDetails> {
  return requireClient().deleteRole(name);
}

export function writeDefaultRole(name: string): Promise<ConfigWebRolesDetails> {
  return requireClient().writeDefaultRole(name);
}

export function connectHeartbeat(onEvent?: (event: { type?: string }) => void): { close(): void } | null {
  return client?.connectHeartbeat?.(onEvent) ?? null;
}
