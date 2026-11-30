// 从具体文件取类型：这个模块会被桌面运行时复用，经 `index.js` 会拖进整个 agent 包
import type { ConversationItem } from '@packages/mica-agent/core/Conversation.js';
import { PiHistoryNormalizer } from '@packages/mica-agent/providers/PiHistoryNormalizer.js';
import type { Message } from '@earendil-works/pi-ai';
import { getSystemMessageText } from '@earendil-works/pi-ai/utils/text';
import type { ProviderProtocol } from '@packages/mica-config/index.js';
import type { ConfigWebConversationDetails, ConfigWebConversationItem } from '../shared/types.js';

export type ConfigWebConversationSource = {
  providerId: string;
  protocol: ProviderProtocol;
  model: string;
  systemPrompt?: string;
  /** Current role text for display when an older snapshot has no recorded prompt. */
  referencePrompt?: string;
  messages: Message[];
};

/** Normalizes provider messages into display items. Reasoning items are kept with a safe
 *  summary as content and the encrypted payload length as `sizeHint` (never the payload itself). */
export function buildConfigWebConversationItems(source: ConfigWebConversationSource): ConfigWebConversationItem[] {
  return buildConfigWebConversationGroups(source).flat();
}

/** Group zero contains the prompt. Each remaining group corresponds to one Pi message. */
export function buildConfigWebConversationGroups(source: ConfigWebConversationSource): ConfigWebConversationItem[][] {
  const normalizer = new PiHistoryNormalizer();
  const toolNamesById = new Map<string, string>();
  let sequence = 1;
  const prompt: ConfigWebConversationItem = {
    sequence,
    type: 'system',
    content: source.systemPrompt ?? source.referencePrompt ?? '',
  };
  return [
    [prompt],
    ...source.messages.map((message) => {
      const normalized = normalizeMessage(message, normalizer);
      return normalized.map((item): ConfigWebConversationItem => {
        sequence++;
        if (item.type === 'system' || item.type === 'user' || item.type === 'assistant') {
          return {
            sequence,
            type: item.type,
            content:
              message.role === 'system' ? getSystemMessageText(message) : contentBlocksToDisplayText(item.content),
          };
        }
        if (item.type === 'tool_call') {
          toolNamesById.set(item.id, item.name);
          return {
            sequence,
            type: item.type,
            content: stringifyForDisplay(item.args),
            callId: item.id,
            toolName: item.name,
          };
        }
        if (item.type === 'tool_result') {
          return {
            sequence,
            type: item.type,
            content: message.role === 'toolResult' ? contentBlocksToDisplayText(message.content) : item.content,
            callId: item.id,
            toolName: item.name ?? toolNamesById.get(item.id),
          };
        }
        const reasoning = toReasoningItem(item);
        if (reasoning) return { sequence, ...reasoning };
        return {
          sequence,
          type: 'unknown',
          content: stringifyForDisplay(item.content),
          role: 'role' in item ? item.role : undefined,
        };
      });
    }),
  ];
}

export function buildConfigWebConversationDetails(
  source: ConfigWebConversationSource,
  now: Date = new Date(),
): ConfigWebConversationDetails {
  const items = buildConfigWebConversationItems(source)
    .filter((item) => item.type !== 'reasoning')
    .map((item, index) => ({ ...item, sequence: index + 1 }));
  return {
    providerId: source.providerId,
    protocol: source.protocol,
    model: source.model,
    updatedAt: now.toISOString(),
    items,
  };
}

function toReasoningItem(
  item: ConversationItem,
): Pick<ConfigWebConversationItem, 'type' | 'content' | 'sizeHint'> | null {
  if (item.type !== 'unknown' || !item.content || typeof item.content !== 'object') return null;
  const raw = item.content as Record<string, unknown>;
  if (raw.type !== 'thinking') return null;
  const sizeHint = typeof raw.thinkingSignature === 'string' ? raw.thinkingSignature.length : undefined;
  const summary = typeof raw.thinking === 'string' ? raw.thinking : '';
  return {
    type: 'reasoning',
    content: summary || '(推理内容未保存在会话中)',
    sizeHint,
  };
}

function normalizeMessage(message: Message, normalizer: PiHistoryNormalizer): ConversationItem[] {
  // Thinking is projected only as readable text and a signature length.
  const thinking: ConversationItem[] =
    message.role === 'assistant'
      ? message.content.filter((part) => part.type === 'thinking').map((content) => ({ type: 'unknown', content }))
      : [];
  return [...thinking, ...normalizer.normalize([message])];
}

function contentBlocksToDisplayText(blocks: readonly ({ type: 'text'; text: string } | { type: 'image' })[]): string {
  return blocks
    .map((block) => (block.type === 'text' ? block.text : '[Image]'))
    .filter(Boolean)
    .join('\n');
}

function stringifyForDisplay(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return '';
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}
