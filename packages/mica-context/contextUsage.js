// The desktop session worker also imports this module directly under Node.
import { estimateContextTokens, estimateTextTokens } from './tokenEstimate.ts';
import { isCompactToolPlaceholder } from './compactPlaceholder.js';

/** @typedef {import('@earendil-works/pi-ai').Message} Message */
/** @typedef {Partial<import('../mica-agent/core/Agent.js').AgentUsageRecord>} Usage */
/**
 * @typedef {object} DisplayUsage
 * @property {number} totalTokens
 * @property {string} compactedAt
 * @property {number} [messageCount] Length of the rewritten prefix.
 * @property {string | null} [usageId] Receipt at rewrite time, or null before the first receipt.
 */
/**
 * @typedef {object} ContextSnapshot
 * @property {readonly Message[]} messages
 * @property {string} [model]
 * @property {string} [providerId]
 * @property {string} [protocol]
 * @property {number} [contextWindowSize]
 * @property {Usage} [lastUsage]
 * @property {readonly Usage[]} [usageHistory]
 * @property {DisplayUsage} [displayUsage]
 * @property {string} [systemPrompt]
 * @property {{ tools: readonly { tokens: number }[] }} [lastToolSchemas]
 */

/** @param {DisplayUsage | undefined} display @param {Usage | undefined} usage */
export function activeDisplayUsage(display, usage) {
  if (!display || !Number.isFinite(display.totalTokens) || display.totalTokens < 0) return undefined;
  if (display.messageCount !== undefined && (!Number.isSafeInteger(display.messageCount) || display.messageCount < 0))
    return undefined;
  if (display.usageId !== undefined && (usage?.usageId || !usage)) {
    return display.usageId === (usage?.usageId ?? null) ? display : undefined;
  }
  const compactedAt = Date.parse(display.compactedAt);
  if (!Number.isFinite(compactedAt)) return undefined;
  const reportedAt = Date.parse(usage?.occurredAt ?? '');
  return reportedAt > compactedAt ? undefined : display;
}

/** @param {number} totalTokens @param {number} messageCount @param {Usage | undefined} lastUsage @returns {DisplayUsage} */
export function rewrittenContextUsage(totalTokens, messageCount, lastUsage) {
  return {
    totalTokens,
    messageCount,
    compactedAt: new Date().toISOString(),
    usageId: lastUsage ? lastUsage.usageId : null,
  };
}

/** @param {Pick<ContextSnapshot, 'systemPrompt' | 'lastToolSchemas'>} snapshot */
export function recordedOverheadTokens(snapshot) {
  let tokens = estimateTextTokens(snapshot.systemPrompt ?? '');
  for (const tool of snapshot.lastToolSchemas?.tools ?? []) {
    if (Number.isFinite(tool?.tokens) && tool.tokens > 0) tokens += tool.tokens;
  }
  return tokens;
}

/** Find the reply covered by this receipt at the original request boundary. A gateway can report a different billing model. */
/** @param {ContextSnapshot} snapshot @param {Usage | undefined} usage */
export function hasContextReceipt(snapshot, usage) {
  const count = usage?.messageCount;
  if (!usage || typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) return false;
  const reply = snapshot.messages?.[count];
  if (reply?.role !== 'assistant' || !reply.usage || (snapshot.model && reply.model !== snapshot.model)) return false;
  if (isCompactToolPlaceholder(reply)) return false;
  if (
    snapshot.providerId &&
    (reply.provider !== snapshot.providerId || (usage.providerId && usage.providerId !== snapshot.providerId))
  )
    return false;
  if (usage.responseTimestamp !== undefined && usage.responseTimestamp !== reply.timestamp) return false;
  if (snapshot.protocol && usage.provider && usage.provider !== snapshot.protocol) return false;
  const reported = reply.usage;
  if (usage.cachedInputTokens !== undefined && reported.cacheRead !== usage.cachedInputTokens) return false;
  const input = reported.input + reported.cacheRead + reported.cacheWrite;
  return input === usage.inputTokens && reported.output === usage.outputTokens && input + reported.output > 0;
}

/**
 * The receipt includes the reply at messageCount. Only later tool results or inputs add to it.
 * A history rewrite establishes its own local baseline, including prompt and tool definitions.
 * @param {ContextSnapshot} snapshot
 * @param {number} [messageTokens] Already calculated when projecting all categories or compacting.
 * @returns {{ totalTokens: number, estimated: boolean }}
 */
export function currentContextUsage(snapshot, messageTokens) {
  const messages = snapshot.messages ?? [];
  const usage = snapshot.lastUsage ?? snapshot.usageHistory?.at(-1);
  const display = activeDisplayUsage(snapshot.displayUsage, usage);
  if (display) {
    const covered = display.messageCount ?? messages.length;
    if (covered <= messages.length) {
      return { totalTokens: display.totalTokens + estimateContextTokens(messages.slice(covered)), estimated: true };
    }
  } else if (usage && hasContextReceipt(snapshot, usage)) {
    const covered = usage.messageCount + 1;
    const reported = usage.totalTokens || usage.inputTokens + usage.outputTokens;
    return {
      totalTokens: reported + estimateContextTokens(messages.slice(covered)),
      estimated: covered < messages.length,
    };
  }
  return {
    totalTokens: (messageTokens ?? estimateContextTokens(messages)) + recordedOverheadTokens(snapshot),
    estimated: true,
  };
}

/** Lightweight context metadata for committed checkpoints and desktop session reads. @param {ContextSnapshot} snapshot */
export function contextUsageMeta(snapshot) {
  const usage = snapshot.lastUsage ?? snapshot.usageHistory?.at(-1);
  return {
    contextUsage: currentContextUsage(snapshot),
    contextWindowSize: snapshot.contextWindowSize || null,
    lastUsage: usage
      ? {
          usageId: usage.usageId,
          occurredAt: usage.occurredAt,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          totalTokens: usage.totalTokens,
          cachedInputTokens: usage.cachedInputTokens,
        }
      : null,
    cachedRate:
      usage?.inputTokens > 0 && Number.isFinite(usage.cachedInputTokens)
        ? usage.cachedInputTokens / usage.inputTokens
        : null,
  };
}
