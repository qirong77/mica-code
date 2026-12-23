import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve, sep } from 'node:path';
import type {
  AssistantMessage,
  ImageContent,
  Message,
  TextContent,
  ToolResultMessage,
  Usage,
} from '@earendil-works/pi-ai';
import type { AgentQueryContent, AgentUsageRecord, SubagentUsageRecord } from '@packages/mica-agent/index.js';
import { isEffortLevelName, isProviderProtocol } from '@packages/mica-config/index.js';
import { isRecord } from '@packages/mica-common/guards.js';
import { PI_MESSAGE_FORMAT, PI_MESSAGE_FORMAT_ERROR } from '@packages/mica-common/messageFormat.js';
import { normalizeTurnTimings } from '@packages/mica-common/turnTiming.js';
import type { PersistedRuntimeSnapshot, PersistedSession } from './sessionStore.js';

type RecordValue = Record<string, unknown>;
type Put = (bytes: Uint8Array) => Promise<string>;
type Get = (hash: string) => Promise<Uint8Array>;
type MediaContent = TextContent | ImageContent;
type Snapshot = PersistedRuntimeSnapshot;
const LOCAL_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);

export type CloudSessionPart = {
  partType: string;
  inlinePayload?: string;
  objectHash?: string;
  mimeType?: string;
  metadata?: RecordValue;
  compressible?: boolean;
};

export type CloudSessionMessage = {
  role: string;
  kind?: string;
  metadata?: RecordValue;
  parts: CloudSessionPart[];
};

export type CloudUsageRecord = {
  idempotencyKey: string;
  provider: string;
  model?: string;
  source?: 'session' | 'plugin' | 'helper' | 'delegation';
  turnId?: string;
  providerId?: string;
  pluginId?: string;
  helperId?: string;
  taskId?: string;
  initiatedByCallId?: string;
  purpose?: string;
  firstTokenMs?: number;
  responseWaitMs?: number;
  generationDurationMs?: number;
  generationOutputTokens?: number;
  inputTokens: number;
  cachedInputTokens?: number;
  outputTokens: number;
  totalTokens: number;
  reasoningTokens?: number;
  durationMs?: number;
  createdAt?: number;
  metadata: RecordValue;
};

export type CloudSessionBundle = {
  metadata: RecordValue;
  messages: CloudSessionMessage[];
  usage: CloudUsageRecord[];
  plugins: { state: RecordValue; overrides: Record<string, Record<string, string>> };
};

const INLINE_MAX_BYTES = 64 * 1024;
const CODEC_VERSION = 1;
const epoch = '1970-01-01T00:00:00.000Z';
/** Provider parts are the sole transcript; only UI-specific notices and display overrides are written separately. */
export async function encodeCloudSession(
  session: PersistedSession,
  put: Put,
): Promise<CloudSessionBundle> {
  const snapshot = session.snapshot;
  if (snapshot.messageFormat !== PI_MESSAGE_FORMAT && snapshot.messages.length)
    throw new Error(PI_MESSAGE_FORMAT_ERROR);
  const lastUsage = snapshot.lastUsage;
  const lastUsageKey = lastUsage && usageKey(lastUsage);
  const replies = new Map<number, AssistantMessage>();
  for (const message of snapshot.messages) if (message.role === 'assistant') replies.set(message.timestamp, message);
  const piFor = (usage: AgentUsageRecord) => {
    const reply = usage.responseTimestamp === undefined ? undefined : replies.get(usage.responseTimestamp);
    if (
      !reply ||
      (usage.providerId && usage.providerId !== reply.provider) ||
      (usage.model && usage.model !== (reply.responseModel ?? reply.model))
    )
      return undefined;
    return safePiUsage(reply.usage);
  };
  const inheritedUsage =
    lastUsage && !snapshot.usageHistory.some((record) => usageKey(record) === lastUsageKey)
      ? usageWire(lastUsage, { piUsage: piFor(lastUsage) })
      : undefined;
  const metadata = json({
    codecVersion: CODEC_VERSION,
    messageFormat: PI_MESSAGE_FORMAT,
    id: session.id,
    title: session.title,
    cwd: session.cwd,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    titleSource: session.titleSource,
    parentSessionId: session.parentSessionId,
    forkedFromSessionId: session.forkedFromSessionId,
    // 会话快照里的机器来源走的是短键 `n`（见 SessionController.originMachineFieldFor），
    // 这里只读 `originMachineId` 会让新会话的机器归属整段落空——侧栏就再没有
    // 「不同机器不同颜色」的依据。两个键都认，写入端才不会再漏。
    originMachineId: session.originMachineId ?? (session as { n?: string }).n,
    turnState: session.turnState,
    awaitingInput: session.turnState === 'running' ? session.awaitingInput : undefined,
    providerId: snapshot.providerId,
    protocol: snapshot.protocol,
    model: snapshot.model,
    effort: snapshot.effort,
    role: snapshot.role,
    capabilitySelection: snapshot.capabilitySelection,
    capabilitiesCustomized: snapshot.capabilitiesCustomized,
    contextWindowSize: snapshot.contextWindowSize,
    displayUsage: snapshot.displayUsage,
    lastToolSchemas: snapshot.lastToolSchemas,
    turnTimings: snapshot.turnTimings,
    // Forked context can have a lastUsage without a billable receipt in this session.
    lastUsageKey: lastUsageKey ?? null,
    inheritedUsage,
  });
  const messages: CloudSessionMessage[] = [];
  const displayRows: { index: number; row: UiRow }[] = [];
  for (const [index, message] of snapshot.messages.entries()) {
    const row = projectMessage(message);
    if (row) displayRows.push({ index: messages.length, row });
    const encoded = await encodeMessage(message, put);
    if (message.role === 'assistant') {
      const resultIds: string[] = [];
      for (let i = index + 1; i < snapshot.messages.length; i++) {
        const result = snapshot.messages[i]!;
        if (result.role !== 'toolResult') break;
        resultIds.push(result.toolCallId);
      }
      if (resultIds.length) encoded.metadata = { ...encoded.metadata, resultIds };
    }
    messages.push(encoded);
  }

  // Attach timing/display differences to their original row, not a second text history.
  // Notices and failed-turn UI rows have no provider counterpart and are inserted after
  // the preceding visible provider row.
  const notices = new Map<number, CloudSessionMessage[]>();
  let cursor = 0;
  let previous = -1;
  for (const value of snapshot.conversationMessages) {
    if (!isRecord(value)) continue;
    const content = uiText(value.content);
    if (content === undefined) continue;
    if (value.role === 'notice') {
      const parts = [await payload('text', content, put)];
      const display = uiText(value.displayContent);
      if (display !== undefined && display !== content) parts.push(await payload('display_text', display, put));
      const notice = { role: 'notice', kind: 'ui', metadata: noticeFields(value), parts };
      const group = notices.get(previous);
      if (group) group.push(notice);
      else notices.set(previous, [notice]);
    } else if (value.role === 'user' || value.role === 'assistant') {
      // UI may group streaming responses differently. Match only exact projections;
      // guessing alignment would attach an override to the wrong provider turn.
      const timeField = value.role === 'user' ? 'sentAt' : 'finishedAt';
      const time = finite(value[timeField]);
      let match = cursor;
      while (match < displayRows.length) {
        const row = displayRows[match]!.row;
        if (row.role === value.role && row.content === content) break;
        match++;
      }
      if (match === displayRows.length) {
        // A provider request can fail before any Pi message is committed, while the UI
        // still has the user's prompt and an error assistant row. Keep that visible
        // history without pretending it is provider context on resume.
        const parts = [await payload('text', content, put)];
        const display = uiText(value.displayContent);
        if (display !== undefined && display !== content) parts.push(await payload('display_text', display, put));
        const timing =
          value.role === 'user' ? { sentAt: finite(value.sentAt) } : { finishedAt: finite(value.finishedAt) };
        const row: CloudSessionMessage = {
          role: 'ui',
          kind: 'ui',
          metadata: json({
            uiRole: value.role,
            ...timing,
            ...noticeFields(value),
          }),
          parts,
        };
        const group = notices.get(previous);
        if (group) group.push(row);
        else notices.set(previous, [row]);
        continue;
      }
      cursor = match + 1;
      previous = displayRows[match]!.index;
      const target = messages[previous]!;
      if (time !== undefined && time > 0 && time !== displayRows[match]!.row[timeField]) {
        target.metadata = { ...target.metadata, [timeField]: time };
      }
      const display = uiText(value.displayContent);
      if (display !== undefined && display !== content) {
        target.parts.push(await payload('display_text', display, put, true));
      }
    }
  }
  const ordered = [...(notices.get(-1) ?? [])];
  for (const [index, message] of messages.entries()) ordered.push(message, ...(notices.get(index) ?? []));

  // The assembled system prompt is a request diagnostic, not provider history.
  // Keep it as an external auxiliary row so the UI can inspect the actual
  // prompt that was sent without putting it in metadata or changing the
  // provider transcript.
  if (snapshot.systemPrompt !== undefined) {
    ordered.push({
      role: 'session',
      kind: 'system_prompt',
      parts: [await payload('text', snapshot.systemPrompt, put)],
    });
  }

  for (const kind of ['activeThinking', 'interruptedThinking'] as const) {
    const thinking = snapshot[kind];
    if (!thinking || (kind === 'activeThinking' && session.turnState !== 'running')) continue;
    const { text, ...fields } = thinking;
    ordered.push({ role: 'session', kind, metadata: fields, parts: [await payload('thinking', text, put, true)] });
  }
  if (session.turnState === 'running' && snapshot.activeTurn) {
    const { input, committed } = snapshot.activeTurn;
    const content =
      typeof input === 'string'
        ? input
        : input.map(
            (part): MediaContent =>
              part.type === 'text' ? part : { type: 'image', data: part.source.data, mimeType: part.source.media_type },
          );
    const encoded = await encodeContent(content, put, 'text');
    ordered.push({
      role: 'session',
      kind: 'activeTurn',
      metadata: { committed, stringContent: typeof input === 'string' },
      parts: encoded,
    });
  }

  // Normalized Pi usage accompanies the ledger receipt, never a deletable transcript row.
  const usage = snapshot.usageHistory.map((record, ordinal) => usageWire(record, { ordinal, piUsage: piFor(record) }));
  for (const [taskOrdinal, task] of (snapshot.subagentUsageHistory ?? []).entries()) {
    const { requests, ...fields } = task;
    // Zero-request tasks do not belong in the billable request ledger.
    for (const [ordinal, request] of requests.entries()) {
      usage.push(usageWire(request, { task: fields, taskOrdinal, ordinal }, task.taskId));
    }
  }
  return {
    metadata,
    messages: ordered,
    usage,
    plugins: json({ state: snapshot.pluginState ?? {}, overrides: snapshot.pluginSessionSettings ?? {} }),
  };
}

/** Decode service detail (or an encoded bundle). HTTP 404 means a deleted part; other getter failures surface to the caller. */
export async function decodeCloudSession(
  detail: any,
  get: Get,
  { historyOnly = false }: { historyOnly?: boolean } = {},
): Promise<PersistedSession> {
  if (!isRecord(detail) || !Array.isArray(detail.messages)) throw new TypeError('Invalid cloud session detail');
  // Large tool results and images live in object storage. Fetching them one by one while
  // walking the message tree turns a session open into dozens of serial public HTTPS
  // round trips. Start a bounded prefetch and memoize the promises; decodePart keeps its
  // existing error handling (including deleted 404 objects).
  const objectReads = new Map<string, Promise<Uint8Array>>();
  const memoGet: Get = (hash) => {
    let pending = objectReads.get(hash);
    if (!pending) {
      pending = Promise.resolve().then(() => get(hash));
      objectReads.set(hash, pending);
    }
    return pending;
  };
  const objectHashes = [...(historyOnly ? cloudUiObjectHashes(detail) : cloudObjectHashes(detail))];
  let nextHash = 0;
  let active = 0;
  const prefetch = () => {
    while (active < 6 && nextHash < objectHashes.length) {
      const hash = objectHashes[nextHash++];
      active++;
      void memoGet(hash)
        .catch(() => {})
        .finally(() => {
          active--;
          prefetch();
        });
    }
  };
  prefetch();
  const row = record(detail.session ?? detail);
  const meta = record(detail.metadata ?? row.metadata);
  // create writes a row before the first checkpoint can write its codec envelope.
  // A row with no messages has no model history to protect, so it is a valid blank
  // draft; non-empty history must still carry the current Pi format.
  const blank = detail.messages.length === 0;
  if (!blank && (meta.codecVersion !== CODEC_VERSION || meta.messageFormat !== PI_MESSAGE_FORMAT))
    throw new Error(PI_MESSAGE_FORMAT_ERROR);
  const id = requiredString(row.id ?? meta.id, 'session id');
  // Older test fixtures and pre-sequence bundles may use a zero-based synthetic
  // order. Do not expose a half-valid history watermark in that shape; real
  // Session Service rows are one-based and retain their sequence values.
  const hasZeroMessageSequence = detail.messages.some((message: unknown) => finite(record(message).seq) === 0);
  const turnState =
    (['running', 'completed', 'aborted', 'error'] as const).find((state) => state === meta.turnState) ?? 'completed';
  const plugins = record(detail.plugins);
  const ledger = decodeUsage(detail.usageEvents ?? detail.usage);
  const inherited = decodeReceipt(meta.inheritedUsage);
  const snapshot: Snapshot = {
    providerId: blank ? (string(meta.providerId) ?? '') : requiredString(meta.providerId, 'providerId'),
    protocol: blank
      ? isProviderProtocol(meta.protocol)
        ? meta.protocol
        : 'openai_responses'
      : (requiredString(meta.protocol, 'protocol') as Snapshot['protocol']),
    model: blank ? (string(meta.model) ?? '') : requiredString(meta.model, 'model'),
    effort: blank ? (isEffortLevelName(meta.effort) ? meta.effort : 'medium') : requiredString(meta.effort, 'effort'),
    role: blank ? (string(meta.role) ?? 'default') : requiredString(meta.role, 'role'),
    capabilitySelection: meta.capabilitySelection as Snapshot['capabilitySelection'],
    capabilitiesCustomized: meta.capabilitiesCustomized === true ? true : undefined,
    contextWindowSize: finite(meta.contextWindowSize),
    displayUsage: meta.displayUsage as Snapshot['displayUsage'],
    lastToolSchemas: meta.lastToolSchemas as Snapshot['lastToolSchemas'],
    turnTimings: Array.isArray(meta.turnTimings) ? normalizeTurnTimings(meta.turnTimings) : undefined,
    messageFormat: PI_MESSAGE_FORMAT,
    messages: [],
    conversationMessages: [],
    usageHistory: ledger.main.map((item) => item.record),
    lastUsage:
      meta.lastUsageKey === null
        ? undefined
        : (ledger.main.find((item) => item.key === meta.lastUsageKey)?.record ??
          inherited?.record ??
          ledger.main.at(-1)?.record),
    subagentUsageHistory: ledger.subagents.length ? ledger.subagents : undefined,
    pluginState: isRecord(plugins.state) ? plugins.state : undefined,
    pluginSessionSettings: readOverrides(plugins.overrides),
  };
  const piUsage = new Map(
    (inherited ? [...ledger.main, inherited] : ledger.main).flatMap((item) =>
      item.record.responseTimestamp !== undefined && item.piUsage
        ? [[item.record.responseTimestamp, item.piUsage] as const]
        : [],
    ),
  );
  // Tool results outlive no corresponding call. Call IDs are scoped to one assistant batch.
  const pending = new Set<string>();
  const expectedResults = new Map<AssistantMessage, Set<unknown>>();
  for (const raw of orderedRecords(detail.messages, 'seq')) {
    const fields = record(raw.metadata);
    if (raw.role === 'assistant' || raw.role === 'user') pending.clear();
    if (raw.role === 'toolResult' && !pending.delete(string(fields.toolCallId) ?? '')) continue;
    const parts: DecodedPart[] = [];
    for (const part of orderedRecords(raw.parts, 'ordinal')) {
      if (historyOnly) {
        const type = string(part.partType);
        if (type === 'image') {
          const metadata = record(part.metadata);
          const localPath =
            metadata.localOnly === true && typeof metadata.localPath === 'string'
              ? metadata.localPath
              : undefined;
          const local = localImageBytes(localPath, string(part.mimeType));
          if (localPath && local) {
            parts.push({ type: 'text', text: `[图片](${localPath})`, fields: {} });
          }
          continue;
        }
        if (type !== 'text' && type !== 'display_text') continue;
      }
      const decoded = await decodePart(part, memoGet);
      if (decoded) parts.push(decoded);
    }
    if (historyOnly && (raw.role === 'user' || raw.role === 'assistant')) {
      const content = parts
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('');
      if (content) {
        const display = parts.find((part) => part.type === 'display_text')?.text;
        const timeField = raw.role === 'user' ? 'sentAt' : 'finishedAt';
        const timestamp = finite(fields.timestamp);
        const duration = finite(fields.durationMs);
        const time =
          finite(fields[timeField]) ??
          (raw.role === 'assistant' && timestamp !== undefined && duration !== undefined
            ? timestamp + duration
            : raw.role === 'user'
              ? timestamp
              : undefined);
        const historySeq = finite(raw.seq);
        const turnId = string(raw.turnId);
        snapshot.conversationMessages.push({
          role: raw.role,
          content,
          ...noticeFields(fields),
          ...(string(raw.id) ? { messageId: string(raw.id)! } : {}),
          ...(hasZeroMessageSequence || historySeq === undefined || historySeq <= 0 ? {} : { historySeq }),
          ...(turnId === undefined ? {} : { turnId }),
          ...(time === undefined || time <= 0 ? {} : { [timeField]: time }),
          ...(display === undefined ? {} : { displayContent: display }),
        });
      }
      continue;
    }
    if (raw.role === 'session') {
      if (historyOnly) continue;
      restoreAuxiliary(raw.kind, fields, parts, snapshot, turnState === 'running');
      continue;
    }
    const display = parts.find((part) => part.type === 'display_text')?.text;
    if (raw.role === 'notice') {
      const content = parts.find((part) => part.type === 'text')?.text;
      if (content !== undefined)
        snapshot.conversationMessages.push({
          role: 'notice',
          content,
          ...noticeFields(fields),
          ...(string(raw.id) ? { messageId: string(raw.id)! } : {}),
          ...(display === undefined ? {} : { displayContent: display }),
        });
      continue;
    }
    if (raw.role === 'ui') {
      const uiRole = string(fields.uiRole);
      if (uiRole !== 'user' && uiRole !== 'assistant') continue;
      const content = parts.find((part) => part.type === 'text')?.text;
      if (content === undefined) continue;
      const display = parts.find((part) => part.type === 'display_text')?.text;
      const timeField = uiRole === 'user' ? 'sentAt' : 'finishedAt';
      const time = finite(fields[timeField]);
      snapshot.conversationMessages.push({
        role: uiRole,
        content,
        ...noticeFields(fields),
        ...(string(raw.id) ? { messageId: string(raw.id)! } : {}),
        ...(time === undefined || time <= 0 ? {} : { [timeField]: time }),
        ...(display === undefined ? {} : { displayContent: display }),
      });
      continue;
    }
    if (historyOnly) continue;
    const message = decodeMessage(raw.role, fields, parts, piUsage);
    if (!message) continue;
    if (message.role === 'assistant') {
      for (const part of message.content) if (part.type === 'toolCall') pending.add(part.id);
      if (Array.isArray(fields.resultIds)) expectedResults.set(message, new Set(fields.resultIds));
    }
    snapshot.messages.push(message);
    const projection = projectMessage(message);
    if (projection) {
      const timeField = projection.role === 'user' ? 'sentAt' : 'finishedAt';
      const time = finite(fields[timeField]);
      if (time !== undefined && time > 0) projection[timeField] = time;
      snapshot.conversationMessages.push({
        ...projection,
        ...(string(raw.id) ? { messageId: string(raw.id)! } : {}),
        ...(display === undefined ? {} : { displayContent: display }),
      });
    }
  }
  snapshot.messages = snapshot.messages.filter((message, index, messages) => {
    if (message.role !== 'assistant') return true;
    const expected = expectedResults.get(message);
    if (!expected) return true;
    for (let i = index + 1; i < messages.length; i++) {
      const result = messages[i]!;
      if (result.role !== 'toolResult') break;
      expected.delete(result.toolCallId);
    }
    // A formerly paired call whose result was removed is not an unfinished call.
    message.content = message.content.filter((part) => part.type !== 'toolCall' || !expected.has(part.id));
    if (message.stopReason === 'toolUse' && !message.content.some((part) => part.type === 'toolCall'))
      message.stopReason = 'stop';
    return message.content.length > 0;
  });
  return {
    version: 1,
    id,
    title: string(row.title ?? meta.title) ?? 'Untitled session',
    cwd: string(row.cwd ?? meta.cwd) ?? '',
    createdAt: iso(row.createdAt ?? meta.createdAt),
    updatedAt: iso(row.updatedAt ?? meta.updatedAt),
    revision: finite(row.contentRevision ?? row.revision),
    titleSource: (['derived', 'auto', 'manual'] as const).find((value) => value === meta.titleSource),
    parentSessionId: string(row.parentSessionId ?? meta.parentSessionId),
    forkedFromSessionId: string(row.forkedFromSessionId ?? meta.forkedFromSessionId),
    originMachineId: string(meta.originMachineId),
    turnState,
    awaitingInput: turnState === 'running' ? string(meta.awaitingInput) : undefined,
    snapshot,
  };
}

function cloudObjectHashes(value: unknown, found = new Set<string>()): Set<string> {
  if (!value || typeof value !== 'object') return found;
  if (Array.isArray(value)) {
    for (const item of value) cloudObjectHashes(item, found);
    return found;
  }
  for (const [key, item] of Object.entries(value)) {
    if (key === 'objectHash' && typeof item === 'string' && /^[a-f0-9]{64}$/.test(item)) found.add(item);
    else cloudObjectHashes(item, found);
  }
  return found;
}

function cloudUiObjectHashes(detail: RecordValue): Set<string> {
  const found = new Set<string>();
  for (const message of orderedRecords(detail.messages, 'seq')) {
    if (!['user', 'assistant', 'notice', 'ui'].includes(String(message.role))) continue;
    for (const part of orderedRecords(message.parts, 'ordinal')) {
      if (!['text', 'display_text'].includes(String(part.partType))) continue;
      const hash = string(part.objectHash);
      if (hash && /^[a-f0-9]{64}$/.test(hash)) found.add(hash);
    }
  }
  return found;
}

async function encodeMessage(message: Message, put: Put): Promise<CloudSessionMessage> {
  const { role, timestamp } = message;
  const fields = { timestamp };
  if (role === 'user' || role === 'system') {
    const parts = await encodeContent(message.content, put, 'text');
    if (role === 'system' && (message.sections || message.toolsAdded || message.toolsRemoved)) {
      parts.push(
        await payload(
          'system_changes',
          JSON.stringify({
            sections: message.sections,
            toolsAdded: message.toolsAdded,
            toolsRemoved: message.toolsRemoved,
          }),
          put,
        ),
      );
    }
    return { role, metadata: { ...fields, stringContent: typeof message.content === 'string' }, parts };
  }
  if (role === 'toolResult') {
    const { toolCallId, toolName, isError, durationMs, details, nestedCalls } = message;
    const parts = await encodeContent(message.content, put, 'tool_result');
    if (details !== undefined || nestedCalls !== undefined)
      parts.push(await payload('tool_details', JSON.stringify({ details, nestedCalls }), put, true));
    return { role, metadata: json({ ...fields, toolCallId, toolName, isError, durationMs }), parts };
  }
  const {
    api,
    provider,
    model,
    responseModel,
    responseId,
    stopReason,
    durationMs,
    providerThinkingLevel,
    thinkingLevel,
    deferred,
    errorMessage,
    rawStopReason,
    endTurn,
  } = message;
  const parts: CloudSessionPart[] = [];
  for (const part of message.content) {
    if (part.type === 'text')
      parts.push(await signedPayload('text', part.text, { textSignature: part.textSignature }, put));
    else if (part.type === 'thinking') {
      parts.push(
        await signedPayload(
          'reasoning',
          part.thinking,
          { thinkingSignature: part.thinkingSignature, redacted: part.redacted },
          put,
          true,
        ),
      );
    } else {
      const { type: _type, id, name, namespace, arguments: args, argumentsError, thoughtSignature } = part;
      parts.push(
        await signedPayload(
          'tool_call',
          JSON.stringify(args),
          { id, name, namespace, argumentsError, thoughtSignature },
          put,
          true,
        ),
      );
    }
  }
  if (deferred || errorMessage !== undefined)
    parts.push(await payload('assistant_extra', JSON.stringify({ deferred, errorMessage }), put, true));
  return {
    role,
    metadata: json({
      ...fields,
      api,
      provider,
      model,
      responseModel,
      responseId,
      stopReason,
      durationMs,
      providerThinkingLevel,
      thinkingLevel,
      rawStopReason,
      endTurn,
    }),
    parts,
  };
}

async function encodeContent(
  content: string | MediaContent[],
  put: Put,
  textType = 'text',
): Promise<CloudSessionPart[]> {
  if (typeof content === 'string') return [await payload(textType, content, put, textType !== 'text')];
  const result: CloudSessionPart[] = [];
  for (const part of content) {
    if (part.type === 'text')
      result.push(
        await signedPayload(textType, part.text, { textSignature: part.textSignature }, put, textType !== 'text'),
      );
    // 用户图片与工具图片都只保留在本机。服务端只存一条不含字节的占位，
    // 本地路径仍在同一用户消息的文本 part 里，供本机历史继续显示原图。
    else
      result.push({
        partType: 'image',
        inlinePayload: '',
        mimeType: part.mimeType,
        metadata: { localOnly: true, byteSize: Buffer.byteLength(part.data, 'base64') },
        compressible: true,
      });
  }
  return result;
}

async function signedPayload(type: string, content: string, fields: RecordValue, put: Put, compressible = false) {
  const metadata = json(fields);
  const encodedMetadata = JSON.stringify(metadata);
  if (Buffer.byteLength(encodedMetadata) > INLINE_MAX_BYTES) {
    return {
      ...(await payload(type, JSON.stringify({ content, metadata }), put, compressible)),
      metadata: { wrapped: true },
    };
  }
  return {
    ...(await payload(type, content, put, compressible)),
    ...(Object.keys(metadata).length ? { metadata } : {}),
  };
}

async function payload(partType: string, text: string, put: Put, compressible = false): Promise<CloudSessionPart> {
  return Buffer.byteLength(text, 'utf8') > INLINE_MAX_BYTES
    ? { partType, objectHash: await put(Buffer.from(text, 'utf8')), compressible }
    : { partType, inlinePayload: text, compressible };
}

type DecodedPart = { type: string; text: string; fields: RecordValue; image?: ImageContent };
function localImageBytes(path: unknown, mimeType: string | undefined): Uint8Array | undefined {
  if (typeof path !== 'string' || !path || !mimeType || !LOCAL_IMAGE_TYPES.has(mimeType)) return;
  const home = process.env.MICA_HOME?.trim() || resolve(homedir(), '.mica');
  const root = resolve(home, 'images');
  const candidate =
    path.startsWith('~/.mica/')
      ? resolve(home, path.slice('~/.mica/'.length))
      : resolve(path);
  if (candidate !== root && !candidate.startsWith(root + sep)) return;
  try {
    return readFileSync(candidate);
  } catch {
    return;
  }
}
async function decodePart(part: RecordValue, get: Get): Promise<DecodedPart | undefined> {
  const type = string(part.partType);
  if (
    !type ||
    ![
      'text',
      'image',
      'reasoning',
      'tool_call',
      'tool_result',
      'display_text',
      'tool_details',
      'system_changes',
      'assistant_extra',
      'thinking',
    ].includes(type)
  )
    return;
  const fields = record(part.metadata);
  const mimeType = string(part.mimeType);
  if (type === 'image' && fields.localOnly === true && mimeType && LOCAL_IMAGE_TYPES.has(mimeType)) {
    const local = localImageBytes(fields.localPath, mimeType);
    if (local)
      return {
        type,
        text: '',
        fields,
        image: { type: 'image', mimeType, data: Buffer.from(local).toString('base64') },
      };
  }
  const hash = string(part.objectHash);
  const inline = string(part.inlinePayload);
  if ((hash === undefined) === (inline === undefined)) return;
  let bytes: Uint8Array | undefined;
  if (hash !== undefined) {
    try {
      bytes = await get(hash);
    } catch (error) {
      if (
        isRecord(error) &&
        (error.status === 404 ||
          error.statusCode === 404 ||
          error.code === 'not_found' ||
          error.code === 'NOT_FOUND' ||
          error.code === 'ENOENT')
      )
        return;
      throw error;
    }
    if (!(bytes instanceof Uint8Array)) throw new TypeError('Cloud object getter must return bytes');
  }
  if (type === 'image') {
    if (bytes && mimeType)
      return { type, text: '', fields, image: { type: 'image', mimeType, data: Buffer.from(bytes).toString('base64') } };
    // 图片字节只保留在本机；本机文件不可用时不向用户显示占位提示。
    if (fields.localOnly === true) return;
    return;
  }
  const text = inline ?? Buffer.from(bytes!).toString('utf8');
  if (fields.wrapped === true) {
    const decoded = parseRecord(text);
    if (typeof decoded?.content !== 'string') return;
    return { type, text: decoded.content, fields: record(decoded.metadata) };
  }
  return { type, text, fields };
}

function decodeMessage(
  role: unknown,
  fields: RecordValue,
  parts: DecodedPart[],
  piUsage: Map<number, Usage>,
): Message | undefined {
  const timestamp = finite(fields.timestamp) ?? 0;
  if (role === 'user' || role === 'system') {
    const content = mediaContent(parts);
    if (role === 'user') {
      if (!content.length) return;
      return { role, timestamp, content: fields.stringContent === true ? textOf(content) : content };
    }
    const changes = partRecord(parts, 'system_changes') as Pick<
      Extract<Message, { role: 'system' }>,
      'sections' | 'toolsAdded' | 'toolsRemoved'
    >;
    return {
      ...changes,
      role,
      timestamp,
      content:
        fields.stringContent === true
          ? textOf(content)
          : content.filter((part): part is TextContent => part.type === 'text'),
    };
  }
  const durationMs = finite(fields.durationMs);
  const timed = { timestamp, ...(durationMs === undefined ? {} : { durationMs }) };
  if (role === 'toolResult') {
    const content = mediaContent(parts);
    const toolCallId = string(fields.toolCallId);
    const toolName = string(fields.toolName);
    if (!toolCallId || !toolName || !content.length) return;
    const details = pick(partRecord(parts, 'tool_details'), ['details', 'nestedCalls']) as Pick<
      ToolResultMessage,
      'details' | 'nestedCalls'
    >;
    return { ...details, ...timed, role, toolCallId, toolName, isError: fields.isError === true, content };
  }
  if (role !== 'assistant') return;
  const content: AssistantMessage['content'] = [];
  for (const part of parts) {
    if (part.type === 'text') content.push(textPart(part));
    else if (part.type === 'reasoning' || part.type === 'thinking')
      content.push({ type: 'thinking', thinking: part.text, ...pick(part.fields, ['thinkingSignature', 'redacted']) });
    else if (part.type === 'tool_call') {
      const args = parseRecord(part.text);
      const id = string(part.fields.id),
        name = string(part.fields.name);
      if (args && id && name)
        content.push({
          type: 'toolCall',
          id,
          name,
          arguments: args as Extract<AssistantMessage['content'][number], { type: 'toolCall' }>['arguments'],
          ...pick(part.fields, ['namespace', 'argumentsError', 'thoughtSignature']),
        });
    }
  }
  // Compaction leaves the assistant row behind even if it deleted all of its parts.
  if (!content.length) return;
  const stopReason =
    (['pending', 'stop', 'length', 'toolUse', 'error', 'aborted', 'deferred'] as const).find(
      (stop) => stop === fields.stopReason,
    ) ?? 'stop';
  return {
    ...pick(fields, [
      'responseModel',
      'responseId',
      'providerThinkingLevel',
      'thinkingLevel',
      'rawStopReason',
      'endTurn',
    ]),
    ...pick(partRecord(parts, 'assistant_extra'), ['deferred', 'errorMessage']),
    ...timed,
    role,
    content,
    api: requiredString(fields.api, 'assistant api'),
    provider: requiredString(fields.provider, 'assistant provider'),
    model: requiredString(fields.model, 'assistant model'),
    usage: piUsage.get(timestamp) ?? safePiUsage(),
    stopReason: stopReason === 'toolUse' && !content.some((part) => part.type === 'toolCall') ? 'stop' : stopReason,
  };
}

function restoreAuxiliary(
  kind: unknown,
  fields: RecordValue,
  parts: DecodedPart[],
  snapshot: Snapshot,
  running: boolean,
) {
  if (kind === 'system_prompt') snapshot.systemPrompt = parts.find((part) => part.type === 'text')?.text;
  if ((kind === 'activeThinking' && running) || kind === 'interruptedThinking') {
    const text = parts.find((part) => part.type === 'thinking')?.text;
    const apiBase = string(fields.apiBase);
    if (
      text !== undefined &&
      apiBase !== undefined &&
      fields.providerId === snapshot.providerId &&
      fields.protocol === snapshot.protocol &&
      fields.model === snapshot.model
    ) {
      snapshot[kind] = {
        text,
        apiBase,
        providerId: snapshot.providerId,
        protocol: snapshot.protocol,
        model: snapshot.model,
      };
    }
  }
  if (kind === 'activeTurn' && running) {
    const content = mediaContent(parts);
    if (!content.length) return;
    const input: AgentQueryContent =
      fields.stringContent === true
        ? textOf(content)
        : content.flatMap((part): Exclude<AgentQueryContent, string> => {
            if (part.type === 'text') return [{ type: 'text', text: part.text }];
            const media_type = (['image/jpeg', 'image/png', 'image/gif', 'image/webp'] as const).find(
              (value) => value === part.mimeType,
            );
            return media_type ? [{ type: 'image', source: { type: 'base64', media_type, data: part.data } }] : [];
          });
    if (!input.length && fields.stringContent !== true) return;
    snapshot.activeTurn = { input, committed: fields.committed === true };
  }
}

function mediaContent(parts: DecodedPart[]): MediaContent[] {
  return parts.flatMap((part): MediaContent[] =>
    part.image ? [part.image] : part.type === 'text' || part.type === 'tool_result' ? [textPart(part)] : [],
  );
}
function textPart(part: DecodedPart): TextContent {
  return { type: 'text', text: part.text, ...pick(part.fields, ['textSignature']) };
}
function textOf(content: string | MediaContent[]) {
  return typeof content === 'string'
    ? content
    : content.map((part) => (part.type === 'text' ? part.text : '[Image]')).join('');
}

type UiRow = { role: 'user' | 'assistant'; content: string; sentAt?: number; finishedAt?: number };
function projectMessage(message: Message): UiRow | undefined {
  const timestamp = message.timestamp > 0 ? Math.round(message.timestamp) : undefined;
  if (message.role === 'user') {
    const content = textOf(message.content);
    return content ? { role: 'user', content, ...(timestamp === undefined ? {} : { sentAt: timestamp }) } : undefined;
  }
  if (message.role !== 'assistant') return;
  const content = message.content.map((part) => (part.type === 'text' ? part.text : '')).join('');
  const finishedAt =
    timestamp !== undefined && message.durationMs !== undefined && message.durationMs >= 0
      ? Math.round(timestamp + message.durationMs)
      : undefined;
  return content ? { role: 'assistant', content, ...(finishedAt === undefined ? {} : { finishedAt }) } : undefined;
}
function uiText(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return;
  return content
    .map((item) =>
      isRecord(item) ? (item.type === 'text' ? (string(item.text) ?? '') : item.type === 'image' ? '[Image]' : '') : '',
    )
    .join('');
}
function noticeFields(value: RecordValue): RecordValue {
  const fields = pick(value, ['variant', 'command', 'status']);
  const title = typeof value.title === 'string' ? value.title.trim() : '';
  if (title) fields.title = title;
  return fields;
}

function usageKey(usage: AgentUsageRecord, taskId?: string): string {
  // Older records may lack a receipt ID. Scope their deterministic fallback by task and request content.
  return (
    usage.usageId ||
    `mica:${createHash('sha256')
      .update(
        JSON.stringify([
          taskId,
          usage.provider,
          usage.model,
          usage.turnId,
          usage.requestIndex,
          usage.occurredAt,
          usage.responseTimestamp,
          usage.totalTokens,
        ]),
      )
      .digest('hex')}`
  );
}
function usageWire(usage: AgentUsageRecord, fields: RecordValue, taskId?: string): CloudUsageRecord {
  const {
    usageId,
    occurredAt,
    providerId,
    turnId,
    requestIndex,
    messageCount,
    responseTimestamp,
    paidTokenRate,
    firstTokenMs,
    responseWaitMs,
    generationDurationMs,
    generationOutputTokens,
  } = usage;
  const { provider, model, inputTokens, cachedInputTokens, outputTokens, totalTokens, durationMs } = usage;
  const task = isRecord(fields.task) ? fields.task : undefined;
  const taskType = string(task?.subagentType);
  const taskOrigin = string(task?.origin);
  const source =
    taskOrigin === 'plugin' || (!taskOrigin && (string(task?.pluginId) || taskType?.startsWith('plugin:')))
      ? 'plugin'
      : taskOrigin === 'helper'
        ? 'helper'
        : task
          ? 'delegation'
          : 'session';
  const pluginId =
    source === 'plugin' ? (string(task?.pluginId) ?? taskType?.slice('plugin:'.length) ?? string(taskId)) : undefined;
  const helperId = source === 'helper' ? (taskType ?? string(taskId) ?? 'helper') : undefined;
  return json({
    idempotencyKey: usageKey(usage, taskId),
    provider,
    model,
    source,
    ...(turnId === undefined ? {} : { turnId: String(turnId) }),
    providerId,
    pluginId,
    helperId,
    taskId: taskId ?? string(task?.taskId),
    initiatedByCallId: string(task?.initiatedByCallId),
    purpose: string(task?.description),
    inputTokens,
    cachedInputTokens,
    outputTokens,
    totalTokens,
    reasoningTokens: (fields.piUsage as Usage | undefined)?.reasoning,
    // The API stores an integer; preserve the exact monotonic measurement separately if fractional.
    durationMs: durationMs === undefined ? undefined : Math.round(durationMs),
    firstTokenMs,
    responseWaitMs,
    generationDurationMs,
    generationOutputTokens,
    ...(typeof usage.occurredAt === 'string' && Date.parse(usage.occurredAt) > 0
      ? { createdAt: Date.parse(usage.occurredAt) }
      : {}),
    metadata: {
      usageId,
      occurredAt,
      providerId,
      turnId,
      requestIndex,
      messageCount,
      responseTimestamp,
      paidTokenRate,
      firstTokenMs,
      responseWaitMs,
      generationDurationMs,
      generationOutputTokens,
      exactDurationMs: durationMs !== undefined && !Number.isInteger(durationMs) ? durationMs : undefined,
      ...fields,
    },
  });
}
function decodeReceipt(value: unknown) {
  if (!isRecord(value)) return;
  const key = string(value.idempotencyKey);
  const provider = string(value.provider);
  const totalTokens = finite(value.totalTokens);
  if (!key || !provider || totalTokens === undefined) return;
  const meta = record(value.metadata);
  const cachedInputTokens = finite(value.cachedInputTokens);
  const usage: AgentUsageRecord = json({
    // HTTP usage projections may omit codec metadata. Keep the authoritative
    // receipt key so re-encoding a resumed session cannot bill it again.
    usageId: string(meta.usageId) ?? key,
    occurredAt: string(meta.occurredAt) ?? (finite(value.createdAt) === undefined ? undefined : iso(value.createdAt)),
    providerId: string(meta.providerId ?? value.providerId),
    provider,
    model: string(value.model),
    inputTokens: finite(value.inputTokens) ?? 0,
    cachedInputTokens,
    outputTokens: finite(value.outputTokens) ?? 0,
    totalTokens,
    durationMs: finite(meta.exactDurationMs ?? value.durationMs),
    turnId: finite(meta.turnId) ?? 0,
    requestIndex: finite(meta.requestIndex) ?? 0,
    messageCount: finite(meta.messageCount) ?? 0,
    responseTimestamp: finite(meta.responseTimestamp),
    paidTokenRate:
      finite(meta.paidTokenRate) ??
      (totalTokens > 0 ? Math.max(0, totalTokens - (cachedInputTokens ?? 0)) / totalTokens : 0),
    firstTokenMs: finite(meta.firstTokenMs ?? value.firstTokenMs),
    responseWaitMs: finite(meta.responseWaitMs ?? value.responseWaitMs),
    generationDurationMs: finite(meta.generationDurationMs ?? value.generationDurationMs),
    generationOutputTokens: finite(meta.generationOutputTokens ?? value.generationOutputTokens),
  });
  return { key, record: usage, piUsage: isRecord(meta.piUsage) ? safePiUsage(meta.piUsage) : undefined, meta };
}
function decodeUsage(value: unknown) {
  const main: NonNullable<ReturnType<typeof decodeReceipt>>[] = [];
  const tasks = new Map<
    string,
    { task: SubagentUsageRecord; ordinal: number; requests: { record: AgentUsageRecord; ordinal: number }[] }
  >();
  for (const event of Array.isArray(value) ? value : []) {
    const decoded = decodeReceipt(event);
    if (!decoded) continue;
    const task = record(decoded.meta.task);
    const taskId = string(task.taskId);
    if (!taskId) {
      main.push(decoded);
      continue;
    }
    const ordinal = finite(decoded.meta.taskOrdinal) ?? tasks.size;
    const taskKey = `${ordinal}:${taskId}`;
    let saved = tasks.get(taskKey);
    if (!saved) {
      const subagentType = string(task.subagentType);
      const description = string(task.description);
      const startedAt = string(task.startedAt);
      const status = (['completed', 'failed', 'killed', 'partial'] as const).find((value) => value === task.status);
      if (!subagentType || description === undefined || !startedAt || !status) continue;
      const summary = record(task.summary);
      saved = {
        task: {
          ...pick(task, ['parentTaskId', 'origin', 'pluginId', 'initiatedByCallId', 'model', 'effort', 'finishedAt']),
          taskId,
          subagentType,
          description,
          status,
          startedAt,
          requests: [],
          summary: {
            records: finite(summary.records) ?? 0,
            inputTokens: finite(summary.inputTokens) ?? 0,
            outputTokens: finite(summary.outputTokens) ?? 0,
            cachedInputTokens: finite(summary.cachedInputTokens) ?? 0,
            totalTokens: finite(summary.totalTokens) ?? 0,
          },
        },
        ordinal,
        requests: [],
      };
      tasks.set(taskKey, saved);
    }
    saved.requests.push({ record: decoded.record, ordinal: finite(decoded.meta.ordinal) ?? saved.requests.length });
  }
  main.sort((a, b) => (finite(a.meta.ordinal) ?? Infinity) - (finite(b.meta.ordinal) ?? Infinity));
  const subagents = [...tasks.values()]
    .sort((a, b) => a.ordinal - b.ordinal)
    .map(({ task, requests }) => ({
      ...task,
      requests: requests.sort((a, b) => a.ordinal - b.ordinal).map((entry) => entry.record),
    }));
  return { main, subagents };
}

/** Whitelist Pi's accounting fields; providers' diagnostic/raw data must not leak into the ledger. */
function safePiUsage(value?: unknown): Usage {
  const usage = record(value);
  const cost = record(usage.cost);
  return json({
    input: finite(usage?.input) ?? 0,
    output: finite(usage?.output) ?? 0,
    cacheRead: finite(usage?.cacheRead) ?? 0,
    cacheWrite: finite(usage?.cacheWrite) ?? 0,
    cacheWrite1h: finite(usage?.cacheWrite1h),
    reasoning: finite(usage?.reasoning),
    totalTokens: finite(usage?.totalTokens) ?? 0,
    cost: {
      input: finite(cost?.input) ?? 0,
      output: finite(cost?.output) ?? 0,
      cacheRead: finite(cost?.cacheRead) ?? 0,
      cacheWrite: finite(cost?.cacheWrite) ?? 0,
      total: finite(cost?.total) ?? 0,
      totalFromProvider: typeof cost?.totalFromProvider === 'boolean' ? cost.totalFromProvider : undefined,
    },
  });
}

function readOverrides(value: unknown): Snapshot['pluginSessionSettings'] {
  if (!isRecord(value)) return;
  return Object.fromEntries(
    Object.entries(value).flatMap(([pluginId, item]) =>
      isRecord(item) && Object.values(item).every((setting) => typeof setting === 'string')
        ? [[pluginId, item as Record<string, string>]]
        : [],
    ),
  );
}
function orderedRecords(value: unknown, field: string): RecordValue[] {
  return Array.isArray(value)
    ? value.filter(isRecord).sort((a, b) => (finite(a[field]) ?? 0) - (finite(b[field]) ?? 0))
    : [];
}
function partRecord(parts: DecodedPart[], type: string): RecordValue {
  const part = parts.find((item) => item.type === type);
  return part ? (parseRecord(part.text) ?? {}) : {};
}
function parseRecord(value: string): RecordValue | undefined {
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}
function pick(value: RecordValue, keys: readonly string[]): RecordValue {
  return Object.fromEntries(keys.flatMap((key) => (value[key] === undefined ? [] : [[key, value[key]]])));
}
function json<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}
function record(value: unknown): RecordValue {
  return isRecord(value) ? value : {};
}
function string(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}
function requiredString(value: unknown, field: string): string {
  const text = string(value);
  if (!text) throw new TypeError(`Invalid cloud session ${field}`);
  return text;
}
function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
function iso(value: unknown): string {
  const time = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  const date = new Date(time);
  return Number.isFinite(date.getTime()) ? date.toISOString() : epoch;
}
