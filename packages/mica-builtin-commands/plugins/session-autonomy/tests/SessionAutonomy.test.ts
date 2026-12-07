import { describe, expect, it, vi } from 'vitest';
import type { CommandAgent, CommandRuntimeServices } from '@packages/mica-builtin-commands/index.js';
import type { ToolExecuteCallbacks } from '@packages/mica-tools/index.js';
import { ToolSessionPeers } from '../SessionAutonomyTools.js';
import { buildConcurrencyNotice, createCloudRunningReader } from '../SessionAutonomyPlugin.js';
import type { SessionTurnLeaseInfo } from '@packages/mica-session/index.js';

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

describe('session_peers tool', () => {
  it('lists running instances, marks the caller and reports stale leases', async () => {
    const deps = makeDeps();
    const output = await new ToolSessionPeers({
      ...deps,
      listTurnLeases: () => [
        lease({ sessionId: 'sess-1', pid: 111, title: '当前会话', cwd: '/repo' }),
        lease({ sessionId: 'sess-2', pid: 222, title: '另一个会话', turnState: 'running' }),
        lease({ sessionId: 'sess-dead', pid: 333, alive: false }),
      ],
      describeProcess: (pid) => `mica app-server (${pid})`,
    }).execute({}, withAgent(deps));

    expect(output).toContain('正在运行的 Mica 会话：2 个');
    expect(output).toContain('sess-1（本会话）');
    expect(output).toContain('另一个会话');
    expect(output).toContain('mica app-server (222)');
    expect(output).toContain('失效 turn lease');
    expect(output).toContain('sess-dead(pid 333)');
    expect(output).not.toContain('/sessions/');
  });

  it('describes every local lease process in one batch instead of spawning ps per pid', async () => {
    const deps = makeDeps();
    const describeProcesses = vi.fn(
      (pids: number[]) =>
        new Map(pids.map((pid) => [pid, `mica app-server --owner ${pid}`])),
    );
    const describeProcess = vi.fn(() => 'should not be used');
    const output = await new ToolSessionPeers({
      ...deps,
      listTurnLeases: () => [
        lease({ sessionId: 'sess-1', pid: 111 }),
        lease({ sessionId: 'sess-2', pid: 222 }),
        lease({ sessionId: 'sess-3', pid: 333 }),
      ],
      describeProcesses,
      describeProcess,
    }).execute({}, withAgent(deps));

    expect(describeProcesses).toHaveBeenCalledTimes(1);
    expect(describeProcesses).toHaveBeenCalledWith([111, 222, 333]);
    expect(describeProcess).not.toHaveBeenCalled();
    expect(output).toContain('mica app-server --owner 222');
  });

  it('says so explicitly when no other instance is running', async () => {
    const deps = makeDeps();
    const output = await new ToolSessionPeers({
      ...deps,
      listTurnLeases: () => [],
      describeProcess: () => undefined,
    }).execute({}, withAgent(deps));

    expect(output).toContain('当前没有正在运行的 Mica 会话');
    expect(output).not.toContain('/sessions/');
  });

  it('reports when only the calling session is running', async () => {
    const deps = makeDeps();
    const output = await new ToolSessionPeers({
      ...deps,
      listTurnLeases: () => [lease({ sessionId: 'sess-1', pid: 111 })],
      describeProcess: () => undefined,
    }).execute({}, withAgent(deps));

    expect(output).toContain('除本会话外，没有其他 Mica 会话在运行');
  });

  it('flags other instances that share this session working directory', async () => {
    const deps = makeDeps();
    const output = await new ToolSessionPeers({
      ...deps,
      listTurnLeases: () => [
        lease({ sessionId: 'sess-1', pid: 111, cwd: '/repo/mica-code' }),
        lease({ sessionId: 'sess-same', pid: 222, cwd: '/repo/mica-code' }),
        lease({ sessionId: 'sess-other', pid: 333, cwd: '/repo/other' }),
      ],
      describeProcess: () => undefined,
    }).execute({}, withAgent(deps));

    expect(output).toContain('sess-same（与本会话同一工作目录）');
    expect(output).not.toContain('sess-other（与本会话同一工作目录）');
  });

  it('names the files a same-cwd peer wrote this turn, so ownership is never guessed from git status', async () => {
    const deps = makeDeps();
    const startedAt = '2026-11-05T02:00:00.000Z';
    const output = await new ToolSessionPeers({
      ...deps,
      listTurnLeases: () => [
        lease({ sessionId: 'sess-1', pid: 111, cwd: '/repo/mica-code' }),
        lease({ sessionId: 'sess-same', pid: 222, cwd: '/repo/mica-code', startedAt }),
        lease({ sessionId: 'sess-other', pid: 333, cwd: '/repo/other', startedAt }),
      ],
      listSessionWrites: (sessionId) =>
        sessionId === 'sess-same'
          ? [
              { path: '/repo/mica-code/src/before.ts', at: '2026-11-05T01:00:00.000Z' },
              { path: '/repo/mica-code/src/session-filter.js', at: '2026-11-05T02:30:00.000Z' },
              { path: '/repo/elsewhere/x.ts', at: '2026-11-05T02:30:00.000Z' },
            ]
          : [{ path: '/repo/other/ignored.ts', at: '2026-11-05T02:30:00.000Z' }],
      describeProcess: () => undefined,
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
    const output = await new ToolSessionPeers({
      ...deps,
      listTurnLeases: () => [],
      describeProcess: () => undefined,
    }).execute({}, withAgent(deps));
    expect(output).toContain('只能在交互式主会话中使用');
  });

  it('stays on running instances only unless hours is passed', async () => {
    const deps = makeDeps();
    let asked = false;
    const output = await new ToolSessionPeers({
      ...deps,
      listTurnLeases: () => [lease({ sessionId: 'sess-1', pid: 111 })],
      listRecentSessions: () => {
        asked = true;
        return [];
      },
      describeProcess: () => undefined,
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
      listTurnLeases: () => [lease({ sessionId: 'sess-1', pid: 111 }), lease({ sessionId: 'sess-busy', pid: 222 })],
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
      describeProcess: () => undefined,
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
      listTurnLeases: () => [lease({ sessionId: 'sess-1', pid: 111 })],
      listRecentSessions: () => [],
      describeProcess: () => undefined,
    }).execute({ hours: 6 }, withAgent(deps));

    expect(output).toContain('最近 6 小时内没有已结束或最近更新且当前空闲的其他会话');
  });

  it('reads cloud running leases when local SQLite has no leases, without treating another machine as local', async () => {
    const deps = makeDeps();
    const output = await new ToolSessionPeers({
      ...deps,
      listTurnLeases: () => [],
      listCloudSessions: async () => [
        { sessionId: 'cloud-other', title: '另一台机器', cwd: '/repo', running: true, originMachineId: 'machine-2' },
      ],
      describeProcess: () => undefined,
    }).execute({}, withAgent(deps));

    expect(output).toContain('本机没有正在运行的 Mica 进程');
    expect(output).toContain('cloud-other（云端运行会话）');
    expect(output).toContain('不能据此认定本地进程');
    expect(output).not.toContain('与本会话同一工作目录');
  });

  it('uses the lightweight cloud running index for the default query', async () => {
    const deps = makeDeps();
    const listCloudRunning = vi.fn(async () => [
      { sessionId: 'cloud-live', running: true, originMachineId: 'machine-2' },
    ]);
    const listCloudSessions = vi.fn(async () => {
      throw new Error('the full catalog should not be read');
    });
    const toolDeps = {
      ...deps,
      listTurnLeases: () => [],
      listCloudRunning,
      listCloudSessions,
      describeProcess: () => undefined,
    };
    const output = await new ToolSessionPeers(toolDeps).execute({}, withAgent(deps));

    expect(listCloudRunning).toHaveBeenCalledTimes(1);
    expect(listCloudSessions).not.toHaveBeenCalled();
    expect(output).toContain('cloud-live（云端运行会话）');
    expect((toolDeps as { cloudRunning?: unknown }).cloudRunning).toEqual([
      { sessionId: 'cloud-live', running: true, originMachineId: 'machine-2' },
    ]);
  });

  it('deduplicates a local lease that also appears in the cloud projection', async () => {
    const deps = makeDeps();
    const output = await new ToolSessionPeers({
      ...deps,
      listTurnLeases: () => [
        lease({ sessionId: 'sess-1', pid: 111 }),
        lease({ sessionId: 'shared-session', pid: 222 }),
      ],
      listCloudRunning: async () => [
        { sessionId: 'shared-session', running: true },
        { sessionId: 'remote-session', running: true },
      ],
      describeProcess: () => undefined,
    }).execute({}, withAgent(deps));

    expect(output.match(/shared-session/g)).toHaveLength(1);
    expect(output).toContain('remote-session（云端运行会话）');
    expect(output).toContain('云端正在持有租约的其它会话：1 个');
  });

  it('uses the full cloud catalog only when recently ended sessions are requested', async () => {
    const deps = makeDeps();
    const now = Date.now();
    const listCloudRunning = vi.fn(async () => [{ sessionId: 'live', running: true }]);
    const listCloudSessions = vi.fn(async () => [
      { sessionId: 'recent', running: false, updatedAt: now - 10_000 },
      { sessionId: 'live', running: true, updatedAt: now },
    ]);
    const output = await new ToolSessionPeers({
      ...deps,
      listTurnLeases: () => [],
      listCloudRunning,
      listCloudSessions,
      listRecentSessions: () => [],
      describeProcess: () => undefined,
    }).execute({ hours: 1 }, withAgent(deps));

    expect(listCloudSessions).toHaveBeenCalledTimes(1);
    expect(listCloudRunning).not.toHaveBeenCalled();
    expect(output).toContain('recent（云端最近更新会话）');
  });

  it('includes recently updated cloud sessions in hours, excluding cloud running leases', async () => {
    const deps = makeDeps();
    const now = Date.now();
    const output = await new ToolSessionPeers({
      ...deps,
      listTurnLeases: () => [],
      listCloudSessions: async () => [
        { sessionId: 'cloud-done', title: '云端刚结束', cwd: '/elsewhere', running: false, updatedAt: now - 30 * 60_000 },
        { sessionId: 'cloud-running', title: '云端仍在跑', cwd: '/elsewhere', running: true, updatedAt: now - 20 * 60_000 },
        { sessionId: 'cloud-old', title: '云端很久以前', cwd: '/elsewhere', running: false, updatedAt: now - 8 * 60 * 60_000 },
      ],
      listRecentSessions: () => [],
      describeProcess: () => undefined,
    }).execute({ hours: 3 }, withAgent(deps));

    expect(output).toContain('最近 3 小时内已结束或最近更新且当前空闲的会话：1 个');
    expect(output).toContain('cloud-done（云端最近更新会话）');
    const recentSection = output.slice(output.indexOf('最近 3 小时内已结束或最近更新且当前空闲的会话'));
    expect(recentSection).not.toContain('cloud-running（云端租约）');
    expect(recentSection).not.toContain('cloud-old（云端租约）');
  });

  it('keeps local results and reports cloud lookup failures', async () => {
    const deps = makeDeps();
    const output = await new ToolSessionPeers({
      ...deps,
      listTurnLeases: () => [lease({ sessionId: 'sess-1', pid: 111 })],
      listCloudSessions: async () => {
        throw new Error('network down');
      },
      describeProcess: () => undefined,
    }).execute({}, withAgent(deps));

    expect(output).toContain('正在运行的 Mica 会话：1 个');
    expect(output).toContain('云端会话状态暂时不可用：network down');
  });
});

describe('concurrency prompt section', () => {
  it('coalesces lightweight cloud lease reads without loading the session catalog', async () => {
    const read = vi.fn(async () => ({ sessionIds: ['one', 'two'] }));
    const refresh = createCloudRunningReader(read);
    await expect(Promise.all([refresh(), refresh()])).resolves.toEqual([
      [{ sessionId: 'one', running: true }, { sessionId: 'two', running: true }],
      [{ sessionId: 'one', running: true }, { sessionId: 'two', running: true }],
    ]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('keeps the lightweight running projection metadata from the Session Service', async () => {
    const read = vi.fn(async () => ({
      sessionIds: ['one'],
      sessions: [
        {
          id: 'one',
          title: '同目录任务',
          cwd: '/repo/mica-code',
          updatedAt: Date.now(),
          originMachineId: 'machine-b',
        },
      ],
    }));
    await expect(createCloudRunningReader(read)()).resolves.toEqual([
      {
        sessionId: 'one',
        running: true,
        title: '同目录任务',
        cwd: '/repo/mica-code',
        updatedAt: expect.any(Number),
        originMachineId: 'machine-b',
      },
    ]);
  });

  it('stays empty while this session owns the working directory', () => {
    const deps = makeDeps();
    const notice = buildConcurrencyNotice({
      services: deps.services,
      listTurnLeases: () => [
        lease({ sessionId: 'sess-1', pid: 111, cwd: '/repo/mica-code' }),
        lease({ sessionId: 'sess-other', pid: 333, cwd: '/repo/other' }),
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
      listTurnLeases: () => [
        lease({ sessionId: 'sess-1', pid: 111, cwd: '/repo/mica-code' }),
        lease({ sessionId: 'sess-peer', pid: 222, cwd: '/repo/mica-code', title: '改筛选列表', startedAt }),
      ],
    });

    expect(notice).toContain('还有 1 个 Mica 会话正在跑');
    expect(notice).toContain('sess-peer · 改筛选列表 · 本轮已跑 42 分钟');
    expect(notice).toContain('`git status` / `git diff` 不记录作者');
    expect(notice).toContain('不能回滚、还原、重排或格式化整份文件');
    // The dead-lease case must not be reported as a live writer.
    expect(notice).not.toContain('sess-1');
  });

  it('ignores leases whose holder process is gone', () => {
    const deps = makeDeps();
    const notice = buildConcurrencyNotice({
      services: deps.services,
      listTurnLeases: () => [
        lease({ sessionId: 'sess-1', pid: 111, cwd: '/repo/mica-code' }),
        lease({ sessionId: 'sess-dead', pid: 999, cwd: '/repo/mica-code', alive: false }),
      ],
    });

    expect(notice).toBe('');
  });

  it('includes the cached cloud same-cwd lease in the proactive notice', () => {
    const deps = makeDeps();
    const notice = buildConcurrencyNotice({
      services: deps.services,
      listTurnLeases: () => [lease({ sessionId: 'sess-1', pid: 111, cwd: '/repo/mica-code' })],
      cloudSessions: [{ sessionId: 'cloud-peer', title: '远端会话', cwd: '/repo/mica-code', running: true }],
    });

    expect(notice).toContain('还有 1 个 Mica 会话正在跑');
    expect(notice).toContain('cloud-peer · 远端会话 · 云端租约');
  });

  it('does not repeat a local lease in the proactive cloud notice', () => {
    const deps = makeDeps();
    const notice = buildConcurrencyNotice({
      services: deps.services,
      listTurnLeases: () => [
        lease({ sessionId: 'sess-1', pid: 111, cwd: '/repo/mica-code' }),
        lease({ sessionId: 'local-peer', pid: 222, cwd: '/repo/mica-code' }),
      ],
      cloudRunning: [
        { sessionId: 'local-peer', running: true },
        { sessionId: 'remote-peer', running: true },
      ],
    });

    expect(notice.match(/local-peer/g)).toHaveLength(1);
    expect(notice).toContain('remote-peer');
    expect(notice).toContain('此外还有 2 个 Mica 会话正在跑');
  });

  it('does not warn about a remote running session in a different workspace', () => {
    const deps = makeDeps();
    const notice = buildConcurrencyNotice({
      services: deps.services,
      listTurnLeases: () => [lease({ sessionId: 'sess-1', pid: 111, cwd: '/repo/mica-code' })],
      cloudRunning: [
        { sessionId: 'remote-other', running: true, cwd: '/repo/other' },
      ],
    });

    expect(notice).toBe('');
  });
});
