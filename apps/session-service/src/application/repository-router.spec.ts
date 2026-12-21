import { describe, expect, it } from 'bun:test';
import type { SessionReadRepository } from './read-repository.js';
import { SessionRepositoryRouter } from './repository-router.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const session = {
  id: 's',
  userId: 'user',
  title: 'S',
  cwd: null,
  parentSessionId: null,
  status: 'active' as const,
  createdAt: 1,
  updatedAt: 1,
  contentRevision: 0,
  metadata: {},
};

const contents = {
  session,
  turns: [],
  messages: [],
  usageEvents: [],
  compactionRuns: [],
  plugins: { state: {}, overrides: {} },
};

describe('SessionRepositoryRouter read caches', () => {
  it('coalesces concurrent full syncs and reuses the snapshot until a write or the TTL expires', async () => {
    let syncCalls = 0;
    let pending = deferred<any>();
    let writes = 0;
    const reads = {
      syncSessionList: () => {
        syncCalls += 1;
        return pending.promise;
      },
    } as unknown as SessionReadRepository;
    const writer = {
      request: async () => {
        writes += 1;
        return session;
      },
    } as never;
    const router = new SessionRepositoryRouter(reads, writer);
    const snapshot = {
      sessions: [session],
      runningIds: [],
      awaitingIds: [],
      removed: [],
      delta: false,
      version: '1.empty.registry',
    };

    // 两个客户端同时启动、同时要全量快照：只打一次读 worker。
    const first = router.listSessions({ limit: 5000, sync: true });
    const second = router.listSessions({ limit: 5000, sync: true });
    await Promise.resolve();
    expect(syncCalls).toBe(1);
    pending.resolve(snapshot);
    const [a, b] = await Promise.all([first, second]);
    expect(a).toEqual(b);
    expect((a as any).sessions.map((row: any) => row.id)).toEqual(['s']);
    expect(syncCalls).toBe(1);

    // 没有写入、还在 TTL 内：再问直接复用。
    expect(await router.listSessions({ limit: 5000, sync: true })).toEqual(a);
    expect(syncCalls).toBe(1);

    // 一次写入之后必须重新取：全量快照会带上新的 version / runningIds。
    await router.createSession({ id: 'new' });
    expect(writes).toBe(1);
    pending = deferred<any>();
    const afterWrite = router.listSessions({ limit: 5000, sync: true });
    await Promise.resolve();
    expect(syncCalls).toBe(2);
    pending.resolve({ ...snapshot, version: '2.changed.registry' });
    expect((await afterWrite) as any).toMatchObject({ version: '2.changed.registry' });
  });

  it('serves stale stats immediately after a write and refreshes them in the background', async () => {
    let statsCalls = 0;
    const results = [deferred<any>(), deferred<any>()];
    const reads = {
      accountStats: () => {
        const current = results[statsCalls];
        statsCalls += 1;
        return current!.promise;
      },
    } as unknown as SessionReadRepository;
    const writer = { request: async () => session } as never;
    const router = new SessionRepositoryRouter(reads, writer);

    const cold = router.statsOverview();
    await Promise.resolve();
    expect(statsCalls).toBe(1);
    results[0]!.resolve({ scannedAt: 1 });
    expect(await cold).toEqual({ scannedAt: 1 });

    // 写入使 generation 前进：下一次读取立刻拿到旧值，不把 5MB 的 stats 计算卡在调用方前面。
    await router.createSession({ id: 'new' });
    const stale = await router.statsOverview();
    expect(stale).toEqual({ scannedAt: 1 });
    expect(statsCalls).toBe(2);
    results[1]!.resolve({ scannedAt: 2 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    // 后台刷新落库后，下一次读取拿到新值。
    expect(await router.statsOverview()).toEqual({ scannedAt: 2 });
    expect(statsCalls).toBe(2);
  });

  it('coalesces concurrent detail reads and splits them again after a write', async () => {
    let detailCalls = 0;
    let pending = deferred<any>();
    const reads = {
      getSessionContents: () => {
        detailCalls += 1;
        return pending.promise;
      },
    } as unknown as SessionReadRepository;
    const writer = { request: async () => session } as never;
    const router = new SessionRepositoryRouter(reads, writer);

    const one = router.getSession('s');
    const two = router.getSession('s');
    await Promise.resolve();
    expect(detailCalls).toBe(1);
    pending.resolve(contents);
    const [first, second] = await Promise.all([one, two]);
    expect(first).toEqual(second);
    expect((first as any).id).toBe('s');

    await router.createSession({ id: 'new' });
    pending = deferred<any>();
    const refreshed = router.getSession('s');
    await Promise.resolve();
    expect(detailCalls).toBe(2);
    pending.resolve(contents);
    await expect(refreshed).resolves.toMatchObject({ id: 's' });
  });
});
