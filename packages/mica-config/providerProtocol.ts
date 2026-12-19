/** Public configuration names; Pi API names are translated by the model client. */
export const PROVIDER_PROTOCOLS = [
  'openai_chat_completions',
  'openai_responses',
  'anthropic_messages',
  'google_generative_ai',
] as const;

export type ProviderProtocol = (typeof PROVIDER_PROTOCOLS)[number];

/** 各协议给人看的名字：配置页与插件模型摘要共用一份，避免两处漂移。 */
export const PROVIDER_PROTOCOL_LABELS: Record<ProviderProtocol, string> = {
  openai_chat_completions: 'Chat Completions',
  openai_responses: 'Responses',
  anthropic_messages: 'Anthropic Messages',
  google_generative_ai: 'Google Generative AI',
};

export function isProviderProtocol(value: unknown): value is ProviderProtocol {
  return typeof value === 'string' && PROVIDER_PROTOCOLS.includes(value as ProviderProtocol);
}
