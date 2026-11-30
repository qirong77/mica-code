import { normalizeAgentToolSchemas } from '@packages/mica-agent/core/Agent.js';
import { activeDisplayUsage, currentContextUsage } from '@packages/mica-context/contextUsage.js';
import { isCompactToolPlaceholder } from '@packages/mica-context/compactPlaceholder.js';
import { estimateTextTokens } from '@packages/mica-context/tokenEstimate.js';
import type { PersistedRuntimeSnapshot } from '@packages/mica-session/sessionStore.js';
import { buildConfigWebConversationGroups, type ConfigWebConversationSource } from './conversation.js';
import { summarizeContextItems } from './contextBreakdown.js';
import type {
  ConfigWebContextAnalysis,
  ConfigWebContextStaleInput,
  ConfigWebContextTurn,
  ConfigWebConversationItem,
} from '../shared/types.js';

const TURN_PREVIEW_CHARS = 160;
const ENTRY_PREVIEW_CHARS = 220;

type ConfigWebContextAnalysisOptions = Partial<
  Pick<
    PersistedRuntimeSnapshot,
    'usageHistory' | 'contextWindowSize' | 'lastUsage' | 'displayUsage' | 'lastToolSchemas'
  >
>;

export function buildConfigWebContextAnalysis(
  source: ConfigWebConversationSource,
  options: ConfigWebContextAnalysisOptions = {},
): ConfigWebContextAnalysis {
  const breakdown = summarizeContextItems(source.messages);
  const conversation = buildConfigWebConversationGroups(source);
  const systemPromptTokens = source.systemPrompt === undefined ? undefined : estimateTextTokens(source.systemPrompt);
  const toolSchemas = normalizeAgentToolSchemas(options.lastToolSchemas)?.tools;
  const usage = currentContextUsage(
    { ...source, ...options, lastToolSchemas: toolSchemas && { tools: toolSchemas } }, breakdown.messageTokens,
  );
  const turns: ConfigWebContextTurn[] = [];
  let turn = createEmptyTurn();
  turns.push(turn);
  addEntry(turn, conversation[0][0], systemPromptTokens ?? 0);
  if (systemPromptTokens === undefined) turn.entries[0].referenceOnly = true;

  source.messages.forEach((message, index) => {
    const items = conversation[index + 1];
    const size = breakdown.items[index];
    if (message.role === 'user') {
      if (turn.userSequence) {
        turn = createEmptyTurn();
        turns.push(turn);
      }
      turn.index = turns.length;
      turn.userSequence = items[0].sequence;
      turn.userPreview = previewText(items[0].content, TURN_PREVIEW_CHARS);
    }
    // The response owns this usage even if compact changed its turn number or message index.
    if (message.role === 'assistant' && message.usage && !isCompactToolPlaceholder(message)) {
      const { input, cacheRead, cacheWrite, output } = message.usage;
      const inputTokens = (input ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0);
      if (inputTokens > 0 || output > 0) {
        turn.contextTokens = inputTokens;
        turn.cachedInputTokens = cacheRead;
        turn.usageRequests++;
      }
    }
    let callIndex = 0;
    for (const item of items) {
      if (item.type === 'tool_call') {
        addEntry(turn, item, size.toolCalls?.[callIndex++]?.tokens ?? 0);
      } else if (item.type === 'reasoning') {
        // The runtime excludes thinking and signatures from its replay estimate.
        addEntry(turn, item, 0);
      } else {
        const bodyTokens =
          size.tokens -
          (size.partTokens.envelope ?? 0) -
          (size.partTokens.tool_call ?? 0) -
          (size.partTokens.reasoning ?? 0);
        addEntry(turn, item, bodyTokens, size.imageCount);
      }
    }
  });

  const totals = { conversationTokens: 0, toolTokens: 0, thinkingTokens: 0, totalTokens: 0 };
  for (const turn of turns) {
    totals.conversationTokens += turn.conversationTokens;
    totals.toolTokens += turn.toolTokens;
    totals.thinkingTokens += turn.thinkingTokens;
    totals.totalTokens += turn.totalTokens;
  }
  const schemaTokens = toolSchemas?.reduce((sum, schema) => sum + schema.tokens, 0) ?? 0;
  return {
    providerId: source.providerId,
    model: source.model,
    contextWindowSize: options.contextWindowSize,
    turnCount: turns.length,
    totals,
    turns,
    ...breakdown,
    currentContextUsage: usage,
    systemPromptTokens,
    staleInput: resolveStaleRequestInput({
      lastUsage: options.lastUsage ?? options.usageHistory?.at(-1),
      displayUsage: options.displayUsage,
      messageCount: source.messages.length,
    }),
    overheadTokens: usage.totalTokens - breakdown.messageTokens - (systemPromptTokens ?? 0) - schemaTokens,
    toolSchemas,
  };
}

/**
 * 最近一次请求的 input 还能代表当前快照吗？不能则返回作废原因：
 * - `compacted`：快照在那次请求之后被 compact 改写过（`displayUsage.compactedAt` 更晚）；
 * - `truncated`：那次请求看到的消息比快照现在多（prune / 编辑重发裁掉了轮次）。
 *
 * 两种情况里 `lastUsage.inputTokens` 描述的都是**另一份**上下文：拿它当分母/被减数会把
 * 「已经被清理掉的内容」显示成「系统提示词 / 工具 schema」或其它单一来源。
 */
export function resolveStaleRequestInput({
  lastUsage,
  displayUsage,
  messageCount,
}: {
  lastUsage?: ConfigWebContextAnalysisOptions['lastUsage'];
  displayUsage?: ConfigWebContextAnalysisOptions['displayUsage'];
  messageCount?: number;
}): ConfigWebContextStaleInput | null {
  const inputTokens = Number(lastUsage?.inputTokens) || 0;
  if (inputTokens <= 0) return null;
  if (activeDisplayUsage(displayUsage, lastUsage)) {
    return {
      inputTokens,
      reason: 'compacted',
      compactedAt: displayUsage?.compactedAt,
      compactedTokens: Number(displayUsage?.totalTokens) || 0,
    };
  }
  const recordedMessages = Number(lastUsage?.messageCount);
  const currentMessages = Number(messageCount);
  if (
    Number.isFinite(recordedMessages) &&
    recordedMessages > 0 &&
    Number.isFinite(currentMessages) &&
    currentMessages < recordedMessages
  ) {
    return {
      inputTokens,
      reason: 'truncated',
      recordedMessages,
      currentMessages,
    };
  }
  return null;
}

function createEmptyTurn(): ConfigWebContextTurn {
  return {
    index: 0,
    userSequence: 0,
    userPreview: '(无用户消息)',
    conversationTokens: 0,
    toolTokens: 0,
    thinkingTokens: 0,
    totalTokens: 0,
    usageRequests: 0,
    entries: [],
  };
}

function addEntry(turn: ConfigWebContextTurn, item: ConfigWebConversationItem, tokens: number, images?: number) {
  turn.entries.push({
    sequence: item.sequence,
    type: item.type,
    label: entryLabel(item),
    tokens,
    preview: previewText(item.content, ENTRY_PREVIEW_CHARS),
    images: images || undefined,
  });
  turn.totalTokens += tokens;
  if (item.type === 'tool_call' || item.type === 'tool_result') turn.toolTokens += tokens;
  else if (item.type === 'reasoning') turn.thinkingTokens += tokens;
  else turn.conversationTokens += tokens;
}

function entryLabel(item: ConfigWebConversationItem): string {
  if (item.type === 'tool_call' || item.type === 'tool_result') return item.toolName ?? 'tool';
  if (item.type === 'reasoning') return '思考';
  if (item.type === 'assistant') return 'assistant';
  if (item.type === 'user') return 'user';
  if (item.type === 'system') return 'system';
  return item.role ?? 'unknown';
}

export function previewText(content: string, max: number): string {
  const normalized = content.replace(/\s+/g, ' ').trim();
  if (!normalized) return '(空)';
  return normalized.length > max ? `${normalized.slice(0, max)}…` : normalized;
}
