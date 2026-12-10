import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

type Cookie = {
  host: string;
  hostOnly: boolean;
  name: string;
  path: string;
  value: string;
  expiresAt: number | null;
  secure: boolean;
  httpOnly: boolean;
  sameSite: string;
};
type RawCookie = Omit<Cookie, 'host' | 'expiresAt'> & {
  domain: string;
  storeId: string;
  session: boolean;
  expirationDate?: number;
  partitionKey?: object;
};
type Event = { cookie: Cookie; removed: boolean; revision?: number };
type SyncStats = { compared: number; toChrome: number; toMica: number; skipped: number; failed: number };
type Worker = {
  normalize(cookie: object): Cookie | null;
  key(cookie: Cookie): string;
  fingerprint(cookie: Cookie): Promise<string>;
  reconcile(): Promise<SyncStats>;
  checkVersion(): Promise<void>;
  incoming(event: Event): Promise<void>;
  readEvents(response: Response): Promise<void>;
  connect(): Promise<void>;
  settle(): Promise<void>;
};

const source = readFileSync(new URL('./extension/service-worker.js', import.meta.url), 'utf8');
const cookie = (value = 'one', overrides: Partial<Cookie> = {}): Cookie => ({
  host: 'example.com',
  hostOnly: true,
  name: 'session',
  path: '/',
  value,
  expiresAt: null,
  secure: true,
  httpOnly: true,
  sameSite: 'lax',
  ...overrides,
});
const raw = (value: Cookie): RawCookie => ({
  domain: `${value.hostOnly ? '' : '.'}${value.host}`,
  hostOnly: value.hostOnly,
  name: value.name,
  path: value.path,
  value: value.value,
  storeId: '0',
  session: value.expiresAt === null,
  ...(value.expiresAt === null ? {} : { expirationDate: value.expiresAt }),
  secure: value.secure,
  httpOnly: value.httpOnly,
  sameSite: value.sameSite,
});

async function harness(initial: Cookie[] = []) {
  const state: {
    baseline: Record<string, string>;
    extensionInfo?: { version: string; fingerprint: string; updatedAt: number; checkedAt: number; current: string | null };
    lastUpdate?: { from: string; to: string; at: number };
    reloadGuard?: { fingerprint: string; at: number; attempts: number };
    lastSync?: SyncStats & { at: number };
  } = { baseline: {} };
  let jar = initial.map(raw);
  let snapshot: Cookie[] = [];
  let revision = 0;
  const posts: Event[] = [];
  const storagePosts: Array<{ origin: string; local: Record<string, string>; session: Record<string, string> }> = [];
  const diagnosticsPosts: Array<{ partitioned: string[] }> = [];
  const tabsState: Array<{ id: number; url: string; active: boolean }> = [];
  const tabStorage = new Map<number, { local: Record<string, string>; session: Record<string, string> }>();
  const tabUpdatedListeners: Array<(tabId: number, changeInfo: { status?: string }, tab: { id: number; url: string }) => void> = [];
  const cookieListeners: Array<(event: { cookie: RawCookie; removed: boolean; cause: string }) => void> = [];
  const alarmListeners: Array<(alarm: { name: string }) => void> = [];
  const messageListeners: Array<
    (message: unknown, sender: object, respond: (value: unknown) => void) => boolean | void
  > = [];
  const build = { version: '1.3.0', fingerprint: 'own-fingerprint' };
  let health = (): object | undefined => undefined;
  const reload = vi.fn();
  const storage = {
    get: vi.fn(async (name: keyof typeof state) => structuredClone({ [name]: state[name] })),
    set: vi.fn(async (values: Partial<typeof state>) => {
      Object.assign(state, structuredClone(values));
    }),
  };
  const changed = (entry: RawCookie, removed: boolean, cause = 'explicit') => {
    for (const listener of cookieListeners) listener({ cookie: entry, removed, cause });
  };
  const cookies = {
    getAll: vi.fn(async (filter: { domain?: string; name?: string }) =>
      jar.filter(
        (entry) =>
          (!filter.domain ||
            entry.domain.replace(/^\./, '') === filter.domain ||
            entry.domain.replace(/^\./, '').endsWith(`.${filter.domain}`)) &&
          (!filter.name || filter.name === entry.name),
      ),
    ),
    set: vi.fn(
      async (details: {
        url: string;
        name: string;
        value: string;
        path: string;
        domain?: string;
        expirationDate?: number;
        secure: boolean;
        httpOnly: boolean;
        sameSite?: string;
      }) => {
        const domain = details.domain || new URL(details.url).hostname;
        const index = jar.findIndex(
          (entry) =>
            entry.domain.replace(/^\./, '') === domain.replace(/^\./, '') &&
            entry.path === details.path &&
            entry.name === details.name &&
            !entry.partitionKey &&
            entry.storeId === '0',
        );
        if (details.expirationDate !== undefined && details.expirationDate < Date.now() / 1000) {
          if (index >= 0) changed(jar.splice(index, 1)[0]!, true);
          return null;
        }
        const entry = raw(
          cookie(details.value, {
            host: domain.replace(/^\./, ''),
            hostOnly: !details.domain,
            name: details.name,
            path: details.path,
            expiresAt: details.expirationDate ?? null,
            secure: details.secure,
            httpOnly: details.httpOnly,
            sameSite: details.sameSite ?? 'unspecified',
          }),
        );
        if (index >= 0) changed(jar.splice(index, 1)[0]!, true, 'overwrite');
        jar.push(entry);
        changed(entry, false);
        return entry;
      },
    ),
    remove: vi.fn(),
    onChanged: { addListener: (listener: (typeof cookieListeners)[number]) => cookieListeners.push(listener) },
  };
  const fetch = vi.fn(async (url: string, init?: RequestInit): Promise<Response> => {
    if (url.startsWith('chrome-extension://')) return Response.json(build);
    if (url.endsWith('/health')) return Response.json({ ok: true, connected: false, extension: health() });
    if (url.endsWith('/snapshot')) return Response.json({ cookies: snapshot, revision, repairEpoch: 0, deliveryId: 'delivery-test' });
    if (url.endsWith('/ack')) return Response.json({ ok: true });
    if (url.endsWith('/storage') && init?.method === 'POST') {
      storagePosts.push(JSON.parse(String(init.body)) as (typeof storagePosts)[number]);
      return Response.json({ ok: true, origins: 1 });
    }
    if (url.endsWith('/diagnostics') && init?.method === 'POST') {
      diagnosticsPosts.push(JSON.parse(String(init.body)) as (typeof diagnosticsPosts)[number]);
      return Response.json({ ok: true });
    }
    if (url.endsWith('/events') && init?.method === 'POST') {
      posts.push(JSON.parse(String(init.body)) as Event);
      return Response.json({ ok: true, revision: ++revision });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });
  const warn = vi.fn();
  const context = createContext({
    crypto: webcrypto,
    TextEncoder,
    TextDecoder,
    URL,
    setTimeout,
    AbortController,
    AbortSignal,
    fetch,
    console: { warn, info: vi.fn() },
    chrome: {
      cookies,
      scripting: {
        executeScript: vi.fn(async (options: { target: { tabId: number } }) => [
          { result: tabStorage.get(options.target.tabId) ?? { local: {}, session: {} } },
        ]),
      },
      tabs: {
        query: vi.fn(async (filter?: { active?: boolean }) =>
          tabsState.filter((tab) => (filter?.active ? tab.active : true)),
        ),
        onUpdated: { addListener: (listener: (typeof tabUpdatedListeners)[number]) => tabUpdatedListeners.push(listener) },
      },
      storage: {
        local: storage,
      },
      alarms: {
        create: vi.fn(),
        onAlarm: { addListener: (listener: (typeof alarmListeners)[number]) => alarmListeners.push(listener) },
      },
      runtime: {
        onStartup: { addListener: vi.fn() },
        onInstalled: { addListener: vi.fn() },
        onMessage: {
          addListener: (listener: (typeof messageListeners)[number]) => messageListeners.push(listener),
        },
        getURL: (path: string) => `chrome-extension://testid/${path}`,
        reload,
      },
    },
  });
  runInContext(
    `${source}\nglobalThis.worker = { normalize, key, fingerprint, reconcile, checkVersion, incoming, readEvents, connect, settle: () => chain };`,
    context,
  );
  const worker = context.worker as Worker;
  await worker.connect();
  return {
    worker,
    cookies,
    storage,
    state,
    fetch,
    posts,
    storagePosts,
    diagnosticsPosts,
    warn,
    get jar() {
      return jar;
    },
    snapshot(values: Cookie[]) {
      snapshot = values;
    },
    revision(value: number) {
      revision = value;
    },
    replace(values: Cookie[]) {
      jar = values.map(raw);
    },
    changed,
    setTabs(values: Array<{ id: number; url: string; active?: boolean }>) {
      tabsState.length = 0;
      for (const value of values) tabsState.push({ ...value, active: value.active !== false });
    },
    setTabStorage(tabId: number, value: { local: Record<string, string>; session: Record<string, string> }) {
      tabStorage.set(tabId, value);
    },
    tabUpdated(tab: { id: number; url: string }) {
      for (const listener of tabUpdatedListeners) listener(tab.id, { status: 'complete' }, tab);
    },
    alarm() {
      for (const listener of alarmListeners) listener({ name: 'mica-cookie-reconnect' });
    },
    /** 设置 /health 里回报的磁盘版本；不传表示服务端还是不报版本的老版本。 */
    serverExtension(info?: { version: string; fingerprint: string; updatedAt: number }) {
      health = () => info;
    },
    reload,
    /** 发给 service worker 一条 runtime 消息，等它的 respond。 */
    message(payload: object) {
      return new Promise<unknown>((resolve) => {
        for (const listener of messageListeners) listener(payload, {}, resolve);
      });
    },
  };
}

function eventStream() {
  let writer!: ReadableStreamDefaultController<Uint8Array>;
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      writer = controller;
    },
    cancel,
  });
  return {
    response: new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
    cancel,
    write(text: string) {
      writer.enqueue(new TextEncoder().encode(text));
    },
    close() {
      writer.close();
    },
  };
}

describe('cookie sync extension service worker', () => {
  it('does not replay events older than the snapshot or a confirmed local write', async () => {
    const local = cookie('new-chrome');
    const h = await harness([local]);
    h.state.baseline[h.worker.key(local)] = await h.worker.fingerprint(cookie('old'));
    h.snapshot([cookie('old')]);
    h.revision(10);
    await h.worker.reconcile();
    await h.worker.incoming({ cookie: cookie('old'), removed: false, revision: 10 });
    await h.worker.incoming({ cookie: cookie('stale'), removed: true, revision: 9 });
    expect(h.jar).toEqual([raw(local)]);
    await h.worker.incoming({ cookie: cookie('new-mica'), removed: false, revision: 12 });
    expect(h.jar).toEqual([raw(cookie('new-mica'))]);
  });

  it('preserves explicit session expiry and ignores unsupported stores and partitions', async () => {
    const h = await harness();
    expect(h.worker.key(cookie())).not.toBe(h.worker.key(cookie('one', { hostOnly: false })));
    expect(h.worker.normalize({ ...raw(cookie()), expiresAt: null, expirationDate: 123 })).toMatchObject({
      expiresAt: null,
    });
    expect(h.worker.normalize({ ...raw(cookie()), storeId: '1' })).toBeNull();
    expect(h.worker.normalize({ ...raw(cookie()), partitionKey: { topLevelSite: 'https://example.com' } })).toBeNull();
  });

  it('relays incremental changes both ways and suppresses Chrome write echoes and overwrite removals', async () => {
    const h = await harness();
    const incoming = cookie('from-mica');
    const stream = eventStream();
    const reading = h.worker.readEvents(stream.response).catch((error: Error) => error);
    stream.write(`data: ${JSON.stringify({ cookie: incoming, removed: false })}\n\n`);
    await vi.waitFor(() => expect(h.state.baseline[h.worker.key(incoming)]).toBeTypeOf('string'));
    expect(h.jar).toEqual([raw(incoming)]);
    expect(h.posts).toEqual([]);

    const outgoing = cookie('from-chrome');
    h.changed(raw(incoming), true, 'overwrite');
    h.changed(raw(outgoing), false);
    await h.worker.settle();
    expect(h.posts).toEqual([{ cookie: outgoing, removed: false }]);
    expect(h.state.baseline[h.worker.key(outgoing)]).toBe(await h.worker.fingerprint(outgoing));

    h.changed(raw(outgoing), true);
    await h.worker.settle();
    expect(h.posts[1]).toEqual({ cookie: outgoing, removed: true });
    expect(h.state.baseline).toEqual({});
    stream.close();
    expect(await reading).toMatchObject({ message: 'Local event stream ended' });
  });

  it('imports one-sided cookies but leaves first-connect and offline two-sided conflicts untouched', async () => {
    const local = cookie('chrome');
    const remote = cookie('mica');
    const h = await harness([local, cookie('chrome-only', { name: 'local' })]);
    h.snapshot([remote, cookie('mica-only', { name: 'remote' })]);
    await h.worker.reconcile();
    expect(h.posts).toEqual([{ cookie: cookie('chrome-only', { name: 'local' }), removed: false }]);
    expect(h.jar.map((entry) => entry.value).sort()).toEqual(['chrome', 'chrome-only', 'mica-only']);
    expect(h.state.baseline[h.worker.key(local)]).toBeUndefined();

    h.state.baseline[h.worker.key(local)] = await h.worker.fingerprint(cookie('old'));
    await h.worker.reconcile();
    expect(h.posts).toHaveLength(1);
    expect(h.jar.find((entry) => entry.name === 'session')?.value).toBe('chrome');
    expect(h.state.baseline[h.worker.key(local)]).toBe(await h.worker.fingerprint(cookie('old')));
  });

  it('reconciles one-sided offline updates and deletions against the shared baseline', async () => {
    const base = cookie();
    const h = await harness([base]);
    h.snapshot([base]);
    await h.worker.reconcile();
    h.snapshot([cookie('new-mica')]);
    await h.worker.reconcile();
    expect(h.jar[0]?.value).toBe('new-mica');
    h.replace([cookie('new-chrome')]);
    await h.worker.reconcile();
    expect(h.posts).toEqual([{ cookie: cookie('new-chrome'), removed: false }]);

    h.snapshot([cookie('new-chrome')]);
    h.replace([]);
    await h.worker.reconcile();
    expect(h.posts[1]).toEqual({ cookie: cookie('new-chrome'), removed: true });
    expect(h.state.baseline).toEqual({});

    h.replace([base]);
    h.snapshot([base]);
    await h.worker.reconcile();
    h.snapshot([]);
    await h.worker.reconcile();
    expect(h.jar).toEqual([]);
    expect(h.state.baseline).toEqual({});
    expect(h.posts).toHaveLength(2);
  });

  it('forgets baseline-only cookies when both sides deleted them, allowing later recreation', async () => {
    const base = cookie();
    const h = await harness();
    h.state.baseline[h.worker.key(base)] = await h.worker.fingerprint(base);
    await h.worker.reconcile();
    expect(h.state.baseline).toEqual({});
    h.snapshot([base]);
    await h.worker.reconcile();
    expect(h.jar).toEqual([raw(base)]);
    expect(h.posts).toEqual([]);
  });

  it('deletes only the exact cookie when same-name paths, domains and stores shadow it', async () => {
    const target = cookie('target', { path: '/app', host: 'sub.example.com' });
    const others = [
      cookie('root', { host: target.host }),
      cookie('nested', { host: target.host, path: '/app/deeper' }),
      cookie('parent', { hostOnly: false, path: '/app' }),
    ];
    const h = await harness([...others, target]);
    h.jar.push({ ...raw(target), storeId: '1' }, { ...raw(target), partitionKey: {} });
    await h.worker.incoming({ cookie: target, removed: true });
    await h.worker.settle();
    expect(h.cookies.remove).not.toHaveBeenCalled();
    expect(h.jar).toEqual([...others.map(raw), { ...raw(target), storeId: '1' }, { ...raw(target), partitionKey: {} }]);
    expect(h.cookies.set).toHaveBeenCalledWith(expect.objectContaining({ path: '/app', expirationDate: 1 }));
    expect(h.posts).toEqual([]);
  });

  it('uses ping comments to keep the MV3 worker alive without polling snapshots', async () => {
    const h = await harness();
    h.storage.get.mockClear();
    const requests = h.fetch.mock.calls.length;
    const stream = eventStream();
    const reading = h.worker.readEvents(stream.response).catch((error: Error) => error);
    stream.write(': connected\n\n: pi');
    stream.write('ng\r\n\r\n:ping\n\n');
    stream.close();
    await reading;
    expect(h.storage.get.mock.calls).toEqual([['lastSync'], ['lastSync']]);
    // 心跳只做一次便宜的 storage 调用，不额外发请求、不拉快照。
    expect(h.fetch.mock.calls).toHaveLength(requests);
    expect(stream.response.body?.locked).toBe(false);
  });

  it.each(['snapshot', 'parse', 'write', 'status'])(
    'cancels the SSE body and aborts its controller on %s failure',
    async (failure) => {
      const h = await harness();
      const stream = eventStream();
      let signal: AbortSignal | null | undefined;
      h.fetch.mockImplementation(async (url, init) => {
        if (url.endsWith('/ack')) return Response.json({ ok: true });
        if (url.endsWith('/events')) {
          signal = init?.signal;
          if (failure === 'status') return new Response(stream.response.body, { status: 503 });
          return stream.response;
        }
        if (failure === 'snapshot') return new Response('', { status: 502 });
        return Response.json({ cookies: [] });
      });
      if (failure === 'parse') stream.write('data: invalid json\n\n');
      if (failure === 'write') {
        h.cookies.set.mockRejectedValueOnce(new Error('write failed'));
        stream.write(`data: ${JSON.stringify({ cookie: cookie(), removed: false })}\n\n`);
      }
      await h.worker.connect();
      expect(signal?.aborted).toBe(true);
      expect(stream.cancel).toHaveBeenCalledTimes(1);
      expect(stream.response.body?.locked).toBe(false);
      expect(h.state.baseline).toEqual({});
      expect(h.warn).toHaveBeenCalled();
    },
  );

  it('retries snapshot repair after a transient Chrome write failure instead of leaving a live unrepaired stream', async () => {
    const h = await harness();
    h.snapshot([cookie('repair')]);
    h.cookies.set.mockRejectedValueOnce(new Error('transient write failure'));
    const streams = [eventStream(), eventStream()];
    let opened = 0;
    const original = h.fetch.getMockImplementation()!;
    h.fetch.mockImplementation(async (url, init) => {
      if (url.endsWith('/events') && init?.method !== 'POST') return streams[opened++]!.response;
      return original(url, init);
    });
    await h.worker.connect();
    expect(h.state.lastSync?.failed).toBe(1);
    expect(streams[0]!.cancel).toHaveBeenCalledOnce();
    const reconnecting = h.worker.connect();
    await vi.waitFor(() => expect(h.state.lastSync?.failed).toBe(0));
    expect(h.jar[0]?.value).toBe('repair');
    streams[1]!.close();
    await reconnecting;
    const acknowledgments = h.fetch.mock.calls.filter(([url]) => url.endsWith('/ack'));
    expect(acknowledgments.map(([, init]) => JSON.parse(String(init?.body)).failed)).toEqual([1, 0]);
  });

  it('closes the active stream and opens a new one when asked to reconnect', async () => {
    const h = await harness();
    const streams: Array<{ stream: ReturnType<typeof eventStream>; signal: AbortSignal }> = [];
    h.fetch.mockImplementation(async (url, init) => {
      if (url.endsWith('/ack')) return Response.json({ ok: true });
      if (url.endsWith('/health')) return Response.json({ ok: true, connected: false });
      if (url.endsWith('/snapshot')) return Response.json({ cookies: [] });
      const stream = eventStream();
      const signal = init?.signal as AbortSignal;
      streams.push({ stream, signal });
      signal.addEventListener('abort', () => {
        void stream.response.body?.cancel().catch(() => {});
      });
      return stream.response;
    });
    const connecting = h.worker.connect();
    await vi.waitFor(() => expect(streams).toHaveLength(1));
    await h.message({ type: 'mica-cookie-sync/reconnect' });
    expect(streams[0]!.signal.aborted).toBe(true);
    await connecting;
    await vi.waitFor(() => expect(streams).toHaveLength(2));
    expect(h.fetch.mock.calls.filter(([url]) => url.endsWith('/events')).at(-1)?.[1]?.headers).toMatchObject({
      Accept: 'text/event-stream',
    });
    // 收尾：结束第二条流，别让测试结束时还挂着一次读。
    streams[1]!.stream.close();
    await vi.waitFor(() => expect(streams[1]!.signal.aborted).toBe(true));
  });

  it('reports and continues past a failed cookie when asked to sync now', async () => {
    const broken = cookie('mica-a', { name: 'a' });
    const healthy = cookie('mica-b', { name: 'b' });
    const h = await harness();
    h.snapshot([broken, healthy]);
    // 第一条从 Mica 写回 Chrome 时失败：后面的 cookie 仍要同步，统计要反映出来。
    h.cookies.set.mockImplementationOnce(async () => {
      throw new Error('write failed');
    });
    const response = (await h.message({ type: 'mica-cookie-sync/sync-now' })) as {
      ok: boolean;
      stats: SyncStats;
    };
    expect(response.ok).toBe(true);
    expect(response.stats).toMatchObject({ compared: 2, toChrome: 1, failed: 1 });
    expect(h.jar.map((entry) => entry.name)).toEqual(['b']);
    expect(h.warn).toHaveBeenCalled();
  });

  it('mirrors site storage for open tabs when asked to sync now', async () => {
    const h = await harness();
    h.setTabs([{ id: 1, url: 'https://osim.example.com/app', active: true }]);
    h.setTabStorage(1, { local: { token: 'abc' }, session: { once: '1' } });
    const response = (await h.message({ type: 'mica-cookie-sync/sync-now' })) as { ok: boolean; storage: number };
    expect(response.ok).toBe(true);
    expect(response.storage).toBe(1);
    expect(h.storagePosts).toEqual([
      { origin: 'https://osim.example.com', local: { token: 'abc' }, session: { once: '1' } },
    ]);
  });

  it('mirrors a tab storage as soon as it finishes loading', async () => {
    const h = await harness();
    h.setTabStorage(2, { local: { auth: 'yes' }, session: {} });
    h.tabUpdated({ id: 2, url: 'http://osim108.zuche-saas.osim.intra.xiaojukeji.com/' });
    await vi.waitFor(() => expect(h.storagePosts).toHaveLength(1));
    expect(h.storagePosts[0]).toMatchObject({
      origin: 'http://osim108.zuche-saas.osim.intra.xiaojukeji.com',
      local: { auth: 'yes' },
    });
  });

  it('reports which partitioned cookies it had to drop', async () => {
    const h = await harness();
    h.changed({ ...raw(cookie()), partitionKey: { topLevelSite: 'https://osim.example.com' } }, false);
    await h.worker.settle();
    expect(h.posts).toEqual([]);
    await h.message({ type: 'mica-cookie-sync/sync-now' });
    expect(h.diagnosticsPosts.at(-1)).toEqual({ partitioned: ['example.com|session'] });
  });

  it('reloads itself once when the on-disk extension is newer', async () => {
    const h = await harness();
    const updatedAt = Date.UTC(2026, 10, 6, 4, 45);
    h.serverExtension({ version: '1.4.0', fingerprint: 'newer-fingerprint', updatedAt });
    await h.worker.checkVersion();
    expect(h.reload).toHaveBeenCalledTimes(1);
    // 记下服务端的更新时间，弹窗用它显示「上次更新」。
    expect(h.state.extensionInfo).toMatchObject({ version: '1.4.0', updatedAt });
    expect(h.state.lastUpdate).toMatchObject({ from: '1.3.0', to: '1.4.0' });

    // 同一个目标指纹不会反复重载——否则版本对不上时会来回刷。
    await h.worker.checkVersion();
    expect(h.reload).toHaveBeenCalledTimes(1);
  });

  it('stays quiet when the running extension already matches the disk', async () => {
    const h = await harness();
    h.serverExtension({ version: '1.3.0', fingerprint: 'own-fingerprint', updatedAt: Date.now() });
    await h.worker.checkVersion();
    expect(h.reload).not.toHaveBeenCalled();
    expect(h.state.lastUpdate).toBeUndefined();
  });

  it('ignores a service that does not report an extension version', async () => {
    const h = await harness();
    await h.worker.checkVersion();
    expect(h.reload).not.toHaveBeenCalled();
    expect(h.state.extensionInfo).toBeUndefined();
  });
});
