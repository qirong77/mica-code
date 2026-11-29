import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersistedSession } from './sessionStore.js';
import { PI_MESSAGE_FORMAT_ERROR } from '@packages/mica-common/messageFormat.js';

const previousMicaHome = process.env.MICA_HOME;

afterEach(() => {
  if (previousMicaHome === undefined) delete process.env.MICA_HOME;
  else process.env.MICA_HOME = previousMicaHome;
  vi.resetModules();
});

describe('SessionStore path', () => {
  /**
   * 保存后紧接着算内容签名时用的那份文本：`shadow` 就是 `JSON.stringify(session)`，
   * 也就是 `SessionController.sessionSignature` 本来要自己再算一遍的东西。
   * 长会话（实测最大 20MB）每个请求边界都多序列化一次，约 16–20ms 的纯分配。
   */
  it('save 之后把刚写出去的紧凑 JSON 交回一次，且只对同一个对象有效', async () => {
    const micaHome = mkdtempSync(join(tmpdir(), 'mica-session-handoff-'));
    try {
      process.env.MICA_HOME = micaHome;
      vi.resetModules();
      const { SessionStore, takeLastSerializedSession } = await import('./sessionStore.js');
      const store = new SessionStore();
      const session = makeSession('handoff', '/tmp', '2026-01-01T00:00:00.000Z');
      expect(() => store.save({ ...session, snapshot: { ...session.snapshot, messageFormat: undefined } })).toThrow(
        PI_MESSAGE_FORMAT_ERROR,
      );
      store.save(session);
      expect(takeLastSerializedSession(session)).toBe(JSON.stringify(session));
      // 一次性：拿走即清，对象之后被改动也不会再拿到过期文本。
      expect(takeLastSerializedSession(session)).toBeNull();
      session.title = 'changed after save';
      store.save(session);
      expect(JSON.parse(takeLastSerializedSession(session) || '{}').title).toBe('changed after save');
      // 别的对象不搭这次交接。
      const other = makeSession('other', '/tmp', '2026-01-01T00:00:00.000Z');
      store.save(other);
      expect(takeLastSerializedSession(session)).toBeNull();
      expect(takeLastSerializedSession(other)).toBe(JSON.stringify(other));
    } finally {
      rmSync(micaHome, { recursive: true, force: true });
    }
  });

  it('distinguishes an atomic replacement even with identical size and mtime', async () => {
    const micaHome = mkdtempSync(join(tmpdir(), 'mica-session-stat-'));
    try {
      process.env.MICA_HOME = micaHome;
      vi.resetModules();
      const { SessionStore, SESSION_DIR } = await import('./sessionStore.js');
      const store = new SessionStore();
      store.save(makeSession('polled', '/tmp', '2026-01-01T00:00:00.000Z'));
      const path = join(SESSION_DIR, 'polled.json');
      const before = statSync(path);
      const signature = store.statSignature('polled');
      expect(signature).not.toBeNull();
      expect(store.statSignature('polled')).toBe(signature);

      const replacement = `${path}.replacement`;
      writeFileSync(replacement, readFileSync(path));
      utimesSync(replacement, before.atime, before.mtime);
      renameSync(replacement, path);
      expect(statSync(path).size).toBe(before.size);
      expect(Math.floor(statSync(path).mtimeMs / 1000)).toBe(Math.floor(before.mtimeMs / 1000));
      expect(store.statSignature('polled')).not.toBe(signature);
      expect(store.statSignature('missing')).toBeNull();
    } finally {
      rmSync(micaHome, { recursive: true, force: true });
    }
  });
  it('keeps headless sessions inside MICA_HOME when it is set', async () => {
    const micaHome = mkdtempSync(join(tmpdir(), 'mica-session-home-'));
    try {
      process.env.MICA_HOME = micaHome;
      vi.resetModules();
      const { SESSION_DIR } = await import('./sessionStore.js');
      expect(SESSION_DIR).toBe(resolve(micaHome, 'sessions'));
    } finally {
      rmSync(micaHome, { recursive: true, force: true });
    }
  });

  it('lists sessions strictly by recency before applying the limit', async () => {
    const micaHome = mkdtempSync(join(tmpdir(), 'mica-session-recent-'));
    try {
      process.env.MICA_HOME = micaHome;
      vi.resetModules();
      const { SessionStore } = await import('./sessionStore.js');
      const store = new SessionStore();

      store.save(makeSession('old-current-cwd', process.cwd(), '2026-01-01T00:00:00.000Z'));
      store.save(makeSession('newest', '/tmp/newest', '2026-01-03T00:00:00.000Z'));
      store.save(makeSession('middle', '/tmp/middle', '2026-01-02T00:00:00.000Z'));

      expect(store.listRecent(2).map((session) => session.id)).toEqual(['newest', 'middle']);
    } finally {
      rmSync(micaHome, { recursive: true, force: true });
    }
  });
});

describe('SessionStore metadata index', () => {
  it('persists recency order and reloads from the index without parsing session bodies', async () => {
    const micaHome = mkdtempSync(join(tmpdir(), 'mica-session-index-'));
    try {
      process.env.MICA_HOME = micaHome;
      vi.resetModules();
      const { SessionStore, SESSION_DIR } = await import('./sessionStore.js');
      const store = new SessionStore();

      store.save(makeSession('newest', '/tmp/newest', '2026-01-03T00:00:00.000Z'));
      store.save(makeSession('middle', '/tmp/middle', '2026-01-02T00:00:00.000Z'));
      store.save(makeSession('oldest', '/tmp/oldest', '2026-01-01T00:00:00.000Z'));

      // The index lives outside sessions/ so directory scans stay unaffected.
      const indexFile = join(micaHome, 'session-index.json');
      expect(existsSync(indexFile)).toBe(true);
      expect(existsSync(join(SESSION_DIR, 'session-index.json'))).toBe(false);

      // A fresh store reads the index: a corrupt session body must be ignored.
      writeFileSync(join(SESSION_DIR, 'newest.json'), '{ not valid json', 'utf-8');
      const reloaded = new SessionStore();
      expect(reloaded.listRecent(10).map((session) => session.id)).toEqual(['newest', 'middle', 'oldest']);

      reloaded.delete('newest');
      expect(reloaded.listRecent(10).map((session) => session.id)).toEqual(['middle', 'oldest']);
    } finally {
      rmSync(micaHome, { recursive: true, force: true });
    }
  });

  it('describes a large session from its head instead of parsing the body', async () => {
    const micaHome = mkdtempSync(join(tmpdir(), 'mica-session-head-'));
    try {
      process.env.MICA_HOME = micaHome;
      vi.resetModules();
      const { SessionStore, SESSION_DIR } = await import('./sessionStore.js');
      mkdirSync(SESSION_DIR, { recursive: true });
      // 头部是合法 JSON（侧栏要的字段全在里面），后面故意写成坏 JSON：
      // 只要索引还整份解析，这条会话就会被判成损坏而从列表里消失。
      const head = JSON.stringify({
        version: 1,
        id: 'huge',
        title: 'Huge session',
        createdAt: '2026-01-02T00:00:00.000Z',
        updatedAt: '2026-01-03T00:00:00.000Z',
        cwd: '/tmp/huge',
        turnState: 'completed',
        parentSessionId: 'parent-1',
        snapshot: {
          messageFormat: 'pi-ai-v1',
          providerId: 'test',
          protocol: 'openai_responses',
          model: 'mock-chat',
          effort: 'medium',
          role: 'default',
        },
      }).slice(0, -1);
      writeFileSync(join(SESSION_DIR, 'huge.json'), `${head},"padding":"${'x'.repeat(80_000)}",,,`, 'utf-8');

      const store = new SessionStore();
      const listed = store.list(10);
      expect(listed.map((session) => session.id)).toEqual(['huge']);
      expect(listed[0]).toMatchObject({
        title: 'Huge session',
        cwd: '/tmp/huge',
        parentSessionId: 'parent-1',
        model: 'mock-chat',
        effort: 'medium',
        role: 'default',
        turnState: 'completed',
      });
    } finally {
      rmSync(micaHome, { recursive: true, force: true });
    }
  });
});

describe('session turn lease', () => {
  it('serializes turns for one session and releases idempotently', async () => {
    const micaHome = mkdtempSync(join(tmpdir(), 'mica-session-lease-'));
    try {
      process.env.MICA_HOME = micaHome;
      vi.resetModules();
      const { acquireSessionTurnLease } = await import('./sessionStore.js');

      const first = acquireSessionTurnLease('shared-session');
      expect(first).not.toBeNull();
      expect(first?.isHeld()).toBe(true);
      expect(acquireSessionTurnLease('shared-session')).toBeNull();
      const other = acquireSessionTurnLease('other-session');
      expect(other).not.toBeNull();

      first?.release();
      first?.release();
      expect(first?.isHeld()).toBe(false);
      const next = acquireSessionTurnLease('shared-session');
      expect(next).not.toBeNull();
      expect(next?.isHeld()).toBe(true);
      next?.release();
      other?.release();
    } finally {
      rmSync(micaHome, { recursive: true, force: true });
    }
  });

  it('checks disk tokens even when a replacement writer has the same PID', async () => {
    const micaHome = mkdtempSync(join(tmpdir(), 'mica-session-token-'));
    try {
      process.env.MICA_HOME = micaHome;
      vi.resetModules();
      const { acquireSessionTurnLease, SESSION_DIR } = await import('./sessionStore.js');
      const first = acquireSessionTurnLease('replaced')!;
      const lockPath = join(SESSION_DIR, '.turn-locks', 'replaced.lock');
      const originalLock = readFileSync(lockPath, 'utf8');

      writeFileSync(lockPath, '{invalid');
      expect(first.isHeld()).toBe(false);
      rmSync(lockPath);
      expect(first.isHeld()).toBe(false);
      const replacement = acquireSessionTurnLease('replaced')!;
      expect(JSON.parse(readFileSync(lockPath, 'utf8')).pid).toBe(process.pid);
      expect(first.isHeld()).toBe(false);
      expect(replacement.isHeld()).toBe(true);
      first.release();
      first.release();
      expect(replacement.isHeld()).toBe(true);
      expect(acquireSessionTurnLease('replaced')).toBeNull();
      replacement.release();

      // Even restoring the former token cannot revive a released handle.
      writeFileSync(lockPath, originalLock);
      expect(first.isHeld()).toBe(false);
      first.release();
      expect(readFileSync(lockPath, 'utf8')).toBe(originalLock);
    } finally {
      rmSync(micaHome, { recursive: true, force: true });
    }
  });

  it('reclaims a stale lock left by a dead host process', async () => {
    const micaHome = mkdtempSync(join(tmpdir(), 'mica-session-stale-'));
    try {
      process.env.MICA_HOME = micaHome;
      vi.resetModules();
      const { acquireSessionTurnLease, SESSION_DIR } = await import('./sessionStore.js');

      // Simulate a host that crashed mid-turn: its pid is no longer alive and
      // the lock file was never released. A fresh acquire must reclaim it.
      const lockDir = resolve(SESSION_DIR, '.turn-locks');
      mkdirSync(lockDir, { recursive: true });
      const lockPath = resolve(lockDir, 'crashed-session.lock');
      writeFileSync(
        lockPath,
        JSON.stringify({ pid: 999_999_999, token: 'stale', createdAt: new Date().toISOString() }),
        'utf-8',
      );

      const lease = acquireSessionTurnLease('crashed-session');
      expect(lease).not.toBeNull();
      lease?.release();
    } finally {
      rmSync(micaHome, { recursive: true, force: true });
    }
  });

  it('deletes a session after reclaiming a dead writer lock and releases its own lease', async () => {
    const micaHome = mkdtempSync(join(tmpdir(), 'mica-session-delete-lock-'));
    try {
      process.env.MICA_HOME = micaHome;
      vi.resetModules();
      const { SessionStore, SESSION_DIR } = await import('./sessionStore.js');
      const store = new SessionStore();
      store.save(makeSession('to-delete', '/tmp/to-delete', '2026-01-01T00:00:00.000Z'));

      const lockPath = resolve(SESSION_DIR, '.turn-locks', 'to-delete.lock');
      mkdirSync(resolve(SESSION_DIR, '.turn-locks'), { recursive: true });
      writeFileSync(lockPath, JSON.stringify({ pid: 999_999_999, token: 'stale' }), 'utf-8');
      expect(store.delete('to-delete')).toBe(true);
      expect(existsSync(lockPath)).toBe(false);
    } finally {
      rmSync(micaHome, { recursive: true, force: true });
    }
  });

  it('clears an orphan turn-lock when deleting an id whose session file is already gone', async () => {
    const micaHome = mkdtempSync(join(tmpdir(), 'mica-session-delete-orphan-'));
    try {
      process.env.MICA_HOME = micaHome;
      vi.resetModules();
      const { SessionStore, SESSION_DIR } = await import('./sessionStore.js');
      const store = new SessionStore();

      // A crash left a lock behind after the session file was removed elsewhere.
      // Deleting the id must clean up the orphan lock even though no session file
      // exists anymore, otherwise a later continue/resume of the id stays stuck.
      const lockPath = resolve(SESSION_DIR, '.turn-locks', 'gone-session.lock');
      mkdirSync(resolve(SESSION_DIR, '.turn-locks'), { recursive: true });
      writeFileSync(lockPath, JSON.stringify({ pid: 999_999_999, token: 'stale' }), 'utf-8');

      expect(store.delete('gone-session')).toBe(false);
      expect(existsSync(lockPath)).toBe(false);
    } finally {
      rmSync(micaHome, { recursive: true, force: true });
    }
  });
});

describe('SessionStore deletion lease', () => {
  it.each([false, true])('blocks another process from deleting a live writer (persisted: %s)', async (persisted) => {
    const micaHome = mkdtempSync(join(tmpdir(), 'mica-session-delete-race-'));
    try {
      process.env.MICA_HOME = micaHome;
      vi.resetModules();
      const { SessionStore, acquireSessionTurnLease, SESSION_DIR } = await import('./sessionStore.js');
      const store = new SessionStore();
      const session = makeSession('live-writer', '/tmp/live-writer', '2026-01-01T00:00:00.000Z');
      const writer = acquireSessionTurnLease(session.id)!;
      if (persisted) store.save(session);
      const lockPath = join(SESSION_DIR, '.turn-locks', `${session.id}.lock`);
      const lock = readFileSync(lockPath, 'utf8');
      const deleteInAnotherProcess = () =>
        execFileSync(
          'bun',
          [
            '--eval',
            `
        import { SessionStore } from ${JSON.stringify(new URL('./sessionStore.ts', import.meta.url).href)};
        console.log(new SessionStore().delete('live-writer'));
      `,
          ],
          { env: { ...process.env, MICA_HOME: micaHome }, encoding: 'utf8' },
        ).trim();

      expect(deleteInAnotherProcess()).toBe('false');
      expect(store.delete(session.id)).toBe(false);
      expect(store.load(session.id)).toEqual(persisted ? session : null);
      expect(readFileSync(lockPath, 'utf8')).toBe(lock);
      expect(writer.isHeld()).toBe(true);

      writer.release();
      expect(deleteInAnotherProcess()).toBe(String(persisted));
      expect(store.load(session.id)).toBeNull();
      expect(existsSync(lockPath)).toBe(false);
    } finally {
      rmSync(micaHome, { recursive: true, force: true });
    }
  });

  it('releases the deletion lease when removing the session fails', async () => {
    const micaHome = mkdtempSync(join(tmpdir(), 'mica-session-delete-failure-'));
    try {
      process.env.MICA_HOME = micaHome;
      vi.resetModules();
      const { SessionStore, acquireSessionTurnLease, SESSION_DIR } = await import('./sessionStore.js');
      const store = new SessionStore();
      // rmSync without recursive removal rejects a directory, even with force.
      mkdirSync(join(SESSION_DIR, 'cannot-delete.json'), { recursive: true });
      expect(() => store.delete('cannot-delete')).toThrow();
      expect(existsSync(join(SESSION_DIR, '.turn-locks', 'cannot-delete.lock'))).toBe(false);
      const next = acquireSessionTurnLease('cannot-delete');
      expect(next?.isHeld()).toBe(true);
      next?.release();
    } finally {
      rmSync(micaHome, { recursive: true, force: true });
    }
  });
});

describe('SessionStore.replaceValidated', () => {
  it('validates and atomically replaces an existing completed session', async () => {
    const micaHome = mkdtempSync(join(tmpdir(), 'mica-session-replace-'));
    try {
      process.env.MICA_HOME = micaHome;
      vi.resetModules();
      const { SessionStore } = await import('./sessionStore.js');
      const store = new SessionStore();
      const original = makeSession('editable', '/tmp/editable', '2026-01-01T00:00:00.000Z');
      store.save(original);

      const replacement = { ...original, title: 'Edited title', updatedAt: '2026-01-02T00:00:00.000Z' };
      expect(store.replaceValidated('editable', JSON.stringify(replacement)).title).toBe('Edited title');
      expect(store.load('editable')).toMatchObject({ title: 'Edited title', updatedAt: replacement.updatedAt });
    } finally {
      rmSync(micaHome, { recursive: true, force: true });
    }
  });

  it('rejects malformed JSON, mismatched ids, and running sessions', async () => {
    const micaHome = mkdtempSync(join(tmpdir(), 'mica-session-reject-'));
    try {
      process.env.MICA_HOME = micaHome;
      vi.resetModules();
      const { SessionStore } = await import('./sessionStore.js');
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
      expect(() => store.replaceValidated('running', JSON.stringify(running))).toThrow(
        'Cannot replace running session',
      );
      expect(() => store.replaceValidated('completed', JSON.stringify({ ...completed, turnState: 'running' }))).toThrow(
        'Cannot save running session',
      );
      store.save({ ...completed, originMachineId: '11111111-1111-4111-8111-111111111111' });
      expect(() => store.replaceValidated('completed', JSON.stringify(completed))).toThrow('所属电脑');
      expect(store.load('completed')?.originMachineId).toBe('11111111-1111-4111-8111-111111111111');
    } finally {
      rmSync(micaHome, { recursive: true, force: true });
    }
  });

  it('keeps a display checkpoint only when its model and protocol match the snapshot', async () => {
    const { parsePersistedSession } = await import('./sessionStore.js');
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
    async (protocol) => {
      const micaHome = mkdtempSync(join(tmpdir(), 'mica-session-active-thinking-'));
      try {
        process.env.MICA_HOME = micaHome;
        vi.resetModules();
        const { SessionStore, parsePersistedSession } = await import('./sessionStore.js');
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
      } finally {
        rmSync(micaHome, { recursive: true, force: true });
      }
    },
  );

  it('keeps awaitingInput only while the turn is unfinished, and trims it', async () => {
    const { parsePersistedSession } = await import('./sessionStore.js');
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

  it('preserves valid running inputs and drops malformed or stale recovery data', async () => {
    const { parsePersistedSession } = await import('./sessionStore.js');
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

  it('drops broken turn timings instead of rejecting the whole session', async () => {
    const { parsePersistedSession } = await import('./sessionStore.js');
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

  it('parses current optional defaults without mutating the caller value', async () => {
    const { parsePersistedSession } = await import('./sessionStore.js');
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

  it('requires complete pi messages and round-trips signed thinking and multimodal tools', async () => {
    const { parsePersistedSession } = await import('./sessionStore.js');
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

  it('keeps a parent session id only when it could be a real session', async () => {
    const { parsePersistedSession } = await import('./sessionStore.js');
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

  it('sanitizes the optional last tool-schema checkpoint without inferring MCP servers', async () => {
    const { parsePersistedSession } = await import('./sessionStore.js');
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

  it('keeps the last request system prompt and drops a malformed one', async () => {
    const { parsePersistedSession } = await import('./sessionStore.js');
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

describe('SessionStore index reconciliation', () => {
  it('rebuilds the index to recover sessions a stale index dropped', async () => {
    const micaHome = mkdtempSync(join(tmpdir(), 'mica-session-recover-'));
    try {
      process.env.MICA_HOME = micaHome;
      vi.resetModules();
      const { SessionStore, SESSION_DIR } = await import('./sessionStore.js');
      const store = new SessionStore();
      store.save(makeSession('real', '/tmp/real', '2026-01-01T00:00:00.000Z'));

      // Simulate another process persisting a session without updating the
      // index (as happens when a stale in-memory index overwrites the file).
      writeFileSync(
        join(SESSION_DIR, 'orphan.json'),
        JSON.stringify(makeSession('orphan', '/tmp/orphan', '2026-01-02T00:00:00.000Z')),
        'utf-8',
      );

      expect(store.listRecent(10).map((session) => session.id)).toEqual(['orphan', 'real']);
    } finally {
      rmSync(micaHome, { recursive: true, force: true });
    }
  });

  it('keeps sessions saved by another store instance instead of dropping them', async () => {
    const micaHome = mkdtempSync(join(tmpdir(), 'mica-session-merge-'));
    try {
      process.env.MICA_HOME = micaHome;
      vi.resetModules();
      const { SessionStore } = await import('./sessionStore.js');
      const first = new SessionStore();
      first.save(makeSession('a', '/tmp/a', '2026-01-01T00:00:00.000Z'));
      const second = new SessionStore();
      second.save(makeSession('b', '/tmp/b', '2026-01-02T00:00:00.000Z'));

      // The second writer must not clobber the first writer's entry from the index.
      expect(new SessionStore().listRecent(10).map((session) => session.id)).toEqual(['b', 'a']);
    } finally {
      rmSync(micaHome, { recursive: true, force: true });
    }
  });

  it('records unreadable legacy files so a new session does not trigger a full rebuild', async () => {
    const micaHome = mkdtempSync(join(tmpdir(), 'mica-session-legacy-'));
    try {
      process.env.MICA_HOME = micaHome;
      vi.resetModules();
      const { SessionStore, SESSION_DIR } = await import('./sessionStore.js');
      const store = new SessionStore();
      store.save(makeSession('real', '/tmp/real', '2026-01-01T00:00:00.000Z'));

      // 两种 v1 之前的旧格式：裸消息数组与 {id,title,updatedAt,messages}。
      writeFileSync(
        join(SESSION_DIR, 'legacy-array.json'),
        JSON.stringify([{ role: 'user', content: 'old prompt' }]),
        'utf-8',
      );
      writeFileSync(
        join(SESSION_DIR, 'legacy-object.json'),
        JSON.stringify({ id: 'legacy-object', title: 'old', updatedAt: '2025-01-01T00:00:00.000Z', messages: [] }),
        'utf-8',
      );

      // 第一次读：重建一次，把两个旧文件记成 rejects 并落盘。
      expect(store.listRecent(10).map((session) => session.id)).toEqual(['real']);
      const persisted = JSON.parse(readFileSync(join(micaHome, 'session-index.json'), 'utf-8')) as {
        rejects?: { id: string }[];
      };
      expect(persisted.rejects?.map((reject) => reject.id).sort()).toEqual(['legacy-array', 'legacy-object']);

      // 之后每存一个新会话都会改 sessions/ 的 mtime，但索引已经能对上磁盘，
      // 所以不能再重新解析目录（旧文件不在索引里就是永久失配，等于每次全量重扫）。
      const rebuild = vi.spyOn(SessionStore.prototype as unknown as { rebuildIndex: () => unknown }, 'rebuildIndex');
      const fresh = new SessionStore();
      fresh.save(makeSession('next', '/tmp/next', '2026-01-03T00:00:00.000Z'));
      expect(new SessionStore().listRecent(10).map((session) => session.id)).toEqual(['next', 'real']);
      expect(rebuild).not.toHaveBeenCalled();
    } finally {
      rmSync(micaHome, { recursive: true, force: true });
    }
  });
});

describe('SessionStore junk session cleanup', () => {
  it('removes empty Untitled sessions that never carried a conversation', async () => {
    const micaHome = mkdtempSync(join(tmpdir(), 'mica-session-junk-'));
    try {
      process.env.MICA_HOME = micaHome;
      vi.resetModules();
      const { SessionStore, SESSION_DIR } = await import('./sessionStore.js');
      const store = new SessionStore();
      store.save(makeSession('real', '/tmp/real', '2026-01-01T00:00:00.000Z'));

      const junkId = 'junk-completed';
      const junkPath = join(SESSION_DIR, `${junkId}.json`);
      writeFileSync(junkPath, JSON.stringify(junkSession(junkId, 'completed')), 'utf-8');

      // A stale index cannot account for the extra file, so the rebuild drops
      // the empty completed session and hides it from the listing.
      expect(store.listRecent(10).map((session) => session.id)).toEqual(['real']);
      expect(existsSync(junkPath)).toBe(false);
    } finally {
      rmSync(micaHome, { recursive: true, force: true });
    }
  });

  it('lists an interrupted running session so a crashed turn stays recoverable', async () => {
    const micaHome = mkdtempSync(join(tmpdir(), 'mica-session-junk-running-'));
    try {
      process.env.MICA_HOME = micaHome;
      vi.resetModules();
      const { SessionStore, SESSION_DIR } = await import('./sessionStore.js');
      const store = new SessionStore();
      store.save(makeSession('real', '/tmp/real', '2026-01-01T00:00:00.000Z'));

      const runningPath = join(SESSION_DIR, 'junk-running.json');
      writeFileSync(runningPath, JSON.stringify(junkSession('junk-running', 'running')), 'utf-8');

      // `running` marks a turn that was in flight when the process went away.
      // Hiding it would make the session look lost after an unexpected
      // termination, which is exactly the case the user must be able to find
      // in /resume (rendered as `（uncompleted）`).
      expect(
        store
          .listRecent(10)
          .map((session) => session.id)
          .sort(),
      ).toEqual(['junk-running', 'real']);
      expect(existsSync(runningPath)).toBe(true);
    } finally {
      rmSync(micaHome, { recursive: true, force: true });
    }
  });

  it('lists a session whose stored title is still the placeholder but which has content', async () => {
    const micaHome = mkdtempSync(join(tmpdir(), 'mica-session-junk-title-'));
    try {
      process.env.MICA_HOME = micaHome;
      vi.resetModules();
      const { SessionStore, SESSION_DIR } = await import('./sessionStore.js');
      const store = new SessionStore();
      mkdirSync(SESSION_DIR, { recursive: true });

      // A crash can land before the title is re-derived from the prompt; the
      // placeholder title alone must never hide a session that holds a
      // conversation (the deletion rule already spares it).
      for (const [id, turnState] of [
        ['placeholder-with-conversation', 'completed'],
        ['placeholder-usage-only', 'completed'],
      ] as const) {
        writeFileSync(join(SESSION_DIR, `${id}.json`), JSON.stringify(placeholderSession(id, turnState)), 'utf-8');
      }

      const listed = store
        .listRecent(10)
        .map((session) => session.id)
        .sort();
      expect(listed).toEqual(['placeholder-usage-only', 'placeholder-with-conversation']);
    } finally {
      rmSync(micaHome, { recursive: true, force: true });
    }
  });

  it('rebuilds an index written before the junk rule honoured conversation content', async () => {
    const micaHome = mkdtempSync(join(tmpdir(), 'mica-session-index-legacy-'));
    try {
      process.env.MICA_HOME = micaHome;
      vi.resetModules();
      const { SessionStore, SESSION_DIR } = await import('./sessionStore.js');
      const store = new SessionStore();
      mkdirSync(SESSION_DIR, { recursive: true });
      writeFileSync(
        join(SESSION_DIR, 'placeholder-with-conversation.json'),
        JSON.stringify(placeholderSession('placeholder-with-conversation', 'running')),
        'utf-8',
      );
      // Legacy index entry: same id, but without the content flags the current
      // junk rule needs. Treating its missing flags as "no content" would hide
      // a real session, so the entry must be rejected and rebuilt instead.
      writeFileSync(
        join(micaHome, 'session-index.json'),
        JSON.stringify({
          version: 1,
          sessions: [
            {
              id: 'placeholder-with-conversation',
              title: 'Untitled session',
              updatedAt: '2026-01-01T00:00:00.000Z',
              cwd: '/tmp',
              providerId: 'test',
              model: 'test-model',
              uncompleted: true,
              turnState: 'running',
            },
          ],
        }),
        'utf-8',
      );

      expect(store.listRecent(10).map((session) => session.id)).toEqual(['placeholder-with-conversation']);
    } finally {
      rmSync(micaHome, { recursive: true, force: true });
    }
  });
});

describe('会话的创建机器', () => {
  const machineA = '11111111-2222-4333-8444-555555555555';
  const machineB = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

  it('保存后能从整份解析与列表摘要两处读回', async () => {
    const micaHome = mkdtempSync(join(tmpdir(), 'mica-session-origin-'));
    try {
      process.env.MICA_HOME = micaHome;
      vi.resetModules();
      const { SessionStore } = await import('./sessionStore.js');
      const store = new SessionStore();
      const session = { ...makeSession('origin', '/tmp', '2026-01-01T00:00:00.000Z'), originMachineId: machineA };
      store.save(session);

      expect(store.load('origin')?.originMachineId).toBe(machineA);
      // 列表走的是「只读文件头 + 索引缓存」这条快路径，字段必须一起带出来，
      // 否则侧栏与同步扫描看到的归属会不一致。
      expect(store.list(10).find((item) => item.id === 'origin')?.originMachineId).toBe(machineA);
    } finally {
      rmSync(micaHome, { recursive: true, force: true });
    }
  });

  it('索引文件里已有的摘要能保留来源机器', async () => {
    const micaHome = mkdtempSync(join(tmpdir(), 'mica-session-origin-index-'));
    try {
      process.env.MICA_HOME = micaHome;
      vi.resetModules();
      const { SessionStore } = await import('./sessionStore.js');
      const store = new SessionStore();
      store.save({ ...makeSession('indexed', '/tmp', '2026-01-01T00:00:00.000Z'), originMachineId: machineB });
      // 先读一次让索引落盘，再重建一个实例读同一份索引。
      expect(store.list(10)[0]?.originMachineId).toBe(machineB);
      const reopened = new SessionStore();
      expect(reopened.list(10)[0]?.originMachineId).toBe(machineB);
    } finally {
      rmSync(micaHome, { recursive: true, force: true });
    }
  });

  it('解析时丢弃形状不对的机器 id，但不拒绝整条会话', async () => {
    const { parsePersistedSession } = await import('./sessionStore.js');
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

function junkSession(id: string, turnState: 'running' | 'completed'): PersistedSession {
  return {
    version: 1,
    id,
    title: 'Untitled session',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    cwd: '/tmp',
    turnState,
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

/** A placeholder-titled session that already carries real content: a real user
 *  message (`placeholder-with-conversation`) or model usage
 *  (`placeholder-usage-only`). */
function placeholderSession(id: string, turnState: 'running' | 'completed'): PersistedSession {
  const withConversation = id === 'placeholder-with-conversation';
  return {
    version: 1,
    id,
    title: 'Untitled session',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    cwd: '/tmp',
    turnState,
    snapshot: {
      messageFormat: 'pi-ai-v1',
      providerId: 'test',
      protocol: 'openai_chat_completions',
      model: 'test-model',
      effort: 'none',
      role: 'default',
      messages: withConversation ? [{ role: 'user', content: 'hello', timestamp: 0 }] : [],
      conversationMessages: withConversation ? [{ role: 'user', content: 'hello' }] : [],
      usageHistory: withConversation
        ? []
        : [
            {
              provider: 'openai_chat_completions',
              turnId: 1,
              requestIndex: 0,
              messageCount: 1,
              inputTokens: 10,
              cachedInputTokens: 0,
              outputTokens: 5,
              totalTokens: 15,
              paidTokenRate: 1,
            },
          ],
      lastUsage: undefined,
    },
  };
}
