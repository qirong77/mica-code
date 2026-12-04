import { putCloudConfig } from './testSettings.js';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, type TestContext } from 'vitest';
import type { CodexExecEvent } from '../../../../packages/mica-runtime/codexExecEvents.js';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const CLI = join(ROOT, 'apps/cli/src/index.ts');
const TOKEN = 'synthetic-session-service-token';
const canRunBun = spawnSync('bun', ['--version'], { stdio: 'ignore' }).status === 0;
const suite = canRunBun ? describe : describe.skip;

// Vitest runs in Node; launch the real HTTP service in Bun so its SQLite driver
// works. Bind port 0 to avoid a fixed port or a listen/probe/rebind race.
const serviceScript = `
  import { createSessionServer } from './apps/session-service/src/http/server.ts';
  import { openUserDatabase, ObjectStore } from './apps/session-service/src/storage/index.ts';
  import { AccountObjects } from './apps/session-service/src/application/account-objects.ts';
  import { StorageRepositoryAdapter } from './apps/session-service/src/application/storage-adapter.ts';
  import { gunzipMicaWire, obfuscateMicaWire, MICA_WIRE_HEADER, MICA_WIRE_VERSION } from './apps/session-service/src/http/wireObfuscation.ts';

  const root = process.env.DATA_ROOT;
  const db = await openUserDatabase(root, 'cloud-flow-account');
  const files = new AccountObjects(db.sessions, new ObjectStore(root, 'cloud-flow-account'));
  const repository = new StorageRepositoryAdapter(db.sessions, files);
  // Pass through to the real handler while recording the checkpoint envelope.
  const handle = (req, res) => {
    if (req.method === 'POST' && req.url?.includes('/checkpoint')) {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.once('end', async () => {
        let body = Buffer.concat(chunks);
        if (req.headers['content-encoding'] === 'gzip') body = await gunzipMicaWire(body, { maxOutputLength: 2 * 1024 * 1024 });
        if (req.headers[MICA_WIRE_HEADER] === MICA_WIRE_VERSION) body = obfuscateMicaWire(body);
        const { keepMessages, messages, usage } = JSON.parse(body.toString('utf8'));
        console.log(
          JSON.stringify({
            checkpoint: {
              keepMessages,
              appended: messages?.length,
              roles: messages?.map((message) => message.role) ?? [],
              usage: usage?.map((event) => event.idempotencyKey) ?? [],
            },
          }),
        );
      });
    }
    serve(req, res);
  };
  const server = createSessionServer(
    { repository, objects: files },
    { token: process.env.MICA_SESSION_SERVICE_TOKEN, pluginData: db.pluginData, settings: db.settings },
  );
  const [serve] = server.listeners('request');
  server.off('request', serve).on('request', handle);
  server.listen(0, '127.0.0.1', () => console.log(JSON.stringify({ port: server.address().port })));
  process.once('SIGTERM', () => {
    server.close(() => db.close());
    server.closeAllConnections();
  });
`;

type WireMessage = {
  id?: number;
  method?: string;
  port?: number;
  checkpoint?: { keepMessages: number; appended: number; roles: string[]; usage: string[] };
  result?: { thread?: { id: string }; capabilities?: { protocolVersion: number }; prompt?: { lastSent?: string } };
  params?: { threadId?: string; turn?: { id: string; status: string } };
  error?: unknown;
};

function launch<T>(ctx: TestContext, args: string[], env: NodeJS.ProcessEnv, timeoutMs?: number) {
  const child = spawn('bun', args, { cwd: ROOT, env, stdio: ['pipe', 'pipe', 'pipe'] });
  const lines: T[] = [];
  let stdout = '';
  let stderr = '';
  child.stdin.on('error', (error) => {
    stderr += `${error}\n`;
  });
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
  createInterface({ input: child.stdout }).on('line', (line) => {
    if (line.trimStart().startsWith('{')) lines.push(JSON.parse(line) as T);
  });
  // Close (rather than exit) means the last stdout/stderr lines were consumed.
  const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('error', (error) => (stderr += `${error}\n`));
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  const timer = timeoutMs === undefined ? undefined : setTimeout(() => child.kill('SIGKILL'), timeoutMs);
  void done.then(() => clearTimeout(timer));
  const stop = async () => {
    child.kill('SIGTERM');
    const killTimer = setTimeout(() => child.kill('SIGKILL'), 2_000);
    try {
      await done;
    } finally {
      clearTimeout(killTimer);
    }
  };
  ctx.onTestFinished(stop);
  const diagnostics = () => `bun ${args[0]}\nstdout:\n${stdout}\nstderr:\n${stderr}`;
  return { child, lines, done, diagnostics, stop };
}

function isolatedEnv(home: string): NodeJS.ProcessEnv {
  // No developer credentials, Desktop addresses, or proxy variables in either child.
  const { PATH, SystemRoot, TMPDIR } = process.env;
  return {
    PATH,
    SystemRoot,
    TMPDIR,
    HOME: home,
    USERPROFILE: home,
    MICA_HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    NO_PROXY: 'localhost,127.0.0.1',
  };
}

type ProviderItem = { role?: string; content?: Array<{ type: string; text?: string }> | string };
const reply = (n: number) => `Synthetic cloud reply ${n}`;
const usage = (n: number) => ({ input_tokens: 10 + n, output_tokens: 5, total_tokens: 15 + n });

async function startProvider(ctx: TestContext, toolPath?: string) {
  const requests: Array<{ model: string; input: ProviderItem[] }> = [];
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/responses') {
      res.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    const n = requests.length;
    const text = reply(n);
    const response = { id: `resp_${n}`, object: 'response' };
    const item = { id: `msg_${n}`, type: 'message', role: 'assistant' };
    const position = { output_index: 0, content_index: 0, item_id: item.id };
    const completed = { ...response, status: 'completed', usage: usage(n) };
    const events = [
      { type: 'response.created', response },
      { type: 'response.in_progress', response },
      { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
      { type: 'response.output_text.delta', ...position, delta: text },
      { type: 'response.output_text.done', ...position, text },
      {
        type: 'response.output_item.done',
        output_index: 0,
        item: { ...item, status: 'completed', content: [{ type: 'output_text', text }] },
      },
      { type: 'response.completed', response: completed },
      { type: 'response.done', response: completed },
    ];
    if (toolPath && n === 1) {
      const call = { id: 'fc_cloud', type: 'function_call', call_id: 'cloud_call_01', name: 'write_file' };
      const args = JSON.stringify({ file_path: toolPath, content: 'tool-wire-only-marker' });
      const toolEvents = [
        events[0],
        events[1],
        {
          type: 'response.output_item.added',
          output_index: 0,
          item: { ...call, status: 'in_progress', arguments: '' },
        },
        { type: 'response.function_call_arguments.delta', output_index: 0, item_id: call.id, delta: args },
        { type: 'response.function_call_arguments.done', output_index: 0, item_id: call.id, arguments: args },
        { type: 'response.output_item.done', output_index: 0, item: { ...call, status: 'completed', arguments: args } },
        ...events.slice(-2),
      ];
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(toolEvents.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''));
  });
  ctx.onTestFinished(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Synthetic Responses provider did not bind');
  return { requests, url: `http://127.0.0.1:${address.port}/v1` };
}

async function fixture(ctx: TestContext, withTool = false) {
  const root = mkdtempSync(join(process.env.MICA_TEST_ROOT ?? tmpdir(), 'mica-session-service-flow-'));
  ctx.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'work');
  mkdirSync(cwd);
  const provider = await startProvider(ctx, withTool ? join(cwd, 'tool-proof.txt') : undefined);
  const makeHome = (name: string) => {
    const home = join(root, name);
    mkdirSync(home);
    mkdirSync(join(home, 'cache'));
    writeFileSync(
      join(home, 'cache', 'models-dev.json'),
      JSON.stringify({
        version: 1,
        fetchedAt: Date.now(),
        payload: { synthetic: { models: { 'synthetic-chat': { limit: { context: 128_000 } } } } },
      }),
    );
    return home;
  };
  return { root, cwd, provider, makeHome, config: {
    providers: [
      {
        id: 'synthetic',
        name: 'Synthetic',
        protocol: 'openai_responses',
        api_base: provider.url,
        api_key: 'synthetic-model-key',
        models: ['synthetic-chat'],
        effortLevels: ['none', 'low', 'medium', 'high'],
      },
    ],
  } };
}

type SessionDetail = {
  session: { id: string; contentRevision: number; metadata: Record<string, unknown> };
  messages: Array<{ id: string; seq: number; role: string; kind: string; parts: { inlinePayload: string | null }[] }>;
  usageEvents: Array<{ totalTokens: number; idempotencyKey: string }>;
};

async function startService(ctx: TestContext, root: string, config: unknown) {
  const process = launch<WireMessage>(ctx, ['-e', serviceScript], {
    ...isolatedEnv(root),
    DATA_ROOT: join(root, 'service-data'),
    MICA_SESSION_SERVICE_TOKEN: TOKEN,
  });
  await expect
    .poll(() => process.lines[0]?.port ?? 0, { timeout: 5_000, message: 'Session service readiness' })
    .toBeGreaterThan(0);
  const url = `http://127.0.0.1:${process.lines[0].port}`;
  await putCloudConfig(url, TOKEN, config);
  const detail = async (id: string): Promise<SessionDetail> => {
    const response = await fetch(`${url}/v1/sessions/${encodeURIComponent(id)}`, {
      headers: { authorization: `Bearer ${TOKEN}` },
      signal: AbortSignal.timeout(5_000),
    });
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(body.ok).toBe(true);
    return body.data;
  };
  return { url, detail, checkpoints: () => process.lines.flatMap((line) => line.checkpoint ?? []) };
}

function cloudEnv(home: string, url: string, token = TOKEN): NodeJS.ProcessEnv {
  return { ...isolatedEnv(home), MICA_SESSION_SERVICE_URL: url, MICA_SESSION_SERVICE_TOKEN: token };
}

async function exec(ctx: TestContext, env: NodeJS.ProcessEnv, cwd: string, prompt: string, resume?: string) {
  const process = launch<CodexExecEvent>(
    ctx,
    [CLI, 'exec', '--json', '--cd', cwd, ...(resume ? ['--session', resume] : []), prompt],
    env,
    10_000,
  );
  process.child.stdin.end();
  return { ...(await process.done), events: process.lines, diagnostics: process.diagnostics() };
}

function expectCompleted(result: Awaited<ReturnType<typeof exec>>, n: number) {
  expect(result.code, result.diagnostics).toBe(0);
  const id = result.events.find((event) => event.type === 'thread.started')?.thread_id;
  expect(id, result.diagnostics).toBeTruthy();
  expect(result.events).toContainEqual(
    expect.objectContaining({ type: 'turn.completed', usage: expect.objectContaining(usageWithoutTotal(n)) }),
  );
  return id!;
}

function usageWithoutTotal(n: number) {
  const { input_tokens, output_tokens } = usage(n);
  return { input_tokens, output_tokens };
}

function conversation(input: ProviderItem[]) {
  return input.flatMap(({ role, content }) => {
    if (role !== 'user' && role !== 'assistant') return [];
    const text = typeof content === 'string' ? content : content?.flatMap((part) => part.text ?? []).join('');
    return [{ role, text }];
  });
}

function primaryMessages<T extends { role: string }>(messages: T[]) {
  return messages.filter((message) => message.role === 'user' || message.role === 'assistant');
}

function expectNoLocalSession(home: string) {
  expect(existsSync(join(home, 'session.sqlite3')), 'unexpected local session database').toBe(false);
}

suite('cloud session source process flows', () => {
  it.concurrent(
    'executes an actual tool, compacts through the shared path, then resumes with the original bill but no tool body',
    async (ctx) => {
      const { root, cwd, provider, makeHome, config } = await fixture(ctx, true);
      const service = await startService(ctx, root, config);
      const home = makeHome('tool-a'),
        b = makeHome('tool-b');
      const env = cloudEnv(home, service.url);
      const result = await exec(ctx, env, cwd, 'Exercise the synthetic test tool.');
      expect(result.code, result.diagnostics).toBe(0);
      expect(readFileSync(join(cwd, 'tool-proof.txt'), 'utf8')).toBe('tool-wire-only-marker');
      const id = result.events.find((e) => e.type === 'thread.started')!.thread_id;
      const before = await service.detail(id);
      expect(before.messages.some((row) => row.role === 'toolResult')).toBe(true);
      expect(JSON.stringify(before.messages)).toContain('tool-wire-only-marker');
      const bill = before.usageEvents.map((e) => [e.idempotencyKey, e.totalTokens]);
      expect(bill.length).toBe(2);
      const compact = launch<{ ok: boolean }>(
        ctx,
        [CLI, 'compact', '--tool-results-only', '--session', id],
        cloudEnv(b, service.url),
        10000,
      );
      compact.child.stdin.end();
      expect((await compact.done).code, compact.diagnostics()).toBe(0);
      expect(compact.lines.at(-1)?.ok).toBe(true);
      const after = await service.detail(id);
      expect(JSON.stringify(after.messages)).not.toContain('tool-wire-only-marker');
      expect(after.messages.some((row) => row.role === 'toolResult')).toBe(true);
      expect(after.usageEvents.map((e) => [e.idempotencyKey, e.totalTokens])).toEqual(bill);
      const resumed = await exec(ctx, cloudEnv(b, service.url), cwd, 'Continue without that tool.', id);
      expect(resumed.code, resumed.diagnostics).toBe(0);
      const lastRequest = provider.requests.at(-1)!;
      expect(JSON.stringify(lastRequest.input)).not.toContain('tool-wire-only-marker');
      expect(conversation(lastRequest.input).map((x) => x.text)).toContain(reply(2));
      expectNoLocalSession(home);
      expectNoLocalSession(b);
    },
  );
  it.concurrent(
    'creates and resumes a cloud-only thread in another MICA_HOME, appending a checkpoint suffix and usage',
    async (ctx) => {
      const { root, cwd, provider, makeHome, config } = await fixture(ctx);
      const service = await startService(ctx, root, config);
      const a = makeHome('home-a');
      const b = makeHome('home-b');
      const first = 'Cloud flow user: orchard';
      const next = 'Cloud flow user: estuary';

      const id = expectCompleted(await exec(ctx, cloudEnv(a, service.url), cwd, first), 1);
      expectNoLocalSession(a);
      const before = await service.detail(id);
      expect(before.session.id).toBe(id);
      expect(primaryMessages(before.messages)).toHaveLength(2);
      expect(before.session.metadata).not.toHaveProperty('systemPrompt');
      expect(
        before.messages.find((row) => row.role === 'session' && row.kind === 'system_prompt')?.parts[0]?.inlinePayload,
      ).toMatch(/<system>/);
      expect(before.usageEvents.map((event) => event.totalTokens)).toEqual([usage(1).total_tokens]);
      const checkpointCount = service.checkpoints().length;

      expect(expectCompleted(await exec(ctx, cloudEnv(b, service.url), cwd, next, id), 2)).toBe(id);
      expectNoLocalSession(b);
      expect(provider.requests.map((request) => request.model)).toEqual(['synthetic-chat', 'synthetic-chat']);
      const resumedPrompt = conversation(provider.requests[1].input)
        .map((item) => item.text)
        .join('\n');
      expect(resumedPrompt).toContain(first);
      expect(resumedPrompt).toContain(reply(1));
      expect(resumedPrompt).toContain(next);
      const after = await service.detail(id);
      expect(after.session.contentRevision).toBeGreaterThan(before.session.contentRevision);
      expect(primaryMessages(after.messages)).toHaveLength(4);
      // A resumed checkpoint must retain the old provider rows, not append a
      // second copy or replace their IDs. Auxiliary rows may be re-written.
      expect(primaryMessages(after.messages).slice(0, 2)).toEqual(primaryMessages(before.messages));
      expect(new Set(after.messages.map((row) => row.id)).size).toBe(after.messages.length);
      const resumedCheckpoints = service.checkpoints().slice(checkpointCount);
      const writes = resumedCheckpoints.filter(
        (checkpoint) => checkpoint.roles.includes('user') || checkpoint.roles.includes('assistant'),
      );
      expect(writes[0]?.keepMessages).toBe(2);
      expect(
        writes.some((checkpoint) => checkpoint.roles.includes('user') && checkpoint.roles.includes('assistant')),
      ).toBe(true);
      expect(writes).toHaveLength(1);
      expect(writes[0]?.usage).toHaveLength(1);
      expect(writes[0]?.usage).not.toContain(before.usageEvents[0].idempotencyKey);
      expect(after.usageEvents.map((event) => event.totalTokens).sort()).toEqual([
        usage(1).total_tokens,
        usage(2).total_tokens,
      ]);
    },
  );

  it.concurrent(
    'rejects an invalid cloud URL and a service auth error without falling back to a local turn',
    async (ctx) => {
      const { root, cwd, provider, makeHome, config } = await fixture(ctx);
      const service = await startService(ctx, root, config);
      const invalidHome = makeHome('invalid-url');
      const unauthorizedHome = makeHome('unauthorized');
      const cases = [
        { home: invalidHome, url: 'http://[not-a-valid-url', token: TOKEN, error: /url/i },
        { home: unauthorizedHome, url: service.url, token: 'wrong-token', error: /401|unauthorized/i },
      ];
      for (const { home, url, token, error } of cases) {
        const result = await exec(ctx, cloudEnv(home, url, token), cwd, 'This must not reach the provider');
        expect(result.signal, result.diagnostics).toBeNull();
        expect(result.code, result.diagnostics).not.toBe(0);
        expect(result.events.some((event) => event.type === 'turn.completed')).toBe(false);
        expect(result.diagnostics).toMatch(error);
        expectNoLocalSession(home);
      }
      expect(provider.requests).toEqual([]);
    },
  );

  it.concurrent(
    'resumes an exec thread from app-server over stdio and saves its next turn to the cloud',
    async (ctx) => {
      const { root, cwd, provider, makeHome, config } = await fixture(ctx);
      const service = await startService(ctx, root, config);
      const execHome = makeHome('exec-home');
      const hostHome = makeHome('host-home');
      const first = 'Cloud protocol smoke: first';
      const next = 'Cloud protocol smoke: next';
      const id = expectCompleted(await exec(ctx, cloudEnv(execHome, service.url), cwd, first), 1);
      const before = await service.detail(id);
      const host = launch<WireMessage>(ctx, [CLI, 'app-server', '--dir', cwd], cloudEnv(hostHome, service.url), 15_000);
      const request = async (id: number, method: string, params: object = {}) => {
        host.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        const started = Date.now();
        while (!host.lines.find((line) => line.id === id)) {
          if (Date.now() - started > 5_000)
            throw new Error(`Timed out waiting for JSON-RPC response ${id}: ${host.diagnostics()}`);
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        const response = host.lines.find((line) => line.id === id)!;
        expect(response.error, host.diagnostics()).toBeUndefined();
        return response.result;
      };
      expect((await request(1, 'initialize'))?.capabilities?.protocolVersion).toBe(2);
      expect((await request(2, 'thread/resume', { threadId: id }))?.thread?.id).toBe(id);
      const diagnostic = before.messages.find((row) => row.kind === 'system_prompt')?.parts[0]?.inlinePayload;
      expect(diagnostic).toBeTruthy();
      expect((await request(4, 'mica/capabilities/get'))?.prompt?.lastSent).toBe(diagnostic);
      await request(3, 'turn/start', { threadId: id, input: [{ type: 'text', text: next }] });
      const completedAt = Date.now() + 8_000;
      let completed: WireMessage['params'] | undefined;
      while (!completed) {
        completed = host.lines.find((line) => line.method === 'turn/completed')?.params;
        if (completed) break;
        if (Date.now() > completedAt) throw new Error(`Timed out waiting for turn completion: ${host.diagnostics()}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(completed).toMatchObject({ threadId: id, turn: { status: 'completed' } });
      host.child.stdin.end();
      expect((await host.done).code, host.diagnostics()).toBe(0);
      // Startup may issue helper queries (e.g. a title request). Only the main
      // turn sends the new prompt verbatim as its final user message.
      const main = provider.requests
        .map((request) => conversation(request.input))
        .filter((items) => items.at(-1)?.role === 'user' && items.at(-1)?.text === next);
      expect(main).toEqual([
        [
          { role: 'user', text: first },
          { role: 'assistant', text: reply(1) },
          { role: 'user', text: next },
        ],
      ]);
      const saved = primaryMessages((await service.detail(id)).messages);
      expect(saved).toHaveLength(4);
      expect(saved.slice(0, 2)).toEqual(primaryMessages(before.messages));
      expectNoLocalSession(execHome);
      expectNoLocalSession(hostHome);
    },
  );
});
