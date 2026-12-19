/**
 * 插件与「自己发一次模型请求」之间的能力面。
 *
 * 起标题、写 commit message 这类后台任务都不属于主对话：它们有自己的服务商与
 * 模型选择，也不该把请求内容塞进会话上下文。但它们**是本会话产生的
 * 开销**——插件自己用 fetch 发出去，这笔用量既没有记录口径，也进不了 Stats。
 *
 * 所以请求本身交给宿主：宿主按服务商 id 或默认模型解析出地址/协议，发一次「system + user → 文本」，
 * 把用量记进会话（`origin: 'plugin'`），插件只负责提示词与结果处理。协议分支、超时、
 * endpoint 拼接因此只有一份实现，插件之间不会再各漂各的。
 *
 * 边界与 `ctx.agent` / `ctx.subagents` 一致：插件拿不到 provider 配置，也改不到
 * 会话用量以外的任何东西。
 */

/** 插件请求与主会话共用 pi-ai 支持的协议。 */
export type PluginModelProtocol = import('@packages/mica-config/index.js').ProviderProtocol;

export type PluginModelUsage = {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  totalTokens: number;
};

export type PluginModelRequest = {
  /**
   * 这次请求在界面上叫什么（Stats 里按它分组/标注），例如「自动起标题」。
   * 同一插件可以有多条用途，各自单独记账。
   */
  purpose: string;
  /** Opaque originating session captured before asynchronous work starts. */
  owner?: unknown;
  /** 系统提示词。 */
  system: string;
  /** 唯一的用户消息正文。 */
  user: string;
  /** 模型名；留空时由服务商 / 默认模型决定。直接给 `baseUrl` 时必填。 */
  model?: string;
  /**
   * 指定服务商 id（配置文档的 `providers[].id`）：由宿主按当前配置解析地址 / Key / 协议，
   * 已禁用或不存在的服务商会直接报错。留空时走配置页的默认模型（`defaultModel`，未配置时
   * 取第一个启用服务商）。
   *
   * `ctx.llm` 的自定义模型与降级都走这一条：插件不掌握 provider 配置，也不该自己拼地址。
   */
  providerId?: string;
  /**
   * 直接给接口（底层入口的逃生舱）：地址 / Key / 协议都由调用方给出，不查配置。
   * 给了它就忽略 `providerId`。
   */
  baseUrl?: string;
  apiKey?: string;
  protocol?: PluginModelProtocol;
  /** 默认 60s；部分推理模型吐 reasoning 要 5~14s，别设太小。 */
  timeoutMs?: number;
  signal?: AbortSignal;
};

export type PluginModelResult = {
  text: string;
  /** 本次请求的用量；宿主拿不到 provider 用量时为 null。 */
  usage: PluginModelUsage | null;
};

export type PluginModelsApi = {
  /**
   * 发一次请求并等结果。
   *
   * 失败以异常形态抛回：要不要重试、要不要降级、要不要上报健康状态都由插件决定。
   * 不会触碰主对话上下文，也不会写进 `usageHistory`（那是主请求的位置）。
   *
   * `ctx.llm` 在这一层之上做的自动降级与它无关：那是「插件选的服务商 / 模型不可用」这一
   * 件事的统一处理，写在这里的话每个插件都得自己抄一遍，而且拿不到配置里的服务商列表。
   */
  request(request: PluginModelRequest): Promise<PluginModelResult>;
};

/**
 * 宿主实现的请求入口。`PluginManager` 按插件 id 绑定后再交给插件——记账与日志都挂着
 * 插件身份，插件声明不到别人名下。
 */
export type PluginModelsHandler = (
  pluginId: string,
  request: PluginModelRequest,
) => Promise<PluginModelResult>;
