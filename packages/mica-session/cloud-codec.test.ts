import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AssistantMessage, Message } from '@earendil-works/pi-ai';
import type { AgentUsageRecord } from '@packages/mica-agent/index.js';
import { PI_MESSAGE_FORMAT } from '@packages/mica-common/messageFormat.js';
import { describe, expect, it, vi } from 'vitest';
import { decodeCloudSession, encodeCloudSession, type CloudSessionBundle } from './cloud-codec.js';
import type { PersistedSession } from './sessionStore.js';

const piUsage: AssistantMessage['usage'] = {
  input: 6,
  output: 5,
  cacheRead: 2,
  cacheWrite: 1,
  totalTokens: 14,
  reasoning: 1,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const receipt: AgentUsageRecord = {
  usageId: 'main-1',
  occurredAt: '2026-12-01T10:00:00.000Z',
  provider: 'openai_responses',
  providerId: 'openai',
  turnId: 1,
  requestIndex: 0,
  messageCount: 1,
  responseTimestamp: 1100,
  model: 'model-x',
  inputTokens: 9,
  cachedInputTokens: 2,
  outputTokens: 5,
  totalTokens: 14,
  paidTokenRate: 12 / 14,
  durationMs: 2.5,
  firstTokenMs: 1,
  responseWaitMs: 1.5,
  generationDurationMs: 2,
  generationOutputTokens: 4,
};
const assistant = (content: AssistantMessage['content'], extra: Partial<AssistantMessage> = {}): AssistantMessage => ({
  role: 'assistant',
  content,
  api: 'openai-responses',
  provider: 'openai',
  model: 'model-x',
  timestamp: 1100,
  stopReason: 'stop',
  durationMs: 12,
  usage: piUsage,
  ...extra,
});
const image = { type: 'image', mimeType: 'image/png', data: 'AP8BgA==' } as const;

function session(messages: Message[] = []): PersistedSession {
  return {
    version: 1,
    id: 'local-session',
    revision: 3,
    title: 'Local title',
    titleSource: 'manual',
    cwd: '/project',
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:00:02.000Z',
    turnState: 'completed',
    parentSessionId: 'parent-session',
    originMachineId: 'machine-id',
    snapshot: {
      providerId: 'openai',
      protocol: 'openai_responses',
      model: 'model-x',
      effort: 'medium',
      role: 'default',
      messageFormat: PI_MESSAGE_FORMAT,
      messages,
      conversationMessages: [],
      usageHistory: [],
      lastUsage: undefined,
    },
  };
}

function objects() {
  const stored = new Map<string, Uint8Array>();
  const put = vi.fn(async (bytes: Uint8Array) => {
    const hash = createHash('sha256').update(bytes).digest('hex');
    stored.set(hash, new Uint8Array(bytes));
    return hash;
  });
  const get = vi.fn(async (hash: string) => {
    const bytes = stored.get(hash);
    if (!bytes) throw Object.assign(new Error('deleted'), { status: 404 });
    return bytes;
  });
  return { stored, put, get };
}

/** Models the service projection: sorted by server seq/ordinal, nullable payload columns, independent ledger order. */
function serviceDetail(bundle: CloudSessionBundle) {
  return {
    id: 'cloud-session',
    contentRevision: 17,
    title: 'Cloud title',
    cwd: '/cloud/project',
    createdAt: 1_000,
    updatedAt: 2_000,
    metadata: bundle.metadata,
    messages: bundle.messages
      .map((message, seq) => ({
        ...message,
        seq,
        parts: message.parts
          .map((part, ordinal) => ({
            ...part,
            ordinal,
            inlinePayload: part.inlinePayload ?? null,
            objectHash: part.objectHash ?? null,
          }))
          .reverse(),
      }))
      .reverse(),
    usageEvents: bundle.usage.slice().reverse(),
    plugins: bundle.plugins,
  };
}

describe('cloud session codec', () => {
  it.each([false, true])(
    'reads a newly-created empty session before its first checkpoint (historyOnly=%s)',
    async (historyOnly) => {
      const restored = await decodeCloudSession(
        {
          id: 'blank-session',
          contentRevision: 0,
          title: 'Untitled session',
          cwd: '/project',
          createdAt: 1_000,
          updatedAt: 1_000,
          metadata: {},
          messages: [],
          usageEvents: [],
          plugins: {},
        },
        async () => {
          throw new Error('empty sessions must not fetch objects');
        },
        { historyOnly },
      );

      expect(restored).toMatchObject({
        id: 'blank-session',
        revision: 0,
        title: 'Untitled session',
        cwd: '/project',
        turnState: 'completed',
        snapshot: {
          providerId: '',
          protocol: 'openai_responses',
          model: '',
          effort: 'medium',
          role: 'default',
          messageFormat: PI_MESSAGE_FORMAT,
          messages: [],
          conversationMessages: [],
          usageHistory: [],
          lastUsage: undefined,
        },
      });
    },
  );

  it('continues to reject non-empty history without the Pi format', async () => {
    await expect(
      decodeCloudSession(
        {
          id: 'legacy-session',
          contentRevision: 1,
          metadata: {},
          messages: [{ role: 'user', seq: 0, metadata: {}, parts: [] }],
          usageEvents: [],
          plugins: {},
        },
        async () => {
          throw new Error('invalid history must not fetch objects');
        },
      ),
    ).rejects.toThrow('会话的模型历史不是当前格式');
  });

  it('round-trips signed Pi history, independent usage, UI notices and plugin data through the service wire', async () => {
    const { put, get } = objects();
    const messages: Message[] = [
      { role: 'system', timestamp: 1, content: 'base', sections: { section: 'instructions' } },
      { role: 'user', timestamp: 1000, content: [{ type: 'text', text: 'question' }, image] },
      assistant(
        [
          { type: 'thinking', thinking: 'secret reasoning', thinkingSignature: 'opaque signature' },
          { type: 'text', text: 'answer', textSignature: 'response item' },
          {
            type: 'toolCall',
            id: 'call-1',
            name: 'lookup',
            arguments: { query: ['a', 'b'] },
            thoughtSignature: 'call signature',
            namespace: 'example',
          },
        ],
        { stopReason: 'toolUse', responseId: 'response-id' },
      ),
      {
        role: 'toolResult',
        timestamp: 1200,
        toolCallId: 'call-1',
        toolName: 'lookup',
        isError: false,
        content: [{ type: 'text', text: 'result' }],
        details: { local: true },
      },
    ];
    const source = session(messages);
    Object.assign(source.snapshot, {
      lastUsage: receipt,
      usageHistory: [receipt],
      systemPrompt: 'most recent system prompt',
      pluginState: { example: { nested: ['state', null] } },
      pluginSessionSettings: { example: { mode: 'brief' } },
      turnTimings: [
        { startedAt: 1000, endedAt: 1200, outcome: 'completed', segments: [{ kind: 'wait', start: 1000, end: 1200 }] },
      ],
      conversationMessages: [
        { role: 'user', content: 'question[Image]', displayContent: 'visible question', sentAt: 990 },
        {
          role: 'notice',
          content: 'compact note',
          title: '压缩完成',
          variant: 'compact',
          status: 'success',
          displayContent: 'note',
        },
        { role: 'notice', content: 'plain note' },
        { role: 'assistant', content: 'answer', finishedAt: 1112 },
        { role: 'user', content: 'failed before provider history was committed', sentAt: 1113 },
        { role: 'assistant', content: 'request failed', status: 'error', finishedAt: 1114 },
      ],
    });
    const bundle = await encodeCloudSession(source, put);
    expect(JSON.parse(JSON.stringify(bundle))).toStrictEqual(bundle);
    expect(bundle.metadata).not.toHaveProperty('messages');
    expect(bundle.metadata).not.toHaveProperty('conversationMessages');
    expect(bundle.metadata).not.toHaveProperty('usageHistory');
    expect(bundle.metadata).not.toHaveProperty('systemPrompt');
    const noticeRows = bundle.messages.filter((message) => message.role === 'notice');
    expect(noticeRows[0]?.metadata).toMatchObject({ title: '压缩完成' });
    expect(noticeRows[1]?.metadata).not.toHaveProperty('title');
    const systemPromptRow = bundle.messages.find((message) => message.kind === 'system_prompt');
    expect(systemPromptRow).toMatchObject({ role: 'session', kind: 'system_prompt' });
    expect(systemPromptRow?.parts).toContainEqual(
      expect.objectContaining({ partType: 'text', inlinePayload: 'most recent system prompt' }),
    );
    expect(bundle.messages.every((message) => !('id' in message))).toBe(true);
    expect(JSON.stringify(bundle.messages)).not.toContain('main-1');
    expect(bundle.usage).toMatchObject([
      {
        idempotencyKey: 'main-1',
        source: 'session',
        providerId: 'openai',
        totalTokens: 14,
        reasoningTokens: 1,
        durationMs: 3,
        firstTokenMs: 1,
        responseWaitMs: 1.5,
        generationDurationMs: 2,
        generationOutputTokens: 4,
      },
    ]);
    expect(put).not.toHaveBeenCalled();
    expect(bundle.messages.flatMap((message) => message.parts)).toContainEqual({
      partType: 'image',
      inlinePayload: '',
      mimeType: 'image/png',
      metadata: { localOnly: true, byteSize: 4 },
      compressible: true,
    });
    const restored = await decodeCloudSession(serviceDetail(bundle), get);
    expect(restored).toMatchObject({
      id: 'cloud-session',
      title: 'Cloud title',
      cwd: '/cloud/project',
      revision: 17,
      createdAt: '1970-01-01T00:00:01.000Z',
      updatedAt: '1970-01-01T00:00:02.000Z',
      parentSessionId: 'parent-session',
      originMachineId: 'machine-id',
      titleSource: 'manual',
    });
    expect(restored.snapshot.messages).toEqual([
      messages[0],
      {
        role: 'user',
        timestamp: 1000,
        content: [{ type: 'text', text: 'question' }],
      },
      messages[2],
      messages[3],
    ]);
    expect(restored.snapshot.conversationMessages).toEqual([
      { role: 'user', content: 'question', displayContent: 'visible question', sentAt: 990 },
      ...source.snapshot.conversationMessages.slice(1),
    ]);
    for (const field of ['lastUsage', 'usageHistory', 'pluginState', 'pluginSessionSettings', 'turnTimings'] as const) {
      expect(restored.snapshot[field]).toEqual(source.snapshot[field]);
    }
    expect(restored.snapshot.systemPrompt).toBe(source.snapshot.systemPrompt);
  });

  it('keeps image bytes local: one placeholder part, no object, and does not show a notice', async () => {
    const { put, get } = objects();
    const messages: Message[] = [
      { role: 'user', timestamp: 1000, content: [image] },
      assistant([{ type: 'text', text: 'answer' }]),
    ];
    const bundle = await encodeCloudSession(session(messages), put);
    expect(put).not.toHaveBeenCalled();
    expect(bundle.messages[0]?.parts).toEqual([
      {
        partType: 'image',
        inlinePayload: '',
        mimeType: 'image/png',
        metadata: { localOnly: true, byteSize: 4 },
        compressible: true,
      },
    ]);
    // 只有一张图且本机文件不可用时不显示任何占位提示。
    const restored = await decodeCloudSession(serviceDetail(bundle), get);
    expect(restored.snapshot.messages).toHaveLength(1);
    expect(restored.snapshot.messages[0]).toMatchObject({ role: 'assistant' });
  });

  it('restores a migrated local-only image from the guarded Mica images directory', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mica-cloud-local-image-'));
    const previousHome = process.env.MICA_HOME;
    try {
      mkdirSync(join(home, 'images'));
      writeFileSync(join(home, 'images', 'cloud.png'), Buffer.from(image.data, 'base64'));
      process.env.MICA_HOME = home;
      const bundle = await encodeCloudSession(session([{ role: 'user', timestamp: 1000, content: [image] }]), async () => {
        throw new Error('image upload must not run');
      });
      bundle.messages[0]!.parts[0] = {
        ...bundle.messages[0]!.parts[0]!,
        metadata: {
          localOnly: true,
          localPath: '~/.mica/images/cloud.png',
          byteSize: 4,
        },
      };
      const restored = await decodeCloudSession(serviceDetail(bundle), async () => {
        throw new Error('migrated image must not read an object');
      });
      expect(restored.snapshot.messages[0]).toMatchObject({
        role: 'user',
        content: [image],
      });
      const history = await decodeCloudSession(serviceDetail(bundle), async () => {
        throw new Error('migrated image must not read an object');
      }, { historyOnly: true });
      expect(history.snapshot.conversationMessages).toContainEqual(
        expect.objectContaining({
          role: 'user',
          content: '[图片](~/.mica/images/cloud.png)',
        }),
      );
      writeFileSync(join(home, 'secret.png'), Buffer.from(image.data, 'base64'));
      bundle.messages[0]!.parts[0] = {
        ...bundle.messages[0]!.parts[0]!,
        metadata: {
          localOnly: true,
          localPath: '~/.mica/secret.png',
          byteSize: 4,
        },
      };
      const rejected = await decodeCloudSession(serviceDetail(bundle), async () => {
        throw new Error('migrated image must not read an object');
      });
      expect(rejected.snapshot.messages).toEqual([]);
    } finally {
      if (previousHome === undefined) delete process.env.MICA_HOME;
      else process.env.MICA_HOME = previousHome;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('uses a UTF-8 threshold and uploads oversized content and oversized signatures without leaking them into metadata', async () => {
    const { put, get } = objects();
    const fits = 'é'.repeat(32768);
    const large = fits + '界';
    const messages: Message[] = [
      { role: 'user', timestamp: 1000, content: fits },
      { role: 'user', timestamp: 1001, content: large },
      assistant([{ type: 'thinking', thinking: '', redacted: true, thinkingSignature: large }], {
        usage: { ...piUsage, input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0, reasoning: undefined },
      }),
    ];
    const bundle = await encodeCloudSession(session(messages), put);
    expect(bundle.messages[0]?.parts[0]).toMatchObject({ inlinePayload: fits, compressible: false });
    expect(bundle.messages[1]?.parts[0]).toMatchObject({ objectHash: expect.any(String), compressible: false });
    expect(bundle.messages[2]?.parts[0]).toMatchObject({
      objectHash: expect.any(String),
      compressible: true,
      metadata: { wrapped: true },
    });
    expect(put).toHaveBeenCalledTimes(2);
    expect(put.mock.calls[0]?.[0].byteLength).toEqual(65539);
    expect(JSON.stringify(bundle)).not.toContain(large);
    expect((await decodeCloudSession(bundle, get)).snapshot.messages).toEqual(messages);
  });

  it('restores only the UI conversation projection without fetching image or tool objects', async () => {
    const { get, put } = objects();
    const source = session([
      { role: 'user', timestamp: 1000, content: [{ type: 'text', text: 'question' }, image] },
      assistant([
        { type: 'text', text: 'answer' },
        { type: 'toolCall', id: 'call-1', name: 'lookup', arguments: { query: 'x' } },
      ]),
    ]);
    source.snapshot.conversationMessages = [
      { role: 'user', content: 'question[Image]', sentAt: 990 },
      { role: 'assistant', content: 'answer', finishedAt: 1112 },
    ];
    const bundle = await encodeCloudSession(source, put);
    const getSpy = vi.fn(get);
    const restored = await decodeCloudSession(serviceDetail(bundle), getSpy, { historyOnly: true });
    expect(restored.snapshot.messages).toEqual([]);
    expect(restored.snapshot.conversationMessages).toEqual([
      { role: 'user', content: 'question', sentAt: 990 },
      { role: 'assistant', content: 'answer', finishedAt: 1112 },
    ]);
    expect(getSpy).not.toHaveBeenCalled();
  });

  it('drops removed parts including orphaned results and formerly paired calls, without deleting receipts', async () => {
    const { stored, put, get } = objects();
    const large = 'X'.repeat(65537);
    const source = session([
      { role: 'user', timestamp: 1000, content: [{ type: 'text', text: 'keep user' }, image] },
      assistant(
        [
          { type: 'text', text: 'keep answer' },
          { type: 'thinking', thinking: 'remove reasoning' },
          { type: 'toolCall', id: 'deleted-call', name: 'one', arguments: {} },
          { type: 'toolCall', id: 'deleted-result', name: 'two', arguments: {} },
        ],
        { stopReason: 'toolUse' },
      ),
      {
        role: 'toolResult',
        toolCallId: 'deleted-call',
        toolName: 'one',
        timestamp: 1101,
        isError: false,
        content: [{ type: 'text', text: 'orphan' }],
      },
      {
        role: 'toolResult',
        toolCallId: 'deleted-result',
        toolName: 'two',
        timestamp: 1102,
        isError: false,
        content: [{ type: 'text', text: large }],
      },
      assistant([{ type: 'thinking', thinking: 'only reasoning' }], { timestamp: 1103 }),
    ]);
    source.snapshot.usageHistory = [receipt];
    source.snapshot.lastUsage = receipt;
    const bundle = await encodeCloudSession(source, put);
    const detail = serviceDetail(bundle);
    for (const message of detail.messages) {
      message.parts = message.parts.filter(
        (part) => part.partType !== 'reasoning' && part.metadata?.id !== 'deleted-call',
      );
    }
    stored.clear();
    const restored = await decodeCloudSession(detail, get);
    expect(restored.snapshot.messages).toEqual([
      {
        role: 'user',
        timestamp: 1000,
        content: [{ type: 'text', text: 'keep user' }],
      },
      assistant([{ type: 'text', text: 'keep answer' }]),
    ]);
    expect(restored.snapshot.conversationMessages).toEqual([
      { role: 'user', content: 'keep user', sentAt: 1000 },
      { role: 'assistant', content: 'keep answer', finishedAt: 1112 },
    ]);
    expect(restored.snapshot.usageHistory).toEqual([receipt]);
    expect(restored.snapshot.lastUsage).toEqual(receipt);
    const unavailable = Object.assign(new Error('unavailable'), { status: 503 });
    await expect(
      decodeCloudSession(detail, async () => {
        throw unavailable;
      }),
    ).rejects.toBe(unavailable);
  });

  it('round-trips a running turn without putting active input or thinking text in session metadata', async () => {
    const { put, get } = objects();
    const source = session();
    source.turnState = 'running';
    source.awaitingInput = 'Select an option';
    source.snapshot.activeTurn = {
      committed: false,
      input: [
        { type: 'text', text: 'not model history' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: image.data } },
      ],
    };
    source.snapshot.activeThinking = {
      providerId: 'openai',
      protocol: 'openai_responses',
      model: 'model-x',
      apiBase: '',
      text: 'working thought',
    };
    const bundle = await encodeCloudSession(source, put);
    expect(bundle.metadata).not.toHaveProperty('activeTurn');
    expect(bundle.metadata).not.toHaveProperty('activeThinking');
    const restored = await decodeCloudSession(bundle, get);
    expect(restored).toMatchObject({
      awaitingInput: source.awaitingInput,
      turnState: 'running',
      snapshot: {
        activeThinking: source.snapshot.activeThinking,
        activeTurn: {
          committed: false,
          input: [
            { type: 'text', text: 'not model history' },
          ],
        },
        messages: [],
        conversationMessages: [],
      },
    });
  });

  it('preserves subagent request attribution and treats inherited lastUsage as non-billable', async () => {
    const { put, get } = objects();
    const source = session([assistant([{ type: 'text', text: 'inherited context' }])]);
    source.snapshot.lastUsage = receipt;
    const pluginRecord = { ...receipt, usageId: 'plugin-1', providerId: 'other-provider', totalTokens: 15 };
    source.snapshot.subagentUsageHistory = [
      {
        taskId: 'plugin-task',
        origin: 'plugin',
        pluginId: 'example',
        subagentType: 'helper',
        status: 'completed',
        description: 'background',
        startedAt: receipt.occurredAt!,
        requests: [pluginRecord],
        summary: { records: 1, inputTokens: 9, cachedInputTokens: 2, outputTokens: 5, totalTokens: 15 },
      },
    ];
    const bundle = await encodeCloudSession(source, put);
    expect(bundle.usage).toMatchObject([
      {
        idempotencyKey: 'plugin-1',
        source: 'plugin',
        pluginId: 'example',
        taskId: 'plugin-task',
        totalTokens: 15,
        metadata: { task: { pluginId: 'example' } },
      },
    ]);
    expect(bundle.usage[0]?.metadata.task).not.toHaveProperty('requests');
    const restored = (await decodeCloudSession(serviceDetail(bundle), get)).snapshot;
    expect(restored.usageHistory).toEqual([]);
    expect(restored.lastUsage).toEqual(receipt);
    expect(restored.subagentUsageHistory).toEqual(source.snapshot.subagentUsageHistory);
    expect(restored.messages).toEqual(source.snapshot.messages);
  });
});
