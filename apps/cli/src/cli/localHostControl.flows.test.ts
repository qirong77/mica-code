import { localCliEnv, seedLocalSettings } from './testSettings.js';
import { describe, expect, it } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  connectLocalHostControl,
  localHostControlPath,
  micaSession,
} from '@packages/mica-session/index.js';
import { localSessionDatabasePath } from '@packages/mica-session/localSqliteStore.js';

/**
 * 本机会话宿主控制通道（`mica/host/attach`）。
 *
 * 真实起一个 `mica app-server` 子进程（与 subagent 派出的子会话、终端里起的宿主同一种
 * 进程），起一轮后用另一条连接连上它的控制 socket：
 * - `mica/host/attach` 拿到这一轮的运行状态与通知重放（`turn/started`、已流出的正文增量）；
 * - 从控制连接发 `turn/steer` 也能排队（`mica/queue/queued` 广播给所有客户端）；
 * - 通知广播到 stdio 主客户端与控制连接两边；
 * - 轮次（含排队的那一轮）跑完、executor 空闲后控制 socket 收起，再连接失败。
 */

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = join(TEST_DIR, '..', '..', '..', '..');
const bunAvailable =
  process.env.MICA_BIN || spawnSync('bun', ['--version'], { stdio: 'ignore' }).status === 0;
const suite = bunAvailable && process.platform !== 'win32' ? describe : describe.skip;

type HostMessage = {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { message?: string };
};

type Host = {
  child: ChildProcess;
  home: string;
  lines: HostMessage[];
  waiters: Array<{ predicate: (m: HostMessage) => boolean; resolve: (m: HostMessage) => void }>;
  stderr: string;
  closePromise: Promise<unknown>;
};

type GatedProvider = {
  server: Server;
  requests: Array<{ input: unknown[] }>;
  /** 放行第一轮的收尾输出（此前只流出前半段，让轮次停在「正在跑」的状态）。 */
  releaseFirst: () => void;
};

function createGatedProvider(): GatedProvider {
  const requests: Array<{ input: unknown[] }> = [];
  let releaseFirst: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const server: Server = createServer((req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(404).end();
      return;
    }
    let body = '';
    req.on('data', (chunk) => (body += chunk.toString()));
    req.on('end', () => {
      let parsed: { input?: unknown[] } = {};
      try {
        parsed = JSON.parse(body);
      } catch {
        // 保持默认
      }
      const index = requests.length;
      requests.push({ input: parsed.input ?? [] });
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const emit = (event: Record<string, unknown>) => res.write(`data: ${JSON.stringify(event)}\n\n`);
      emit({ type: 'response.created', response: { id: `resp_${index}`, object: 'response' } });
      emit({
        type: 'response.output_item.added',
        output_index: 0,
        item: { id: `msg_${index}`, type: 'message', role: 'assistant', content: [] },
      });
      const finish = (first: string, second: string) => {
        emit({
          type: 'response.output_text.delta',
          item_id: `msg_${index}`,
          output_index: 0,
          content_index: 0,
          delta: first,
        });
        emit({
          type: 'response.output_item.done',
          output_index: 0,
          item: {
            id: `msg_${index}`,
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: `${first}${second}` }],
          },
        });
        emit({
          type: 'response.completed',
          response: {
            id: `resp_${index}`,
            object: 'response',
            status: 'completed',
            output: [],
            usage: { input_tokens: 10, output_tokens: 5, input_tokens_details: { cached_tokens: 0 } },
          },
        });
        res.end();
      };
      if (index === 0) {
        // 第一轮：先流出「前半段」，然后停在 gate 上，等测试附着并排队后再收尾。
        const emitDone = () => {
          emit({
            type: 'response.output_text.delta',
            item_id: `msg_${index}`,
            output_index: 0,
            content_index: 0,
            delta: '后半段',
          });
          emit({
            type: 'response.output_item.done',
            output_index: 0,
            item: {
              id: `msg_${index}`,
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: '前半段后半段' }],
            },
          });
          emit({
            type: 'response.completed',
            response: {
              id: `resp_${index}`,
              object: 'response',
              status: 'completed',
              output: [],
              usage: { input_tokens: 10, output_tokens: 5, input_tokens_details: { cached_tokens: 0 } },
            },
          });
          res.end();
        };
        emit({
          type: 'response.output_text.delta',
          item_id: `msg_${index}`,
          output_index: 0,
          content_index: 0,
          delta: '前半段',
        });
        void gate.then(emitDone);
      } else {
        finish('第二轮', '完成');
      }
    });
  });
  return { server, requests, releaseFirst };
}

function makeHome(tag: string, baseUrl: string): string {
  // Unix socket 的 sun_path 上限是 104 字节：macOS 的 os.tmpdir() 很长，加上
  // `live/hosts/<key>-<nonce>` 会超过上限，控制 socket 发布不出来。统一用短路径。
  const home = join('/tmp', `mlc-${process.pid}-${tag}`);
  rmSync(home, { recursive: true, force: true });
  mkdirSync(home, { recursive: true });
  // 自动起标题插件会在首轮前再发一次模型请求，测试里的可控 mock provider
  // 只接受「用户这一轮」的请求，所以停用它。
  writeFileSync(
    join(home, 'plugins-state.json'),
    JSON.stringify({ disabled: ['session-rename'], enabled: [] }, null, 2),
  );
  seedLocalSettings(home, {
    config: {
      providers: [
        {
          id: 'mock',
          name: 'Mock',
          protocol: 'openai_responses',
          api_base: baseUrl,
          api_key: 'test-key',
          models: ['mock-chat'],
          effortLevels: ['low', 'medium', 'high'],
        },
      ],
    },
  });
  return home;
}

function seedThread(home: string, id: string, name: string): void {
  const dir = join(home, 'threads', id);
  mkdirSync(join(dir, 'records'), { recursive: true });
  writeFileSync(
    join(dir, 'thread.md'),
    `# ${name}\n\n## 目标\n处理 @我的消息，必要时派发后续任务。\n\n## 约束与验证\n- 记录处理结果\n`,
  );
  writeFileSync(
    join(dir, 'meta.json'),
    JSON.stringify(
      {
        version: 1,
        id,
        name,
        createdAt: '2026-12-18T09:25:00.000Z',
        updatedAt: new Date().toISOString(),
        recordCount: 0,
      },
      null,
      2,
    ),
  );
}


/**
 * 本测试进程与子宿主必须用同一个 MICA_HOME / 存储目标算控制 socket 的 key：
 * 子宿主由 localCliEnv 隔离，测试进程里的 localHostControlPath / connectLocalHostControl
 * 却读 process.env，所以这里临时切到同一个隔离目录并恢复。
 */
function isolateControlEnv(home: string): () => void {
  const keys = ['MICA_HOME', 'MICA_SESSION_SERVICE_URL', 'MICA_SESSION_SERVICE_TOKEN'] as const;
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.MICA_HOME = home;
  delete process.env.MICA_SESSION_SERVICE_URL;
  delete process.env.MICA_SESSION_SERVICE_TOKEN;
  return () => {
    for (const key of keys) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

function spawnHost(home: string, extraArgs: string[] = []): Host {
  const cwd = join(home, 'work');
  mkdirSync(cwd, { recursive: true });
  const child = spawn(
    process.env.MICA_BIN ?? 'bun',
    [
      ...(process.env.MICA_BIN ? [] : ['apps/cli/src/index.ts']),
      'app-server',
      '--dir',
      cwd,
      ...extraArgs,
    ],
    {
      cwd: ROOT,
      env: localCliEnv({ MICA_HOME: home }),
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  const host: Host = {
    child,
    home,
    lines: [],
    waiters: [],
    stderr: '',
    closePromise: Promise.resolve(),
  };
  host.closePromise = new Promise((resolve) =>
    child.on('close', (code, signal) => resolve({ code, signal })),
  );
  let buffer = '';
  child.stdout?.on('data', (chunk) => {
    buffer += chunk.toString();
    let index: number;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let message: HostMessage;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      host.lines.push(message);
      for (const waiter of [...host.waiters]) {
        if (waiter.predicate(message)) {
          host.waiters.splice(host.waiters.indexOf(waiter), 1);
          waiter.resolve(message);
        }
      }
    }
  });
  child.stderr?.on('data', (chunk) => (host.stderr += chunk.toString()));
  return host;
}

function waitFor(
  host: Host,
  predicate: (m: HostMessage) => boolean,
  label: string,
  timeoutMs = 25_000,
) {
  const existing = host.lines.find(predicate);
  if (existing) return Promise.resolve(existing);
  return new Promise<HostMessage>((resolve, reject) => {
    const waiter = {
      predicate,
      resolve: (message: HostMessage) => {
        clearTimeout(timer);
        resolve(message);
      },
    };
    const timer = setTimeout(() => {
      const index = host.waiters.indexOf(waiter);
      if (index >= 0) host.waiters.splice(index, 1);
      reject(
        new Error(
          `timeout waiting for ${label}; received:\n  ${host.lines
            .map((m) => m.method ?? `resp:${m.id}`)
            .join('\n  ')}\nstderr:\n${host.stderr.slice(-1200)}`,
        ),
      );
    }, timeoutMs);
    host.waiters.push(waiter);
  });
}

async function send(
  host: Host,
  id: number,
  method: string,
  params: Record<string, unknown>,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    host.child.stdin!.write(`${JSON.stringify({ id, method, params })}\n`, (error) =>
      error ? reject(error) : resolve(),
    );
  });
}

function waitForLine(
  lines: HostMessage[],
  predicate: (m: HostMessage) => boolean,
  label: string,
  timeoutMs = 25_000,
) {
  return new Promise<HostMessage>((resolve, reject) => {
    const startedAt = Date.now();
    const tick = () => {
      const found = lines.find(predicate);
      if (found) {
        clearInterval(timer);
        resolve(found);
        return;
      }
      if (Date.now() - startedAt > timeoutMs) {
        clearInterval(timer);
        reject(new Error(`timeout waiting for ${label}; received: ${lines.map((m) => m.method ?? `resp:${m.id}`).join(', ')}`));
      }
    };
    const timer = setInterval(tick, 20);
    tick();
  });
}

function waitForCondition(predicate: () => boolean, label: string, timeoutMs = 10_000) {
  return new Promise<void>((resolve, reject) => {
    const startedAt = Date.now();
    const tick = () => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
        return;
      }
      if (Date.now() - startedAt > timeoutMs) {
        clearInterval(timer);
        reject(new Error(`timeout waiting for ${label}`));
      }
    };
    const timer = setInterval(tick, 25);
    tick();
  });
}

suite('本机会话宿主控制通道（mica app-server + mica/host/attach）', () => {
  it(
    'attach 能看到当前轮的重放；从控制连接也能排队；轮次结束后通道收起',
    async () => {
      const provider = createGatedProvider();
      await new Promise<void>((resolve) => provider.server.listen(0, '127.0.0.1', resolve));
      const { port } = provider.server.address() as AddressInfo;
      const home = makeHome('attach', `http://127.0.0.1:${port}/v1`);
      const restoreControlEnv = isolateControlEnv(home);
      const host = spawnHost(home);
      const socketMessages: HostMessage[] = [];
      let socketClosed = false;
      try {
        await waitFor(host, (m) => m.method === 'mica/backgroundTasks/updated' || m.method === 'error', 'host ready');

        const prompt = '看看这个仓库';
        await send(host, 1, 'turn/start', {
          threadId: '',
          input: [{ type: 'text', text: prompt }],
        });
        const started = await waitFor(host, (m) => m.method === 'turn/started', 'turn/started');
        const threadId = String(started.params?.threadId ?? '');
        const turnId = (started.params?.turn as { id?: string })?.id ?? '';
        expect(threadId).toBeTruthy();
        expect(turnId).toBeTruthy();
        // 等前半段真的流出来（stdout 通知），确保 attach 重放里有真实增量。
        await waitFor(
          host,
          (m) =>
            m.method === 'item/agentMessage/delta' &&
            typeof (m.params?.delta as string) === 'string' &&
            (m.params?.delta as string).includes('前半段'),
          'first delta',
        );

        // 控制 socket 只在这一轮在跑的时候存在，路径与标准连接方式一致。
        expect(localHostControlPath(threadId)).toBeTruthy();
        const connection = await connectLocalHostControl(threadId, {
          onLine: (line) => {
            try {
              socketMessages.push(JSON.parse(line) as HostMessage);
            } catch {
              // 忽略非 JSON 行
            }
          },
          onClose: () => {
            socketClosed = true;
          },
        });
        expect(connection).not.toBeNull();

        connection!.send(JSON.stringify({ id: 100, method: 'mica/host/attach', params: {} }));
        const attachResponse = await waitForLine(
          socketMessages,
          (m) => m.id === 100,
          'attach response',
        );
        expect(attachResponse.error).toBeUndefined();
        const snapshot = attachResponse.result as {
          sessionId?: string;
          running?: boolean;
          turnId?: string;
          prompt?: string;
          startedAt?: number;
          replay?: Array<{ method: string; params?: Record<string, unknown> }>;
        };
        expect(snapshot.sessionId).toBe(threadId);
        expect(snapshot.running).toBe(true);
        expect(snapshot.turnId).toBe(turnId);
        expect(snapshot.prompt).toBe(prompt);
        expect(typeof snapshot.startedAt).toBe('number');
        const replay = snapshot.replay ?? [];
        const replayIndex = (method: string) => replay.findIndex((entry) => entry.method === method);
        expect(replayIndex('turn/started')).toBeGreaterThanOrEqual(0);
        const deltaEntry = replay.find((entry) => entry.method === 'item/agentMessage/delta');
        expect(String(deltaEntry?.params?.delta ?? '')).toContain('前半段');
        // 重放按时间顺序：turn/started 在正文增量之前。
        expect(replayIndex('turn/started')).toBeLessThan(
          replay.findIndex((entry) => entry.method === 'item/agentMessage/delta'),
        );
        // 整值快照（队列）附在末尾：此刻没有排队项。
        const queueSnapshot = [...replay].reverse().find((entry) => entry.method === 'mica/queue/changed');
        expect(queueSnapshot?.params?.pending).toEqual([]);

        // threadId 不匹配的 steer 不能落进当前会话的队列（Codex 协议里的 thread 边界）。
        connection!.send(
          JSON.stringify({
            id: 99,
            method: 'turn/steer',
            params: {
              threadId: 'another-thread',
              expectedTurnId: turnId,
              input: [{ type: 'text', text: '不该被排队' }],
            },
          }),
        );
        const wrongThreadSteer = await waitForLine(socketMessages, (m) => m.id === 99, 'wrong-thread steer response');
        expect(wrongThreadSteer.error).toBeTruthy();
        expect(String(wrongThreadSteer.error?.message ?? '')).toContain('expected active thread id');

        // 从控制连接排队（与桌面走同一条 turn/steer 协议）。
        connection!.send(
          JSON.stringify({
            id: 101,
            method: 'turn/steer',
            params: {
              threadId,
              expectedTurnId: turnId,
              input: [{ type: 'text', text: '插一句' }],
              clientMessageId: 'steer-1',
            },
          }),
        );
        const steerResponse = await waitForLine(socketMessages, (m) => m.id === 101, 'steer response');
        expect(steerResponse.error).toBeUndefined();
        // 排队通知广播到所有客户端：stdio 主客户端和控制连接都能看到。
        await waitFor(
          host,
          (m) => m.method === 'mica/queue/queued' && (m.params?.input as { id?: string } | undefined)?.id === 'steer-1',
          'queued on stdio',
        );
        await waitForLine(
          socketMessages,
          (m) => m.method === 'mica/queue/queued' && (m.params?.input as { id?: string } | undefined)?.id === 'steer-1',
          'queued on control socket',
        );

        // 放行第一轮：收尾通知广播到控制连接；随后排队的输入自动进入第二轮。
        provider.releaseFirst();
        await waitForLine(
          socketMessages,
          (m) => m.method === 'turn/completed' && (m.params?.turn as { id?: string })?.id === turnId,
          'first turn completed on control socket',
        );
        await waitFor(
          host,
          (m) => m.method === 'turn/completed' && (m.params?.turn as { id?: string })?.id === turnId,
          'first turn completed on stdio',
        );
        const secondStarted = await waitForLine(
          socketMessages,
          (m) =>
            m.method === 'turn/started' &&
            (m.params?.turn as { id?: string })?.id !== turnId,
          'second turn started (drained steer input)',
        );
        const secondTurnId = (secondStarted.params?.turn as { id?: string })?.id ?? '';
        expect(secondTurnId).toBeTruthy();
        await waitForLine(
          socketMessages,
          (m) => m.method === 'turn/completed' && (m.params?.turn as { id?: string })?.id === secondTurnId,
          'second turn completed',
        );
        // 模型第二轮真的收到了排队的那句话。
        expect(provider.requests.length).toBeGreaterThanOrEqual(2);
        expect(JSON.stringify(provider.requests[1]?.input ?? [])).toContain('插一句');

        // 轮次全部跑完、executor 空闲：控制 socket 收起，连接关闭，再连失败。
        await waitForCondition(() => localHostControlPath(threadId) === null, 'control socket closed');
        await waitForCondition(() => socketClosed, 'control connection closed');
        await expect(
          connectLocalHostControl(threadId, { onLine: () => {}, onClose: () => {} }, { timeoutMs: 200 }),
        ).resolves.toBeNull();
        expect(host.stderr).not.toContain('hook-failed');
      } finally {
        host.child.kill('SIGKILL');
        await host.closePromise;
        restoreControlEnv();
        rmSync(home, { recursive: true, force: true });
        await new Promise<void>((resolve) => provider.server.close(() => resolve()));
      }
    },
    90_000,
  );

  it(
    '控制连接中断当前轮：校验 turnId、turn/completed 广播到两端；没有排队时 socket 收起',
    async () => {
      const provider = createGatedProvider();
      await new Promise<void>((resolve) => provider.server.listen(0, '127.0.0.1', resolve));
      const { port } = provider.server.address() as AddressInfo;
      const home = makeHome('interrupt', `http://127.0.0.1:${port}/v1`);
      const restoreControlEnv = isolateControlEnv(home);
      const host = spawnHost(home);
      const socketMessages: HostMessage[] = [];
      let socketClosed = false;
      try {
        await waitFor(host, (m) => m.method === 'mica/backgroundTasks/updated' || m.method === 'error', 'host ready');
        await send(host, 1, 'turn/start', {
          threadId: '',
          input: [{ type: 'text', text: '跑一个很长很长不出结果的请求' }],
        });
        const started = await waitFor(host, (m) => m.method === 'turn/started', 'turn/started');
        const threadId = String(started.params?.threadId ?? '');
        const turnId = (started.params?.turn as { id?: string })?.id ?? '';
        expect(threadId).toBeTruthy();
        expect(turnId).toBeTruthy();
        await waitFor(
          host,
          (m) => m.method === 'item/agentMessage/delta' && String(m.params?.delta ?? '').includes('前半段'),
          'first delta',
        );

        const connection = await connectLocalHostControl(threadId, {
          onLine: (line) => {
            try {
              socketMessages.push(JSON.parse(line) as HostMessage);
            } catch {
              // 忽略非 JSON 行
            }
          },
          onClose: () => {
            socketClosed = true;
          },
        });
        expect(connection).not.toBeNull();
        connection!.send(JSON.stringify({ id: 100, method: 'mica/host/attach', params: {} }));
        const attachResponse = await waitForLine(socketMessages, (m) => m.id === 100, 'attach response');
        expect(attachResponse.error).toBeUndefined();

        // Codex 语义：turnId 对不上时不能停掉别人的轮次。
        connection!.send(
          JSON.stringify({
            id: 101,
            method: 'turn/interrupt',
            params: { threadId, turnId: 'wrong-turn-id' },
          }),
        );
        const rejected = await waitForLine(socketMessages, (m) => m.id === 101, 'rejected interrupt');
        expect(rejected.error?.message ?? '').toContain('expected active turn id');
        expect(host.lines.some((m) => m.method === 'turn/completed')).toBe(false);

        // 控制连接发起中断，和主客户端一样收到 turn/completed(interrupted)。
        connection!.send(JSON.stringify({ id: 102, method: 'turn/interrupt', params: { threadId, turnId } }));
        const interrupted = await waitForLine(socketMessages, (m) => m.id === 102, 'interrupt response');
        expect(interrupted.error).toBeUndefined();
        const completedControl = await waitForLine(
          socketMessages,
          (m) => m.method === 'turn/completed' && (m.params?.turn as { id?: string })?.id === turnId,
          'interrupted turn on control socket',
        );
        expect((completedControl.params?.turn as { status?: string })?.status).toBe('interrupted');
        const completedStdio = await waitFor(
          host,
          (m) => m.method === 'turn/completed' && (m.params?.turn as { id?: string })?.id === turnId,
          'interrupted turn on stdio',
        );
        expect((completedStdio.params?.turn as { status?: string })?.status).toBe('interrupted');

        // 没有排队输入：轮次收尾后 executor 空闲，控制通道收起，也没有第二次模型请求。
        await waitForCondition(() => localHostControlPath(threadId) === null, 'control socket closed');
        await waitForCondition(() => socketClosed, 'control connection closed');
        expect(provider.requests).toHaveLength(1);
        expect(host.lines.filter((m) => m.method === 'turn/started')).toHaveLength(1);
        expect(host.stderr).not.toContain('hook-failed');
      } finally {
        host.child.kill('SIGKILL');
        await host.closePromise;
        restoreControlEnv();
        rmSync(home, { recursive: true, force: true });
        provider.server.closeAllConnections?.();
        await new Promise<void>((resolve) => provider.server.close(() => resolve()));
      }
    },
    90_000,
  );

  it(
    '启动参数 --title/--thread/--tag 在 thread/start 时落盘并注入第一轮提示词',
    async () => {
      const provider = createGatedProvider();
      await new Promise<void>((resolve) => provider.server.listen(0, '127.0.0.1', resolve));
      const { port } = provider.server.address() as AddressInfo;
      const home = makeHome('launch-metadata', `http://127.0.0.1:${port}/v1`);
      const restoreControlEnv = isolateControlEnv(home);
      seedThread(home, 'msg-handling', '消息处理');
      const host = spawnHost(home, [
        '--title',
        'D-Chat 消息处理',
        '--thread',
        '消息处理',
        '--tag',
        '待办',
        '--tag',
        '消息处理',
      ]);
      try {
        await waitFor(host, (m) => m.method === 'mica/backgroundTasks/updated' || m.method === 'error', 'host ready');
        // 带 parentSessionId 的 thread/start 会换掉草稿会话 id：启动元数据必须落到新 id 上，
        // 而不是占住草稿、让 parent / thread 绑定对不上。
        await send(host, 1, 'thread/start', {
          threadId: '',
          cwd: join(home, 'work'),
          parentSessionId: 'parent-session-1',
        });
        const started = await waitFor(host, (m) => m.id === 1, 'thread/start response');
        expect(started.error).toBeUndefined();
        const thread = (started.result as { thread?: { id?: string; name?: string } }).thread;
        const sessionId = String(thread?.id ?? '');
        expect(sessionId).toBeTruthy();
        expect(thread?.name).toBe('D-Chat 消息处理');

        const store = new micaSession.SessionStore(localSessionDatabasePath(home));
        const stored = store.load(sessionId);
        expect(stored).toMatchObject({
          title: 'D-Chat 消息处理',
          titleSource: 'manual',
          parentSessionId: 'parent-session-1',
        });
        const binding = (stored?.snapshot.pluginState as Record<string, unknown> | undefined)?.thread as
          | { version?: number; threadId?: string; name?: string; snapshot?: string }
          | undefined;
        expect(binding).toMatchObject({ version: 1, threadId: 'msg-handling', name: '消息处理' });
        expect(binding?.snapshot).toContain('处理 @我的消息');

        const tags = JSON.parse(readFileSync(join(home, 'session-tags.json'), 'utf8')) as {
          options: Array<{ id: string; label: string }>;
          assignments: Record<string, string[]>;
        };
        const created = tags.options.find((option) => option.label === '消息处理');
        expect(created).toBeTruthy();
        expect(tags.options.find((option) => option.id === 'todo')?.label).toBe('待办');
        expect(tags.assignments[sessionId]).toEqual(['todo', created!.id]);

        await send(host, 2, 'turn/start', {
          threadId: sessionId,
          input: [{ type: 'text', text: '处理一下这条消息' }],
        });
        const turnStarted = await waitFor(host, (m) => m.method === 'turn/started', 'turn/started');
        const turnId = (turnStarted.params?.turn as { id?: string })?.id ?? '';
        expect(turnId).toBeTruthy();
        await waitForCondition(() => provider.requests.length > 0, 'provider request');
        expect(JSON.stringify(provider.requests[0]?.input ?? [])).toContain('处理 @我的消息');
        provider.releaseFirst();
        const completed = await waitFor(
          host,
          (m) => m.method === 'turn/completed' && (m.params?.turn as { id?: string })?.id === turnId,
          'turn/completed',
        );
        expect((completed.params?.turn as { status?: string })?.status).toBe('completed');
        expect(host.stderr).not.toContain('hook-failed');
      } finally {
        host.child.kill('SIGKILL');
        await host.closePromise;
        restoreControlEnv();
        rmSync(home, { recursive: true, force: true });
        provider.server.closeAllConnections?.();
        await new Promise<void>((resolve) => provider.server.close(() => resolve()));
      }
    },
    90_000,
  );
});

