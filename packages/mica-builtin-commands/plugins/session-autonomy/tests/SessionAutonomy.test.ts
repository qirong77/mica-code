import { describe, expect, it } from 'vitest';
import type { CommandAgent, CommandRuntimeServices } from '@packages/mica-builtin-commands/index.js';
import type { ToolExecuteCallbacks } from '@packages/mica-tools/index.js';
import { ToolSessionPeers } from '../SessionAutonomyTools.js';
import { buildConcurrencyNotice } from '../SessionAutonomyPlugin.js';
import type { LocalSessionPresence, SessionTurnLeaseInfo } from '@packages/mica-session/index.js';

function mockAgent(taskOwnerId = 'agent-1'): CommandAgent {
  return {
    taskOwnerId,
    role: 'default',
    config: {
      provider: { id: 'mock', name: 'Mock Provider', contextWindowSize: 256_000 },
      model: 'mock-chat',
      effort: 'none',
    },
    getSnapshot: () => ({
      providerId: 'mock',
      model: 'mock-chat',
      effort: 'none',
      role: 'default',
      messages: [],
      usageHistory: [],
    }),
  } as unknown as CommandAgent;
}

function makeDeps() {
  const agent = mockAgent();
  let currentAgent: CommandAgent | undefined = agent;
  const deps = {
    agent,
    services: undefined as unknown as CommandRuntimeServices,
    /** 默认不读本机在场记录与本地租约，免得测试读到跑测试这台机器上真正的会话。 */
    listLocalPresence: () => [] as LocalSessionPresence[],
    listTurnLeases: () => [] as SessionTurnLeaseInfo[],
    setCurrentAgent(next: CommandAgent | undefined) {
      currentAgent = next;
    },
  };
  deps.services = {
    getCurrentAgent: () => currentAgent,
    getCurrentAgentSessionId: () => 'sess-1',
    getCurrentSessionController: () => ({ getCurrentTitle: () => '测试会话', saveCurrent: () => undefined }),
    showNotice: () => undefined,
  } as unknown as CommandRuntimeServices;
  return deps;
}

function withAgent(deps: ReturnType<typeof makeDeps>): ToolExecuteCallbacks {
  return { context: { agent: deps.agent } };
}

function lease(overrides: Partial<SessionTurnLeaseInfo> & Pick<SessionTurnLeaseInfo, 'sessionId' | 'pid'>): SessionTurnLeaseInfo {
  return {
    sessionId: overrides.sessionId,
    pid: overrides.pid,
    startedAt: overrides.startedAt ?? new Date().toISOString(),
    alive: overrides.alive ?? true,
    title: overrides.title ?? '某个会话',
    cwd: overrides.cwd ?? '/repo',
    updatedAt: overrides.updatedAt,
    turnState: overrides.turnState ?? 'running',
    model: overrides.model ?? 'mock-chat',
  };
}

function presence(
  overrides: Partial<LocalSessionPresence> & Pick<LocalSessionPresence, 'sessionId' | 'pid'>,
): LocalSessionPresence {
  const now = new Date().toISOString();
  return {
    sessionId: overrides.sessionId,
    pid: overrides.pid,
    startedAt: overrides.startedAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
    title: overrides.title ?? '某个会话',
    cwd: overrides.cwd ?? '/repo',
    model: overrides.model,
    role: overrides.role,
  };
}

describe('session_peers tool', () => {
  it('lists running instances, marks the caller and reports stale leases', async () => {
    const deps = makeDeps();
    const output = await new ToolSessionPeers({
      ...deps,
      listLocalPresence: () => [
        presence({ sessionId: 'sess-1', pid: 111, title: '当前会话', cwd: '/repo' }),
        presence({ sessionId: 'sess-2', pid: 222, title: '另一个会话', cwd: '/repo', role: 'default', model: 'mock-chat' }),
      ],
      listTurnLeases: () => [lease({ sessionId: 'sess-dead', pid: 333, alive: false })],
      selfPid: 111,
    }).execute({}, withAgent(deps));

    expect(output).toContain('本机正在运行的 Mica 会话：2 个');
    expect(output).toContain('当前会话（本会话） · sess-1');
    expect(output).toContain('另一个会话');
    expect(output).toContain('role default');
    expect(output).toContain('失效 turn lease');
    expect(output).toContain('某个会话(sess-dead, pid 333)');
    expect(output).not.toContain('/sessions/');
  });

  it('fills a missing presence title from the turn lease saved title', async () => {
    const deps = makeDeps();
    const untitled: LocalSessionPresence = { ...presence({ sessionId: 'sess-2', pid: 222, cwd: '/repo' }), title: undefined };
    const output = await new ToolSessionPeers({
      ...deps,
      listLocalPresence: () => [presence({ sessionId: 'sess-1', pid: 111, cwd: '/repo' }), untitled],
      listTurnLeases: () => [lease({ sessionId: 'sess-2', pid: 222, title: '租约里保存的标题' })],
      selfPid: 111,
    }).execute({}, withAgent(deps));

    expect(output).toContain('租约里保存的标题（与本会话同一工作目录） · sess-2');
    expect(output).not.toContain('(标题未读到)');
  });

  it('says the title is unread instead of silently omitting it', async () => {
    const deps = makeDeps();
    const untitled: LocalSessionPresence = { ...presence({ sessionId: 'sess-1', pid: 111 }), title: undefined };
    const output = await new ToolSessionPeers({
      ...deps,
      listLocalPresence: () => [untitled],
      selfPid: 111,
    }).execute({}, withAgent(deps));

    expect(output).toContain('(标题未读到)（本会话） · sess-1');
  });

  it('identifies the calling session by session id when its pid differs', async () => {
    const deps = makeDeps();
    const output = await new ToolSessionPeers({
      ...deps,
      listLocalPresence: () => [
        presence({ sessionId: 'sess-1', pid: 111, cwd: '/repo/mica-code' }),
        presence({ sessionId: 'sess-2', pid: 222, cwd: '/repo/mica-code' }),
      ],
    }).execute({}, withAgent(deps));

    expect(output).toContain('某个会话（本会话） · sess-1');
    expect(output).toContain('某个会话（与本会话同一工作目录） · sess-2');
    expect(output).not.toContain('除本会话外，没有其他 Mica 会话在运行');
  });

  it('says so explicitly when no instance is running', async () => {
    const deps = makeDeps();
    const output = await new ToolSessionPeers({ ...deps }).execute({}, withAgent(deps));

    expect(output).toContain('本机没有正在运行的 Mica 会话');
    expect(output).not.toContain('/sessions/');
  });

  it('reports when only the calling session is running', async () => {
    const deps = makeDeps();
    const output = await new ToolSessionPeers({
      ...deps,
      listLocalPresence: () => [presence({ sessionId: 'sess-1', pid: 111 })],
      selfPid: 111,
    }).execute({}, withAgent(deps));

    expect(output).toContain('除本会话外，没有其他 Mica 会话在运行');
  });

  it('flags other instances that share this session working directory', async () => {
    const deps = makeDeps();
    const output = await new ToolSessionPeers({
      ...deps,
      listLocalPresence: () => [
        presence({ sessionId: 'sess-1', pid: 111, cwd: '/repo/mica-code' }),
        presence({ sessionId: 'sess-same', pid: 222, cwd: '/repo/mica-code' }),
        presence({ sessionId: 'sess-other', pid: 333, cwd: '/repo/other' }),
      ],
      selfPid: 111,
    }).execute({}, withAgent(deps));

    expect(output).toContain('某个会话（与本会话同一工作目录） · sess-same');
    expect(output).not.toContain('（与本会话同一工作目录） · sess-other');
    expect(output).toContain('sess-other');
  });

  it('names the files a same-cwd peer wrote this turn, so ownership is never guessed from git status', async () => {
    const deps = makeDeps();
    const startedAt = '2026-11-05T02:00:00.000Z';
    const output = await new ToolSessionPeers({
      ...deps,
      listLocalPresence: () => [
        presence({ sessionId: 'sess-1', pid: 111, cwd: '/repo/mica-code' }),
        presence({ sessionId: 'sess-same', pid: 222, cwd: '/repo/mica-code', startedAt }),
        presence({ sessionId: 'sess-other', pid: 333, cwd: '/repo/other', startedAt }),
      ],
      listSessionWrites: (sessionId) =>
        sessionId === 'sess-same'
          ? [
              { path: '/repo/mica-code/src/before.ts', at: '2026-11-05T01:00:00.000Z' },
              { path: '/repo/mica-code/src/session-filter.js', at: '2026-11-05T02:30:00.000Z' },
              { path: '/repo/elsewhere/x.ts', at: '2026-11-05T02:30:00.000Z' },
            ]
          : [{ path: '/repo/other/ignored.ts', at: '2026-11-05T02:30:00.000Z' }],
      selfPid: 111,
    }).execute({}, withAgent(deps));

    expect(output).toContain('本轮写过的文件: src/session-filter.js, /repo/elsewhere/x.ts');
    // Entries from before the peer's current turn belong to its previous work.
    expect(output).not.toContain('src/before.ts');
    // A different working directory is not the caller's problem.
    expect(output).not.toContain('ignored.ts');
    expect(output).toContain('不属于本会话的改动只能报告，不能回滚或还原');
  });

  it('is rejected outside the active primary agent', async () => {
    const deps = makeDeps();
    deps.setCurrentAgent(undefined);
    const output = await new ToolSessionPeers({ ...deps }).execute({}, withAgent(deps));
    expect(output).toContain('只能在交互式主会话中使用');
  });

  it('stays on running instances only unless hours is passed', async () => {
    const deps = makeDeps();
    let asked = false;
    const output = await new ToolSessionPeers({
      ...deps,
      listLocalPresence: () => [presence({ sessionId: 'sess-1', pid: 111 })],
      listRecentSessions: () => {
        asked = true;
        return [];
      },
      selfPid: 111,
    }).execute({}, withAgent(deps));

    expect(asked).toBe(false);
    expect(output).not.toContain('小时内结束的会话');
  });

  it('lists sessions that ended inside the hours window, skipping running and the caller', async () => {
    const deps = makeDeps();
    const sinceSeen: number[] = [];
    const endedAt = new Date(Date.now() - 30 * 60_000).toISOString();
    const output = await new ToolSessionPeers({
      ...deps,
      listLocalPresence: () => [
        presence({ sessionId: 'sess-1', pid: 111 }),
        presence({ sessionId: 'sess-busy', pid: 222 }),
      ],
      listRecentSessions: (since) => {
        sinceSeen.push(since);
        return [
          {
            sessionId: 'sess-1',
            title: '本会话',
            updatedAt: endedAt,
            writtenAt: endedAt,
          },
          {
            sessionId: 'sess-busy',
            title: '还在跑',
            turnState: 'running',
            updatedAt: endedAt,
            writtenAt: endedAt,
          },
          {
            sessionId: 'sess-done',
            title: '刚结束的会话',
            cwd: '/repo/finished',
            turnState: 'completed',
            model: 'mock-chat',
            updatedAt: endedAt,
            writtenAt: endedAt,
          },
        ];
      },
      selfPid: 111,
    }).execute({ hours: 3 }, withAgent(deps));

    expect(sinceSeen).toHaveLength(1);
    expect(Date.now() - sinceSeen[0]!).toBeGreaterThanOrEqual(3 * 3_600_000 - 5_000);
    expect(output).toContain('最近 3 小时内已结束或最近更新且当前空闲的会话：1 个');
    expect(output).toContain('刚结束的会话');
    expect(output).toContain('turnState completed');
    expect(output).toContain('30 分钟前');
    // The caller and live instances keep their own block; the ended list holds one entry.
    const endedSection = output.slice(output.indexOf('最近 3 小时内已结束或最近更新且当前空闲的会话'));
    expect(endedSection).not.toContain('sess-1');
    expect(endedSection).not.toContain('sess-busy');
  });

  it('says so when nothing finished inside the window', async () => {
    const deps = makeDeps();
    const output = await new ToolSessionPeers({
      ...deps,
      listLocalPresence: () => [presence({ sessionId: 'sess-1', pid: 111 })],
      listRecentSessions: () => [],
      selfPid: 111,
    }).execute({ hours: 6 }, withAgent(deps));

    expect(output).toContain('最近 6 小时内没有已结束或最近更新且当前空闲的其他会话');
  });

  it('names the session service as the source of the ended list in cloud mode', async () => {
    const deps = makeDeps();
    const previous = process.env.MICA_SESSION_SERVICE_URL;
    process.env.MICA_SESSION_SERVICE_URL = 'http://127.0.0.1:9/';
    try {
      const output = await new ToolSessionPeers({
        ...deps,
        listLocalPresence: () => [presence({ sessionId: 'sess-1', pid: 111 })],
        // 云模式的枚举是异步的（走会话服务），调用方必须 await。
        listRecentSessions: async () => [],
        selfPid: 111,
      }).execute({ hours: 24 }, withAgent(deps));

      expect(output).toContain(
        '最近 24 小时内没有已结束或最近更新且当前空闲的其他会话（会话服务记录，仅本机）',
      );
    } finally {
      if (previous === undefined) delete process.env.MICA_SESSION_SERVICE_URL;
      else process.env.MICA_SESSION_SERVICE_URL = previous;
    }
  });

  it('reports a failed ended-session lookup instead of claiming the window is empty', async () => {
    const deps = makeDeps();
    const output = await new ToolSessionPeers({
      ...deps,
      listLocalPresence: () => [presence({ sessionId: 'sess-1', pid: 111 })],
      listRecentSessions: async () => {
        throw new Error('Cloud session service GET /v1/sessions timed out before response headers');
      },
      selfPid: 111,
    }).execute({ hours: 6 }, withAgent(deps));

    expect(output).toContain('读取最近 6 小时内结束的会话失败');
    expect(output).toContain('timed out');
    expect(output).not.toContain('没有已结束或最近更新且当前空闲的其他会话');
    expect(output).toContain('sess-1');
  });
});

describe('concurrency prompt section', () => {
  it('stays empty while this session owns the working directory', () => {
    const deps = makeDeps();
    const notice = buildConcurrencyNotice({
      services: deps.services,
      listLocalPresence: () => [
        presence({ sessionId: 'sess-1', pid: 111, cwd: '/repo/mica-code' }),
        presence({ sessionId: 'sess-other', pid: 333, cwd: '/repo/other' }),
      ],
    });

    // A section that renders nothing costs no prompt tokens in the normal case.
    expect(notice).toBe('');
  });

  it('states the facts and the rule as soon as a same-cwd session is alive', () => {
    const deps = makeDeps();
    const startedAt = new Date(Date.now() - 42 * 60_000).toISOString();
    const notice = buildConcurrencyNotice({
      services: deps.services,
      listLocalPresence: () => [
        presence({ sessionId: 'sess-1', pid: 111, cwd: '/repo/mica-code' }),
        presence({ sessionId: 'sess-peer', pid: 222, cwd: '/repo/mica-code', title: '改筛选列表', startedAt }),
      ],
    });

    expect(notice).toContain('还有 1 个 Mica 会话在同一个工作目录上');
    expect(notice).toContain('sess-peer · 改筛选列表 · 本轮已跑 42 分钟');
    expect(notice).toContain('`git status` / `git diff` 不记录作者');
    expect(notice).toContain('不能回滚、还原、重排或格式化整份文件');
    // The dead-lease case must not be reported as a live writer.
    expect(notice).not.toContain('sess-1');
  });

  it('ignores leases whose holder process is gone and has no presence record', () => {
    const deps = makeDeps();
    const notice = buildConcurrencyNotice({
      services: deps.services,
      listLocalPresence: () => [presence({ sessionId: 'sess-1', pid: 111, cwd: '/repo/mica-code' })],
      listTurnLeases: () => [lease({ sessionId: 'sess-dead', pid: 999, cwd: '/repo/mica-code', alive: false })],
    });

    expect(notice).toBe('');
  });

  it('does not warn about a session in a different workspace', () => {
    const deps = makeDeps();
    const notice = buildConcurrencyNotice({
      services: deps.services,
      listLocalPresence: () => [
        presence({ sessionId: 'sess-1', pid: 111, cwd: '/repo/mica-code' }),
        presence({ sessionId: 'sess-other', pid: 222, cwd: '/repo/other' }),
      ],
    });

    expect(notice).toBe('');
  });
});
