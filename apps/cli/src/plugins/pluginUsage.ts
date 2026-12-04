import { randomUUID } from 'node:crypto';
import type { AgentUsageRecord } from '@packages/mica-agent/index.js';
import { CloudSessionClient, cloudSessionEnabled } from '@packages/mica-session/cloudSession.js';
import {
  recordLocalAccountUsage,
  type LocalAccountUsageRecord,
} from '@packages/mica-session/accountUsage.js';

export type PluginUsageOptions = {
  pluginId: string;
  purpose: string | null;
  cwd: string | null;
  requests: AgentUsageRecord[];
  /** Fallback for providers that do not set `occurredAt`. */
  fallbackAt?: string;
  /** Test or alternate-home override. */
  databasePath?: string;
};

/**
 * Record model requests made by a one-shot plugin action.
 *
 * Both backends receive the same normalized receipt. Cloud stores it as an
 * account usage row; local stores it in SQLite account_usage. There is no
 * JSONL side channel and no fallback between stores.
 */
export function appendPluginUsage(options: PluginUsageOptions): number | Promise<number> {
  if (cloudSessionEnabled()) {
    const client = new CloudSessionClient();
    return (async () => {
      let recorded = 0;
      for (const usage of options.requests) {
        const createdAt = Date.parse(usage.occurredAt || options.fallbackAt || '');
        if (!Number.isFinite(createdAt)) continue;
        const {
          model,
          provider,
          providerId,
          inputTokens,
          cachedInputTokens,
          outputTokens,
          totalTokens,
          durationMs,
          firstTokenMs,
          responseWaitMs,
          generationDurationMs,
          generationOutputTokens,
        } = usage;
        await client.recordAccountReceipt({
          source: 'plugin',
          sessionId: null,
          idempotencyKey: usage.usageId || randomUUID(),
          createdAt,
          pluginId: options.pluginId,
          purpose: options.purpose,
          cwd: options.cwd,
          model,
          provider,
          providerId,
          inputTokens,
          cachedInputTokens,
          outputTokens,
          totalTokens,
          durationMs,
          firstTokenMs,
          responseWaitMs,
          generationDurationMs,
          generationOutputTokens,
        });
        recorded++;
      }
      return recorded;
    })();
  }

  const entries: LocalAccountUsageRecord[] = [];
  for (const usage of options.requests) {
    const occurredAt = usage.occurredAt || options.fallbackAt;
    if (!occurredAt || !Number.isFinite(Date.parse(occurredAt))) continue;
    entries.push({
      id: usage.usageId || randomUUID(),
      occurredAt,
      model: usage.model || 'Unknown',
      ...(usage.providerId ? { providerId: usage.providerId } : {}),
      ...(usage.provider ? { provider: usage.provider } : {}),
      pluginId: options.pluginId,
      purpose: options.purpose,
      cwd: options.cwd,
      inputTokens: usage.inputTokens ?? 0,
      cachedInputTokens: usage.cachedInputTokens ?? 0,
      outputTokens: usage.outputTokens ?? 0,
      totalTokens: usage.totalTokens ?? 0,
      ...(usage.durationMs !== undefined ? { durationMs: usage.durationMs } : {}),
      ...(usage.firstTokenMs !== undefined ? { firstTokenMs: usage.firstTokenMs } : {}),
      ...(usage.responseWaitMs !== undefined ? { responseWaitMs: usage.responseWaitMs } : {}),
      ...(usage.generationDurationMs !== undefined
        ? { generationDurationMs: usage.generationDurationMs }
        : {}),
      ...(usage.generationOutputTokens !== undefined
        ? { generationOutputTokens: usage.generationOutputTokens }
        : {}),
    });
  }
  try {
    return recordLocalAccountUsage(entries, { databasePath: options.databasePath });
  } catch {
    // The provider request was already paid for; a stats write must not fail the command.
    return 0;
  }
}
