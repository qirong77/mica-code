import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { createRemoteRelay, type RemoteFrameInput, type RemoteRole } from '@apps/sync/server/src/remote.js';
import { createPluginAskBroker, type PluginAskHost } from '@apps/cli/src/headless/PluginAskBroker.js';
import type { MicaAskAnswerParams, MicaAskPending } from '@packages/mica-runtime/index.js';
import { readPluginData, writePluginData } from '@packages/mica-plugin/PluginData.js';
import { writeTextFileAtomic } from '@packages/mica-config/atomicWrite.js';
import { ensureMachineIdentity } from '@packages/mica-config/index.js';
import { deriveSpaceKeys } from '@packages/mica-sync/index.js';
import createLauncher from './launcher.js';
import { AskUserTool } from '../ask/AskTool.js';
import { createRemoteWorkspaces } from './remote-workspaces.js';
import { createRemoteExecution } from './remote-conversations.js';
import { createRemoteHostPool } from './remote-host.js';
import type { listWorkspaceSessions } from './remote-history.js';

it('routes chat, Commit, compaction and Ask to the bound workspace across lost receipts and restarts', async () => {
  const base = mkdtempSync(join(tmpdir(), 'mica-workspace-account-'));
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  const relay = createRemoteRelay({ now: () => now });
  let loseReceipt = false;
  let dropBeforeDelivery = false;
  const account = 'space';
  const client = {
    registerDevice: async (input: Parameters<typeof relay.registerDevice>[1]) => relay.registerDevice(account, input),
    listDevices: async () => relay.listDevices(account),
    listChannels: async (deviceId: string) => relay.listChannels(account, deviceId),
    openChannel: async (deviceId: string, role: RemoteRole, machineId: string, controllerId: string) =>
      relay.openChannel(account, { deviceId, role, machineId, controllerId }),
    async sendFrame(id: string, frame: RemoteFrameInput) {
      if (dropBeforeDelivery && frame.from === 'controller') {
        dropBeforeDelivery = false;
        throw new Error('请求没有抵达中转');
      }
      const receipt = relay.appendFrame(account, id, frame);
      if (loseReceipt && frame.from === 'controller') {
        loseReceipt = false;
        throw new Error('测试连接在中转接收后断开');
      }
      return receipt;
    },
    pollFrames: (id: string, input: Omit<Parameters<typeof relay.pollFrames>[1], 'channelId'>) =>
      relay.pollFrames(account, { ...input, channelId: id, waitMs: input.role === 'device' ? 0 : input.waitMs }),
    closeChannel: async (id: string) => relay.closeChannel(account, id),
  };
  const cwd = join(base, 'home', 'example');
  const officeCwd = join(base, 'office', 'example');
  const movedCwd = join(base, 'home', 'another-project');
  const catalogSessions: ReturnType<typeof listWorkspaceSessions> = [];
  for (const dir of [cwd, officeCwd]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'status.txt'), 'original');
  }
  const office = 'aaaaaaaa-1111-4111-8111-111111111111';
  const home = 'bbbbbbbb-2222-4222-8222-222222222222';
  const ask = { title: '在哪台机器运行测试？', options: [{ id: 'here', label: '当前工作区' }] };
  const startOnA = vi.fn();
  const commitOnA = vi.fn();
  const compactOnA = vi.fn();
  let finishCommit!: () => void;
  const commitOnB = vi.fn(async (directory: string) => {
    expect(directory).toBe(cwd);
    await new Promise<void>((resolve) => {
      finishCommit = resolve;
    });
    return { ok: true, outcome: 'success', code: 'ok', message: '已提交 4abc123，未推送' };
  });
  const ran: string[] = [];
  const answers: unknown[] = [];
  type Connection = { cwd: string; sessionId: string; activeTurnId: string | null; ask: MicaAskPending | null };
  type Hooks = { onEvent(c: Connection, event: unknown): void };
  const brokers = new Map<Connection, PluginAskHost>();
  const compacted: string[][] = [];
  const bHosts = (hooks: Hooks) => ({
    open: async ({ cwd, conversationId }: { cwd: string; conversationId: string }) => ({
      cwd,
      sessionId: `s-${conversationId}`,
      activeTurnId: null,
      ask: null,
    }),
    async send(connection: Connection, text: string) {
      ran.push(`${connection.cwd}:${text}`);
      connection.activeTurnId = 'turn-1';
      hooks.onEvent(connection, { type: 'text.delta', itemId: 'm1', text: '已经在家里的项目中开始' });
      const broker = createPluginAskBroker({
        threadId: () => connection.sessionId,
        markWaiting() {},
        notify: (update) => {
          connection.ask = update.ask;
          hooks.onEvent(connection, { type: 'ask.updated', ...update });
        },
      });
      brokers.set(connection, broker);
      void new AskUserTool(broker.forPlugin('ask'), { getCwd: () => connection.cwd }).execute(ask).then((result) => {
        if (result.includes('用户选择了「当前工作区」'))
          appendFileSync(join(connection.cwd, 'status.txt'), '\nconfirmed');
        connection.activeTurnId = null;
        hooks.onEvent(connection, { type: 'turn.completed', turn: { status: 'completed' } });
      });
    },
    async answer(connection: Connection, input: MicaAskAnswerParams) {
      answers.push(input);
      return brokers.get(connection)!.answer(input);
    },
    commit: commitOnB,
    async compact(connection: Connection, action: string, sessionId: string) {
      expect(connection.sessionId).toBe(sessionId);
      expect(connection.cwd).toBe(cwd);
      compacted.push([sessionId, action]);
      hooks.onEvent(connection, { type: 'history.replaced' });
      if (action === 'handoff') {
        hooks.onEvent(connection, { type: 'turn.input', text: '保存交接记录' });
        connection.activeTurnId = 'plugin-turn';
        hooks.onEvent(connection, { type: 'turn.started', turn_id: connection.activeTurnId });
      }
      return { ok: true, message: `${action} 已处理` };
    },
    async interrupt(connection: Connection) {
      expect(connection.activeTurnId).toBe('plugin-turn');
      connection.activeTurnId = null;
      hooks.onEvent(connection, { type: 'turn.completed', turn: { status: 'interrupted' } });
    },
    reapIdle() {},
    disposeAll() {},
    close() {},
  });
  const config = {
    accountId: account,
    encryptionKey: Buffer.alloc(32, 7),
    verifyPassword: vi.fn(async () => {}),
    serverUrl: 'https://relay.test',
    client,
    executable: null,
    history: ({ sessionId }: { sessionId: string }) => ({
      title: '家里项目',
      messages: [{ role: 'assistant', text: `会话记录 ${sessionId}` }],
    }),
    availableActions: () => ['commit', 'compact-quick', 'compact-model', 'compact-handoff'],
    listSessions: () => catalogSessions,
  };
  const makeA = () =>
    createRemoteWorkspaces({
      ...config,
      dataDirectory: join(base, 'office'),
      machineId: office,
      name: '公司',
      workspaces: () => [],
      hostPool: () => ({ open: startOnA, commit: commitOnA, compact: compactOnA, reapIdle() {}, disposeAll() {} }),
    });
  let a = makeA();
  const b = createRemoteWorkspaces({
    ...config,
    dataDirectory: join(base, 'home'),
    machineId: home,
    name: '家里',
    workspaces: () => [cwd, movedCwd],
    hostPool: bHosts,
  });
  try {
    await b.tick();
    await a.request('remoteDevices');
    await b.tick();
    expect(await a.request('remoteDevices')).toEqual({
      devices: [{ deviceId: home, name: '家里', online: true, workspaces: [cwd, movedCwd] }], recent: [], error: '',
    });
    expect(await b.request('remoteDevices')).toMatchObject({ devices: [{ deviceId: office, online: true, workspaces: [] }] });
    const { conversationId } = await a.request('remoteOpen', { deviceId: home, cwd });
    const target = { conversationId, deviceId: home, cwd };
    await b.tick();
    expect(await a.request('remotePoll', target)).toMatchObject({ deviceId: home, ready: true });
    const send = { ...target, text: '运行测试', requestId: 'request-1' };
    loseReceipt = true;
    expect(await a.request('remoteSend', send)).toMatchObject({ awaitingConfirmation: true });
    await b.tick();
    expect(ran).toEqual([`${cwd}:运行测试`]);

    a.dispose();
    a = makeA();
    await a.request('remotePoll', { ...target, refresh: true });
    await b.tick();
    const waiting = await a.request('remotePoll', target);
    expect(waiting).toMatchObject({ ready: true, ask, pending: 'request-1', awaitingConfirmation: false });
    const menu = { ...target, sessionId: waiting.sessionId };
    await expect(
      a.request('remoteAction', { ...menu, requestId: 'quick-busy', action: 'compact-quick' }),
    ).rejects.toThrow('空闲');
    const commit = { ...menu, requestId: 'commit-1', action: 'commit' };
    loseReceipt = true;
    expect(await a.request('remoteAction', commit)).toMatchObject({
      operation: { requestId: 'commit-1', status: 'waiting' },
    });
    await b.tick();
    expect(commitOnB).toHaveBeenCalledTimes(1);
    expect(commitOnB).toHaveBeenCalledWith(cwd, expect.objectContaining({ sessionId: waiting.sessionId }));

    a.dispose();
    a = makeA();
    await a.request('remotePoll', target);
    await b.tick();
    expect(await a.request('remotePoll', target)).toMatchObject({
      ask,
      operation: { requestId: 'commit-1', status: 'running' },
    });
    expect(await a.request('remoteAction', commit)).toMatchObject({ operation: { status: 'running' } });
    expect(JSON.stringify((await a.request('remotePoll', target)).events)).toContain('已经在家里的项目中开始');
    await a.request('remoteSend', send);
    expect(ran).toHaveLength(1);

    const second = await a.request('remoteOpen', { deviceId: home, cwd });
    expect(second.conversationId).not.toBe(conversationId);
    await b.tick();
    expect(await a.request('remotePoll', { ...target, conversationId: second.conversationId })).toMatchObject({
      pending: null,
      ask: null,
      events: [],
    });
    await expect(a.request('remoteOpen', { ...target, deviceId: home, cwd: '/other' })).rejects.toThrow('不匹配');
    now += 60_000;
    expect(await a.request('remotePoll', target)).toMatchObject({ ready: false, peerOnline: false, ask: null });
    await expect(a.request('remoteSend', { ...target, text: '离线消息', requestId: 'r2' })).rejects.toThrow();
    await expect(a.request('remoteAction', { ...commit, requestId: 'offline-commit' })).rejects.toThrow();
    await b.tick();
    await a.request('remotePoll', target);
    await b.tick();
    expect(await a.request('remotePoll', target)).toMatchObject({ ready: true, ask });
    const answer = { ...target, requestId: 'request-1', askId: waiting.ask.id, optionIds: ['here'], custom: '家里' };
    await a.request('remoteAnswer', answer);
    await a.request('remoteAnswer', answer);
    await b.tick();
    expect(await a.request('remotePoll', target)).toMatchObject({ pending: null, ask: null });
    expect(answers).toEqual([{ askId: waiting.ask.id, optionIds: ['here'], custom: '家里', cancelled: false }]);
    expect(ran).toHaveLength(1);
    finishCommit();
    await setImmediate();
    await b.tick();
    expect(await a.request('remoteAction', commit)).toMatchObject({
      operation: { status: 'ok', message: '已提交 4abc123，未推送' },
    });

    const quick = { ...menu, requestId: 'quick-1', action: 'compact-quick' };
    await expect(a.request('remoteAction', { ...quick, conversationId: second.conversationId })).rejects.toThrow(
      '会话已变更',
    );
    await expect(a.request('remoteAction', { ...quick, deviceId: office })).rejects.toThrow('工作区不匹配');
    await expect(a.request('remoteAction', { ...quick, cwd: officeCwd })).rejects.toThrow('工作区不匹配');
    const concurrent = await Promise.allSettled([
      a.request('remoteAction', quick),
      a.request('remoteAction', { ...menu, requestId: 'second-menu', action: 'compact-model' }),
    ]);
    expect(concurrent.map((result) => result.status)).toEqual(['fulfilled', 'rejected']);
    await b.tick();
    const compressed = await a.request('remoteAction', quick);
    expect(compressed.operation).toMatchObject({ requestId: 'quick-1', action: 'compact-quick', status: 'ok' });
    expect(JSON.stringify(compressed.events)).toContain(`会话记录 ${waiting.sessionId}`);
    expect(await a.request('remotePoll', { ...target, conversationId: second.conversationId })).toMatchObject({
      events: [],
      operation: null,
    });
    for (const mode of ['model', 'handoff']) {
      await a.request('remoteAction', { ...menu, requestId: mode, action: `compact-${mode}` });
      await b.tick();
      expect((await a.request('remotePoll', target)).operation).toMatchObject({ requestId: mode, status: 'ok' });
    }
    expect(compacted).toEqual(['quick', 'model', 'handoff'].map((mode) => [waiting.sessionId, mode]));
    const handoff = await a.request('remotePoll', target);
    expect(handoff.pending).toBeTruthy();
    expect(JSON.stringify(handoff.events)).toContain('保存交接记录');
    for (const action of ['remotePoll', 'remoteSend', 'remoteAnswer', 'remoteAbort', 'remoteAskActivity']) {
      await expect(a.request(action, { ...target, cwd: officeCwd, requestId: handoff.pending })).rejects.toThrow(
        '工作区不匹配',
      );
    }
    await a.request('remoteAbort', { ...target, requestId: handoff.pending });
    await b.tick();
    expect((await a.request('remotePoll', target)).pending).toBeNull();
    dropBeforeDelivery = true;
    now += 4_000;
    expect(await a.request('remoteSend', { ...target, requestId: 'withdraw', text: '不会执行的请求' })).toMatchObject({
      awaitingConfirmation: true,
    });
    expect(await a.request('remoteAbort', { ...target, requestId: 'withdraw' })).toMatchObject({ stopRequested: true });
    a.dispose();
    a = makeA();
    await a.request('remotePoll', target);
    await b.tick();
    await a.request('remotePoll', target);
    await b.tick();
    expect(await a.request('remotePoll', target)).toMatchObject({ pending: null, awaitingConfirmation: false });
    expect(ran).toEqual([`${cwd}:运行测试`]);
    expect(commitOnB).toHaveBeenCalledTimes(1);
    expect(commitOnA).not.toHaveBeenCalled();
    expect(compactOnA).not.toHaveBeenCalled();
    expect(startOnA).not.toHaveBeenCalled();
    expect(readFileSync(join(cwd, 'status.txt'), 'utf8')).toBe('original\nconfirmed');
    expect(readFileSync(join(officeCwd, 'status.txt'), 'utf8')).toBe('original');

    // A native session remains selectable in its new project while an old window keeps its receipts.
    catalogSessions.push({
      sessionId: waiting.sessionId,
      cwd: movedCwd,
      title: '已移动',
      updatedAt: new Date(now).toISOString(),
      createdAt: null,
      turnState: 'completed',
    });
    now += 20_000;
    await b.tick();
    await a.request('remoteDevices');
    await b.tick();
    const devices = await a.request('remoteDevices');
    const moved = devices.recent.filter((row: { sessionId: string }) => row.sessionId === waiting.sessionId);
    expect(moved).toHaveLength(1);
    expect(moved[0]).toMatchObject({ deviceId: home, cwd: movedCwd });
    expect(moved[0].conversationId).not.toBe(conversationId);
    expect(await a.request('remoteOpen', moved[0])).toMatchObject({ cwd: movedCwd, sessionId: waiting.sessionId });
    expect(await a.request('remoteOpen', target)).toMatchObject({ conversationId, cwd });
  } finally {
    for (const broker of brokers.values()) broker.dispose();
    a.dispose();
    b.dispose();
    clock.mockRestore();
    rmSync(base, { recursive: true, force: true });
  }
});

it('keeps the first turn binding when a workspace Commit overlaps the handshake and exposes plugin maintenance', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'mica-overlapping-actions-'));
  const target = { conversationId: 'chat', cwd: '/home/code', syncId: 'synced' };
  const connection = { sessionId: 'home-session', cwd: target.cwd, activeTurnId: null };
  let resolveOpen!: (value: typeof connection) => void;
  let notify!: (source: typeof connection, event: object) => void;
  const commit = vi.fn(async () => ({ ok: true, message: '已提交 4abc123' }));
  const execution = createRemoteExecution({
    directory,
    machineId: 'home',
    executable: null,
    authorized: () => true,
    availableActions: () => ['commit', 'compact-quick'],
    hostPool: (options) => {
      notify = options.onEvent;
      return {
        ...createRemoteHostPool(options),
        commit,
        open: () =>
          new Promise<typeof connection>((resolve) => {
            resolveOpen = resolve;
          }),
        send: async () => ({ queued: false, turnId: 'turn-1' }),
      };
    },
  });
  try {
    await execution.receive('office', { ...target, kind: 'conversation.get' });
    await execution.receive('office', { ...target, kind: 'turn.start', requestId: 'start', number: 1, text: '第一轮' });
    await execution.receive('office', {
      ...target,
      kind: 'action.run',
      requestId: 'commit',
      number: 1,
      action: 'commit',
      sessionId: '',
    });
    resolveOpen(connection);
    await setImmediate();
    notify(connection, { type: 'turn.completed', turn: { status: 'completed' } });
    notify(connection, { type: 'maintenance', active: true, label: '压缩' });
    const snapshot = vi.fn();
    await execution.flush('office', snapshot);
    expect(snapshot).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: connection.sessionId,
        maintenance: '压缩',
        operation: expect.objectContaining({ requestId: 'commit', status: 'ok' }),
      }),
    );
    await expect(
      execution.receive('office', {
        ...target,
        kind: 'action.run',
        requestId: 'quick',
        number: 2,
        action: 'compact-quick',
        sessionId: connection.sessionId,
      }),
    ).rejects.toThrow('空闲');
    await expect(
      execution.receive('office', { ...target, kind: 'turn.start', requestId: 'next', number: 2, text: '下一轮' }),
    ).rejects.toThrow('维护');
    notify(connection, { type: 'maintenance', active: false });
    await execution.flush('office', snapshot);
    expect(snapshot).toHaveBeenLastCalledWith(expect.objectContaining({ maintenance: null }));
    expect(commit).toHaveBeenCalledTimes(1);
  } finally {
    execution.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

it('persists action acceptance before execution, reports an interrupted result and rejects revoked or stale actions', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'mica-action-receipt-'));
  const peerId = 'office';
  const target = { conversationId: 'chat', cwd: '/home/code', syncId: 'connected' };
  let allowed = true;
  let finished!: (value: { ok: boolean; outcome: string; code: string; message: string }) => void;
  let signal!: AbortSignal;
  const compact = vi.fn();
  const commit = vi.fn((_cwd: string, input: { signal?: AbortSignal } = {}) => {
    if (!input.signal) throw new Error('The serving workspace must provide its revocation signal');
    signal = input.signal;
    return new Promise<{ ok: boolean; outcome: string; code: string; message: string }>((resolve) => {
      finished = resolve;
    });
  });
  const create = () =>
    createRemoteExecution({
      directory,
      machineId: 'home',
      executable: null,
      authorized: (peer: string, cwd: string) => allowed && peer === peerId && cwd === target.cwd,
      hostPool: (options) => ({ ...createRemoteHostPool(options), commit, compact }),
      availableActions: () => ['commit', 'compact-quick'],
    });
  const b = create();
  const run = { kind: 'action.run', ...target, sessionId: '', action: 'commit', number: 1, requestId: 'click' };
  try {
    await b.receive(peerId, { kind: 'conversation.get', ...target });
    await expect(b.receive('someone-else', run)).rejects.toThrow('未授权');
    await expect(b.receive(peerId, { ...run, cwd: '/other' })).rejects.toThrow('未授权');
    await expect(b.receive(peerId, { ...run, sessionId: 'other-session' })).rejects.toThrow('会话已变更');
    await expect(b.receive(peerId, { ...run, action: 'compact-quick' })).rejects.toThrow('空闲');
    await expect(b.receive(peerId, { ...run, action: 'compact-model' })).rejects.toThrow('未启用');
    await b.receive(peerId, run);
    await b.receive(peerId, run);
    await expect(b.receive(peerId, { ...run, number: 2, requestId: 'again' })).rejects.toThrow('仍在执行');
    expect(commit).toHaveBeenCalledTimes(1);

    // Simulate B recovering the receipt it wrote just before the old process was interrupted.
    const recovered = create();
    try {
      const newTarget = { ...target, syncId: 'reconnect' };
      await recovered.receive(peerId, { kind: 'conversation.get', ...newTarget });
      await recovered.receive(peerId, { ...run, ...newTarget });
      const state = vi.fn();
      await recovered.flush(peerId, state);
      expect(state).toHaveBeenCalledWith(
        expect.objectContaining({ operation: expect.objectContaining({ requestId: 'click', status: 'uncertain' }) }),
      );
      expect(commit).toHaveBeenCalledTimes(1);
    } finally {
      recovered.dispose();
    }
    allowed = false;
    b.maintain();
    expect(signal.aborted).toBe(true);
    await expect(b.receive(peerId, run)).rejects.toThrow('未授权');
    finished({ ok: true, outcome: 'success', code: 'ok', message: 'late result' });
    await setImmediate();
    expect(compact).not.toHaveBeenCalled();
  } finally {
    b.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

it('uses the verified connection file for menus and background tasks, including a disconnect during HTTP', async () => {
  const base = mkdtempSync(join(tmpdir(), 'mica-workspace-connection-'));
  vi.stubEnv('MICA_HOME', base);
  const settings = { serverUrl: 'https://relay.test/', password: 'workspace-test-password', remoteWorkspaces: '' };
  const keys = deriveSpaceKeys(settings.password, 'default');
  const dataDirectory = join(base, 'plugin-data', 'cloud-sync');
  mkdirSync(dataDirectory, { recursive: true });
  const file = join(dataDirectory, 'data.json');
  const connect = () => writeTextFileAtomic(file, JSON.stringify({ version: 1, machineId: ensureMachineIdentity().id, serverUrl: 'https://relay.test', accountId: keys.accountId, requestId: randomUUID(), connectionState: '已连接' }));
  const disconnect = () => writeTextFileAtomic(file, JSON.stringify({ connectionState: '已断开' }));
  const tasks = new Map<string, (context: { signal: AbortSignal }) => Promise<void> | void>();
  const launcher = () => createLauncher({
    dataDirectory,
    readData: () => readPluginData(base, 'cloud-sync'),
    writeData: (value: unknown, options: { expectedVersion: string | null }) => writePluginData(base, 'cloud-sync', value, options),
    settings: { get: () => settings },
    background: { register: (task: { id: string; run: (context: { signal: AbortSignal }) => Promise<void> | void }) => {
      tasks.set(task.id, task.run);
      return { dispose: () => tasks.delete(task.id) };
    } },
  });
  const calls: string[] = [];
  const registrations: string[] = [];
  const removals: string[] = [];
  let passwordMode = false;
  let service = 'sync';
  let rejectPassword = true;
  let blockList = false;
  let listSignal: AbortSignal | null = null;
  let releaseDelete: () => void = () => {};
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    calls.push(`${init.method || 'GET'} ${path}`);
    expect(init.redirect).toBe('error');
    if (path === '/health') return Response.json(passwordMode ? { ok: true, auth: 'password', service } : { ok: true });
    expect(new Headers(init.headers).get('x-mica-sync-token')).toBe(keys.token);
    if (path === '/v1/status') return rejectPassword ? Response.json({ error: '密码错误' }, { status: 401 }) : Response.json({ ok: true });
    if (init.method === 'DELETE') {
      removals.push(new URL(url).searchParams.get('registrationId')!);
      await new Promise<void>((resolve) => { releaseDelete = resolve; });
      return Response.json({ ok: true });
    }
    if (init.method === 'POST' && path === '/v1/remote/devices') {
      const registration = JSON.parse(String(init.body));
      registrations.push(registration.registrationId);
      return Response.json({ device: { deviceId: registration.machineId } });
    }
    if (path === '/v1/remote/devices') {
      if (blockList) {
        listSignal = init.signal!;
        await new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
      }
      return Response.json({ devices: [{ deviceId: 'other', name: '执行端', online: false }] });
    }
    if (path === '/v1/remote/channels') return Response.json({ channels: [] });
    throw new Error(`unexpected ${path}`);
  });
  const run = (id: string) => tasks.get(id)!({ signal: new AbortController().signal });
  let app = launcher();
  try {
    expect(await app.request('remoteDevices')).toEqual({ recent: [], devices: [], error: expect.stringContaining('未连接') });
    await run('remote');
    expect(calls).toEqual([]);
    connect();
    expect((await app.request('remoteDevices')).error).toContain('未启用密码验证');
    expect(calls).toEqual(['GET /health']);
    passwordMode = true;
    expect((await app.request('remoteDevices')).error).toContain('工作区');
    expect(calls).toEqual(['GET /health', 'GET /health']);
    service = 'combined';
    expect((await app.request('remoteDevices')).error).toContain('密码');
    expect(registrations).toHaveLength(0);
    rejectPassword = false;
    expect(JSON.parse(readFileSync(file, 'utf8')).accountId).toBeUndefined();
    connect();
    expect(await app.request('remoteDevices')).toEqual({
      devices: [{ deviceId: 'other', name: '执行端', online: false, workspaces: [] }], recent: [], error: '',
    });
    expect(registrations).toHaveLength(1);
    blockList = true;
    const pending = app.request('remoteDevices');
    await setImmediate();
    expect(listSignal).toBeTruthy();
    disconnect();
    await run('connection');
    expect(listSignal!.aborted).toBe(true);
    expect((await pending).error).toContain('未连接');
    expect(removals).toEqual(registrations);
    connect();
    blockList = false;
    service = 'combined';
    const reconnected = app.request('remoteDevices');
    await setImmediate();
    expect(registrations).toHaveLength(1);
    releaseDelete();
    expect((await reconnected).error).toBe('');
    expect(registrations).toHaveLength(2);
    expect(registrations[0]).not.toBe(registrations[1]);
    settings.password = 'another-test-password';
    expect(await app.request('remoteDevices')).toMatchObject({ devices: [], error: expect.stringContaining('未连接') });
    await setImmediate();
    expect(removals).toEqual(registrations);
    expect(JSON.parse(readFileSync(file, 'utf8')).accountId).toBeUndefined();
    releaseDelete();
    disconnect();
    await app.dispose();
    app = launcher();
    const requests = calls.length;
    await run('remote');
    expect(calls).toHaveLength(requests);
    await expect(app.request('remoteSend', { text: 'test' })).rejects.toThrow('未连接');
  } finally {
    releaseDelete();
    await app.dispose();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  }
});
