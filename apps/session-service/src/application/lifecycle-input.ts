import { invalid } from './ports.js';
import type { UsageInput, UsageSource } from '../storage/types.js';

type Body = Record<string, unknown>;

export function sessionId(value: unknown, field = 'sessionId'): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(value))
    throw invalid(`Invalid ${field}`);
  return value;
}

export function parentId(value: unknown) {
  return value === null || value === undefined ? value : sessionId(value, 'parentSessionId');
}

export function forkMessageId(value: unknown) {
  if (value === undefined || value === null) return undefined;
  return text(value, 'fromMessageId', 200);
}

/** 节点 Fork 的序号兜底：服务端消息序号从 1 起，0 或负数没有对应行。 */
export function forkSeq(value: unknown) {
  if (value === undefined || value === null) return undefined;
  const seq = numeric(value, 'fromSeq', true);
  if (seq < 1) throw invalid('fromSeq must be a positive integer');
  return seq;
}

function text(value: unknown, field: string, max = 200): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max)
    throw invalid(`${field} must be a non-empty string of at most ${max} characters`);
  return value;
}

function optionalText(body: Body, field: string, max?: number) {
  const value = body[field];
  return value === undefined || value === null ? value : text(value, field, max);
}

function metadata(value: unknown, field: string): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid(`${field} must be an object`);
  return value as Record<string, unknown>;
}

function numeric(value: unknown, field: string, integer: boolean): number {
  if (typeof value !== 'number' || !(integer ? Number.isSafeInteger(value) : Number.isFinite(value)) || value < 0)
    throw invalid(`${field} must be a non-negative ${integer ? 'integer' : 'number'}`);
  return value;
}

export function revision(value: unknown) { return numeric(value, 'expectedRevision', true); }

export function writerInput(body: Body) {
  return { leaseId: text(body.leaseId, 'leaseId'), expectedRevision: revision(body.expectedRevision) };
}

function titleSource(value: unknown): 'derived' | 'auto' | 'manual' | undefined {
  if (value === undefined) return undefined;
  if (value !== 'derived' && value !== 'auto' && value !== 'manual')
    throw invalid('titleSource must be derived, auto or manual');
  return value;
}

export function metadataInput(body: Body) {
  return {
    title: optionalText(body, 'title', 2000),
    cwd: optionalText(body, 'cwd', 4096),
    titleSource: titleSource(body.titleSource),
  };
}

export function usageSource(value: unknown): UsageSource {
  if (value === 'session' || value === 'plugin' || value === 'helper' || value === 'delegation') return value;
  throw invalid('source must be session, plugin, helper or delegation');
}

export function usageInput(body: Body, sessionId: string | null): UsageInput {
  const itemMetadata = metadata(body.metadata, 'metadata');
  const integer = (key: string) => body[key] == null ? undefined : numeric(body[key], key, true);
  const timing = (key: string) => body[key] == null ? undefined : numeric(body[key], key, false);
  const source = body.source === undefined && sessionId !== null ? 'session' : usageSource(body.source);
  const pluginId = optionalText(body, 'pluginId');
  const helperId = optionalText(body, 'helperId');
  const turnId = optionalText(body, 'turnId');
  if (sessionId === null && (turnId != null || (source !== 'plugin' && source !== 'helper')))
    throw invalid('Sessionless usage needs source plugin or helper and has no turnId');
  if (source === 'plugin' && !pluginId) throw invalid('Plugin usage requires pluginId');
  if (source === 'helper' && !helperId) throw invalid('Helper usage requires helperId');
  const generationDurationMs = timing('generationDurationMs');
  const generationOutputTokens = integer('generationOutputTokens');
  const outputTokens = integer('outputTokens');
  if ((generationDurationMs !== undefined || generationOutputTokens !== undefined) &&
    !(generationDurationMs && generationOutputTokens && outputTokens !== undefined && generationOutputTokens < outputTokens))
    throw invalid('Generation timing requires both positive values and generationOutputTokens below outputTokens');

  // New writes only accept the explicit receipt fields rather than storing provider payloads.
  return {
    id: optionalText(body, 'id') ?? undefined,
    idempotencyKey: text(body.idempotencyKey ?? body.operationId, 'idempotencyKey'),
    source, turnId, pluginId, helperId,
    taskId: optionalText(body, 'taskId'), initiatedByCallId: optionalText(body, 'initiatedByCallId'),
    purpose: optionalText(body, 'purpose', 2000), cwd: optionalText(body, 'cwd', 4096),
    provider: optionalText(body, 'provider'), providerId: optionalText(body, 'providerId'), model: optionalText(body, 'model'),
    inputTokens: integer('inputTokens'), cachedInputTokens: integer('cachedInputTokens'), outputTokens,
    reasoningTokens: integer('reasoningTokens'), totalTokens: integer('totalTokens'), durationMs: timing('durationMs'),
    firstTokenMs: timing('firstTokenMs'), responseWaitMs: timing('responseWaitMs'), generationDurationMs, generationOutputTokens,
    createdAt: integer('createdAt'), metadata: itemMetadata,
  };
}
