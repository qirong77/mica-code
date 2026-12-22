import { getConfig } from './config.js';
import { isProviderEnabled, providerForModel, providerHeaders } from './types.js';
import type { ProviderProtocol } from './types.js';
import { PROVIDER_PROTOCOL_LABELS } from './providerProtocol.js';

/**
 * 「当前主配置的接口是什么」的唯一解析。
 *
 * 三个地方需要它：插件「跟随默认模型」或选定服务商时宿主替它填地址 / Key / 协议 / 模型
 * （没有会话上下文的一次性宿主，例如 `mica commit`）；配置页的「测试连接」与插件模型摘要
 * 也用它。几处读同一份规则，避免「页面测的是 A、实际打到 B」。
 */

export type ActiveProviderConfig = {
  providerId: string;
  baseUrl: string;
  apiKey: string;
  protocol: ProviderProtocol;
  model: string;
  /** 该服务商要求的额外请求头；没有配置时为空对象，调用方可以直接展开。 */
  headers: Record<string, string>;
};

/**
 * `override` 用来跟会话走：会话在运行中切过 provider / model 之后，插件请求也该打到
 * 那一个，而不是配置页里那个全局默认。
 */
export function readActiveProviderConfig(override: { providerId?: string; model?: string } = {}): ActiveProviderConfig {
  const config = getConfig();
  // 顺序与主对话一致：会话钉住的 provider → 模型名自带的 `provider/model` 前缀 →
  // 当前默认 provider。插件「只换模型名」时才不会打到不认识这个模型的服务商上。
  const providerId = override.providerId || providerForModel(config, override.model)?.id || config.provider;
  const provider = config.providers.find((item) => item.id === providerId);
  if (!provider) {
    throw new Error(`没有可用的模型服务商：${providerId || '(空)'}。请先在配置页添加服务商。`);
  }
  if (!isProviderEnabled(provider)) {
    throw new Error(`模型服务商 ${provider.id} 已禁用，请先在配置页启用。`);
  }
  const model =
    override.model ||
    (provider.id === config.provider ? config.model : (provider.models?.[0] ?? '')) ||
    (provider.models?.[0] ?? '');
  return {
    providerId: provider.id,
    baseUrl: provider.api_base,
    apiKey: provider.api_key ?? '',
    protocol: provider.protocol,
    model,
    headers: providerHeaders(provider) ?? {},
  };
}

/** 已启用的服务商与它们的模型列表：插件模型设置里「服务商 + 模型」下拉的候选来源。 */
export function readEnabledProviderModels(): { id: string; models: string[] }[] {
  return getConfig().providers
    .filter((provider) => isProviderEnabled(provider))
    .map((provider) => ({
      id: provider.id,
      models: Array.isArray(provider.models)
        ? provider.models.filter((model): model is string => typeof model === 'string' && model.trim().length > 0)
        : [],
    }));
}

/**
 * 配置页的默认模型（`defaultModel`，未配置时取第一个启用服务商的第一个模型）。
 *
 * 插件「跟随默认模型」时显示的摘要与是否可用都取这一份：配置页与桌面会话设置口径一致。
 */
export function readDefaultModelInfo(): { summary: string; available: boolean } {
  try {
    const active = readActiveProviderConfig();
    const available = Boolean(active.baseUrl && active.model);
    return {
      available,
      summary: available
        ? `默认模型 · ${PROVIDER_PROTOCOL_LABELS[active.protocol]} · ${active.model}`
        : '配置页里还没有可用的默认模型',
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    // 配置尚未装载（单测、还没初始化的进程）不是用户配置问题，不把内部报错当摘要显示。
    const loaded = message && !/not been loaded/i.test(message);
    return { available: false, summary: loaded ? message : '配置页里还没有可用的默认模型' };
  }
}
