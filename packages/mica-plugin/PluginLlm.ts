import type { PluginModelResult, PluginModelsApi } from './PluginModels.js';
import type { PluginHealthStore } from './PluginHealth.js';
import type { PluginSettingField } from './PluginSettings.js';
import { resolveUseDefaultModel } from '@packages/mica-common/index.js';

/**
 * 插件需要自己调模型时的那一份配置。
 *
 * 起标题、写 commit message、长回复摘要都属于「后台自己问一次模型」：它们在设置里只选
 * 「服务商 + 模型」，或者干脆跟随配置页的默认模型，插件里不该把这件事再抄一遍。所以配置
 * 只有一个来源——清单里的 `llm` 声明，字段（`useDefaultModel` / `provider` / `model`）由
 * 这里统一生成：
 *
 * - 存储、校验、按会话覆盖仍然走 `settings` 那一套，不新增第二种读写；
 * - 页面把 `group: 'llm'` 的字段收进同一个面板，服务商与模型从配置里的服务商列表里选；
 * - 插件通过 `ctx.llm.config()` / `ctx.llm.request()` 拿到解析好的配置，不用自己拼。
 */

/**
 * 清单里的 `llm` 声明。
 *
 * 只有一项能力：「这个插件要一个模型接口」。所有声明的插件都自带两条路——跟随配置页的
 * 默认模型，或在已配置的服务商里选一个服务商与模型；自定义配置调用失败时自动降级为
 * 默认模型。插件作者不需要（也不能）逐个开关这个能力。
 */
export type PluginLlmSpec = {
  /** 面板标题，例如「起标题模型」。缺省用「模型接口」。 */
  label?: string;
  /** 面板说明：这一项在什么时候会被调用、花的是谁的钱。 */
  description?: string;
};

export type PluginLlmConfig = {
  /** 跟随配置页的默认模型（`defaultModel`，未配置时取第一个启用服务商）。 */
  useDefaultModel: boolean;
  /** 自定义时选定的服务商 id（配置文档 `providers[].id`）。 */
  provider: string;
  /** 自定义时选定的模型名（属于该服务商的 `models` 列表）。 */
  model: string;
};

/** 这些键由 `llm` 声明生成，不允许再在 `settings` 里重复声明。 */
export const PLUGIN_LLM_SETTING_KEYS = ['useDefaultModel', 'provider', 'model'] as const;

export function isPluginLlmSettingKey(key: string): boolean {
  return (PLUGIN_LLM_SETTING_KEYS as readonly string[]).includes(key);
}

/**
 * 把 `llm` 声明展开成普通设置字段。
 *
 * 展开而不是另建一套存储：校验、按会话覆盖、配置页表单因此都只有一条路径，插件作者
 * 也只写一次声明。字段顺序就是面板里的顺序。
 */
export function pluginLlmSettingFields(_spec: PluginLlmSpec = {}): PluginSettingField[] {
  // 跟随默认模型时下面两项不生效，所以不能因为「留空」报错；关掉之后它们就是必填项。
  const requiredWhen = { key: 'useDefaultModel', equals: 'false' };
  return [
    {
      key: 'useDefaultModel',
      label: '跟随默认模型',
      type: 'switch',
      default: 'true',
      group: 'llm',
      perSession: true,
      description:
        '使用配置页里的新会话默认模型；请求失败时也会自动降级到这里。关掉后从已配置的服务商与模型里选一个。',
    },
    {
      key: 'provider',
      label: '服务商',
      type: 'select',
      required: true,
      requiredWhen,
      group: 'llm',
      perSession: true,
      description: '从配置页已启用的服务商里选择。候选由宿主按当前配置提供，不写在清单里。',
    },
    {
      key: 'model',
      label: '模型',
      type: 'select',
      required: true,
      requiredWhen,
      group: 'llm',
      perSession: true,
      description: '所选服务商模型列表里的一个模型。',
    },
  ];
}

/** 解析后的配置：设置文件里的字符串 → 运行期可直接用的字段。 */
export function resolvePluginLlmConfig(values: Record<string, string | undefined>): PluginLlmConfig {
  return {
    useDefaultModel: resolveUseDefaultModel(values),
    provider: (values.provider ?? '').trim(),
    model: (values.model ?? '').trim(),
  };
}

/** 缺少配置时插件应当上报「待配置」，而不是发一次注定失败的请求。 */
export function isPluginLlmConfigured(config: PluginLlmConfig): boolean {
  if (config.useDefaultModel) return true;
  return Boolean(config.provider && config.model);
}

/** 人读的一句话，用于健康状态与 `/commit` 这类输出。 */
export function describePluginLlm(config: PluginLlmConfig): string {
  if (config.useDefaultModel) return '跟随默认模型';
  if (!config.provider || !config.model) return '未配置';
  return `${config.provider} · ${config.model}`;
}

/** 一个可选的服务商：模型下拉的候选来自它自己的 `models` 列表。 */
export type PluginLlmProviderOption = {
  id: string;
  models: string[];
};

/**
 * 默认模型的展示信息（配置页的 `defaultModel`，未配置时取第一个启用服务商）。
 *
 * 两个宿主知道的 provider 信息不同，但「跟随 / 独立」的判定与是否可用必须同源，
 * 否则页面会显示一个不会发出去的值。
 */
export type PluginLlmDefaultModelInfo = {
  /** 例如「默认模型 · Chat Completions · gpt-5」。 */
  summary: string;
  available: boolean;
};

export type PluginLlmView = {
  label: string;
  description: string;
  /** 生效配置的人读摘要。 */
  summary: string;
  configured: boolean;
  /** 自定义时要选的服务商与模型候选（已禁用的服务商不列）。 */
  providers: PluginLlmProviderOption[];
};

export type PluginLlmViewContext = {
  defaultModel?: PluginLlmDefaultModelInfo;
  providers?: PluginLlmProviderOption[];
};

export function describePluginLlmView(
  spec: PluginLlmSpec,
  values: Record<string, string | undefined>,
  context: PluginLlmViewContext = {},
): PluginLlmView {
  const config = resolvePluginLlmConfig(values);
  const providers = context.providers ?? [];
  const view = {
    label: spec.label ?? '模型接口',
    description: spec.description ?? '这个插件会用它自己问一次模型。',
    providers,
  };
  if (config.useDefaultModel) {
    const available = context.defaultModel?.available === true;
    return {
      ...view,
      summary: context.defaultModel?.summary ?? '配置页里还没有可用的默认模型',
      configured: available,
    };
  }
  if (!config.provider || !config.model) {
    return { ...view, summary: '未选择服务商与模型', configured: false };
  }
  const label = `${config.provider} · ${config.model}`;
  const option = providers.find((provider) => provider.id === config.provider);
  if (!option) {
    return { ...view, summary: `${label}（服务商不可用）`, configured: false };
  }
  if (option.models.length > 0 && !option.models.includes(config.model)) {
    return { ...view, summary: `${label}（模型不在该服务商列表）`, configured: false };
  }
  return { ...view, summary: label, configured: true };
}

/** `ctx.llm.request` 的入参：模型配置由组件填，插件只给提示词与用途。 */
export type PluginLlmRequest = {
  /** 这次请求在 Stats 里叫什么，例如「自动起标题」。 */
  purpose: string;
  owner?: unknown;
  system: string;
  user: string;
  /** 覆盖模型（同一插件里某一次想换小模型）；不填用配置里的。 */
  model?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
};

/**
 * 插件侧的模型入口：配置与请求合成一件事。
 *
 * 起标题、提交说明、长回复摘要原先各自把 `baseUrl + apiKey + protocol + model`
 * 拼进 `ctx.models.request`，每处都要记得补齐四项、记得判断「没配就别发」。
 * 现在它们只声明 `llm`，读 `ctx.llm.config()`、发 `ctx.llm.request()`：
 *
 * - 记账仍走 `ctx.models`，Stats 里照样能看到这笔开销；
 * - 「跟随默认模型」与「选定服务商」都由宿主解析成真实地址，插件不需要认识 provider；
 * - 没配置时 `request` 直接抛错，调用方按「待配置」上报，不会发一次注定失败的请求。
 */
export type PluginLlmApi = {
  /** 当前生效的配置（全局设置 + 本会话覆盖）。 */
  config(owner?: unknown): PluginLlmConfig;
  configured(owner?: unknown): boolean;
  /** 人读的一句话，便于健康状态与命令输出；已降级到默认模型时会标出来。 */
  describe(owner?: unknown): string;
  request(request: PluginLlmRequest): Promise<PluginModelResult>;
};

export type CreatePluginLlmApiOptions = {
  spec: PluginLlmSpec;
  /** 全局设置 + 会话覆盖合并后的值；每次调用重新读，改完立刻生效。 */
  readValues: (owner?: unknown) => Record<string, string | undefined>;
  /** 宿主的请求实现（已按插件 id 绑定，记账挂在插件名下）。 */
  models?: PluginModelsApi['request'];
  /**
   * 降级时上报一次：配置的服务商 / 模型坏了是用户可见的故障，不能只留在日志里。
   * 不传就不上报（测试与没有健康通道的宿主）。
   */
  health?: Pick<PluginHealthStore, 'report'> & Partial<Pick<PluginHealthStore, 'read'>>;
};

const LLM_DEGRADED_ISSUE = 'llm:degraded';

export function createPluginLlmApi(options: CreatePluginLlmApiOptions): PluginLlmApi {
  const readConfig = (owner?: unknown) => resolvePluginLlmConfig(options.readValues(owner));
  // 配置的服务商 / 模型不可用时降级为默认模型。记住「这一份配置已经失败过」：之后的请求
  // 直接走默认模型，不再先白白失败一次；用户改过任何一项（指纹变化）就重新尝试自己的配置。
  let degradedFingerprint: string | null = null;
  let degradedConfigFingerprint: string | null = null;
  let reportedFingerprint: string | null = null;

  const recovered = () => {
    const wasDegraded = degradedFingerprint !== null;
    degradedFingerprint = null;
    degradedConfigFingerprint = null;
    reportedFingerprint = null;
    try {
      if (wasDegraded || options.health?.read?.(LLM_DEGRADED_ISSUE)?.level === 'warn') {
        options.health?.report({
          issueKey: LLM_DEGRADED_ISSUE, level: 'ok', message: '模型配置已恢复，当前请求不再降级',
        });
      }
    } catch { /* Health IO must never resend an already successful, billable request. */ }
  };

  const send = (request: PluginLlmRequest, config: PluginLlmConfig, degraded: boolean) => {
    const models = options.models;
    if (!models) throw new Error('宿主没有提供模型请求能力（requires 里缺 models）');
    const named = request.model?.trim() ?? '';
    // 降级时连服务商与模型一起清空：让宿主用配置页当前的默认模型，而不是继续索要那个
    // 在别处并不存在的名字。
    const useDefaultModel = degraded || config.useDefaultModel;
    return models({
      purpose: request.purpose,
      ...(request.owner === undefined ? {} : { owner: request.owner }),
      system: request.system,
      user: request.user,
      timeoutMs: request.timeoutMs,
      signal: request.signal,
      ...(useDefaultModel
        ? { model: degraded ? '' : named }
        : { providerId: config.provider, model: named || config.model }),
    });
  };

  return {
    config: readConfig,
    configured: (owner) => isPluginLlmConfigured(readConfig(owner)),
    describe: (owner) => {
      const config = readConfig(owner);
      const text = describePluginLlm(config);
      // 跟随默认模型时也可能降级（点名的模型在默认模型下不存在），所以这里不写「为默认模型」。
      return degradedConfigFingerprint === pluginLlmFingerprint(config) ? `${text}（已降级）` : text;
    },
    async request(request) {
      const config = readConfig(request.owner);
      if (!options.models) throw new Error('宿主没有提供模型请求能力（requires 里缺 models）');
      if (!isPluginLlmConfigured(config)) throw new Error('模型配置未完成：请在插件设置里选择服务商与模型');
      const fingerprint = pluginLlmFingerprint(config, request.model);
      if (degradedFingerprint === fingerprint) return send(request, config, true);

      try {
        const result = await send(request, config, false);
        // A cached fallback succeeding is not recovery. Only a successful request
        // to the selected primary/effectively changed configuration clears this issue.
        recovered();
        return result;
      } catch (error) {
        // 已经跟随默认模型且没点名模型时没有第二个目标；用户主动中断时也不重发。
        if (!canFallback(request, config, error)) throw error;
        let result: PluginModelResult;
        try {
          result = await send(request, config, true);
        } catch (fallbackError) {
          throw withFallbackFailure(error, fallbackError);
        }
        // 只有降级确实成功了才记住：两边都失败多半是网络问题，下次仍先试用户选的配置。
        degradedFingerprint = fingerprint;
        degradedConfigFingerprint = pluginLlmFingerprint(config);
        if (reportedFingerprint !== fingerprint) {
          reportedFingerprint = fingerprint;
          try {
            options.health?.report({
              issueKey: LLM_DEGRADED_ISSUE,
              level: 'warn',
              message: `配置的模型不可用，已降级为默认模型：${errorMessage(error)}`,
              hint: '到插件设置里检查服务商与模型；改动后会自动重新尝试。',
            });
          } catch { /* The successful fallback result remains usable if health storage fails. */ }
        }
        return result;
      }
    },
  };
}

/** 一份插件模型配置的身份：用户改过任何一项就重新尝试自己的服务商与模型。 */
function pluginLlmFingerprint(config: PluginLlmConfig, model?: string): string {
  // Inactive provider fields do not change the effective default-model target;
  // an explicit request model does, and must not inherit another model's fallback.
  const named = model?.trim() || '';
  if (config.useDefaultModel) return JSON.stringify([true, named]);
  return JSON.stringify([false, config.provider, named || config.model]);
}

/**
 * 还有没有第二个目标可试。
 *
 * 已经跟随默认模型、又没有点名模型时，「降级」只是把同一个目标再发一次；用户主动中断
 * （关页面、按停止）时也不能悄悄再发一次请求。
 */
function canFallback(request: PluginLlmRequest, config: PluginLlmConfig, error: unknown): boolean {
  if (request.signal?.aborted) return false;
  const name = error && typeof error === 'object' ? (error as { name?: unknown }).name : undefined;
  if (name === 'AbortError') return false;
  if (!config.useDefaultModel) return true;
  return Boolean(request.model?.trim());
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 降级也没成功时抛原始错误（信息量更大），把降级失败的原因附在后面。 */
function withFallbackFailure(primary: unknown, fallback: unknown): Error {
  const error = primary instanceof Error ? primary : new Error(errorMessage(primary));
  error.message = `${error.message}；降级为默认模型也失败：${errorMessage(fallback)}`;
  return error;
}
