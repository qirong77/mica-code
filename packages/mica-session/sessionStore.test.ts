import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PI_MESSAGE_FORMAT_ERROR } from '@packages/mica-common/messageFormat.js';
import { micaSession } from './index.js';
import { closeLocalSessionDatabase, openLocalSessionDatabase, statement } from './localSqliteStore.js';
import {
  acquireSessionTurnLease,
  localSessionDatabasePath,
  parsePersistedSession,
  readLocalLiveTurn,
  readLocalTurnLease,
  SessionStore,
  takeLastSerializedSession,
  type PersistedSession,
} from './sessionStore.js';

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mica-local-session-'));
  vi.stubEnv('MICA_HOME', home);
  vi.stubEnv('MICA_SESSION_SERVICE_URL', undefined);
});

afterEach(() => {
  closeLocalSessionDatabase(localSessionDatabasePath(home));
  rmSync(home, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

function bun(source: string) {
  return execFileSync(
    'bun',
    [
      '--eval',
      `
    import { SessionStore, acquireSessionTurnLease } from ${JSON.stringify(new URL('./sessionStore.ts', import.meta.url).href)};
    ${source}
  `,
    ],
    { env: { ...process.env, MICA_HOME: home }, encoding: 'utf8' },
  ).trim();
}

describe('local session SQLite store', () => {
  it('saves, lists by recency, reopens and deletes without any session, index or turn-lock files', () => {
    const store = micaSession.createStore();
    expect(store).toBeInstanceOf(SessionStore);
    const path = join(home, 'session.sqlite3');
    const first = makeSession('first', '/tmp/first', '2026-01-01T00:00:00.000Z');
    const second = makeSession('second', '/tmp/second', '2026-01-02T00:00:00.000Z');
    second.revision = 7;
    second.parentSessionId = first.id;
    second.snapshot.messages = [{ role: 'user', content: 'hello', timestamp: 1 }];
    second.snapshot.conversationMessages = [{ role: 'user', content: 'hello' }];
    second.snapshot.pluginState = { example: { text: 'keep me', settings: [1, 2] } };
    second.snapshot.pluginSessionSettings = { example: { mode: 'test' } };
    second.snapshot.usageHistory = [
      {
        provider: 'test',
        turnId: 1,
        requestIndex: 0,
        messageCount: 1,
        inputTokens: 4,
        outputTokens: 3,
        totalTokens: 7,
        paidTokenRate: 1,
      },
    ];
    second.snapshot.lastUsage = second.snapshot.usageHistory[0];
    second.snapshot.subagentUsageHistory = [
      {
        taskId: 'child',
        origin: 'plugin',
        pluginId: 'example',
        subagentType: 'plugin',
        description: 'child request',
        status: 'completed',
        startedAt: second.createdAt,
        requests: second.snapshot.usageHistory,
        summary: { records: 1, inputTokens: 4, outputTokens: 3, cachedInputTokens: 0, totalTokens: 7 },
      },
    ];

    expect(store.list()).toEqual([]);
    expect(readdirSync(home)).toEqual([]);
    store.save(first);
    const lease = acquireSessionTurnLease(second.id)!;
    store.save(second);
    expect(lease.isHeld()).toBe(true);
    expect(store.delete(second.id)).toBe(false);
    lease.release();
    expect(readdirSync(home).sort()).toEqual(['session.sqlite3', 'session.sqlite3-shm', 'session.sqlite3-wal']);
    expect(readFileSync(path).subarray(0, 16).toString()).toBe('SQLite format 3\0');
    expect(store.listRecent(1)).toMatchObject([{ id: second.id, parentSessionId: first.id, hasUsage: true }]);
    expect(store.list(0)).toEqual([]);

    closeLocalSessionDatabase(path);
    const reopened = new SessionStore();
    expect(reopened.load(' second.json ')).toEqual(second);
    expect(
      reopened
        .listAllForUsage()
        .map((entry) => entry.id)
        .sort(),
    ).toEqual(['first', 'second']);
    expect(reopened.delete(second.id)).toBe(true);
    expect(reopened.delete(second.id)).toBe(false);
    closeLocalSessionDatabase(path);
    expect(new SessionStore().load(second.id)).toBeNull();
    expect(new SessionStore().list().map((entry) => entry.id)).toEqual(['first']);
  });

  it('never imports or modifies old session JSON and index files', () => {
    mkdirSync(join(home, 'sessions'));
    const session = makeSession('legacy', '/tmp', '2026-01-01T00:00:00.000Z');
    const filename = join(home, 'sessions', 'legacy.json');
    const text = JSON.stringify(session);
    writeFileSync(filename, text);
    writeFileSync(join(home, 'session-index.json'), '{"sessions":[]}');
    const store = new SessionStore();
    expect(store.load(session.id)).toBeNull();
    expect(store.list()).toEqual([]);
    store.save({ ...session, title: 'SQLite' });
    expect(store.load(session.id)?.title).toBe('SQLite');
    expect(readFileSync(filename, 'utf8')).toBe(text);
    expect(readFileSync(join(home, 'session-index.json'), 'utf8')).toBe('{"sessions":[]}');
  });

  it('does not open a local database while configured for Session Service', () => {
    vi.stubEnv('MICA_SESSION_SERVICE_URL', 'http://127.0.0.1:9877');
    expect(acquireSessionTurnLease('cloud-session')).toBeNull();
    expect(() => new SessionStore().save(makeSession('cloud-session', '/tmp', '2026-01-01T00:00:00.000Z'))).toThrow(
      'Local session storage is disabled in cloud mode',
    );
    expect(readdirSync(home)).toEqual([]);
  });

  it('keeps the serialized save handoff and changes its stat signature on every write', () => {
    const store = new SessionStore();
    const other = new SessionStore();
    const session = makeSession('handoff', '/tmp', '2026-01-01T00:00:00.000Z');
    expect(() => store.save({ ...session, snapshot: { ...session.snapshot, messageFormat: undefined } })).toThrow(
      PI_MESSAGE_FORMAT_ERROR,
    );
    store.save(session);
    const signature = store.statSignature(session.id);
    expect(signature).toBeTruthy();
    expect(takeLastSerializedSession({ ...session })).toBeNull();
    expect(takeLastSerializedSession(session)).toBe(JSON.stringify(session));
    expect(takeLastSerializedSession(session)).toBeNull();
    other.save(session);
    expect(store.statSignature(session.id)).not.toBe(signature);
    expect(store.statSignature('missing')).toBeNull();
  });

  it('updates the waiting marker without changing the revision, timestamp or stored checkpoint', () => {
    const store = new SessionStore();
    const session = {
      ...makeSession('ask', '/tmp', '2026-01-01T00:00:00.000Z'),
      turnState: 'running' as const,
      revision: 4,
    };
    store.save(session);
    const prior = store.metadata(session.id)!;
    const lease = acquireSessionTurnLease(session.id)!;
    try {
      expect(store.patchAwaitingInput('missing', 'choice')).toBe(false);
      expect(store.patchAwaitingInput(session.id, '  choice  ')).toBe(true);
      expect(store.metadata(session.id)).toMatchObject({
        awaitingInput: 'choice',
        revision: 4,
        updatedAt: session.updatedAt,
      });
      expect(store.statSignature(session.id)).not.toBe(prior.signature);
      expect(store.load(session.id)).toEqual({ ...session, awaitingInput: 'choice' });
      expect(store.patchAwaitingInput(session.id, null)).toBe(true);
      expect(store.load(session.id)?.awaitingInput).toBeUndefined();
    } finally {
      lease.release();
    }
  });

  it('hides only empty inactive placeholders from the resume list', () => {
    const store = new SessionStore();
    const base = { ...makeSession('empty', '/tmp', '2026-01-01T00:00:00.000Z'), title: 'Untitled session' };
    store.save(base);
    store.save({ ...base, id: 'running', turnState: 'running' });
    store.save({
      ...base,
      id: 'with-content',
      snapshot: { ...base.snapshot, messages: [{ role: 'user', content: 'hello', timestamp: 1 }] },
    });
    expect(store.list().map(({ id }) => id)).toEqual(['running', 'with-content']);
  });
});

describe('SQLite turn lease', () => {
  it.each([false, true])('excludes another process before/after first checkpoint (saved: %s)', (save) => {
    const session = makeSession('shared', '/tmp', '2026-01-01T00:00:00.000Z');
    const store = new SessionStore();
    const writer = acquireSessionTurnLease(session.id)!;
    if (save) store.save(session);
    const token = readLocalTurnLease(session.id)?.token;
    try {
      expect(bun(`console.log(new SessionStore().delete('shared'));`)).toBe('false');
      expect(bun(`console.log(acquireSessionTurnLease('shared') === null);`)).toBe('true');
      expect(readLocalTurnLease(session.id)?.token).toBe(token);
      expect(store.load(session.id)).toEqual(save ? session : null);
    } finally {
      writer.release();
    }
    expect(bun(`console.log(new SessionStore().delete('shared'));`)).toBe(String(save));
    expect(store.load(session.id)).toBeNull();
  });

  it('reclaims a dead process without inheriting its display and never releases a replacement token', () => {
    bun(`const lease = acquireSessionTurnLease('stale');
    lease.publishLive({ baseRevision: 1, savedRevision: 2, text: 'old output', activity: [] });`);
    expect(readLocalTurnLease('stale')).not.toBeNull();
    const newOwner = acquireSessionTurnLease('stale')!;
    expect(newOwner.isHeld()).toBe(true);
    expect(readLocalLiveTurn('stale')).toBeNull();
    const db = openLocalSessionDatabase(localSessionDatabasePath(), true);
    statement(db, 'DELETE FROM turn_leases WHERE session_id = ?').run('stale');
    expect(newOwner.isHeld()).toBe(false);
    const replacement = acquireSessionTurnLease('stale')!;
    newOwner.release();
    newOwner.release();
    expect(replacement.isHeld()).toBe(true);
    replacement.release();
    expect(readLocalTurnLease('stale')).toBeNull();
  });
});

describe('SessionStore.replaceValidated', () => {
  it('validates and atomically replaces an existing completed session', () => {
    const store = new SessionStore();
    const original = makeSession('editable', '/tmp/editable', '2026-01-01T00:00:00.000Z');
    store.save(original);

    const replacement = { ...original, title: 'Edited title', updatedAt: '2026-01-02T00:00:00.000Z' };
    expect(store.replaceValidated('editable', JSON.stringify(replacement)).title).toBe('Edited title');
    expect(store.load('editable')).toMatchObject({ title: 'Edited title', updatedAt: replacement.updatedAt });
  });

  it('rejects malformed JSON, mismatched ids, and running sessions', () => {
    const store = new SessionStore();
    const completed = makeSession('completed', '/tmp/completed', '2026-01-01T00:00:00.000Z');
    const running = {
      ...makeSession('running', '/tmp/running', '2026-01-01T00:00:00.000Z'),
      turnState: 'running' as const,
    };
    store.save(completed);
    store.save(running);

    expect(() => store.replaceValidated('completed', '{')).toThrow('Invalid session JSON');
    expect(() => store.replaceValidated('completed.json', JSON.stringify(completed))).toThrow('Invalid session id');
    expect(() => store.replaceValidated('completed', JSON.stringify({ ...completed, id: 'other' }))).toThrow(
      'Session id mismatch',
    );
    expect(() => store.replaceValidated('running', JSON.stringify(running))).toThrow('Cannot replace running session');
    expect(() => store.replaceValidated('completed', JSON.stringify({ ...completed, turnState: 'running' }))).toThrow(
      'Cannot save running session',
    );
    store.save({ ...completed, originMachineId: '11111111-1111-4111-8111-111111111111' });
    expect(() => store.replaceValidated('completed', JSON.stringify(completed))).toThrow('所属电脑');
    expect(store.load('completed')?.originMachineId).toBe('11111111-1111-4111-8111-111111111111');
  });

  it('keeps a display checkpoint only when its model and protocol match the snapshot', () => {
    const session = makeSession('thinking', '/tmp', '2026-01-01T00:00:00.000Z');
    session.snapshot.protocol = 'openai_responses';
    session.snapshot.interruptedThinking = {
      providerId: session.snapshot.providerId,
      protocol: 'openai_responses',
      model: session.snapshot.model,
      apiBase: 'https://example.com',
      text: 'complete thinking',
    };
    expect(parsePersistedSession(session)?.snapshot.interruptedThinking?.text).toBe('complete thinking');
    expect(
      parsePersistedSession({ ...session, snapshot: { ...session.snapshot, model: 'other' } })?.snapshot
        .interruptedThinking,
    ).toBeUndefined();
    expect(
      parsePersistedSession({ ...session, snapshot: { ...session.snapshot, protocol: 'openai_chat_completions' } })
        ?.snapshot.interruptedThinking,
    ).toBeUndefined();
  });

  it.each(['openai_chat_completions', 'openai_responses', 'anthropic_messages', 'google_generative_ai'] as const)(
    'round-trips and sanitizes %s active thinking using the same rules as interrupted thinking',
    (protocol) => {
      const store = new SessionStore();
      const session = makeSession('active-thinking', '/tmp', '2026-01-01T00:00:00.000Z');
      session.turnState = 'running';
      session.snapshot.protocol = protocol;
      const thinking = {
        providerId: session.snapshot.providerId,
        protocol,
        model: session.snapshot.model,
        apiBase: 'https://example.com',
        text: 'completed part',
      };
      session.snapshot.activeThinking = thinking;
      session.snapshot.interruptedThinking = { ...thinking, text: 'earlier part' };
      store.save(session);
      expect(store.load(session.id)?.snapshot).toMatchObject({
        activeThinking: thinking,
        interruptedThinking: { ...thinking, text: 'earlier part' },
      });
      for (const invalid of [
        { providerId: 'other' },
        { model: 'other' },
        { protocol: protocol === 'openai_responses' ? 'openai_chat_completions' : 'openai_responses' },
        { apiBase: 12 },
        { text: '' },
      ]) {
        const parsed = parsePersistedSession({
          ...session,
          snapshot: { ...session.snapshot, activeThinking: { ...thinking, ...invalid } },
        });
        expect(parsed?.snapshot.activeThinking).toBeUndefined();
        expect(parsed?.snapshot.interruptedThinking?.text).toBe('earlier part');
      }
    },
  );

  it('keeps awaitingInput only while the turn is unfinished, and trims it', () => {
    const session = makeSession('awaiting-input', '/tmp', '2026-01-01T00:00:00.000Z');
    session.turnState = 'running';

    expect(parsePersistedSession({ ...session, awaitingInput: '  等你选方案  ' })?.awaitingInput).toBe('等你选方案');
    // 这一轮已经跑完了，还挂着「等你选」会让侧栏一直喊一个已经不存在的问题。
    expect(
      parsePersistedSession({ ...session, turnState: 'completed', awaitingInput: '等你选方案' })?.awaitingInput,
    ).toBeUndefined();
    // 空串、非字符串同样只是丢掉这个可选字段，不拒绝整条会话。
    expect(parsePersistedSession({ ...session, awaitingInput: '   ' })?.awaitingInput).toBeUndefined();
    expect(parsePersistedSession({ ...session, awaitingInput: 42 } as unknown as typeof session)?.awaitingInput).toBe(
      undefined,
    );
    // 侧栏只放得下一行，超长截断而不是整条丢掉。
    const long = 'x'.repeat(400);
    expect(parsePersistedSession({ ...session, awaitingInput: long })?.awaitingInput?.length).toBe(120);
  });

  it('preserves valid running inputs and drops malformed or stale recovery data', () => {
    const session = makeSession('active-input', '/tmp', '2026-01-01T00:00:00.000Z');
    session.turnState = 'running';
    session.snapshot.protocol = 'openai_responses';
    const input = [
      { type: 'text' as const, text: 'inspect this' },
      { type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/png' as const, data: 'YWJj' } },
    ];
    session.snapshot.activeTurn = { input, committed: false };
    expect(parsePersistedSession(JSON.parse(JSON.stringify(session)))?.snapshot.activeTurn).toEqual({
      input,
      committed: false,
    });
    expect(parsePersistedSession({ ...session, turnState: 'completed' })?.snapshot.activeTurn).toBeUndefined();
    expect(
      parsePersistedSession({ ...session, snapshot: { ...session.snapshot, protocol: 'openai_chat_completions' } })
        ?.snapshot.activeTurn,
    ).toEqual({ input, committed: false });
    for (const invalid of [
      { input, committed: 'false' },
      { input: [{ type: 'unknown' }], committed: false },
      {
        input: [{ type: 'image', source: { type: 'base64', media_type: 'image/svg+xml', data: 'x' } }],
        committed: false,
      },
    ]) {
      const parsed = parsePersistedSession({ ...session, snapshot: { ...session.snapshot, activeTurn: invalid } });
      expect(parsed?.snapshot.activeTurn).toBeUndefined();
      expect(parsed?.snapshot.messages).toEqual(session.snapshot.messages);
    }
    // A model change invalidates thinking, but never discards the user's input.
    expect(
      parsePersistedSession({ ...session, snapshot: { ...session.snapshot, model: 'other' } })?.snapshot.activeTurn,
    ).toEqual({ input, committed: false });
  });

  it('drops broken turn timings instead of rejecting the whole session', () => {
    const raw = {
      version: 1,
      id: 'timed',
      title: 'Timed',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      cwd: '/tmp/project',
      snapshot: {
        messageFormat: 'pi-ai-v1',
        providerId: 'test',
        protocol: 'openai_chat_completions',
        model: 'test-model',
        effort: 'none',
        messages: [],
        conversationMessages: [],
        usageHistory: [],
        turnTimings: [
          null,
          { startedAt: 2000, endedAt: 2500, outcome: 'completed', segments: [] },
          { startedAt: 1000, endedAt: 1500, outcome: 'aborted', segments: [{ kind: 'wait', start: 1000, end: 1200 }] },
          { startedAt: 'x', endedAt: 1 },
        ],
      },
    };
    const parsed = parsePersistedSession(raw);
    expect(parsed?.snapshot.turnTimings?.map((record) => record.startedAt)).toEqual([1000, 2000]);
    // 坏条目只影响「耗时」页签，不该让会话本身读不出来。
    expect(parsed?.title).toBe('Timed');
  });

  it('parses current optional defaults without mutating the caller value', () => {
    const raw = {
      version: 1,
      id: 'legacy-compatible',
      title: 'Legacy compatible',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      cwd: '/tmp/project',
      snapshot: {
        messageFormat: 'pi-ai-v1',
        providerId: 'test',
        protocol: 'openai_chat_completions',
        model: 'test-model',
        effort: 'none',
        messages: [],
        conversationMessages: [],
        usageHistory: [],
      },
    };
    const before = JSON.stringify(raw);

    expect(parsePersistedSession(raw)).toMatchObject({
      turnState: 'completed',
      snapshot: { protocol: 'openai_chat_completions', role: 'default' },
    });
    expect(JSON.stringify(raw)).toBe(before);
    expect(parsePersistedSession({ ...raw, snapshot: { ...raw.snapshot, usageHistory: {} } })).toBeNull();
    expect(parsePersistedSession({ ...raw, snapshot: { ...raw.snapshot, messageFormat: undefined } })).toBeNull();
    expect(parsePersistedSession({ ...raw, snapshot: { ...raw.snapshot, messageFormat: 'openai-wire' } })).toBeNull();
    expect(parsePersistedSession({ ...raw, snapshot: { ...raw.snapshot, protocol: undefined } })).toBeNull();
  });

  it('requires complete pi messages and round-trips signed thinking and multimodal tools', () => {
    const session = makeSession('pi-transcript', '/tmp', '2026-01-01T00:00:00.000Z');
    session.snapshot.messages = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'inspect' },
          { type: 'image', mimeType: 'image/png', data: 'AAAA' },
        ],
        timestamp: 1,
      },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'plan', thinkingSignature: 'opaque-signed-data' },
          { type: 'text', text: 'checking', textSignature: '{"v":1,"id":"msg_1"}' },
          {
            type: 'toolCall',
            id: 'call_1|fc_1',
            name: 'read_image',
            arguments: { source: '/tmp/a.png' },
            thoughtSignature: 'tool-signature',
          },
        ],
        api: 'openai-responses',
        provider: 'test',
        model: 'test-model',
        usage: {
          input: 10,
          output: 5,
          cacheRead: 2,
          cacheWrite: 0,
          totalTokens: 17,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'toolUse',
        timestamp: 2,
      },
      {
        role: 'toolResult',
        toolCallId: 'call_1|fc_1',
        toolName: 'read_image',
        isError: false,
        content: [
          { type: 'text', text: 'found' },
          { type: 'image', data: 'BBBB', mimeType: 'image/webp' },
        ],
        timestamp: 3,
      },
    ];
    const json = JSON.parse(JSON.stringify(session));
    expect(parsePersistedSession(json)?.snapshot.messages).toEqual(session.snapshot.messages);
    for (const invalid of [
      { role: 'user', content: 'missing timestamp' },
      { role: 'user', content: [{ type: 'image_url', image_url: 'data:image/png;base64,AAAA' }], timestamp: 1 },
      { ...session.snapshot.messages[1], content: 'old assistant body' },
      { ...session.snapshot.messages[1], api: undefined },
      { ...session.snapshot.messages[1], usage: { input: 10 } },
      { ...session.snapshot.messages[2], isError: undefined },
    ]) {
      expect(parsePersistedSession({ ...session, snapshot: { ...session.snapshot, messages: [invalid] } })).toBeNull();
    }
  });

  it('keeps a parent session id only when it could be a real session', () => {
    const raw = {
      version: 1,
      id: 'child',
      title: 'Child',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      cwd: '/tmp/project',
      parentSessionId: 'parent',
      snapshot: {
        messageFormat: 'pi-ai-v1',
        providerId: 'test',
        protocol: 'openai_chat_completions',
        model: 'test-model',
        effort: 'none',
        messages: [],
        conversationMessages: [],
        usageHistory: [],
      },
    };
    expect(parsePersistedSession(raw)).toMatchObject({ parentSessionId: 'parent' });
    // 坏值只丢这一个展示线索，不拒绝整条会话——否则一条脏数据会让会话从列表里消失。
    expect(parsePersistedSession({ ...raw, parentSessionId: 42 })).toMatchObject({ parentSessionId: undefined });
    expect(parsePersistedSession({ ...raw, parentSessionId: '../escape' })).toMatchObject({
      parentSessionId: undefined,
    });
    // 自指会让侧栏嵌套成环。
    expect(parsePersistedSession({ ...raw, parentSessionId: 'child' })).toMatchObject({
      parentSessionId: undefined,
    });
  });

  it('sanitizes the optional last tool-schema checkpoint without inferring MCP servers', () => {
    const raw = {
      version: 1,
      id: 'tool-schemas',
      title: 'Tool schemas',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      cwd: '/tmp/project',
      snapshot: {
        messageFormat: 'pi-ai-v1',
        providerId: 'test',
        protocol: 'openai_chat_completions',
        model: 'test-model',
        effort: 'none',
        lastToolSchemas: {
          tools: [
            { name: 'mcp__trusted__search_hash', source: 'mcp', server: 'trusted', tokens: 12.4 },
            { name: 'run_shell', source: 'other', server: 'must-be-dropped', tokens: 8 },
            { name: 'malformed', source: 'mcp', tokens: -1 },
            { name: 'unknown-source', source: 'builtin', tokens: 2 },
          ],
        },
        messages: [],
        conversationMessages: [],
        usageHistory: [],
      },
    };

    expect(parsePersistedSession(raw)?.snapshot.lastToolSchemas).toEqual({
      tools: [
        { name: 'mcp__trusted__search_hash', source: 'mcp', server: 'trusted', tokens: 12 },
        { name: 'run_shell', source: 'other', tokens: 8 },
      ],
    });
    expect(
      parsePersistedSession({ ...raw, snapshot: { ...raw.snapshot, lastToolSchemas: 42 } })?.snapshot.lastToolSchemas,
    ).toBeUndefined();
  });

  it('keeps the last request system prompt and drops a malformed one', () => {
    const raw = {
      version: 1,
      id: 'prompted',
      title: 'Prompted',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      cwd: '/tmp/project',
      snapshot: {
        messageFormat: 'pi-ai-v1',
        providerId: 'test',
        protocol: 'openai_chat_completions',
        model: 'test-model',
        effort: 'none',
        systemPrompt: '<system>\nbe brief\n</system>',
        messages: [],
        conversationMessages: [],
        usageHistory: [],
      },
    };
    expect(parsePersistedSession(raw)).toMatchObject({
      snapshot: { systemPrompt: '<system>\nbe brief\n</system>' },
    });
    // 只影响提示词页签，脏值丢弃而不是拒绝整条会话。
    expect(parsePersistedSession({ ...raw, snapshot: { ...raw.snapshot, systemPrompt: '' } })).toMatchObject({
      snapshot: { systemPrompt: undefined },
    });
    expect(parsePersistedSession({ ...raw, snapshot: { ...raw.snapshot, systemPrompt: 42 } })).toMatchObject({
      snapshot: { systemPrompt: undefined },
    });
  });
});

describe('会话的创建机器', () => {
  const machineA = '11111111-2222-4333-8444-555555555555';
  const machineB = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

  it('保存后能从整份解析与列表摘要两处读回', () => {
    const store = new SessionStore();
    const session = { ...makeSession('origin', '/tmp', '2026-01-01T00:00:00.000Z'), originMachineId: machineA };
    store.save(session);

    expect(store.load('origin')?.originMachineId).toBe(machineA);
    // 列表只读元数据，来源机器也要从同一份投影读取。
    expect(store.list(10).find((item) => item.id === 'origin')?.originMachineId).toBe(machineA);
  });

  it('重开数据库后的摘要仍保留来源机器', () => {
    const store = new SessionStore();
    store.save({ ...makeSession('indexed', '/tmp', '2026-01-01T00:00:00.000Z'), originMachineId: machineB });
    // 关闭驱动，再重开同一份数据库。
    expect(store.list(10)[0]?.originMachineId).toBe(machineB);
    closeLocalSessionDatabase(store.databasePath);
    const reopened = new SessionStore();
    expect(reopened.list(10)[0]?.originMachineId).toBe(machineB);
  });

  it('解析时丢弃形状不对的机器 id，但不拒绝整条会话', () => {
    const base = makeSession('bad-origin', '/tmp', '2026-01-01T00:00:00.000Z');
    expect(parsePersistedSession({ ...base, originMachineId: machineA })?.originMachineId).toBe(machineA);
    for (const bad of ['', '   ', 'not-a-uuid', '../../etc/passwd', 42, null, { id: machineA }]) {
      const parsed = parsePersistedSession({ ...base, originMachineId: bad } as unknown as typeof base);
      expect(parsed?.id).toBe('bad-origin');
      expect(parsed?.originMachineId).toBeUndefined();
    }
    // 缺失（本字段出现之前写的会话）必须照常读出来。
    expect(parsePersistedSession(base)?.originMachineId).toBeUndefined();
  });
});

function makeSession(id: string, cwd: string, updatedAt: string): PersistedSession {
  return {
    version: 1,
    id,
    title: id,
    createdAt: updatedAt,
    updatedAt,
    cwd,
    turnState: 'completed',
    snapshot: {
      messageFormat: 'pi-ai-v1',
      providerId: 'test',
      protocol: 'openai_chat_completions',
      model: 'test-model',
      effort: 'none',
      role: 'default',
      messages: [],
      conversationMessages: [],
      usageHistory: [],
      lastUsage: undefined,
    },
  };
}
