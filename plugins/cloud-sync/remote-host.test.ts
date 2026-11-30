import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRemoteHostPool, projectNotification, readCommitPayload, RemoteHostError } from './remote-host.js';

/**
 * 执行端会话宿主的针对性单测。
 *
 * 不 spawn 真的 `mica app-server`：这里验证的是**我们发出去的协议**与**我们怎么理解
 * 回来的东西**——请求方法、参数、返回、通知的时序，续接前的归属核对，以及绑定的固定性。
 * 假 stdio 让这些变得可断言；真进程的端到端留给 flows 套件。
 */

type Request = { id: number; method: string; params: Record<string, any> };

class FakeChild extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly killed: string[] = [];
  readonly stdin: EventEmitter & { write: (chunk: string) => boolean; end: () => void };
  /** 模拟一个不响应 SIGTERM 的宿主（验证 SIGKILL 兜底）。 */
  hangOnKill = false;
  exited = false;
  private buffered = '';

  constructor(private readonly server: FakeServer) {
    super();
    this.stdin = Object.assign(new EventEmitter(), {
      write: (chunk: string) => {
        this.feed(chunk);
        return true;
      },
      end: () => {
        this.emit('end');
      },
    });
  }

  private feed(chunk: string) {
    this.buffered += chunk;
    const lines = this.buffered.split('\n');
    this.buffered = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      this.server.onRequest(this, JSON.parse(line) as Request);
    }
  }

  notify(method: string, params: unknown) {
    this.stdout.emit('data', Buffer.from(`${JSON.stringify({ method, params })}\n`));
  }

  /** 按字节喂数据（验证跨 chunk 的多字节字符不会被劈坏）。 */
  raw(bytes: Buffer) {
    this.stdout.emit('data', bytes);
  }

  writeStderr(text: string) {
    this.stderr.emit('data', Buffer.from(text));
  }

  kill(signal = 'SIGTERM') {
    this.killed.push(signal);
    if (!this.hangOnKill) this.exit(0, signal);
    return true;
  }

  exit(code: number | null = 0, signal: string | null = null) {
    if (this.exited) return;
    this.exited = true;
    this.emit('close', code, signal);
  }
}

/**
 * `mica commit` 的假子进程。
 *
 * 单测绝不真跑提交流程：那会读用户仓库、调模型、往远程 push。这里只验证我们**发出去
 * 的命令行**与**怎么理解回来的输出**，所以 stdout / stderr / 退出码都由用例自己写。
 */
class FakeCommitChild extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly killed: string[] = [];
  /** 模拟忽略 SIGTERM 的提交进程（验证 SIGKILL 兜底）。 */
  hangOnKill = false;
  exited = false;

  writeStdout(text: string) {
    this.stdout.emit('data', Buffer.from(text, 'utf8'));
  }

  /** 按字节喂数据（验证跨 chunk 的中文不会被劈坏）。 */
  raw(bytes: Buffer) {
    this.stdout.emit('data', bytes);
  }

  writeStderr(text: string) {
    this.stderr.emit('data', Buffer.from(text, 'utf8'));
  }

  /** 和真 CLI 一样：结果行是 JSON，进度提示排在它前面。 */
  finish(result: Record<string, unknown>, { exitCode = result.ok === true ? 0 : 1, notice = '' } = {}) {
    if (notice) this.writeStdout(`${notice}\n`);
    this.writeStdout(`${JSON.stringify(result)}\n`);
    this.exit(exitCode);
  }

  exit(code: number | null = 0, signal: string | null = null) {
    if (this.exited) return;
    this.exited = true;
    this.emit('close', code, signal);
  }

  kill(signal = 'SIGTERM') {
    this.killed.push(signal);
    // 真进程被 SIGTERM 之后会自己退出；这里也照做，免得调用方一直等 close。
    if (!this.hangOnKill) this.exit(null, signal);
    return true;
  }
}

const respond = (child: FakeChild, id: number, result: unknown) =>
  child.stdout.emit('data', Buffer.from(`${JSON.stringify({ id, result })}\n`));
const respondError = (child: FakeChild, id: number, message: string, code = -32602) =>
  child.stdout.emit('data', Buffer.from(`${JSON.stringify({ id, error: { code, message } })}\n`));

/** 一个只实现「这些方法、这些返回」的假 app-server：字段与真实处理器对齐。 */
class FakeServer {
  readonly requests: Request[] = [];
  /** 客户端发来的通知（`initialized` 这类没有 id 的）。 */
  readonly notifications: string[] = [];
  /** 不回复的请求（模拟宿主卡住，用来验证进程退出时挂着的请求会失败）。 */
  readonly silent = new Set<string>();
  /** `thread/resume` 的行为：原样接回 / 接成别的会话 / 不回 id / 明确报错。 */
  resume: 'echo' | 'mismatch' | 'no-id' | 'error' = 'echo';
  /** `turn/steer` 的行为：正常 / 这一轮刚好结束 / 其他错误。 */
  steer: 'ok' | 'stale' | 'error' = 'ok';
  answerResult: Record<string, any> = { ok: true };
  activityResult: Record<string, any> = { ok: true };
  /** `mica/sessionMenu/run` 的回包；'error' 模拟「插件菜单不可用」。 */
  menuResult: Record<string, any> | 'error' = {
    ok: true,
    pluginId: 'session-compact',
    outcome: 'success',
    code: 'applied',
    message: '快速压缩完成：10K → 约 4K',
  };
  /** 压住菜单回包不答（验证长任务期间不被回收、显式关闭时被取消）。 */
  holdMenu = false;
  readonly heldMenu: { child: FakeChild; id: number }[] = [];
  private sessionSeq = 0;
  private turnSeq = 0;

  methods(): string[] {
    return this.requests.filter((request) => typeof request.id === 'number').map((request) => request.method);
  }

  paramsFor(method: string): Record<string, any> | undefined {
    return [...this.requests]
      .reverse()
      .find((request) => request.method === method && typeof request.id === 'number')?.params;
  }

  /** 放行被 `holdMenu` 压住的那条菜单动作。 */
  releaseMenu(result: Record<string, any> | 'error' = this.menuResult) {
    for (const { child, id } of this.heldMenu.splice(0)) {
      if (result === 'error') respondError(child, id, '插件菜单动作不可用（插件未加载或未声明菜单项）');
      else respond(child, id, result);
    }
  }

  onRequest(child: FakeChild, request: Request) {
    this.requests.push(request);
    if (typeof request.id !== 'number') {
      this.notifications.push(request.method);
      return;
    }
    const { id, method, params } = request;
    if (this.silent.has(method)) return;
    switch (method) {
      case 'initialize':
        respond(child, id, { capabilities: { protocolVersion: 2 } });
        return;
      case 'thread/start': {
        const sessionId = `session-${++this.sessionSeq}`;
        child.notify('thread/started', { thread: { id: sessionId, cwd: params.cwd } });
        respond(child, id, { thread: { id: sessionId, cwd: params.cwd }, cwd: params.cwd });
        return;
      }
      case 'thread/resume': {
        if (this.resume === 'error') {
          respondError(child, id, `Session not found: ${String(params.threadId)}`);
          return;
        }
        if (this.resume === 'no-id') {
          respond(child, id, { thread: { cwd: params.cwd }, cwd: params.cwd });
          return;
        }
        const sessionId = this.resume === 'mismatch' ? `${String(params.threadId)}-other` : String(params.threadId);
        child.notify('thread/started', { thread: { id: sessionId, cwd: params.cwd } });
        respond(child, id, { thread: { id: sessionId, cwd: params.cwd }, cwd: params.cwd });
        return;
      }
      case 'turn/start': {
        const turnId = `turn-${++this.turnSeq}`;
        child.notify('turn/started', { turn: { id: turnId, status: 'inProgress' } });
        respond(child, id, { turn: { id: turnId, status: 'inProgress' } });
        return;
      }
      case 'turn/steer': {
        if (this.steer === 'error') {
          respondError(child, id, 'no active turn to steer');
          return;
        }
        if (this.steer === 'stale') {
          // 真正的宿主会先让这一轮结束（推 turn/completed），再拒掉这条 steer。
          child.notify('turn/completed', { turn: { id: String(params.expectedTurnId), status: 'interrupted' } });
          respondError(child, id, `expected active turn id \`${String(params.expectedTurnId)}\` but found \`null\``);
          return;
        }
        respond(child, id, { turnId: String(params.expectedTurnId) });
        return;
      }
      case 'turn/interrupt':
        respond(child, id, {});
        return;
      case 'mica/ask/answer':
        respond(child, id, this.answerResult);
        return;
      case 'mica/ask/activity':
        respond(child, id, this.activityResult);
        return;
      case 'mica/sessionMenu/run': {
        if (this.menuResult === 'error') {
          respondError(child, id, '插件菜单动作不可用（插件未加载或未声明菜单项）');
          return;
        }
        if (this.holdMenu) {
          this.heldMenu.push({ child, id });
          return;
        }
        respond(child, id, this.menuResult);
        return;
      }
      default:
        respondError(child, id, `method not found: ${method}`, -32601);
    }
  }
}

const MACHINE_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_MACHINE_ID = '22222222-2222-4222-8222-222222222222';

type Harness = ReturnType<typeof createHarness>;

function createHarness(poolOptions: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'mica-remote-host-'));
  const sessionsDir = join(root, 'sessions');
  const workDir = join(root, 'work');
  const otherDir = join(root, 'other');
  mkdirSync(sessionsDir);
  mkdirSync(workDir);
  mkdirSync(otherDir);
  const machinePath = join(root, 'machine.json');
  writeFileSync(
    machinePath,
    JSON.stringify({ version: 1, id: MACHINE_ID, name: 'test-machine', createdAt: '2026-01-01T00:00:00.000Z' }),
  );

  const server = new FakeServer();
  const spawns: { command: string; args: string[]; options: Record<string, any>; child: FakeChild }[] = [];
  /** `mica commit` 的 spawn 单独记：它与 app-server 的假 stdio 完全是两套。 */
  const commitSpawns: {
    command: string;
    args: string[];
    options: Record<string, any>;
    child: FakeCommitChild;
  }[] = [];
  const events: { conversationId: string; event: any }[] = [];
  const closes: { conversationId: string; reason: string }[] = [];
  const pool: any = createRemoteHostPool({
    executable: '/opt/mica/bin/mica',
    machinePath,
    // 只有 `load(id)` 是 public 接口（`SessionStore.load`）：宿主核对会话时也只该用它。
    sessionStore: {
      load(id: string) {
        try {
          return JSON.parse(readFileSync(join(sessionsDir, `${id}.json`), 'utf8'));
        } catch {
          return null;
        }
      },
    },
    spawnImpl: (command: string, args: string[], options: Record<string, any>) => {
      if (args[0] === 'commit') {
        const child = new FakeCommitChild();
        commitSpawns.push({ command, args, options, child });
        return child;
      }
      const child = new FakeChild(server);
      spawns.push({ command, args, options, child });
      return child;
    },
    onEvent: (connection: any, event: any) => events.push({ conversationId: connection.conversationId, event }),
    onClose: (connection: any, reason: string) => closes.push({ conversationId: connection.conversationId, reason }),
    ...poolOptions,
  });

  function writeSession(input: { id: string; cwd: string; originMachineId?: string | null }) {
    writeFileSync(
      join(sessionsDir, `${input.id}.json`),
      JSON.stringify({
        version: 1,
        id: input.id,
        title: 'remote session',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
        cwd: input.cwd,
        ...(input.originMachineId ? { originMachineId: input.originMachineId } : {}),
        turnState: 'completed',
        snapshot: {},
      }),
    );
  }

  return {
    root,
    sessionsDir,
    machinePath,
    workDir,
    otherDir,
    server,
    spawns,
    commitSpawns,
    events,
    closes,
    pool,
    writeSession,
    dispose() {
      pool.disposeAll();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

const harnesses: Harness[] = [];
function harness(poolOptions: Record<string, unknown> = {}): Harness {
  const created = createHarness(poolOptions);
  harnesses.push(created);
  return created;
}

afterEach(() => {
  vi.useRealTimers();
  for (const created of harnesses.splice(0)) created.dispose();
});

describe('remote host handshake', () => {
  it('spawns one resident app-server with --thinking/--dir and no desktop capability', async () => {
    const h = harness();
    const connection = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });

    expect(h.spawns).toHaveLength(1);
    expect(h.spawns[0]!.command).toBe('/opt/mica/bin/mica');
    expect(h.spawns[0]!.args).toEqual([
      'app-server',
      '--thinking',
      '--dir',
      h.workDir,
      '--ask-host',
      '--session-menu-host',
    ]);
    expect(h.spawns[0]!.options.cwd).toBe(h.workDir);
    expect(h.spawns[0]!.options.env.MICA_PLUGIN_DESKTOP_HOST).toBeUndefined();
    // 只开「会话菜单」这一面，不等于打开整套桌面。
    expect(h.spawns[0]!.args).not.toContain('--desktop');

    // 顺序：先 initialize，再发 initialized 通知，最后 thread/start（带 cwd）。
    expect(h.server.methods()).toEqual(['initialize', 'thread/start']);
    expect(h.server.notifications).toEqual(['initialized']);
    expect(h.server.paramsFor('thread/start')).toEqual({ cwd: h.workDir });
    expect(connection.sessionId).toBe('session-1');
    expect(connection.cwd).toBe(h.workDir);
    expect(connection.ask).toBeNull();
    expect(connection.activeTurnId).toBeNull();
  });

  it('requires a conversationId and drops the ask capability when told nobody can answer', async () => {
    const h = harness({ ask: false });
    await expect(h.pool.open({ cwd: h.workDir })).rejects.toThrow(/缺少 conversationId/);
    expect(h.spawns).toHaveLength(0);
    await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    expect(h.spawns[0]!.args).not.toContain('--ask-host');
  });

  it('can start a host without the session menu surface', async () => {
    const h = harness({ sessionMenuHost: false });
    await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    expect(h.spawns[0]!.args).toEqual(['app-server', '--thinking', '--dir', h.workDir, '--ask-host']);
  });

  it('reuses the same process for the same conversationId', async () => {
    const h = harness();
    const first = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    const second = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    expect(second).toBe(first);
    expect(h.spawns).toHaveLength(1);
    expect(h.server.methods().filter((method) => method === 'initialize')).toHaveLength(1);
  });

  it('keeps two conversations in the same cwd independent', async () => {
    const h = harness();
    const a = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-a' });
    const b = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-b' });
    expect(h.spawns).toHaveLength(2);
    expect(a).not.toBe(b);
    expect(a.sessionId).not.toBe(b.sessionId);

    await h.pool.send(a, '只有 A 这句话');
    expect(a.activeTurnId).toBe('turn-1');
    expect(b.activeTurnId).toBeNull();
  });

  it('starts exactly one handshake for concurrent opens of the same conversation', async () => {
    const h = harness();
    const [a, b] = await Promise.all([
      h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' }),
      h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' }),
    ]);
    expect(a).toBe(b);
    expect(h.spawns).toHaveLength(1);
    expect(h.server.methods()).toEqual(['initialize', 'thread/start']);
  });

  it('rejects a conversationId that asks for another directory', async () => {
    const h = harness();
    const first = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    await expect(h.pool.open({ cwd: h.otherDir, conversationId: 'conv-1' })).rejects.toThrow(/已经绑定在/);
    // 原来的连接不受影响，也没有第二条进程。
    expect(h.spawns).toHaveLength(1);
    expect(first.closed).toBe(false);
    expect(h.pool.get('conv-1')).toBe(first);
  });

  it('rejects a conversationId that asks for another session id', async () => {
    const h = harness();
    h.writeSession({ id: 'remote-1', cwd: h.workDir, originMachineId: MACHINE_ID });
    h.writeSession({ id: 'remote-2', cwd: h.workDir, originMachineId: MACHINE_ID });
    const first = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1', resumeSessionId: 'remote-1' });
    await expect(
      h.pool.open({ cwd: h.workDir, conversationId: 'conv-1', resumeSessionId: 'remote-2' }),
    ).rejects.toThrow(/已经绑定到 remote-1/);
    expect(h.spawns).toHaveLength(1);
    expect(h.pool.get('conv-1')).toBe(first);
  });

  it('rejects a directory that does not exist before spawning anything', async () => {
    const h = harness();
    await expect(h.pool.open({ cwd: join(h.root, 'nope'), conversationId: 'conv-1' })).rejects.toThrow(
      /工作目录不存在/,
    );
    expect(h.spawns).toHaveLength(0);
  });
});

describe('remote host resume', () => {
  it('resumes the snapshot this machine recorded for this directory', async () => {
    const h = harness();
    h.writeSession({ id: 'remote-1', cwd: h.workDir, originMachineId: MACHINE_ID });
    const connection = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1', resumeSessionId: 'remote-1' });

    expect(h.server.methods()).toEqual(['initialize', 'thread/resume']);
    expect(h.server.paramsFor('thread/resume')).toEqual({ threadId: 'remote-1', cwd: h.workDir });
    expect(connection.sessionId).toBe('remote-1');
  });

  it('refuses an existing session with no originMachineId (view-only history)', async () => {
    const h = harness();
    // 归属不明的旧会话只能看，不能远程续写。
    h.writeSession({ id: 'legacy-1', cwd: h.workDir, originMachineId: null });
    await expect(
      h.pool.open({ cwd: h.workDir, conversationId: 'conv-1', resumeSessionId: 'legacy-1' }),
    ).rejects.toBeInstanceOf(RemoteHostError);
    expect(h.spawns).toHaveLength(0);
  });

  it('refuses an unknown session id without spawning', async () => {
    const h = harness();
    await expect(
      h.pool.open({ cwd: h.workDir, conversationId: 'conv-1', resumeSessionId: 'no-such-session' }),
    ).rejects.toThrow(/不能续接会话 no-such-session/);
    expect(h.spawns).toHaveLength(0);
  });

  it('refuses to resume a session from another directory', async () => {
    const h = harness();
    h.writeSession({ id: 'remote-1', cwd: h.otherDir, originMachineId: MACHINE_ID });
    await expect(
      h.pool.open({ cwd: h.workDir, conversationId: 'conv-1', resumeSessionId: 'remote-1' }),
    ).rejects.toThrow(/不能续接会话/);
    expect(h.spawns).toHaveLength(0);
    expect(h.server.methods()).not.toContain('thread/resume');
  });

  it('refuses to resume a session synced from another machine', async () => {
    const h = harness();
    h.writeSession({ id: 'remote-1', cwd: h.workDir, originMachineId: OTHER_MACHINE_ID });
    await expect(
      h.pool.open({ cwd: h.workDir, conversationId: 'conv-1', resumeSessionId: 'remote-1' }),
    ).rejects.toThrow(/不能续接会话/);
    expect(h.spawns).toHaveLength(0);
  });

  it('refuses an id that is not a plain session id', async () => {
    const h = harness();
    await expect(
      h.pool.open({ cwd: h.workDir, conversationId: 'conv-1', resumeSessionId: '../machine' }),
    ).rejects.toThrow(/不能续接会话/);
    expect(h.spawns).toHaveLength(0);
  });

  it('fails when the host resumes a different thread or returns no id', async () => {
    for (const mode of ['mismatch', 'no-id'] as const) {
      const h = harness();
      h.writeSession({ id: 'remote-1', cwd: h.workDir, originMachineId: MACHINE_ID });
      h.server.resume = mode;
      await expect(
        h.pool.open({ cwd: h.workDir, conversationId: 'conv-1', resumeSessionId: 'remote-1' }),
      ).rejects.toThrow(/续接会话失败/);
      expect(h.spawns).toHaveLength(1);
      expect(h.spawns[0]!.child.killed).toContain('SIGTERM');
      expect(h.pool.get('conv-1')).toBeNull();
    }
  });

  it('surfaces a host-side resume error instead of silently starting a new thread', async () => {
    const h = harness();
    h.writeSession({ id: 'remote-1', cwd: h.workDir, originMachineId: MACHINE_ID });
    h.server.resume = 'error';
    await expect(
      h.pool.open({ cwd: h.workDir, conversationId: 'conv-1', resumeSessionId: 'remote-1' }),
    ).rejects.toThrow(/Session not found/);
    expect(h.server.methods()).not.toContain('thread/start');
  });

  it('never opens a fresh session behind the controller after the host died', async () => {
    const h = harness();
    const first = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    h.writeSession({ id: first.sessionId, cwd: h.workDir, originMachineId: MACHINE_ID });
    h.spawns[0]!.child.exit(1);
    // 少传 resumeSessionId：宁可报错，也不换一条新会话。
    await expect(h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' })).rejects.toThrow(
      /续接需要带上 resumeSessionId/,
    );
    expect(h.spawns).toHaveLength(1);
    // 带上它才接回原会话。
    const second = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1', resumeSessionId: first.sessionId });
    expect(second.sessionId).toBe(first.sessionId);
    expect(h.server.methods().slice(-1)[0]).toBe('thread/resume');
  });

  it('requires a resume id after an idle reap instead of starting a new session', async () => {
    const h = harness({ idleMs: 1_000 });
    const first = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    h.writeSession({ id: first.sessionId, cwd: h.workDir, originMachineId: MACHINE_ID });
    h.pool.reapIdle(Date.now() + 5_000);
    expect(h.pool.get('conv-1')).toBeNull();
    await expect(h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' })).rejects.toThrow(
      /续接需要带上 resumeSessionId/,
    );
    const resumed = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1', resumeSessionId: first.sessionId });
    expect(resumed.sessionId).toBe(first.sessionId);
  });

  it('forgets the binding on an explicit close', async () => {
    const h = harness();
    const first = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    h.pool.close('conv-1');
    const fresh = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    expect(fresh.sessionId).not.toBe(first.sessionId);
  });
});

describe('remote host turns', () => {
  it('starts a turn with the text input and reports the active turn', async () => {
    const h = harness();
    const connection = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    const result = await h.pool.send(connection, '看看这个仓库');
    expect(result).toEqual({ queued: false, turnId: 'turn-1' });
    expect(h.server.paramsFor('turn/start')).toEqual({
      threadId: 'session-1',
      cwd: h.workDir,
      input: [{ type: 'text', text: '看看这个仓库' }],
      micaTextRollback: true,
    });
    expect(connection.activeTurnId).toBe('turn-1');
  });

  it('steers into the running turn instead of starting another one', async () => {
    const h = harness();
    const connection = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    await h.pool.send(connection, '第一句');
    await expect(h.pool.send(connection, '必须单独开一轮', { allowSteer: false })).rejects.toThrow('另一轮已经开始');
    expect(h.server.methods()).not.toContain('turn/steer');
    const result = await h.pool.send(connection, '补一句');
    expect(result.queued).toBe(true);
    expect(h.server.paramsFor('turn/steer')).toEqual({
      threadId: 'session-1',
      expectedTurnId: 'turn-1',
      input: [{ type: 'text', text: '补一句' }],
    });
    expect(h.server.methods().filter((method) => method === 'turn/start')).toHaveLength(1);
  });

  it('retries as a new turn when the steer landed after the turn ended', async () => {
    const h = harness();
    const connection = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    await h.pool.send(connection, '第一句');
    h.server.steer = 'stale';
    const result = await h.pool.send(connection, '补一句');
    expect(result.queued).toBe(false);
    expect(h.server.methods().filter((method) => method === 'turn/start')).toHaveLength(2);
    expect(connection.activeTurnId).toBe('turn-2');
  });

  it('does not retry a steer that timed out (the input may already be queued)', async () => {
    const h = harness({ requestTimeoutMs: 5 });
    const connection = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    await h.pool.send(connection, '第一句');
    // 宿主没有回 steer：结果未知，重发会变成两条，所以只能报超时。
    h.server.silent.add('turn/steer');
    await expect(h.pool.send(connection, '补一句')).rejects.toThrow(/turn\/steer 超时/);
    expect(h.server.methods().filter((method) => method === 'turn/start')).toHaveLength(1);
  });

  it('interrupts with threadId + turnId and says so when nothing is running', async () => {
    const h = harness();
    const connection = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    expect(await h.pool.interrupt(connection)).toBe(false);
    await h.pool.send(connection, '跑一会儿');
    expect(await h.pool.interrupt(connection)).toBe(true);
    expect(h.server.paramsFor('turn/interrupt')).toEqual({ threadId: 'session-1', turnId: 'turn-1' });
    expect(h.server.methods().slice(-2)).toEqual(['mica/queue/recall', 'turn/interrupt']);
  });

  it('treats a turn that finished on its own as nothing to interrupt', async () => {
    const h = harness();
    const connection = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    await h.pool.send(connection, '跑一会儿');
    h.server.requests.length = 0;
    h.spawns[0]!.child.notify('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
    expect(connection.activeTurnId).toBeNull();
    expect(await h.pool.interrupt(connection)).toBe(false);
    expect(h.server.methods()).not.toContain('turn/interrupt');
  });
});

describe('remote host ask', () => {
  const askSnapshot = {
    id: 'ask_1',
    pluginId: 'ask',
    title: '选哪个方案？',
    options: [
      { id: 'a', label: 'A' },
      { id: 'b', label: 'B' },
    ],
    presentation: 'dock',
    summary: '等你选方案',
    askedAt: '2026-01-01T00:00:00.000Z',
    timeoutMs: 300000,
    timeoutRemainingMs: 300000,
    timeoutPaused: false,
    timeoutUpdatedAt: '2026-01-01T00:00:00.000Z',
  };

  it('keeps the authoritative ask snapshot and forwards it (including null)', async () => {
    const h = harness();
    const connection = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    h.spawns[0]!.child.notify('mica/ask/updated', { threadId: 'session-1', ask: askSnapshot });
    expect(connection.ask).toEqual(askSnapshot);
    expect(h.events.at(-1)?.event).toEqual({ type: 'ask.updated', ask: askSnapshot });

    h.spawns[0]!.child.notify('mica/ask/updated', { threadId: 'session-1', ask: null });
    expect(connection.ask).toBeNull();
    expect(h.events.at(-1)?.event).toEqual({ type: 'ask.updated', ask: null });
  });

  it('answers with the exact wire payload the host expects', async () => {
    const h = harness();
    const connection = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    h.spawns[0]!.child.notify('mica/ask/updated', { threadId: 'session-1', ask: askSnapshot });
    const result = await h.pool.answer(connection, { askId: 'ask_1', optionIds: ['b'], custom: '顺便加日志' });
    expect(result).toEqual({ ok: true });
    expect(h.server.paramsFor('mica/ask/answer')).toEqual({
      askId: 'ask_1',
      optionIds: ['b'],
      custom: '顺便加日志',
    });
  });

  it('passes a cancelled answer through and never invents an option', async () => {
    const h = harness();
    const connection = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    h.spawns[0]!.child.notify('mica/ask/updated', { threadId: 'session-1', ask: askSnapshot });
    await h.pool.answer(connection, { askId: 'ask_1', cancelled: true });
    expect(h.server.paramsFor('mica/ask/answer')).toEqual({ askId: 'ask_1', optionIds: [], cancelled: true });
  });

  it('does not pretend to answer when nothing is pending or the id is stale', async () => {
    const h = harness();
    const connection = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    expect(await h.pool.answer(connection, { askId: 'ask_1' })).toEqual({
      ok: false,
      error: '这条会话现在没有在等回答的问题',
    });
    h.spawns[0]!.child.notify('mica/ask/updated', { threadId: 'session-1', ask: askSnapshot });
    expect(await h.pool.answer(connection, { askId: 'ask_other' })).toEqual({
      ok: false,
      error: '回答的不是当前这个问题',
    });
    expect(h.server.methods()).not.toContain('mica/ask/answer');
  });

  it('reports the host verdict when the question already expired', async () => {
    const h = harness();
    h.server.answerResult = { ok: false, error: '这个问题已经不需要回答了' };
    const connection = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    h.spawns[0]!.child.notify('mica/ask/updated', { threadId: 'session-1', ask: askSnapshot });
    expect(await h.pool.answer(connection, { askId: 'ask_1', optionIds: ['a'] })).toEqual({
      ok: false,
      error: '这个问题已经不需要回答了',
    });
  });

  it('maps editing to the protocol `active` flag and remembers the pause', async () => {
    const h = harness();
    const connection = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    h.spawns[0]!.child.notify('mica/ask/updated', { threadId: 'session-1', ask: askSnapshot });
    expect(await h.pool.activity(connection, { askId: 'ask_1', editing: true })).toEqual({ ok: true });
    expect(h.server.paramsFor('mica/ask/activity')).toEqual({ askId: 'ask_1', active: true });
    expect(connection.askPausedAskId).toBe('ask_1');

    await h.pool.activity(connection, { askId: 'ask_1', editing: false });
    expect(h.server.paramsFor('mica/ask/activity')).toEqual({ askId: 'ask_1', active: false });
    expect(connection.askPausedAskId).toBeNull();
  });

  it('releases a pause left behind by a disconnected controller on re-open', async () => {
    const h = harness();
    const connection = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    h.spawns[0]!.child.notify('mica/ask/updated', { threadId: 'session-1', ask: askSnapshot });
    await h.pool.activity(connection, { askId: 'ask_1', editing: true });

    // 控制端断了（没来得及发 editing:false），重连按同一个 conversationId 进来。
    const reconnected = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    expect(reconnected).toBe(connection);
    expect(connection.askPausedAskId).toBeNull();
    expect(h.server.paramsFor('mica/ask/activity')).toEqual({ askId: 'ask_1', active: false });
    // 重连快照：问题还在，控制端照着 connection.ask 重画即可。
    expect(connection.ask?.id).toBe('ask_1');
  });

  it('releases the pause when the turn is interrupted', async () => {
    const h = harness();
    const connection = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    await h.pool.send(connection, '跑一会儿');
    h.spawns[0]!.child.notify('mica/ask/updated', { threadId: 'session-1', ask: askSnapshot });
    await h.pool.activity(connection, { askId: 'ask_1', editing: true });
    await h.pool.interrupt(connection);
    expect(connection.askPausedAskId).toBeNull();
    expect(h.server.paramsFor('mica/ask/activity')).toEqual({ askId: 'ask_1', active: false });
  });
});

describe('remote host text projection', () => {
  it('coalesces deltas into one throttled event carrying itemId and the full text', async () => {
    const h = harness({ streamIntervalMs: 250 });
    const connection = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    await h.pool.send(connection, '写一段');
    const child = h.spawns[0]!.child;
    child.notify('item/started', { turnId: 'turn-1', item: { id: 'turn-1-agent', type: 'agentMessage', text: '' } });
    child.notify('item/agentMessage/delta', { turnId: 'turn-1', itemId: 'turn-1-agent', delta: '你' });
    child.notify('item/agentMessage/delta', { turnId: 'turn-1', itemId: 'turn-1-agent', delta: '好' });
    expect(h.events.filter((entry) => entry.event.type === 'text.delta')).toHaveLength(0);

    await vi.waitFor(() => {
      expect(h.events.filter((entry) => entry.event.type === 'text.delta')).toHaveLength(1);
    });
    expect(h.events.at(-1)?.event).toEqual({
      type: 'text.delta',
      turnId: 'turn-1',
      itemId: 'turn-1-agent',
      delta: '你好',
      text: '你好',
    });
    expect(connection.text).toBe('你好');
    expect(connection.textItemId).toBe('turn-1-agent');
  });

  it('starts a new item after a tool call instead of appending to the previous message', async () => {
    const h = harness({ streamIntervalMs: 0 });
    const connection = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    await h.pool.send(connection, '先查再答');
    const child = h.spawns[0]!.child;
    child.notify('item/agentMessage/delta', { turnId: 'turn-1', itemId: 'turn-1-agent-1', delta: '我查一下' });
    child.notify('item/started', { turnId: 'turn-1', item: { id: 'turn-1-cmd', type: 'commandExecution' } });
    child.notify('item/agentMessage/delta', { turnId: 'turn-1', itemId: 'turn-1-agent-2', delta: '查完了' });

    const deltas = h.events.filter((entry) => entry.event.type === 'text.delta').map((entry) => entry.event);
    expect(deltas.map((event) => [event.itemId, event.text])).toEqual([
      ['turn-1-agent-1', '我查一下'],
      ['turn-1-agent-2', '查完了'],
    ]);
    expect(connection.text).toBe('查完了');
  });

  it('flushes the tail before turn/completed so the last words are not dropped', async () => {
    const h = harness({ streamIntervalMs: 10_000 });
    const connection = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    await h.pool.send(connection, '写一段');
    const child = h.spawns[0]!.child;
    child.notify('item/agentMessage/delta', { turnId: 'turn-1', itemId: 'turn-1-agent', delta: '完成' });
    child.notify('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
    const types = h.events.map((entry) => entry.event.type);
    expect(types.indexOf('text.delta')).toBeGreaterThanOrEqual(0);
    expect(types.indexOf('text.delta')).toBeLessThan(types.indexOf('turn.completed'));
    expect(connection.text).toBe('完成');
  });

  it('rolls back the withdrawn text on a retry, keyed by itemId', async () => {
    const h = harness({ streamIntervalMs: 0 });
    const connection = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    await h.pool.send(connection, '写一段');
    const child = h.spawns[0]!.child;
    // 撤回另一条消息：不动我们正在累积的这一条。
    child.notify('item/agentMessage/delta', { turnId: 'turn-1', itemId: 'turn-1-agent', delta: '先试试' });
    child.notify('mica/agentMessage/textRollback', { turnId: 'turn-1', itemId: 'other', length: 2 });
    expect(connection.text).toBe('先试试');
    child.notify('mica/agentMessage/textRollback', { turnId: 'turn-1', itemId: 'turn-1-agent', length: 2 });
    expect(connection.text).toBe('先');
    expect(h.events.at(-1)?.event).toEqual({
      type: 'text.rollback',
      turnId: 'turn-1',
      itemId: 'turn-1-agent',
      length: 2,
      text: '先',
    });
  });

  it('takes the completed item text as authoritative', async () => {
    const h = harness({ streamIntervalMs: 0 });
    const connection = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    await h.pool.send(connection, '写一段');
    const child = h.spawns[0]!.child;
    child.notify('item/agentMessage/delta', { turnId: 'turn-1', itemId: 'turn-1-agent', delta: '半句' });
    child.notify('item/completed', {
      turnId: 'turn-1',
      item: { id: 'turn-1-agent', type: 'agentMessage', text: '半句，加完整的一句' },
    });
    expect(connection.text).toBe('半句，加完整的一句');
    expect(connection.textItemId).toBe('turn-1-agent');
  });

  it('survives a multi-byte character split across stdout chunks', async () => {
    const h = harness({ streamIntervalMs: 0 });
    const connection = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    await h.pool.send(connection, '写中文');
    const child = h.spawns[0]!.child;
    const line = `${JSON.stringify({
      method: 'item/agentMessage/delta',
      params: { turnId: 'turn-1', itemId: 'turn-1-agent', delta: '你好' },
    })}\n`;
    const bytes = Buffer.from(line, 'utf8');
    // 切在「你」的三个字节中间：逐块 toString 会把它变成 Replacement Character。
    const cut = bytes.indexOf(Buffer.from('你', 'utf8')) + 1;
    child.raw(bytes.subarray(0, cut));
    child.raw(bytes.subarray(cut));
    expect(connection.text).toBe('你好');
    expect(h.events.at(-1)?.event).toMatchObject({ type: 'text.delta', delta: '你好', text: '你好' });
  });
});

describe('remote host process lifecycle', () => {
  it('fails in-flight requests and reports the stderr tail when the host exits', async () => {
    const h = harness();
    const connection = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    h.server.silent.add('turn/start');
    const sending = h.pool.send(connection, '跑一会儿');
    const assertion = expect(sending).rejects.toThrow(/会话宿主已退出/);
    h.spawns[0]!.child.writeStderr('boom: provider not configured\n');
    h.spawns[0]!.child.exit(1);
    await assertion;
    expect(h.closes).toHaveLength(1);
    expect(h.closes[0]!.reason).toContain('provider not configured');
    expect(connection.closed).toBe(true);
    await expect(h.pool.send(connection, '还在吗')).rejects.toThrow(/会话宿主已关闭/);
  });

  it('escalates to SIGKILL when the host ignores SIGTERM', async () => {
    const h = harness();
    await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    h.spawns[0]!.child.hangOnKill = true;
    vi.useFakeTimers();
    h.pool.close('conv-1');
    expect(h.spawns[0]!.child.killed).toEqual(['SIGTERM']);
    vi.advanceTimersByTime(3_100);
    expect(h.spawns[0]!.child.killed).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('closes by conversationId and forgets the connection', async () => {
    const h = harness();
    const connection = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    h.pool.close('conv-1');
    expect(connection.closed).toBe(true);
    expect(h.pool.size).toBe(0);
    expect(h.pool.get('conv-1')).toBeNull();
    expect(h.spawns[0]!.child.killed).toContain('SIGTERM');
  });

  it('reaps a process that was shut down in the middle of its handshake', async () => {
    const h = harness();
    h.server.silent.add('initialize');
    const opening = h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    // 握手还挂在那儿时被关掉（插件被停用、控制端断开）：握完之后不能再把它塞回池子里。
    h.pool.close('conv-1');
    h.spawns[0]!.child.stdout.emit('data', Buffer.from(`${JSON.stringify({ id: 1, result: {} })}\n`));
    await expect(opening).rejects.toThrow(/握手过程中被关闭/);
    expect(h.pool.size).toBe(0);
    expect(h.spawns[0]!.child.killed).toContain('SIGTERM');
  });

  it('reaps idle conversations but keeps busy ones and ones waiting for an answer', async () => {
    const h = harness({ idleMs: 1_000 });
    const busy = await h.pool.open({ cwd: h.workDir, conversationId: 'busy' });
    const waiting = await h.pool.open({ cwd: h.workDir, conversationId: 'waiting' });
    const idle = await h.pool.open({ cwd: h.workDir, conversationId: 'idle' });
    await h.pool.send(busy, '跑一会儿');
    h.spawns[1]!.child.notify('mica/ask/updated', {
      threadId: waiting.sessionId,
      ask: { id: 'ask_1', title: '选', options: [], summary: '等你选' },
    });
    h.pool.reapIdle(Date.now() + 5_000);
    expect(h.pool.get('busy')).toBe(busy);
    expect(h.pool.get('waiting')).toBe(waiting);
    expect(h.pool.get('idle')).toBeNull();
    expect(idle.closed).toBe(true);
  });

  it('disposes every connection', async () => {
    const h = harness();
    const a = await h.pool.open({ cwd: h.workDir, conversationId: 'a' });
    const b = await h.pool.open({ cwd: h.workDir, conversationId: 'b' });
    h.pool.disposeAll();
    expect(h.pool.size).toBe(0);
    expect(a.closed).toBe(true);
    expect(b.closed).toBe(true);
    expect(h.spawns).toHaveLength(2);
    for (const spawn of h.spawns) expect(spawn.child.killed).toContain('SIGTERM');
  });
});

describe('remote host session history', () => {
  it('projects a plug-in submitted turn and a maintenance window', () => {
    expect(projectNotification('mica/turn/input', { threadId: 's', turnId: 'turn-9', text: '继续' })).toEqual([
      { type: 'turn.input', text: '继续' },
    ]);
    // 空文本不产生用户行。
    expect(projectNotification('mica/turn/input', { text: '' })).toEqual([]);
    expect(
      projectNotification('mica/host/maintenance', { threadId: 's', active: true, reason: 'compaction', label: '压缩' }),
    ).toEqual([{ type: 'maintenance', active: true, label: '压缩' }]);
    // 收尾只带原因，没有 label（宿主不再重复窗口名）。
    expect(projectNotification('mica/host/maintenance', { active: false, reason: 'compaction' })).toEqual([
      { type: 'maintenance', active: false, label: undefined },
    ]);
    expect(projectNotification('mica/host/maintenance', { reason: 'compaction' })).toEqual([]);
  });

  it('projects a replaced history as history.replaced with the thread id', () => {
    expect(projectNotification('mica/sessionHistory/replaced', { threadId: 'session-1' })).toEqual([
      { type: 'history.replaced', threadId: 'session-1' },
    ]);
    // 没有 threadId 也要转发：事件本身说明「手上的记录过期了」。
    expect(projectNotification('mica/sessionHistory/replaced', {})).toEqual([
      { type: 'history.replaced', threadId: undefined },
    ]);
  });

  it('forwards the notification to the controller so it can reload the session', async () => {
    const h = harness();
    const connection = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    h.spawns[0]!.child.notify('mica/sessionHistory/replaced', { threadId: connection.sessionId });
    expect(h.events.at(-1)?.event).toEqual({ type: 'history.replaced', threadId: 'session-1' });
  });

  it('keeps projecting turns the host started on its own (plug-in handoff)', async () => {
    const h = harness();
    const connection = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    const child = h.spawns[0]!.child;
    // 插件提交的交接轮次不经过我们的 turn/start：宿主自己推 started / completed。
    child.notify('turn/started', { turn: { id: 'turn-auto', status: 'inProgress' } });
    expect(connection.activeTurnId).toBe('turn-auto');
    child.notify('mica/sessionHistory/replaced', { threadId: connection.sessionId });
    child.notify('turn/completed', { turn: { id: 'turn-auto', status: 'completed' } });
    expect(connection.activeTurnId).toBeNull();

    const types = h.events.map((entry) => entry.event.type);
    expect(types).toContain('turn.started');
    expect(types).toContain('history.replaced');
    expect(types).toContain('turn.completed');
    expect(types.indexOf('history.replaced')).toBeLessThan(types.indexOf('turn.completed'));
  });

  it('drops notifications that name another thread, state included', async () => {
    const h = harness();
    const connection = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    const child = h.spawns[0]!.child;
    const askSnapshot = { id: 'ask_1', title: '选哪个？', options: [] };

    child.notify('mica/turn/input', { threadId: 'other', text: '别人的问题' });
    child.notify('mica/host/maintenance', { threadId: 'other', active: true, label: '压缩' });
    child.notify('mica/ask/updated', { threadId: 'other', ask: askSnapshot });
    child.notify('turn/started', { threadId: 'other', turn: { id: 'turn-x', status: 'inProgress' } });
    child.notify('mica/sessionHistory/replaced', { threadId: 'other' });
    expect(h.events).toEqual([]);
    expect(connection.ask).toBeNull();
    expect(connection.activeTurnId).toBeNull();

    // 本会话的照常进：过滤只针对「别人的 threadId」，不是把这类通知整个关掉。
    child.notify('mica/host/maintenance', { threadId: connection.sessionId, active: true, label: '压缩' });
    expect(h.events.at(-1)?.event).toEqual({ type: 'maintenance', active: true, label: '压缩' });
  });
});

describe('remote host compact', () => {
  it('runs the compact menu action on this very connection', async () => {
    const h = harness();
    const connection = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    const result = await h.pool.compact(connection, 'quick', connection.sessionId);

    expect(h.server.paramsFor('mica/sessionMenu/run')).toEqual({
      threadId: 'session-1',
      pluginId: 'session-compact',
      action: 'quick',
    });
    expect(result).toMatchObject({ ok: true, outcome: 'success', action: 'quick', sessionId: 'session-1' });
    expect(result.message).toBe('快速压缩完成：10K → 约 4K');
  });

  it('accepts only the three declared actions', async () => {
    const h = harness();
    const connection = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    for (const action of ['handoff', 'delete', 'model2', '', null, 'QUICK']) {
      const result = await h.pool.compact(connection, action as any, connection.sessionId);
      expect(result).toMatchObject({ ok: false, outcome: 'declined', code: 'unknown_action' });
    }
    expect(h.server.methods()).not.toContain('mica/sessionMenu/run');
  });

  it('trims the action id the same way the host does', async () => {
    const h = harness();
    const connection = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    expect(await h.pool.compact(connection, ' quick ', connection.sessionId)).toMatchObject({ ok: true });
    expect(h.server.paramsFor('mica/sessionMenu/run')).toMatchObject({ action: 'quick' });
  });

  it('refuses an empty or mismatched session id', async () => {
    const h = harness();
    const connection = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });

    expect(await h.pool.compact(connection, 'quick', '')).toMatchObject({
      ok: false,
      code: 'missing_session',
    });
    expect(await h.pool.compact(connection, 'quick', '   ')).toMatchObject({
      ok: false,
      code: 'missing_session',
    });
    expect(await h.pool.compact(connection, 'quick', 'session-2')).toMatchObject({
      ok: false,
      code: 'session_mismatch',
    });
    expect(await h.pool.compact(connection, 'quick', undefined)).toMatchObject({
      ok: false,
      code: 'missing_session',
    });
    expect(h.server.methods()).not.toContain('mica/sessionMenu/run');
  });

  it('refuses a connection that is not the pool current one', async () => {
    const h = harness();
    const first = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    h.pool.close('conv-1');
    expect(await h.pool.compact(first, 'quick', first.sessionId)).toMatchObject({
      ok: false,
      code: 'unknown_connection',
    });

    // 另一个池子里的同名 conversationId 也不行：压缩必须落在**这条**连接上。
    const other = harness();
    const foreign = await other.pool.open({ cwd: other.workDir, conversationId: 'conv-1' });
    expect(await h.pool.compact(foreign, 'quick', foreign.sessionId)).toMatchObject({
      ok: false,
      code: 'unknown_connection',
    });
  });

  it('reports busy, declined and skipped plugin outcomes as not success', async () => {
    const h = harness();
    const connection = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    for (const [outcome, message] of [
      ['busy', '这条会话正忙，等这一轮结束再压'],
      ['declined', '压缩摘要模型未配置'],
      ['skipped', '没有可清理的工具结果'],
    ] as const) {
      h.server.menuResult = { ok: true, pluginId: 'session-compact', outcome, code: 'x', message };
      const result = await h.pool.compact(connection, 'model', connection.sessionId);
      expect(result).toMatchObject({ ok: false, outcome, message });
    }
  });

  it('treats an unrecognised or shapeless result as unknown instead of success', async () => {
    const h = harness();
    const connection = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });

    h.server.menuResult = { ok: true, outcome: 'applied', message: '压缩了' };
    expect(await h.pool.compact(connection, 'quick', connection.sessionId)).toMatchObject({
      ok: false,
      outcome: 'unknown',
      code: 'unknown_outcome',
    });

    // 宿主只说「做完了」而没有 ok：形状不认识，不能当成功。
    h.server.menuResult = { message: '做完了' };
    expect(await h.pool.compact(connection, 'quick', connection.sessionId)).toMatchObject({
      ok: false,
      outcome: 'unknown',
      code: 'unknown_result',
    });

    // 旧/无效宿主只回 ok:true 和一句「做完了」（没有 outcome）：不按消息文本猜成功。
    h.server.menuResult = { ok: true, pluginId: 'session-compact', message: '做完了' };
    const legacy = await h.pool.compact(connection, 'quick', connection.sessionId);
    expect(legacy).toMatchObject({ ok: false, outcome: 'unknown', code: 'unknown_outcome' });
    expect(legacy.message).toMatch(/没有回报 outcome/);
  });

  it('surfaces a host refusal as a failed action with its reason', async () => {
    const h = harness();
    const connection = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    h.server.menuResult = 'error';
    const result = await h.pool.compact(connection, 'quick', connection.sessionId);
    expect(result).toMatchObject({ ok: false, outcome: 'error', code: 'menu_failed' });
    expect(result.message).toContain('插件菜单动作不可用');
  });

  it('reports a timeout as an unknown result and never re-sends it', async () => {
    const h = harness({ menuTimeoutMs: 5 });
    const connection = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    h.server.silent.add('mica/sessionMenu/run');
    const result = await h.pool.compact(connection, 'model', connection.sessionId);
    expect(result).toMatchObject({ ok: false, outcome: 'unknown', code: 'timeout' });
    expect(result.message).toMatch(/结果未知/);
    expect(h.server.methods().filter((method) => method === 'mica/sessionMenu/run')).toHaveLength(1);
    // 超时之后这条连接还能继续用（压缩也许已经做完了，下一次点会重新判断）。
    expect(connection.menuAction).toBeNull();
  });

  it('refuses a second compaction while one is still running', async () => {
    const h = harness();
    const connection = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    h.server.holdMenu = true;
    const first = h.pool.compact(connection, 'model', connection.sessionId);
    expect(h.server.methods()).toContain('mica/sessionMenu/run');

    const second = await h.pool.compact(connection, 'quick', connection.sessionId);
    expect(second).toMatchObject({ ok: false, outcome: 'busy', code: 'session_busy' });

    h.server.releaseMenu();
    expect(await first).toMatchObject({ ok: true });
    expect(h.server.methods().filter((method) => method === 'mica/sessionMenu/run')).toHaveLength(1);
    expect(connection.menuAction).toBeNull();
  });

  it('does not reap a host that is in the middle of a long compaction', async () => {
    const h = harness({ idleMs: 1_000 });
    const connection = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    h.server.holdMenu = true;
    const running = h.pool.compact(connection, 'model', connection.sessionId);

    // 压缩发生在轮次之外，既没有 activeTurnId 也没有 ask：只看这两项就会把它收掉。
    h.pool.reapIdle(Date.now() + 10 * 60_000);
    expect(h.pool.get('conv-1')).toBe(connection);
    expect(connection.closed).toBe(false);

    h.server.releaseMenu();
    await running;
    // 压完之后照旧可以按空闲回收。
    h.pool.reapIdle(Date.now() + 10 * 60_000);
    expect(h.pool.get('conv-1')).toBeNull();
  });

  it('cancels the running action and the host on an explicit close', async () => {
    const h = harness();
    const connection = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    h.server.holdMenu = true;
    const running = h.pool.compact(connection, 'model', connection.sessionId);

    h.pool.close('conv-1');
    const result = await running;
    expect(result).toMatchObject({ ok: false, outcome: 'cancelled', code: 'connection_closed' });
    expect(result.message).toMatch(/中断/);
    expect(h.spawns[0]!.child.killed).toContain('SIGTERM');
  });

  it('cancels the running action on disposeAll', async () => {
    const h = harness();
    const connection = await h.pool.open({ cwd: h.workDir, conversationId: 'conv-1' });
    h.server.holdMenu = true;
    const running = h.pool.compact(connection, 'tool-results', connection.sessionId);
    h.pool.disposeAll();
    expect(await running).toMatchObject({ ok: false, outcome: 'cancelled' });
  });
});

describe('remote host commit', () => {
  it('rechecks the saved session location and origin before starting a Git process', async () => {
    const h = harness();
    const sessionId = 'active-menu';
    const options = { sessionId };
    h.writeSession({ id: sessionId, cwd: h.workDir, originMachineId: MACHINE_ID });
    const connection = await h.pool.open({ conversationId: 'pinned', cwd: h.workDir, resumeSessionId: sessionId });
    expect(connection.sessionId).toBe(sessionId);

    h.writeSession({ id: sessionId, cwd: h.otherDir, originMachineId: MACHINE_ID });
    expect(await h.pool.commit(h.workDir, options)).toMatchObject({ ok: false, code: 'session_unavailable' });
    h.writeSession({ id: sessionId, cwd: h.workDir, originMachineId: OTHER_MACHINE_ID });
    expect(await h.pool.commit(h.workDir, options)).toMatchObject({ ok: false, code: 'session_unavailable' });
    rmSync(join(h.sessionsDir, `${sessionId}.json`));
    expect(await h.pool.commit(h.workDir, options)).toMatchObject({ ok: false, code: 'session_unavailable' });
    expect(h.commitSpawns).toHaveLength(0);

    h.writeSession({ id: sessionId, cwd: h.otherDir, originMachineId: MACHINE_ID });
    const correct = h.pool.commit(h.otherDir, options);
    expect(h.commitSpawns[0]!.options.cwd).toBe(h.otherDir);
    h.commitSpawns[0]!.child.finish({ ok: true, commitHash: 'abc1234', pushed: false });
    expect(await correct).toMatchObject({ ok: true, commitHash: 'abc1234' });
  });

  it('runs the fixed commit argv through this machine runtime without a shell', async () => {
    const h = harness({ env: { PATH: '/usr/bin', MICA_PLUGIN_DESKTOP_HOST: '1' } });
    const running = h.pool.commit(h.workDir);
    expect(h.commitSpawns).toHaveLength(1);
    expect(h.commitSpawns[0]!.command).toBe('/opt/mica/bin/mica');
    expect(h.commitSpawns[0]!.args).toEqual(['commit', '--format', 'json', '--dir', h.workDir]);
    expect(h.commitSpawns[0]!.options.shell).toBe(false);
    expect(h.commitSpawns[0]!.options.cwd).toBe(h.workDir);
    // 提交流程保留这台机器原来的环境：插件名单、模型与 push 配置都在里面。
    expect(h.commitSpawns[0]!.options.env.MICA_PLUGIN_DESKTOP_HOST).toBe('1');

    h.commitSpawns[0]!.child.finish(
      // 真实 CLI 的摊平形状（无外层 data）：提交插件 data + 插件给的那句 message。
      {
        ok: true,
        commitHash: 'abc1234',
        subject: 'feat: 做点什么 ✨',
        commitMessage: 'feat: 做点什么 ✨',
        pushed: true,
        message: '已提交并推送 `abc1234`  feat: 做点什么 ✨',
      },
      { notice: 'commit: 正在分析 git 变化...' },
    );
    const result = await running;
    expect(result).toMatchObject({ ok: true, outcome: 'success', commitHash: 'abc1234', pushed: true });
    expect(result.message).toContain('abc1234');
    expect(result.message).toContain('推送');
  });

  it('says the commit was not pushed when push is disabled', async () => {
    const h = harness();
    const running = h.pool.commit(h.workDir);
    h.commitSpawns[0]!.child.finish({
      ok: true,
      commitHash: 'abc1234',
      subject: 'chore: 更新配置 🔧',
      pushed: false,
    });
    const result = await running;
    expect(result).toMatchObject({ ok: true, pushed: false, commitHash: 'abc1234' });
    expect(result.message).toContain('abc1234');
    expect(result.message).toContain('未推送');
  });

  it('keeps the committed hash when only the push failed', async () => {
    const h = harness();
    const running = h.pool.commit(h.workDir);
    h.commitSpawns[0]!.child.finish({
      ok: false,
      code: 'push_failed',
      commitHash: 'def5678',
      subject: 'fix: 修一下 🐛',
      commitMessage: 'fix: 修一下 🐛',
      pushed: false,
      error: 'remote rejected the push',
    });
    const result = await running;
    expect(result).toMatchObject({
      ok: false,
      outcome: 'error',
      code: 'push_failed',
      commitHash: 'def5678',
      pushed: false,
    });
    expect(result.message).toContain('def5678');
    expect(result.message).toContain('推送失败');
  });

  it('maps an empty worktree to skipped rather than a retryable error', async () => {
    const h = harness();
    const running = h.pool.commit(h.workDir);
    h.commitSpawns[0]!.child.finish({ ok: false, code: 'nothing_to_commit', error: '没有可提交的变化' });
    expect(await running).toMatchObject({ ok: false, outcome: 'skipped', code: 'nothing_to_commit' });
  });

  it('never reports success when the result line is missing or unreadable', async () => {
    const h = harness();
    const running = h.pool.commit(h.workDir);
    h.commitSpawns[0]!.child.writeStdout('commit: 正在生成提交信息...\n');
    h.commitSpawns[0]!.child.writeStderr('provider not configured\n');
    h.commitSpawns[0]!.child.exit(0);
    const result = await running;
    // 退出码是 0 也不行：没有结果行就什么都不知道。
    expect(result).toMatchObject({ ok: false, outcome: 'unknown', code: 'unknown_result' });
    expect(result.message).toContain('git log');
    expect(result.message).toContain('provider not configured');
  });

  it('does not trust a success payload without a commit hash', async () => {
    const h = harness();
    const running = h.pool.commit(h.workDir);
    h.commitSpawns[0]!.child.finish({ ok: true, pushed: true });
    expect(await running).toMatchObject({ ok: false, outcome: 'unknown', code: 'unknown_result' });
  });

  it('refuses a missing or non-directory cwd without spawning', async () => {
    const h = harness();
    expect(await h.pool.commit('')).toMatchObject({ ok: false, code: 'bad_directory' });
    expect(await h.pool.commit(undefined as any)).toMatchObject({ ok: false, code: 'bad_directory' });
    expect(await h.pool.commit(join(h.root, 'nope'))).toMatchObject({ ok: false, code: 'bad_directory' });
    expect(await h.pool.commit(join(h.root, 'machine.json'))).toMatchObject({ ok: false, code: 'bad_directory' });
    expect(h.commitSpawns).toHaveLength(0);
  });

  it('reports a missing runtime instead of spawning anything', async () => {
    const h = harness({ executable: null });
    expect(await h.pool.commit(h.workDir)).toMatchObject({ ok: false, code: 'no_runtime' });
    expect(h.commitSpawns).toHaveLength(0);
  });

  it('bounds the wait and reports an unknown result on timeout', async () => {
    const h = harness({ commitTimeoutMs: 5 });
    const result = await h.pool.commit(h.workDir);
    expect(result).toMatchObject({ ok: false, outcome: 'unknown', code: 'timeout' });
    expect(result.message).toMatch(/结果未知/);
    expect(h.commitSpawns[0]!.child.killed).toContain('SIGTERM');
  });

  it('escalates to SIGKILL when the commit child ignores SIGTERM', async () => {
    const h = harness();
    vi.useFakeTimers();
    const controller = new AbortController();
    const running = h.pool.commit(h.workDir, { signal: controller.signal });
    const child = h.commitSpawns[0]!.child;
    child.hangOnKill = true;
    // 结果先报出去（结果未知），SIGKILL 兜底仍要活到进程真的退出。
    controller.abort();
    expect(await running).toMatchObject({ ok: false, code: 'aborted' });
    expect(child.killed).toEqual(['SIGTERM']);
    await vi.advanceTimersByTimeAsync(3_100);
    expect(child.killed).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('decodes a Chinese result split across stdout chunks', async () => {
    const h = harness();
    const running = h.pool.commit(h.workDir);
    const child = h.commitSpawns[0]!.child;
    const line = `${JSON.stringify({
      ok: true,
      commitHash: 'abc1234',
      subject: 'feat: 做点什么 ✨',
      pushed: false,
    })}\n`;
    const bytes = Buffer.from(line, 'utf8');
    // 切在「做」的三个字节中间：逐块 toString 会把它变成 Replacement Character。
    const cut = bytes.indexOf(Buffer.from('做', 'utf8')) + 1;
    child.raw(bytes.subarray(0, cut));
    child.raw(bytes.subarray(cut));
    child.exit(0);
    const result = await running;
    expect(result).toMatchObject({ ok: true, commitHash: 'abc1234', subject: 'feat: 做点什么 ✨' });
    expect(result.message).toContain('做点什么');
  });

  it('stops the child and tells the truth when the caller aborts', async () => {
    const h = harness();
    const controller = new AbortController();
    const running = h.pool.commit(h.workDir, { signal: controller.signal });
    controller.abort();
    const result = await running;
    expect(result).toMatchObject({ ok: false, outcome: 'cancelled', code: 'aborted' });
    expect(h.commitSpawns[0]!.child.killed).toContain('SIGTERM');
    expect(h.commitSpawns[0]!.child.killed).toHaveLength(1);

    const h2 = harness();
    const already = new AbortController();
    already.abort();
    expect(await h2.pool.commit(h2.workDir, { signal: already.signal })).toMatchObject({
      ok: false,
      code: 'aborted',
    });
    expect(h2.commitSpawns).toHaveLength(0);
  });
});

describe('readCommitPayload', () => {
  it('picks the last JSON line with a boolean ok and ignores progress output', () => {
    expect(
      readCommitPayload(
        ['commit: 正在分析 git 变化...', '{"ok":true,"commitHash":"abc","pushed":false}', ''].join('\n'),
      ),
    ).toEqual({ ok: true, commitHash: 'abc', pushed: false });
    expect(readCommitPayload('{"ok":false,"code":"x"}\ncommit: 收尾\n')).toEqual({ ok: false, code: 'x' });
    expect(readCommitPayload('not json\n{"ok":"yes"}\n')).toBeNull();
    expect(readCommitPayload('')).toBeNull();
  });
});
