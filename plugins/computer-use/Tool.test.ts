import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PluginAskAnswer, PluginAskApi, PluginAskQuestion } from '@packages/mica-plugin/index.js';
import {
  COMPUTER_USE_TOOL_NAME,
  createComputerUseTool,
  describeStep,
  disposeComputerUseRuntimes,
  stepAppTarget,
  type TrustedAppsStore,
} from './Tool.js';
import type { ToolResult } from '@packages/mica-tools/types.js';

/**
 * 这个文件验证工具的**约定**：什么会问用户、确认卡有哪些选项、许可文件里写的是什么、
 * 常驻运行时怎么派发命令、取消/超时/截图怎么处理。
 * 真门禁在 runtime（`runtime.test.ts`）——工具这边只是把「用户批准了什么」写成一份许可。
 */

const STUB_RUNTIME = `
import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const log = (entry) => {
  const file = process.env.CU_LOG;
  if (file) appendFileSync(file, JSON.stringify(entry) + '\\n');
};
const permitBodyOf = (path) => {
  if (!path) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
};
const WRITE = ['tap','move','type','click','act','click-el','focus-el','setval','key','press','launch','paste','clip','focus','drag','scroll','dclick','rclick'];
const READ = ['screens','pos','text','tree','read-el','winshot','wait-el'];

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  let req;
  try { req = JSON.parse(line); } catch { return; }
  if (req.type === 'commands') {
    if (process.env.CU_HOLD_ON === 'commands') {
      log({ cmd: 'commands', pid: process.pid });
      process.on('SIGTERM', () => {
        log({ cmd: 'terminated' });
        setTimeout(() => process.exit(0), 20);
      });
      await new Promise(() => {});
      return;
    }
    write({ id: req.id, ok: true, write: WRITE, read: READ });
    return;
  }
  if (req.type === 'dispose') {
    write({ id: req.id, ok: true });
    process.exit(0);
  }
  if (req.type !== 'step') {
    write({ id: req.id, ok: false, status: 1, stdout: '', stderr: 'unknown request', images: [] });
    return;
  }
  const cmd = req.step && req.step.cmd;
  const args = (req.step && req.step.args) || [];
  const approval = typeof req.approval === 'string' ? req.approval : '';
  const entry = { cmd, args, permit: approval, permitBody: permitBodyOf(approval), pid: process.pid, batchStart: !!req.batchStart };
  log(entry);
  if (process.env.CU_HOLD_ON === cmd) {
    process.on('SIGTERM', () => {
      log({ cmd: 'terminated' });
      setTimeout(() => process.exit(0), 20);
    });
    await new Promise(() => {});
    return;
  }
  if (process.env.CU_FAIL_ON === cmd) {
    write({ id: req.id, ok: true, status: 3, stdout: '', stderr: process.env.CU_STDERR || 'boom', images: [] });
    return;
  }
  const images = cmd === 'tree' && process.env.CU_IMAGE_PATH ? [process.env.CU_IMAGE_PATH] : [];
  const big = Number(process.env.CU_OUTPUT_BYTES || 0);
  write({
    id: req.id,
    ok: true,
    status: 0,
    stdout: big ? 'x'.repeat(big) : 'ok ' + cmd,
    stderr: '',
    images,
  });
});
`;

const tempDirs: string[] = [];

function workspace(): { runtimeDir: string; logFile: string } {
  const dir = mkdtempSync(join(tmpdir(), 'mica-cu-tool-'));
  tempDirs.push(dir);
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  writeFileSync(join(dir, 'scripts', 'desktop.mjs'), STUB_RUNTIME, 'utf-8');
  return { runtimeDir: dir, logFile: join(dir, 'calls.jsonl') };
}

afterEach(() => {
  disposeComputerUseRuntimes();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  delete process.env.CU_LOG;
  delete process.env.CU_HOLD_ON;
  delete process.env.CU_OUTPUT_BYTES;
  delete process.env.CU_FAIL_ON;
  delete process.env.CU_STDERR;
  delete process.env.CU_IMAGE_PATH;
});

type AskStub = PluginAskApi & { calls: PluginAskQuestion[] };

function askStub(answer: Partial<PluginAskAnswer>): AskStub {
  const calls: PluginAskQuestion[] = [];
  return {
    calls,
    request: async (question: PluginAskQuestion) => {
      calls.push(question);
      return { optionIds: ['allow'], cancelled: false, reason: 'answered', ...answer };
    },
    post: () => {
      throw new Error('post is not used by this tool');
    },
  };
}

function trustedStore(initial: string[] = []): TrustedAppsStore & { apps: string[] } {
  const apps = [...initial];
  return {
    apps,
    list: () => [...apps],
    add: (app: string) => {
      if (!apps.some((item) => item.toLowerCase() === app.toLowerCase())) apps.push(app);
    },
  };
}

function tool(deps: {
  runtimeDir: string;
  ask?: PluginAskApi;
  trustedApps?: TrustedAppsStore;
}) {
  return createComputerUseTool({ ...deps, nodeBin: process.execPath });
}

function calls(
  logFile: string,
): Array<{ cmd: string; args?: string[]; permit?: string; permitBody?: unknown; pid?: number; batchStart?: boolean }> {
  try {
    return readFileSync(logFile, 'utf-8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

const textOf = (result: ToolResult): string => {
  if (typeof result === 'string') return result;
  return result.find((block) => block.type === 'text')?.text ?? '';
};

describe('computer_use tool', () => {
  it('runs read-only commands without asking the user and only marks the first step as batch start', async () => {
    const { runtimeDir, logFile } = workspace();
    const ask = askStub({});
    process.env.CU_LOG = logFile;

    const result = await tool({ runtimeDir, ask }).execute!({
      commands: [{ cmd: 'screens' }, { cmd: 'tree', args: ['Calculator'] }],
    });

    expect(ask.calls).toHaveLength(0);
    expect(JSON.parse(textOf(result))).toMatchObject({
      outcome: 'success',
      code: 'completed',
      text: expect.stringContaining('ok screens'),
    });
    expect(textOf(result)).toContain('ok tree');
    const logged = calls(logFile);
    expect(logged.map((entry) => entry.cmd)).toEqual(['screens', 'tree']);
    expect(logged.map((entry) => entry.batchStart)).toEqual([true, false]);
    expect(logged.every((entry) => entry.permit === '')).toBe(true);
  });

  it('asks before a batch that touches UI state, mentions the risk tier, and hands out a per-step permit', async () => {
    const { runtimeDir, logFile } = workspace();
    const ask = askStub({});
    process.env.CU_LOG = logFile;

    const result = await tool({ runtimeDir, ask, trustedApps: trustedStore() }).execute!({
      goal: '在计算器里算 123×456',
      commands: [
        { cmd: 'tap', args: ['Calculator', '@12'] },
        { cmd: 'type', args: ['123', '--app', 'Calculator'] },
      ],
    });

    expect(ask.calls).toHaveLength(1);
    const question = ask.calls[0]!;
    expect(question.title).toContain('在计算器里算 123×456');
    expect(question.detail).toContain('点击「Calculator」里的 @12');
    expect(question.detail).toContain('向「Calculator」键入 "123"');
    expect(question.detail).toContain('只走后台 AX');
    expect(question.options.map((option) => option.id)).toEqual([
      'allow',
      'allow_session',
      'allow_always',
      'deny',
    ]);
    expect(question.ui ?? {}).not.toHaveProperty('input');
    expect(question.ui?.dismiss).toBe(true);

    expect(textOf(result)).toContain('ok tap');
    const logged = calls(logFile);
    expect(logged.map((entry) => entry.cmd)).toEqual(['tap', 'type']);
    const permit = logged[0]!.permitBody as { v: number; entries: Array<{ key: string; used: boolean }> };
    expect(permit.v).toBe(1);
    expect(permit.entries.map((entry) => entry.key)).toEqual([
      JSON.stringify(['tap', 'Calculator', '@12']),
      JSON.stringify(['type', '123', '--app', 'Calculator']),
    ]);
    expect(existsSync(logged[0]!.permit!)).toBe(false);
    expect(textOf(result)).toContain('tree Calculator');
  });

  it('marks system-level input when a step targets no app or uses system input', async () => {
    const { runtimeDir, logFile } = workspace();
    const ask = askStub({});
    process.env.CU_LOG = logFile;

    await tool({ runtimeDir, ask }).execute!({
      commands: [{ cmd: 'type', args: ['hello'] }, { cmd: 'click-el', args: ['Calculator', '@2', '--foreground'] }],
    });
    const question = ask.calls[0]!;
    expect(question.detail).toContain('系统级键鼠');
    expect(question.options.map((option) => option.id)).toEqual(['allow', 'deny']);
  });

  it('remembers per-app permission for the session after allow_session', async () => {
    const { runtimeDir, logFile } = workspace();
    process.env.CU_LOG = logFile;
    const ask = askStub({ optionIds: ['allow_session'] });
    const instance = tool({ runtimeDir, ask });

    const first = await instance.execute!({ commands: [{ cmd: 'tap', args: ['Calculator', '@1'] }] });
    expect(textOf(first)).toContain('ok tap');
    expect(ask.calls).toHaveLength(1);

    // 同一 App 的下一批不再询问
    const second = await instance.execute!({ commands: [{ cmd: 'tap', args: ['Calculator', '@2'] }] });
    expect(textOf(second)).toContain('ok tap');
    expect(ask.calls).toHaveLength(1);
    expect(JSON.parse(textOf(second))).toMatchObject({ outcome: 'success', approvedBy: 'session' });

    // 另一个 App 仍然询问
    await instance.execute!({ commands: [{ cmd: 'tap', args: ['Finder', '@1'] }] });
    expect(ask.calls).toHaveLength(2);
  });

  it('writes always-allow apps into the trusted store and skips asking for them', async () => {
    const { runtimeDir, logFile } = workspace();
    process.env.CU_LOG = logFile;
    const store = trustedStore();
    const ask = askStub({ optionIds: ['allow_always'] });

    await tool({ runtimeDir, ask, trustedApps: store }).execute!({
      commands: [{ cmd: 'tap', args: ['Calculator', '@1'] }],
    });
    expect(store.apps).toEqual(['Calculator']);
    expect(ask.calls).toHaveLength(1);

    const fresh = tool({ runtimeDir, ask, trustedApps: trustedStore(['Calculator']) });
    const result = await fresh.execute!({ commands: [{ cmd: 'tap', args: ['Calculator', '@2'] }] });
    expect(JSON.parse(textOf(result))).toMatchObject({ outcome: 'success', approvedBy: 'trusted' });
    expect(ask.calls).toHaveLength(1);
  });

  it('never remembers sensitive apps, even when they appear in the trusted list', async () => {
    const { runtimeDir, logFile } = workspace();
    process.env.CU_LOG = logFile;
    const ask = askStub({ optionIds: ['allow'] });
    const store = trustedStore(['1Password']);

    const result = await tool({ runtimeDir, ask, trustedApps: store }).execute!({
      commands: [{ cmd: 'tap', args: ['1Password', '@1'] }],
    });
    expect(textOf(result)).toContain('ok tap');
    expect(ask.calls).toHaveLength(1);
    const question = ask.calls[0]!;
    expect(question.detail).toContain('敏感应用');
    expect(question.options.map((option) => option.id)).toEqual(['allow', 'deny']);
  });

  it('does not offer remember when the batch spans multiple apps or unscoped input', async () => {
    const { runtimeDir, logFile } = workspace();
    process.env.CU_LOG = logFile;
    const ask = askStub({});
    await tool({ runtimeDir, ask, trustedApps: trustedStore() }).execute!({
      commands: [
        { cmd: 'tap', args: ['Calculator', '@1'] },
        { cmd: 'clip', args: ['x'] },
      ],
    });
    const question = ask.calls[0]!;
    expect(question.options.map((option) => option.id)).toEqual(['allow', 'deny']);
    expect(question.detail).toContain('无法记住授权');
  });

  it('runs nothing when the user declines and relays custom feedback', async () => {
    const { runtimeDir, logFile } = workspace();
    const ask = askStub({ optionIds: ['deny'], custom: '先别动，改成点右上角' });
    process.env.CU_LOG = logFile;

    const result = await tool({ runtimeDir, ask }).execute!({
      goal: '点一下设置',
      commands: [{ cmd: 'tap', args: ['Finder', '设置'] }],
    });

    expect(JSON.parse(textOf(result))).toMatchObject({ outcome: 'declined', code: 'approval_declined' });
    expect(textOf(result)).toContain('没有执行');
    expect(textOf(result)).toContain('先别动');
    expect(calls(logFile)).toHaveLength(0);
  });

  it('runs nothing when the confirmation times out', async () => {
    const { runtimeDir, logFile } = workspace();
    const ask = askStub({ optionIds: [], cancelled: true, reason: 'timeout' });
    process.env.CU_LOG = logFile;

    const result = await tool({ runtimeDir, ask }).execute!({
      commands: [{ cmd: 'move', args: ['10', '20'] }],
    });

    expect(JSON.parse(textOf(result))).toMatchObject({ outcome: 'waiting', code: 'approval_timeout' });
    expect(textOf(result)).toContain('没有回应');
    expect(calls(logFile)).toHaveLength(0);
  });

  it('refuses write commands in a host that cannot ask, but still allows reads', async () => {
    const { runtimeDir, logFile } = workspace();
    process.env.CU_LOG = logFile;

    const refused = await tool({ runtimeDir }).execute!({ commands: [{ cmd: 'type', args: ['hi'] }] });
    expect(textOf(refused)).toContain('写操作被拒绝');
    expect(calls(logFile)).toHaveLength(0);

    const allowed = await tool({ runtimeDir }).execute!({ commands: [{ cmd: 'pos' }] });
    expect(textOf(allowed)).toContain('ok pos');
  });

  it('rejects unknown commands before running anything', async () => {
    const { runtimeDir, logFile } = workspace();
    const ask = askStub({});
    process.env.CU_LOG = logFile;

    const result = await tool({ runtimeDir, ask }).execute!({ commands: [{ cmd: 'eval', args: ['1+1'] }] });

    expect(textOf(result)).toContain('未知命令');
    expect(ask.calls).toHaveLength(0);
    expect(calls(logFile)).toHaveLength(0);
  });

  it('stops at the first failing step, says what was skipped, and classifies USER_ACTIVE', async () => {
    const { runtimeDir, logFile } = workspace();
    process.env.CU_LOG = logFile;
    process.env.CU_FAIL_ON = 'type';
    process.env.CU_STDERR = 'USER_ACTIVE: 用户正在使用键鼠';
    try {
      const result = await tool({ runtimeDir, ask: askStub({}) }).execute!({
        commands: [{ cmd: 'tap', args: ['Calculator', '1'] }, { cmd: 'type', args: ['1'] }, { cmd: 'pos' }],
      });
      expect(JSON.parse(textOf(result))).toMatchObject({
        outcome: 'error',
        code: 'user_active',
        exitCode: 3,
        timedOut: false,
      });
      expect(textOf(result)).toContain('exit=3');
      expect(textOf(result)).toContain('USER_ACTIVE');
      expect(textOf(result)).toContain('后面的 1 步没有执行');
      expect(calls(logFile).some((entry) => entry.cmd === 'pos')).toBe(false);
    } finally {
      delete process.env.CU_FAIL_ON;
      delete process.env.CU_STDERR;
    }
  });

  it('explains the shape when commands are missing', async () => {
    const { runtimeDir } = workspace();
    const result = await tool({ runtimeDir }).execute!({});
    expect(JSON.parse(textOf(result))).toMatchObject({ outcome: 'error', code: 'invalid_input' });
    expect(textOf(result)).toContain('缺少 commands');
  });

  it('keeps the event loop responsive, waits for an aborted runtime and removes its permit', async () => {
    const { runtimeDir, logFile } = workspace();
    process.env.CU_LOG = logFile;
    process.env.CU_HOLD_ON = 'tap';
    const controller = new AbortController();
    let heartbeats = 0;
    const heartbeat = setInterval(() => {
      heartbeats += 1;
    }, 5);
    const pending = tool({ runtimeDir, ask: askStub({}) }).execute!(
      {
        commands: [{ cmd: 'tap', args: ['Calculator', '@1'] }, { cmd: 'type', args: ['must not run'] }],
      },
      { signal: controller.signal },
    );
    let result;
    try {
      await vi.waitFor(() => expect(calls(logFile).map((entry) => entry.cmd)).toContain('tap'));
      expect(heartbeats).toBeGreaterThan(0);
    } finally {
      controller.abort();
      result = await pending;
      clearInterval(heartbeat);
    }
    expect(JSON.parse(textOf(result))).toMatchObject({ outcome: 'cancelled', code: 'aborted' });
    expect(textOf(result)).toContain('中止');
    expect(textOf(result)).toContain('后面的 1 步没有执行');
    const logged = calls(logFile);
    const tap = logged.find((entry) => entry.cmd === 'tap')!;
    expect(logged.some((entry) => entry.cmd === 'type')).toBe(false);
    expect(existsSync(tap.permit!)).toBe(false);
    await vi.waitFor(() => expect(() => process.kill(tap.pid!, 0)).toThrow());
    await vi.waitFor(() => expect(calls(logFile).some((entry) => entry.cmd === 'terminated')).toBe(true));
  });

  it('can abort command discovery before asking or running any steps', async () => {
    const { runtimeDir, logFile } = workspace();
    process.env.CU_LOG = logFile;
    process.env.CU_HOLD_ON = 'commands';
    const controller = new AbortController();
    const ask = askStub({});
    const pending = tool({ runtimeDir, ask }).execute!({ commands: [{ cmd: 'tap' }] }, { signal: controller.signal });
    let result;
    try {
      await vi.waitFor(() => expect(calls(logFile).map((entry) => entry.cmd)).toContain('commands'));
    } finally {
      controller.abort();
      result = await pending;
    }
    expect(JSON.parse(textOf(result))).toMatchObject({ outcome: 'cancelled', code: 'aborted' });
    expect(textOf(result)).toContain('中止');
    expect(ask.calls).toHaveLength(0);
    expect(calls(logFile).map((entry) => entry.cmd)).toContain('commands');
    expect(calls(logFile).some((entry) => entry.cmd === 'tap')).toBe(false);
    await vi.waitFor(() => expect(calls(logFile).map((entry) => entry.cmd)).toContain('terminated'));
  });

  it('truncates huge step output in the tool result', async () => {
    const { runtimeDir, logFile } = workspace();
    process.env.CU_LOG = logFile;
    process.env.CU_OUTPUT_BYTES = String(30_000);
    const result = await tool({ runtimeDir, ask: askStub({}) }).execute!({
      commands: [{ cmd: 'pos' }],
    });
    expect(textOf(result)).toContain('输出已截断');
    expect(textOf(result).length).toBeLessThan(14_000);
  });

  it('keeps cancellation, busy and conflict explicit when approval cannot proceed', async () => {
    for (const [code, outcome] of [
      ['busy', 'busy'],
      ['conflict', 'conflict'],
    ] as const) {
      const { runtimeDir, logFile } = workspace();
      process.env.CU_LOG = logFile;
      const ask = askStub({});
      ask.request = async () => {
        throw Object.assign(new Error('approval blocked'), { code });
      };
      const result = await tool({ runtimeDir, ask }).execute!({ commands: [{ cmd: 'tap' }] });
      expect(JSON.parse(textOf(result))).toMatchObject({ outcome, code });
      expect(calls(logFile)).toHaveLength(0);
    }
    const { runtimeDir, logFile } = workspace();
    process.env.CU_LOG = logFile;
    const result = await tool({
      runtimeDir,
      ask: askStub({ optionIds: [], cancelled: true, reason: 'cancelled' }),
    }).execute!({ commands: [{ cmd: 'tap' }] });
    expect(JSON.parse(textOf(result))).toMatchObject({ outcome: 'cancelled', code: 'approval_cancelled' });
    expect(calls(logFile)).toHaveLength(0);
  });

  it('reports step timeout structurally and never executes subsequent steps', async () => {
    const { runtimeDir, logFile } = workspace();
    process.env.CU_LOG = logFile;
    process.env.CU_HOLD_ON = 'tap';
    const original = globalThis.setTimeout;
    const timer = vi
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation(((fn: (...args: any[]) => void, ms?: number, ...args: any[]) =>
        original(fn, ms === 120_000 ? 100 : ms, ...args)) as typeof setTimeout);
    try {
      const result = await tool({ runtimeDir, ask: askStub({}) }).execute!({
        commands: [{ cmd: 'tap', args: ['Calculator', '@1'] }, { cmd: 'type', args: ['1'] }],
      });
      expect(JSON.parse(textOf(result))).toMatchObject({ outcome: 'error', code: 'timeout', timedOut: true });
      expect(calls(logFile).some((entry) => entry.cmd === 'type')).toBe(false);
    } finally {
      timer.mockRestore();
    }
  });

  it('attaches screenshot images to the tool result', async () => {
    const { runtimeDir, logFile } = workspace();
    process.env.CU_LOG = logFile;
    const pngPath = join(runtimeDir, 'shot.png');
    writeFileSync(
      pngPath,
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        'base64',
      ),
    );
    process.env.CU_IMAGE_PATH = pngPath;

    const result = await tool({ runtimeDir, ask: askStub({}) }).execute!({
      commands: [{ cmd: 'tree', args: ['Calculator'] }],
    });
    expect(Array.isArray(result)).toBe(true);
    const blocks = result as Exclude<ToolResult, string>;
    expect(blocks[0]?.type).toBe('text');
    const text = blocks[0]!.type === 'text' ? blocks[0]!.text : '';
    expect(JSON.parse(text)).toMatchObject({ outcome: 'success' });
    expect(text).toContain('已附截图');
    const image = blocks.find((block) => block.type === 'image');
    expect(image).toBeTruthy();
    if (image && image.type === 'image') {
      expect(image.source.media_type).toBe('image/png');
      expect(image.source.data.length).toBeGreaterThan(10);
    }
  });

  it('describes each step in a way the user can judge', () => {
    expect(describeStep({ cmd: 'focus', args: ['Safari'] })).toContain('切到前台');
    expect(describeStep({ cmd: 'press', args: ['cmd+s'] })).toBe('按组合键 cmd+s');
    expect(describeStep({ cmd: 'click', args: [] })).toBe('点击鼠标当前位置');
    expect(describeStep({ cmd: 'clip', args: ['x'] })).toContain('剪贴板');
    expect(describeStep({ cmd: 'tap', args: ['Calculator', '@12'] })).toContain('@12');
    expect(describeStep({ cmd: 'tree', args: ['Calculator'] })).toContain('只读');
    expect(describeStep({ cmd: 'type', args: ['hi', '--app', 'Calculator'] })).toContain('后台');
    expect(COMPUTER_USE_TOOL_NAME).toBe('computer_use');
  });

  it('extracts the target app from each style of step', () => {
    expect(stepAppTarget({ cmd: 'tap', args: ['Calculator', '@1'] })).toBe('Calculator');
    expect(stepAppTarget({ cmd: 'act', args: ['Calculator', '@1', 'AXShowMenu'] })).toBe('Calculator');
    expect(stepAppTarget({ cmd: 'type', args: ['hi', '--app', 'TextEdit'] })).toBe('TextEdit');
    expect(stepAppTarget({ cmd: 'type', args: ['--app=TextEdit', 'hi'] })).toBe('TextEdit');
    expect(stepAppTarget({ cmd: 'type', args: ['hi'] })).toBeNull();
    expect(stepAppTarget({ cmd: 'press', args: ['cmd+s', '--app', 'Safari'] })).toBe('Safari');
    expect(stepAppTarget({ cmd: 'press', args: ['Safari', '@3'] })).toBe('Safari');
    expect(stepAppTarget({ cmd: 'press', args: ['cmd+s'] })).toBeNull();
    expect(stepAppTarget({ cmd: 'move', args: ['10', '20'] })).toBeNull();
  });
});
