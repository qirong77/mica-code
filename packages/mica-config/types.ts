import type { ProviderProtocol } from './providerProtocol.js';

export { PROVIDER_PROTOCOLS, isProviderProtocol, type ProviderProtocol } from './providerProtocol.js';

/**
 * 我们认得名字的档位，只用于排序与界面文案。
 *
 * **可选档位不来自这里，而来自模型规则**：各厂商的档位集合并不相同（`minimal`、
 * `max`、`on` …），把它们折算成统一的五档等于替模型编造别名——`max` 被发成
 * `xhigh` 会被拒绝，`minimal` 被折成 `low` 则根本不是用户选的那一档。
 */
export const KNOWN_EFFORT_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'ultra', 'max', 'on'] as const;
export const DEFAULT_MODEL_CONTEXT_SIZE = 256;

export type KnownEffortLevel = (typeof KNOWN_EFFORT_LEVELS)[number];
/** 模型声明的档位名；已知名字有提示，其余厂商自定义的名字同样合法。 */
export type EffortOption = KnownEffortLevel | (string & {});
export type ModelRequestPatch = Record<string, unknown>;
export type ModelEffortRule = Partial<Record<ProviderProtocol, ModelRequestPatch>>;

export interface ProviderDefinition {
  id: string;
  /** Disabled providers remain in the config document but cannot be selected or used. */
  disabled?: boolean;
  api_base: string;
  api_key?: string;
  protocol: ProviderProtocol;
  models?: string[];
  /**
   * 每次请求都要带的额外 HTTP 头，原样合并进传输层（同名时以这里为准）。
   *
   * 有些网关把路由信息放在头里而不是路径或字段上（例如 OpenCode Go 的
   * `x-opencode-session`），只靠 api_base 表达不出来；这类头的值由服务商规定，
   * 所以按「键 → 值」原样透传，我们不解释语义。
   */
  headers?: Record<string, string>;
  /**
   * 该服务商下所有模型是否发送 effort / thinking 参数；缺省按开启处理。
   */
  supportsEffort?: boolean;
  /**
   * 该服务端真实接受的档位名，按从弱到强排列。
   *
   * 只用于 models.dev 没有收录的模型（自建网关、私有部署）：有元数据时一律以模型自己的
   * 档位为准，这里不参与。填进来的名字会原样写入该协议的 effort / thinking level
   * 字段，所以必须写服务端认的取值，而不是我们习惯的叫法。
   */
  effortLevels?: EffortOption[];
}

export interface PersistedMicaConfig {
  providers: ProviderDefinition[];
  /** Role used when creating a new session; existing sessions keep their snapshot. */
  defaultRole?: string;
  /** New-session model selection; omitted means the first provider and its first model. */
  defaultModel?: {
    provider: string;
    model: string;
    effort?: EffortOption;
  };
  /**
   * Default capability selection copied into new sessions. Existing sessions keep
   * their own snapshot, so changing this never rewrites an open conversation.
   */
  capabilityDefaults?: {
    disabledSkills?: string[];
    enabledSkills?: string[];
    disabledTools?: string[];
    disabledMcpServers?: string[];
  };
  [key: string]: unknown;
}

export interface IMicaConfig extends PersistedMicaConfig {
  provider: string;
  model: string;
  effort: EffortOption;
  contextWindowSize: number;
  providers: ProviderDefinition[];
}

export type ModelRule = {
  name: string;
  modelKeysIncludes: string[];
  contextSize: number;
  /** The transport uses a default budget when there is no declared window to display. */
  contextSizeIsFallback?: true;
  /** Whether the model accepts image input. Missing/true means vision-capable. */
  supportsVision?: boolean;
  defaultEffort: EffortOption;
  /**
   * 该模型真实可选的档位：键就是模型/厂商自己使用的档位名，每档带各协议自己的
   * 请求参数补丁。空对象表示没有可用的 effort 控制（非推理模型，或元数据没说明
   * 怎么控制它）——此时任何档位都不发送参数，也不替它猜。
   */
  efforts: Partial<Record<EffortOption, ModelEffortRule>>;
};

export type ResolvedEffortParams = Record<string, unknown>;

/**
 * 档位名的语法校验。
 *
 * 具体某档是否可用由模型规则决定（见 `normalizeModelEffort`），这里只挡明显不是
 * 档位名的东西（空串、带空格、超长），因为可选集合随模型变化，没有全局枚举。
 */
export function isEffortLevelName(value: unknown): value is EffortOption {
  return typeof value === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(value);
}

export function providerSupportsModel(provider: ProviderDefinition, model: string): boolean {
  if (!Array.isArray(provider.models) || provider.models.length === 0) return true;
  return provider.models.includes(model);
}

/**
 * 该服务商要额外带的请求头，已去掉不是「非空名字 → 字符串值」的条目。
 *
 * 配置在写盘前已经校验过一次，但会话快照、环境变量合成的服务商、手改过的库都可能带进
 * 别的东西：传输层只认字符串，宁可少带一个头，也不要把 `[object Object]` 发给对方。
 */
export function providerHeaders(provider: Pick<ProviderDefinition, 'headers'>): Record<string, string> | undefined {
  const source = provider.headers;
  if (!source || typeof source !== 'object' || Array.isArray(source)) return undefined;
  const entries = Object.entries(source).flatMap(([name, value]) => {
    const key = name.trim();
    if (!key || typeof value !== 'string') return [];
    return [[key, value] as [string, string]];
  });
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/** A provider is usable unless it is explicitly disabled in the config document. */
export function isProviderEnabled(provider: Pick<ProviderDefinition, 'disabled'>): boolean {
  return provider.disabled !== true;
}

/**
 * 这个模型实际由哪个 provider 服务：带 `provider/model` 前缀时按最长前缀匹配，
 * 否则算在当前 provider 上（常驻会话里的裸模型名就是这种）。
 *
 * 档位、上下文窗口这类元数据都跟着「谁在服务」走：同一个模型名挂在网关上时
 * 可选档位可能与厂商自己的条目不同，所以要先把归属解出来再查。
 */
export function providerForModel(
  config: Pick<IMicaConfig, 'providers' | 'provider'>,
  model: string | undefined,
): ProviderDefinition | undefined {
  if (model) {
    const matched = [...config.providers]
      .sort((left, right) => right.id.length - left.id.length)
      .find((provider) => model.startsWith(`${provider.id}/`));
    if (matched) return matched;
  }
  const current = config.providers.find((provider) => provider.id === config.provider);
  return current && isProviderEnabled(current) ? current : undefined;
}

export function firstProviderModel(provider: ProviderDefinition | Record<string, unknown>): string | undefined {
  if (Array.isArray(provider.models)) {
    return provider.models.find((model): model is string => typeof model === 'string' && model.trim().length > 0);
  }
  return undefined;
}

