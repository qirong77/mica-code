import { localCliEnv, seedLocalSettings } from './testSettings.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  localSessionDatabasePath,
  micaSession,
  type PersistedSession,
} from '@packages/mica-session/index.js';

/**
 * End-to-end tests for `mica compact --prune-only` (headless session compaction).
 *
 * Unlike the full compact flow (which calls the model to summarize), prune-only
 * mode only trims tool arguments, media, and base64 payloads in-place — no
 * provider request is needed. These tests seed the local session database with
 * known content, run `mica compact --prune-only --session <id>`, and verify the
 * persisted result.
 *
 * Runs on every `bun run test` (CI includes bun). MICA_BIN overrides the bun
 * invocation, e.g. point it at a built `dist/mica` binary.
 */
const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = join(TEST_DIR, '..', '..', '..', '..');

const bunAvailable = process.env.MICA_BIN || spawnSync('bun', ['--version'], { stdio: 'ignore' }).status === 0;
const suite = bunAvailable ? describe : describe.skip;

/** A minimal mock provider server. Not actually called by prune-only compact,
 * but the config must point to a valid-looking provider so the AgentRuntime
 * initializes cleanly. */
function createMockProvider() {
  const server: Server = createServer((_req, res) => {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });
  return { server };
}

/** One test's own mock provider (own port) — tests run concurrently
 * (`it.concurrent`), so the config each one writes must not share a `baseUrl`. */
type MockContext = {
  server: Server;
  baseUrl: string;
  homes: string[];
};

const mockContext = new AsyncLocalStorage<MockContext>();

function currentMock(): MockContext {
  const context = mockContext.getStore();
  if (!context) throw new Error('compact flow test ran outside its mock context');
  return context;
}

/** Create a temp MICA_HOME with a config document pointing at the mock provider. */
function makeHome(tag: string): string {
  const home = join(tmpdir(), `mica-compact-flow-${process.pid}-${tag}`);
  rmSync(home, { recursive: true, force: true });
  mkdirSync(home, { recursive: true });
  seedLocalSettings(home, {
    config: {
      providers: [
        {
          id: 'mock',
          name: 'Mock',
          protocol: 'openai_responses',
          api_base: currentMock().baseUrl,
          api_key: 'test-key',
          models: ['mock-chat'],
        },
      ],
    },
  });
  currentMock().homes.push(home);
  return home;
}

/** Run a one-shot `mica <args>` CLI and collect stdout/stderr. */
function runCli(
  args: string[],
  env: Record<string, string>,
  timeoutMs = 30_000,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(
      process.env.MICA_BIN ?? 'bun',
      [...(process.env.MICA_BIN ? [] : ['apps/cli/src/index.ts']), ...args],
      {
        cwd: ROOT,
        env: localCliEnv(env),
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    ) as ChildProcess;
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => (stdout += chunk.toString()));
    child.stderr?.on('data', (chunk) => (stderr += chunk.toString()));
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, timeoutMs);
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: String(error) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/** E2E tests spawn a real child process (boot alone is ~1.5s), so the 5s vitest
 * default is too short.
 *
 * Each test is fully self-contained (own `MICA_HOME`, own mock provider), so
 * they run concurrently and the file's wall clock is a few boot waves instead of
 * one per test. `maxConcurrency` in vitest.config.ts caps how many real `mica`
 * children run at once. */
function itE2E(name: string, fn: () => Promise<void>): void {
  it.concurrent(
    name,
    async () => {
      const context = await startMockContext();
      try {
        await mockContext.run(context, fn);
      } finally {
        await stopMockContext(context);
      }
    },
    60_000,
  );
}

async function startMockContext(): Promise<MockContext> {
  const server = createMockProvider().server;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${port}/v1`, homes: [] };
}

async function stopMockContext(context: MockContext): Promise<void> {
  await new Promise<void>((resolve) => context.server.close(() => resolve()));
  for (const home of context.homes) rmSync(home, { recursive: true, force: true });
}

/** Persist one session through the local data protocol. */
function writeSession(home: string, _sessionId: string, session: Record<string, unknown>): void {
  new micaSession.SessionStore(localSessionDatabasePath(home)).save(session as unknown as PersistedSession);
}

/** Read one session through the local data protocol. */
function readSession(home: string, sessionId: string): Record<string, unknown> {
  const session = new micaSession.SessionStore(localSessionDatabasePath(home)).load(sessionId);
  if (!session) throw new Error(`Missing session ${sessionId}`);
  return session as unknown as Record<string, unknown>;
}

// ── pi 消息夹具 ────────────────────────────────────────────────────────────
// 会话历史只有一种形态：pi-ai 的 `Message[]`。CLI 按 `messageFormat` 拒绝旧 wire
// 历史（那是 evolution 迁移的活），所以这里的夹具必须写成 pi 的形状：工具调用是
// assistant 内容块，工具结果单独成条，思考也是内容块。
const T = Date.parse('2026-01-01T00:00:00.000Z');
const FIXTURE_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
type FixtureBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: 'thinking'; thinking: string; thinkingSignature?: string }
  | { type: 'toolCall'; id: string; name: string; arguments: Record<string, unknown> };

function fixtureUser(content: string | FixtureBlock[]): Record<string, unknown> {
  return { role: 'user', content, timestamp: T };
}

function fixtureAssistant(content: string | FixtureBlock[]): Record<string, unknown> {
  const blocks: FixtureBlock[] = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
  return {
    role: 'assistant',
    content: blocks,
    api: 'openai-responses',
    provider: 'mock',
    model: 'mock-chat',
    usage: FIXTURE_USAGE,
    stopReason: blocks.some((block) => block.type === 'toolCall') ? 'toolUse' : 'stop',
    timestamp: T,
  };
}

function fixtureToolResult(callId: string, toolName: string, text: string): Record<string, unknown> {
  return {
    role: 'toolResult',
    toolCallId: callId,
    toolName,
    content: [{ type: 'text', text }],
    isError: false,
    timestamp: T,
  };
}

/** 快照里除 messages 以外都必须有的字段（含 `messageFormat` 标记）。 */
function fixtureSnapshot(messages: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    providerId: 'mock',
    model: 'mock-chat',
    effort: 'low',
    role: 'default',
    protocol: 'openai_responses',
    messageFormat: 'pi-ai-v1',
    messages,
    conversationMessages: [],
    usageHistory: [],
    lastUsage: undefined,
    ...extra,
  };
}

/** 一条 assistant 消息里的工具调用块（压缩后仍要能找到它）。 */
function toolCallsOf(messages: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return messages.flatMap((message) =>
    Array.isArray(message.content)
      ? (message.content as Array<Record<string, unknown>>).filter((block) => block.type === 'toolCall')
      : [],
  );
}

const SESSION_CWD = join(tmpdir(), `mica-compact-test-work-${process.pid}`);

beforeAll(() => {
  mkdirSync(SESSION_CWD, { recursive: true });
});

afterAll(() => {
  rmSync(SESSION_CWD, { recursive: true, force: true });
});

suite('mica compact --prune-only flows', () => {
  itE2E('--prune-only replaces tool arguments with placeholder and keeps conversation intact', async () => {
    const home = makeHome('prune-args');
    const sessionId = 'test-prune-args';
    const longArguments = JSON.stringify({
      file_path: '/some/long/path/to/file.txt',
      content: `hello world this is a long content that should be pruned during compact ${'x'.repeat(5_000)}`,
    });

    const now = new Date().toISOString();
    writeSession(home, sessionId, {
      version: 1,
      id: sessionId,
      title: 'Prune Args Test',
      createdAt: now,
      updatedAt: now,
      cwd: SESSION_CWD,
      turnState: 'completed',
      revision: 1,
      snapshot: fixtureSnapshot(
        [
          fixtureUser('请创建一个文件'),
          fixtureAssistant([
            { type: 'toolCall', id: 'call_1', name: 'write_file', arguments: JSON.parse(longArguments) },
          ]),
          fixtureToolResult('call_1', 'write_file', '写入成功'),
          fixtureAssistant('已创建文件'),
        ],
        {
          conversationMessages: [
            { role: 'user', content: '请创建一个文件' },
            { role: 'assistant', content: '已创建文件' },
          ],
        },
      ),
    });

    const result = await runCli(['compact', '--prune-only', '--session', sessionId, '--dir', SESSION_CWD], {
      MICA_HOME: home,
    });

    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '{}');
    expect(parsed.ok).toBe(true);

    const after = readSession(home, sessionId);
    const messages = (after.snapshot as Record<string, unknown[]>).messages as Array<Record<string, unknown>>;
    const [call] = toolCallsOf(messages);
    expect(call).toBeTruthy();
    // 工具调用与工具结果必须成对留着，只是参数换成占位符。
    expect(call!.name).toBe('write_file');
    expect(messages.some((message) => message.role === 'toolResult')).toBe(true);

    // The original long arguments must be gone.
    const args = JSON.stringify(call!.arguments);
    expect(args).not.toContain('hello world');
    expect(args).not.toContain('/some/long/path');
    // The placeholder indicates truncation.
    expect(call!.arguments).toMatchObject({ _truncated: true });
  });

  itE2E('compact with --prune-only on a session with < 2 messages returns not_needed', async () => {
    const home = makeHome('prune-short');
    const sessionId = 'test-prune-short';
    const now = new Date().toISOString();

    writeSession(home, sessionId, {
      version: 1,
      id: sessionId,
      title: 'Short Session',
      createdAt: now,
      updatedAt: now,
      cwd: SESSION_CWD,
      turnState: 'completed',
      revision: 1,
      snapshot: fixtureSnapshot([fixtureUser('只有一条消息')], {
        conversationMessages: [{ role: 'user', content: '只有一条消息' }],
      }),
    });

    const result = await runCli(['compact', '--prune-only', '--session', sessionId, '--dir', SESSION_CWD], {
      MICA_HOME: home,
    });

    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '{}');
    expect(parsed.ok).toBe(false);
    expect(parsed.code).toBe('not_needed');
  });

  itE2E('compact --prune-only preserves usageHistory', async () => {
    const home = makeHome('prune-usage');
    const sessionId = 'test-prune-usage';
    const now = new Date().toISOString();
    const usageRecord = {
      provider: 'openai_responses',
      turnId: 1,
      requestIndex: 0,
      messageCount: 4,
      model: 'mock-chat',
      inputTokens: 100,
      cachedInputTokens: 0,
      outputTokens: 50,
      totalTokens: 150,
      paidTokenRate: 1,
    };

    // Include a tool call with long arguments so prune-only actually has
    // something to prune (ensuring ok: true rather than not_needed).
    const longToolArguments = JSON.stringify({
      file_path: '/some/path/to/output.txt',
      content: 'A'.repeat(5000),
    });

    writeSession(home, sessionId, {
      version: 1,
      id: sessionId,
      title: 'Usage Preserve Test',
      createdAt: now,
      updatedAt: now,
      cwd: SESSION_CWD,
      turnState: 'completed',
      revision: 1,
      snapshot: fixtureSnapshot(
        [
          fixtureUser('请创建文件并总结'),
          fixtureAssistant([
            { type: 'toolCall', id: 'call_1', name: 'write_file', arguments: JSON.parse(longToolArguments) },
          ]),
          fixtureToolResult('call_1', 'write_file', '写入成功'),
          fixtureAssistant('已完成操作'),
        ],
        {
          conversationMessages: [
            { role: 'user', content: '请创建文件并总结' },
            { role: 'assistant', content: '已完成操作' },
          ],
          usageHistory: [usageRecord],
          lastUsage: usageRecord,
        },
      ),
    });

    const result = await runCli(['compact', '--prune-only', '--session', sessionId, '--dir', SESSION_CWD], {
      MICA_HOME: home,
    });

    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '{}');
    expect(parsed.ok).toBe(true);

    const after = readSession(home, sessionId);
    const snapshot = after.snapshot as Record<string, unknown>;
    const usageHistory = snapshot.usageHistory as unknown[];
    const lastUsage = snapshot.lastUsage as Record<string, unknown> | undefined;

    // usageHistory must be preserved with the same length and content.
    expect(usageHistory.length).toBe(1);
    expect(usageHistory[0]).toMatchObject({
      provider: 'openai_responses',
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
    });

    // lastUsage must also be preserved.
    expect(lastUsage).toBeTruthy();
    expect(lastUsage).toMatchObject({
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
    });
  });
});

suite('mica compact --tool-results-only flows', () => {
  itE2E('--tool-results-only replaces tool results and keeps conversation, arguments, and count intact', async () => {
    const home = makeHome('tool-results-only');
    const sessionId = 'test-tool-results-only';
    const now = new Date().toISOString();
    writeSession(home, sessionId, {
      version: 1,
      id: sessionId,
      title: 'Tool Results Only Test',
      createdAt: now,
      updatedAt: now,
      cwd: SESSION_CWD,
      turnState: 'completed',
      revision: 1,
      snapshot: fixtureSnapshot(
        [
          fixtureUser('读取文件并总结'),
          fixtureAssistant([
            { type: 'toolCall', id: 'call_1', name: 'read_file', arguments: { file_path: '/tmp/target.txt' } },
          ]),
          fixtureToolResult('call_1', 'read_file', `文件内容 ${'y'.repeat(4_000)}`),
          fixtureAssistant('这是模型回复，必须保留'),
        ],
        {
          conversationMessages: [
            { role: 'user', content: '读取文件并总结' },
            { role: 'assistant', content: '这是模型回复，必须保留' },
          ],
        },
      ),
    });

    const first = await runCli(['compact', '--tool-results-only', '--session', sessionId, '--dir', SESSION_CWD], {
      MICA_HOME: home,
    });

    expect(first.code).toBe(0);
    const parsedFirst = JSON.parse(first.stdout.trim().split('\n').at(-1) ?? '{}');
    expect(parsedFirst.ok).toBe(true);
    expect(parsedFirst.strategy).toBe('tool_results_only');
    expect(parsedFirst.toolResultsReplaced).toBeGreaterThan(0);
    expect(parsedFirst.afterCount).toBe(parsedFirst.beforeCount);

    const after = readSession(home, sessionId);
    const messages = (after.snapshot as Record<string, unknown[]>).messages as Array<Record<string, unknown>>;
    expect(messages.length).toBe(4);
    const text = JSON.stringify(messages);
    // 对话正文一条都不能少，工具过程则聚合成一条占位调用 + 一条占位结果。
    expect(text).toContain('读取文件并总结');
    expect(text).toContain('这是模型回复，必须保留');
    expect(text).not.toContain('y'.repeat(50));
    // 占位结果明确写着「不是真实结果」，模型据此知道要重读。
    const [aggregateResult] = messages.filter((message) => message.role === 'toolResult');
    expect(JSON.stringify(aggregateResult!.content)).toContain('not a real result');
    expect(toolCallsOf(messages)).toHaveLength(1);

    // Running it again has nothing left to replace and must never drop rounds.
    const second = await runCli(['compact', '--tool-results-only', '--session', sessionId, '--dir', SESSION_CWD], {
      MICA_HOME: home,
    });

    expect(second.code).toBe(0);
    const parsedSecond = JSON.parse(second.stdout.trim().split('\n').at(-1) ?? '{}');
    expect(parsedSecond.ok).toBe(false);
    expect(parsedSecond.code).toBe('not_needed');

    const afterSecond = readSession(home, sessionId);
    const messagesSecond = (afterSecond.snapshot as Record<string, unknown[]>).messages as Array<
      Record<string, unknown>
    >;
    expect(messagesSecond.length).toBe(4);
    expect(messagesSecond[0]!.content).toBe('读取文件并总结');
    expect(JSON.stringify(messagesSecond)).toContain('这是模型回复，必须保留');
  });

  itE2E('--tool-results-only clears pasted image base64 while keeping the conversation', async () => {
    const home = makeHome('tool-results-only-media');
    const sessionId = 'test-tool-results-only-media';
    const now = new Date().toISOString();
    const imageBase64 = 'QUJD'.repeat(2_000);
    writeSession(home, sessionId, {
      version: 1,
      id: sessionId,
      title: 'Tool Results Only Media Test',
      createdAt: now,
      updatedAt: now,
      cwd: SESSION_CWD,
      turnState: 'completed',
      revision: 1,
      snapshot: fixtureSnapshot(
        [
          fixtureUser([
            { type: 'text', text: '[Image](~/.mica/images/shot.png) 这个报错怎么修' },
            { type: 'image', data: imageBase64, mimeType: 'image/png' },
          ]),
          fixtureAssistant('这是模型回复，必须保留'),
        ],
        {
          conversationMessages: [
            { role: 'user', content: '[Image](~/.mica/images/shot.png) 这个报错怎么修' },
            { role: 'assistant', content: '这是模型回复，必须保留' },
          ],
        },
      ),
    });

    const first = await runCli(['compact', '--tool-results-only', '--session', sessionId, '--dir', SESSION_CWD], {
      MICA_HOME: home,
    });

    expect(first.code).toBe(0);
    const parsedFirst = JSON.parse(first.stdout.trim().split('\n').at(-1) ?? '{}');
    expect(parsedFirst.ok).toBe(true);
    expect(parsedFirst.mediaItemsReplaced).toBe(1);
    expect(parsedFirst.afterCount).toBe(parsedFirst.beforeCount);

    // 粘贴图常驻的 base64 必须真的从落盘历史里消失，否则每个请求都要重发这几十万字符。
    const after = readSession(home, sessionId);
    expect(JSON.stringify(after)).not.toContain(imageBase64);
    const messages = (after.snapshot as Record<string, unknown[]>).messages as Array<Record<string, unknown>>;
    expect(messages.length).toBe(2);
    expect(JSON.stringify(messages[0])).toContain('[Image](~/.mica/images/shot.png)');
    expect(JSON.stringify(messages[0])).toContain('[image omitted during compact]');
    expect(JSON.stringify(messages)).toContain('这是模型回复，必须保留');

    // 图已清掉，再跑一次没有可清理内容，且不能把对话文本也削掉。
    const second = await runCli(['compact', '--tool-results-only', '--session', sessionId, '--dir', SESSION_CWD], {
      MICA_HOME: home,
    });

    expect(second.code).toBe(0);
    const parsedSecond = JSON.parse(second.stdout.trim().split('\n').at(-1) ?? '{}');
    expect(parsedSecond.ok).toBe(false);
    expect(parsedSecond.code).toBe('not_needed');
  });

  itE2E('--tool-results-only drops reasoning items whose encrypted chain it just stripped', async () => {
    const home = makeHome('tool-results-only-reasoning');
    const sessionId = 'test-tool-results-only-reasoning';
    const now = new Date().toISOString();
    writeSession(home, sessionId, {
      version: 1,
      id: sessionId,
      title: 'Tool Results Only Reasoning Test',
      createdAt: now,
      updatedAt: now,
      cwd: SESSION_CWD,
      turnState: 'completed',
      revision: 1,
      snapshot: fixtureSnapshot(
        [
          fixtureUser('设计一个架构图'),
          // 思考与工具调用同属一条 assistant 消息；签名（这里是加密链）是下一轮重放
          // 所必需的，一旦思考被丢掉，这条签名也必须一起消失。
          fixtureAssistant([
            { type: 'thinking', thinking: `推理过程 ${'r'.repeat(4_000)}`, thinkingSignature: 'encrypted-chain' },
            { type: 'toolCall', id: 'call_1', name: 'read_file', arguments: { file_path: '/tmp/target.txt' } },
          ]),
          fixtureToolResult('call_1', 'read_file', `文件内容 ${'y'.repeat(4_000)}`),
        ],
        { conversationMessages: [{ role: 'user', content: '设计一个架构图' }] },
      ),
    });

    const result = await runCli(['compact', '--tool-results-only', '--session', sessionId, '--dir', SESSION_CWD], {
      MICA_HOME: home,
    });

    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '{}');
    expect(parsed.ok).toBe(true);
    // 剥掉 encrypted_content 后这条 reasoning 永远不会再被发送，必须整条丢弃，
    // 否则它只会让界面上的上下文占用虚高。
    expect(parsed.reasoningItemsDropped).toBe(1);
    // 思考是 assistant 消息里的一个内容块，丢掉它不减少消息条数；工具过程则被聚合。
    expect(parsed.afterCount).toBe(3);

    const after = readSession(home, sessionId);
    const messages = (after.snapshot as Record<string, unknown[]>).messages as Array<Record<string, unknown>>;
    expect(JSON.stringify(messages)).not.toContain('encrypted-chain');
    expect(JSON.stringify(messages)).not.toContain('推理过程');
    expect(messages.length).toBe(3);
    // 聚合后只剩一条占位工具调用，用户请求仍然原样保留。
    expect(toolCallsOf(messages)).toHaveLength(1);
    expect(messages[0]!.content).toBe('设计一个架构图');
  });
});
