import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  REMOTE_HISTORY_LIMITS,
  RemoteHistoryError,
  listWorkspaceProjects,
  listWorkspaceSessions,
  readWorkspaceHistory,
  readWorkspaceSession,
} from './remote-history.js';

const MACHINE_B = '22222222-2222-4222-8222-222222222222';
const MACHINE_C = '33333333-3333-4333-8333-333333333333';
const WORKSPACE = '/Users/b/projects/mica';
const OTHER_WORKSPACE = '/Users/b/projects/other';

type SummaryRecord = {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  cwd: string;
  originMachineId?: string;
  providerId: string;
  model: string;
  uncompleted: boolean;
  turnState: string;
  hasConversation: boolean;
  hasUsage: boolean;
};

type SessionRecord = {
  version: 1;
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  cwd: string;
  originMachineId?: string;
  turnState: string;
  snapshot: { conversationMessages: unknown[] };
};

type Store = {
  list: (limit?: number) => SummaryRecord[];
  load: (id: string) => SessionRecord | null;
};

/** 只有 list / load 的 store：够 SessionStoreLike，就够验证归属与投影。 */
function fakeStore({
  summaries = [],
  sessions = {},
}: { summaries?: SummaryRecord[]; sessions?: Record<string, SessionRecord> } = {}): Store {
  return {
    list: (limit = 20) => summaries.slice(0, limit),
    load: (id) => sessions[id] ?? null,
  };
}

type SummaryOptions = { machineId?: string | null; cwd?: string; updatedAt?: string };

/** `machineId: null` 表示这条摘要没有 originMachineId（旧会话 / 归属不明）。 */
function summary(id: string, options: SummaryOptions = {}): SummaryRecord {
  const { machineId = MACHINE_B, cwd = WORKSPACE, updatedAt = '2026-01-01T00:00:00.000Z' } = options;
  return {
    id,
    title: `title ${id}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt,
    cwd,
    ...(machineId ? { originMachineId: machineId } : {}),
    providerId: 'provider',
    model: 'model',
    uncompleted: false,
    turnState: 'completed',
    hasConversation: true,
    hasUsage: true,
  };
}

type SessionOptions = {
  machineId?: string | null;
  cwd?: string;
  conversationMessages?: unknown[];
  title?: string;
};

function session(id: string, options: SessionOptions = {}): SessionRecord {
  const {
    machineId = MACHINE_B,
    cwd = WORKSPACE,
    conversationMessages = [],
    title = `title ${id}`,
  } = options;
  return {
    version: 1,
    id,
    title,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    cwd,
    ...(machineId ? { originMachineId: machineId } : {}),
    turnState: 'completed',
    snapshot: { conversationMessages },
  };
}

type ReadExtra = { cwd?: string; machineId?: string | null };

function readFrom(store: Store, sessionId: string | null, extra: ReadExtra = {}) {
  return readWorkspaceHistory({
    machineId: MACHINE_B,
    cwd: WORKSPACE,
    sessionId,
    store,
    ...extra,
  } as Parameters<typeof readWorkspaceHistory>[0]);
}

const previousHome = process.env.MICA_HOME;

afterEach(() => {
  if (previousHome === undefined) delete process.env.MICA_HOME;
  else process.env.MICA_HOME = previousHome;
  vi.resetModules();
});

describe('listWorkspaceSessions', () => {
  it('lists only sessions of that machine inside the exact workspace', () => {
    const store = fakeStore({
      summaries: [
        summary('mine', { updatedAt: '2026-01-04T00:00:00.000Z' }),
        summary('other-machine', { machineId: MACHINE_C }),
        summary('legacy', { machineId: null }), // 没有 originMachineId：归属不明
        summary('sub-dir', { cwd: `${WORKSPACE}/packages/app` }),
        summary('elsewhere', { cwd: OTHER_WORKSPACE }),
        summary('mine-2', { updatedAt: '2026-01-03T00:00:00.000Z' }),
      ],
    });

    expect(listWorkspaceSessions({ machineId: MACHINE_B, workspaces: [WORKSPACE], store })).toEqual([
      {
        sessionId: 'mine',
        cwd: WORKSPACE,
        title: 'title mine',
        updatedAt: '2026-01-04T00:00:00.000Z',
        createdAt: '2026-01-01T00:00:00.000Z',
        turnState: 'completed',
      },
      {
        sessionId: 'mine-2',
        cwd: WORKSPACE,
        title: 'title mine-2',
        updatedAt: '2026-01-03T00:00:00.000Z',
        createdAt: '2026-01-01T00:00:00.000Z',
        turnState: 'completed',
      },
    ]);
  });

  it('compares the directory exactly, ignoring only a trailing separator', () => {
    const store = fakeStore({ summaries: [summary('slash', { cwd: `${WORKSPACE}/` })] });
    expect(listWorkspaceSessions({ machineId: MACHINE_B, workspaces: [WORKSPACE], store })).toHaveLength(1);
    expect(
      listWorkspaceSessions({ machineId: MACHINE_B, workspaces: [`${WORKSPACE}/`], store }),
    ).toHaveLength(1);
    // 前缀不是命中：授权的是目录本身，不是它下面的所有东西。
    expect(listWorkspaceSessions({ machineId: MACHINE_B, workspaces: ['/Users/b'], store })).toEqual([]);
  });

  it('scans a bounded slice of the local index and returns at most 50 sessions', () => {
    const all = Array.from({ length: 120 }, (_, index) =>
      summary(`s${String(index).padStart(3, '0')}`),
    );
    const seen: number[] = [];
    const store: Store = {
      list: (limit = 20) => {
        seen.push(limit);
        return all.slice(0, limit);
      },
      load: () => null,
    };
    const rows = listWorkspaceSessions({ machineId: MACHINE_B, workspaces: [WORKSPACE], store });
    expect(seen).toEqual([REMOTE_HISTORY_LIMITS.scannedSessions]);
    expect(rows).toHaveLength(REMOTE_HISTORY_LIMITS.maxSessions);
    expect(rows[0].sessionId).toBe('s000');
  });

  it('keeps titles and paths inside the frame budget, and keeps the page under it', () => {
    const longTitle = 't'.repeat(REMOTE_HISTORY_LIMITS.maxTitleChars + 40);
    // 合法但接近上限的目录：50 条这样的行放不进一帧，页大小必须由字节预算封顶。
    const deepCwd = `${WORKSPACE}/${'d'.repeat(REMOTE_HISTORY_LIMITS.maxPathChars - WORKSPACE.length - 40)}`;
    const overlongCwd = `${WORKSPACE}/${'d'.repeat(REMOTE_HISTORY_LIMITS.maxPathChars)}`;
    const all = [
      ...Array.from({ length: 60 }, (_, index) => ({
        ...summary(`s${index}`, { cwd: deepCwd }),
        title: longTitle,
      })),
      summary('too-long-path', { cwd: overlongCwd }),
    ];
    const store: Store = {
      list: (limit = 20) => all.slice(0, limit),
      load: () => null,
    };
    const rows = listWorkspaceSessions({
      machineId: MACHINE_B,
      workspaces: [deepCwd, overlongCwd],
      store,
    });

    // 超长路径不截断着交出去（A 要拿它原样做精确匹配），整条不列。
    expect(rows.some((row) => row.sessionId === 'too-long-path')).toBe(false);
    expect(rows[0].title).toHaveLength(REMOTE_HISTORY_LIMITS.maxTitleChars + 1);
    expect(rows[0].title.endsWith('…')).toBe(true);
    expect(rows.length).toBeLessThan(REMOTE_HISTORY_LIMITS.maxSessions);
    const pageBytes = rows.reduce(
      (sum, row) => sum + Buffer.byteLength(JSON.stringify(row), 'utf8'),
      0,
    );
    expect(pageBytes).toBeLessThanOrEqual(REMOTE_HISTORY_LIMITS.maxListBytes);
  });

  it('returns nothing (rather than every session) when no workspace is authorised', () => {
    const store = fakeStore({ summaries: [summary('mine')] });
    expect(listWorkspaceSessions({ machineId: MACHINE_B, workspaces: [], store })).toEqual([]);
    expect(listWorkspaceSessions({ machineId: MACHINE_B, store })).toEqual([]);
    expect(
      listWorkspaceSessions({ machineId: MACHINE_B, workspaces: ['relative/dir'], store }),
    ).toEqual([]);
  });

  it('refuses to guess an owner when the machine id is not a machine id', () => {
    const store = fakeStore({ summaries: [summary('mine')] });
    for (const machineId of [undefined, '', 'b-laptop', 42]) {
      expect(() =>
        listWorkspaceSessions({
          machineId,
          workspaces: [WORKSPACE],
          store,
        } as Parameters<typeof listWorkspaceSessions>[0]),
      ).toThrow(RemoteHistoryError);
    }
  });
});

describe('listWorkspaceProjects', () => {
  it('publishes the projects this machine used, most recent first', () => {
    const store = fakeStore({
      summaries: [
        summary('newest', { cwd: WORKSPACE, updatedAt: '2026-01-05T00:00:00.000Z' }),
        // 别的机器同步来的副本、没有归属的旧会话：都不是这台电脑用过的项目。
        summary('other-machine', { machineId: MACHINE_C, cwd: '/Users/c/projects/mica' }),
        summary('legacy', { machineId: null, cwd: '/Users/b/legacy' }),
        summary('second', { cwd: OTHER_WORKSPACE, updatedAt: '2026-01-04T00:00:00.000Z' }),
        // 同一个项目的第二条会话不新开一行，顺序按最近使用。
        summary('again', { cwd: `${WORKSPACE}/`, updatedAt: '2026-01-03T00:00:00.000Z' }),
        summary('third', { cwd: '/Users/b/projects/third', updatedAt: '2026-01-02T00:00:00.000Z' }),
      ],
    });

    expect(listWorkspaceProjects({ machineId: MACHINE_B, store })).toEqual([
      WORKSPACE,
      OTHER_WORKSPACE,
      '/Users/b/projects/third',
    ]);
  });

  it('skips paths that cannot name a project on that machine', () => {
    const overlong = `/${'d'.repeat(REMOTE_HISTORY_LIMITS.maxPathChars)}`;
    const store = fakeStore({
      summaries: [
        summary('relative', { cwd: 'projects/mica' }),
        summary('empty', { cwd: '   ' }),
        summary('too-long-path', { cwd: overlong }),
        summary('mine', { cwd: WORKSPACE }),
      ],
    });

    expect(listWorkspaceProjects({ machineId: MACHINE_B, store })).toEqual([WORKSPACE]);
  });

  it('caps the list at maxProjects', () => {
    const many = Array.from({ length: REMOTE_HISTORY_LIMITS.maxProjects + 8 }, (_, index) =>
      summary(`s${String(index).padStart(2, '0')}`, { cwd: `/Users/b/projects/p${index}` }),
    );
    const store = fakeStore({ summaries: many });

    expect(listWorkspaceProjects({ machineId: MACHINE_B, store })).toHaveLength(
      REMOTE_HISTORY_LIMITS.maxProjects,
    );
    expect(listWorkspaceProjects({ machineId: MACHINE_B, store, maxProjects: 2 })).toEqual([
      '/Users/b/projects/p0',
      '/Users/b/projects/p1',
    ]);
    // 传大了也不能超过上限。
    expect(listWorkspaceProjects({ machineId: MACHINE_B, store, maxProjects: 1000 })).toHaveLength(
      REMOTE_HISTORY_LIMITS.maxProjects,
    );
  });

  it('refuses to guess an owner when the machine id is not a machine id', () => {
    const store = fakeStore({ summaries: [summary('mine')] });
    for (const machineId of [undefined, '', 'b-laptop', 42]) {
      expect(() =>
        listWorkspaceProjects({ machineId, store } as Parameters<typeof listWorkspaceProjects>[0]),
      ).toThrow(RemoteHistoryError);
    }
  });
});

describe('readWorkspaceHistory', () => {
  it('projects only user/assistant text of that machine and workspace', () => {
    const store = fakeStore({
      sessions: {
        s1: session('s1', {
          conversationMessages: [
            { role: 'user', content: 'first question' },
            { role: 'notice', content: 'Working', variant: 'config', command: '/progress' },
            { role: 'assistant', content: [{ type: 'text', text: 'answer' }] },
            { role: 'assistant', content: [{ type: 'reasoning', text: 'hidden thinking' }] },
            { role: 'user', content: [{ type: 'text', text: 'look at this' }, { type: 'image', source: {} }] },
            { role: 'toolResult', content: [{ type: 'text', text: 'secret tool output' }] },
          ],
        }),
      },
    });

    expect(readFrom(store, 's1')).toEqual({
      sessionId: 's1',
      cwd: WORKSPACE,
      title: 'title s1',
      updatedAt: '2026-01-02T00:00:00.000Z',
      messages: [
        { role: 'user', text: 'first question' },
        { role: 'assistant', text: 'answer' },
        { role: 'user', text: 'look at this' },
      ],
      messageCount: 3,
      truncated: false,
    });
  });

  it('bounds a long history by message count and by UTF-8 bytes', () => {
    const conversationMessages = Array.from(
      { length: REMOTE_HISTORY_LIMITS.maxMessages + 20 },
      (_, index) => ({ role: index % 2 === 0 ? 'user' : 'assistant', content: `m${index}` }),
    );
    conversationMessages.push({
      role: 'user',
      content: 'x'.repeat(REMOTE_HISTORY_LIMITS.maxMessageBytes + 50),
    });
    const store = fakeStore({ sessions: { long: session('long', { conversationMessages }) } });

    const history = readFrom(store, 'long')!;
    expect(history.truncated).toBe(true);
    expect(history.messageCount).toBe(conversationMessages.length);
    expect(history.messages).toHaveLength(REMOTE_HISTORY_LIMITS.maxMessages);
    // 最近一条在，且被截到单条字节上限（省略号算在预算里）。
    const last = history.messages.at(-1)!;
    expect(Buffer.byteLength(last.text, 'utf8')).toBeLessThanOrEqual(
      REMOTE_HISTORY_LIMITS.maxMessageBytes,
    );
    expect(last.text.endsWith('…')).toBe(true);
    expect(
      history.messages.reduce((sum, message) => sum + Buffer.byteLength(message.text, 'utf8'), 0),
    ).toBeLessThanOrEqual(REMOTE_HISTORY_LIMITS.maxHistoryBytes);
  });

  it('counts bytes, not characters, so a CJK history still fits one encrypted frame', () => {
    const chinese = '这是一段比较长的中文正文，'.repeat(400); // ~4800 字 ≈ 14 KB
    const store = fakeStore({
      sessions: {
        cjk: session('cjk', {
          conversationMessages: Array.from({ length: 6 }, () => ({
            role: 'assistant',
            content: chinese,
          })),
        }),
      },
    });
    const history = readFrom(store, 'cjk')!;
    const totalBytes = history.messages.reduce(
      (sum, message) => sum + Buffer.byteLength(message.text, 'utf8'),
      0,
    );
    expect(history.truncated).toBe(true);
    expect(totalBytes).toBeLessThanOrEqual(REMOTE_HISTORY_LIMITS.maxHistoryBytes);
    for (const message of history.messages) {
      // 截断按码点走：不留半个汉字。
      expect(message.text).not.toContain('\uFFFD');
    }
  });

  it('answers null for anything whose ownership, directory or id cannot be proven', () => {
    const store = fakeStore({
      sessions: {
        ok: session('ok'),
        otherMachine: session('otherMachine', { machineId: MACHINE_C }),
        legacy: session('legacy', { machineId: null }),
        elsewhere: session('elsewhere', { cwd: OTHER_WORKSPACE }),
        subDir: session('subDir', { cwd: `${WORKSPACE}/packages/app` }),
      },
    });

    expect(readFrom(store, 'ok')).not.toBeNull();
    expect(readFrom(store, 'missing')).toBeNull();
    expect(readFrom(store, 'otherMachine')).toBeNull();
    expect(readFrom(store, 'legacy')).toBeNull();
    expect(readFrom(store, 'elsewhere')).toBeNull();
    expect(readFrom(store, 'subDir')).toBeNull();
    expect(readFrom(store, 'ok', { cwd: `${WORKSPACE}/packages/app` })).toBeNull();
    expect(readFrom(store, 'ok', { machineId: MACHINE_C })).toBeNull();
    expect(readFrom(store, 'ok', { machineId: 'not-a-machine' })).toBeNull();
    for (const sessionId of ['../escape', '/etc/passwd', '', null]) {
      expect(readFrom(store, sessionId)).toBeNull();
    }
  });

  it('falls back to the id when a session has no title', () => {
    const store = fakeStore({ sessions: { bare: session('bare', { title: '   ' }) } });
    const history = readFrom(store, 'bare')!;
    expect(history.title).toBe('bare');
    expect(history.messages).toEqual([]);
    expect(history.truncated).toBe(false);
  });

  it('clips an over-long title and refuses an over-long path', () => {
    const longTitle = 'x'.repeat(REMOTE_HISTORY_LIMITS.maxTitleChars + 30);
    const longCwd = `${WORKSPACE}/${'d'.repeat(REMOTE_HISTORY_LIMITS.maxPathChars)}`;
    const store = fakeStore({
      sessions: {
        longTitle: session('longTitle', { title: longTitle }),
        longCwd: session('longCwd', { cwd: longCwd }),
      },
    });
    expect(readFrom(store, 'longTitle')!.title).toHaveLength(REMOTE_HISTORY_LIMITS.maxTitleChars + 1);
    expect(readFrom(store, 'longCwd', { cwd: longCwd })).toBeNull();
  });
});

describe('readWorkspaceSession', () => {
  it('verifies a session before it is restored, without returning its body', () => {
    const store = fakeStore({
      sessions: {
        s1: session('s1', {
          conversationMessages: [
            { role: 'user', content: 'hi' },
            { role: 'assistant', content: 'hello' },
            { role: 'notice', content: 'ready' },
          ],
        }),
      },
    });
    expect(readWorkspaceSession({ machineId: MACHINE_B, cwd: WORKSPACE, sessionId: 's1', store })).toEqual({
      sessionId: 's1',
      cwd: WORKSPACE,
      title: 'title s1',
      updatedAt: '2026-01-02T00:00:00.000Z',
      createdAt: '2026-01-01T00:00:00.000Z',
      turnState: 'completed',
      messageCount: 2,
    });
    expect(
      readWorkspaceSession({ machineId: MACHINE_C, cwd: WORKSPACE, sessionId: 's1', store }),
    ).toBeNull();
  });
});

describe('against a real SessionStore', () => {
  it('reads the copy that actually sits in this machine', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mica-remote-history-'));
    try {
      process.env.MICA_HOME = home;
      vi.resetModules();
      const { micaSession } = await import('@packages/mica-session/index.js');
      const { listWorkspaceSessions: list, readWorkspaceHistory: read } = await import(
        './remote-history.js'
      );

      const store = new micaSession.SessionStore();
      const make = (id: string, originMachineId?: string) => ({
        version: 1 as const,
        id,
        title: `session ${id}`,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
        cwd: WORKSPACE,
        turnState: 'completed' as const,
        ...(originMachineId ? { originMachineId } : {}),
        snapshot: {
          messageFormat: 'pi-ai-v1' as const,
          providerId: 'provider',
          protocol: 'openai_chat_completions' as const,
          model: 'model',
          effort: 'none' as const,
          role: 'default',
          messages: [],
          conversationMessages: [{ role: 'user', content: 'hello from here' }],
          usageHistory: [],
          lastUsage: undefined,
        },
      });
      store.save(make('own-session', MACHINE_B));
      mkdirSync(join(home, 'sessions'), { recursive: true });
      writeFileSync(join(home, 'sessions', 'synced-c.json'), JSON.stringify(make('synced-c', MACHINE_C)));

      expect(list({ machineId: MACHINE_B, workspaces: [WORKSPACE], store }).map((row) => row.sessionId)).toEqual([
        'own-session',
      ]);
      expect(read({ machineId: MACHINE_B, cwd: WORKSPACE, sessionId: 'own-session', store })).toMatchObject({
        sessionId: 'own-session',
        messages: [{ role: 'user', text: 'hello from here' }],
      });
      // 同一份磁盘数据，换个机器身份就什么都不给（同步来的副本不算自己的历史）。
      expect(read({ machineId: MACHINE_C, cwd: WORKSPACE, sessionId: 'own-session', store })).toBeNull();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
