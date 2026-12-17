import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { dirname } from 'node:path';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ToolRunShell } from '../ToolRunShell.js';
import {
  cleanBackgroundTaskOutput,
  getBackgroundTaskDir,
  listBackgroundTasks,
  waitForBackgroundSpawn,
} from '../ToolRunShellBackground.js';
import { ToolBackgroundTasks } from '../ToolBackgroundTasks.js';

function bunEval(script: string): string {
  return `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`;
}

function parseOutputPath(result: string): string {
  const match = result.match(/^输出文件: (.+)$/m);
  expect(match).not.toBeNull();
  return match![1]!.trim();
}

function parseTaskId(result: string): string {
  const match = result.match(/id: ([a-f0-9]{12})/);
  expect(match).not.toBeNull();
  return match![1]!;
}

function cleanupTask(outputPath: string): void {
  const taskDir = dirname(outputPath);
  const id = path.basename(outputPath, '.out');
  rmSync(outputPath, { force: true });
  rmSync(path.join(taskDir, `${id}.json`), { force: true });
}

async function waitForFileContains(filePath: string, text: string): Promise<string> {
  const deadline = Date.now() + 2000;
  let content = '';
  while (Date.now() < deadline) {
    try {
      content = readFileSync(filePath, 'utf-8');
      if (content.includes(text)) return content;
    } catch {
      // The background process may not have flushed output yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return content;
}

describe('cleanBackgroundTaskOutput', () => {
  it('returns plain command output without lifecycle metadata', () => {
    const content = [
      '[mica background task]',
      'id: abcdef123456',
      '',
      '[mica background task spawned]',
      'pid: 42',
      '',
      '\u001b[32mcolored output\u001b[39m',
      '',
      '[mica background task exited]',
      'exit_code: 0',
      '',
    ].join('\n');

    expect(cleanBackgroundTaskOutput(content)).toBe('colored output');
  });

  it('drops the pid line when the task has produced no output yet', () => {
    const content = [
      '[mica background task]',
      'id: abcdef123456',
      '',
      '[mica background task spawned]',
      'pid: 42',
    ].join('\n');

    expect(cleanBackgroundTaskOutput(content)).toBe('');
  });

  it('keeps output written before the spawned marker was appended', () => {
    // 子进程可能比父进程 append spawned 标记更快：标记会落在早写出的输出后面。
    const content = [
      '[mica background task]',
      'id: abcdef123456',
      'pid: unknown',
      'cwd: /tmp',
      'shell: /bin/sh',
      'command: "echo tick-1; echo tick-2"',
      'started_at: 2026-12-17T11:15:00.000Z',
      'output_limit: 64 MB',
      'tick-1',
      '[mica background task spawned]',
      'pid: 42',
      '',
      'tick-2',
    ].join('\n');

    expect(cleanBackgroundTaskOutput(content)).toBe('tick-1\ntick-2');
  });
});

describe('ToolRunShell', () => {
  it('returns structured metadata and separates stdout from stderr', async () => {
    const tool = new ToolRunShell();

    const result = await tool.execute({
      command: bunEval("console.log('stdout-line'); console.error('stderr-line')"),
    });

    expect(result).toContain('[command]');
    expect(result).toContain('exit_code: 0');
    expect(result).toContain('[stdout]\nstdout-line');
    expect(result).toContain('[stderr]\nstderr-line');
  });

  it('runs commands in the requested cwd', async () => {
    const tool = new ToolRunShell();
    const cwd = path.resolve(process.cwd(), 'packages/mica-tools');

    const result = await tool.execute({
      command: bunEval('console.log(process.cwd())'),
      cwd: 'packages/mica-tools',
    });

    expect(result).toContain(`cwd: ${cwd}`);
    expect(result).toContain(`[stdout]\n${cwd}`);
  });

  it('runs a file-scoped subagent from its workspace and containing directory', async () => {
    const workspace = realpathSync(mkdtempSync(path.join(tmpdir(), 'mica-file-lease-shell-')));
    try {
      const directory = path.join(workspace, 'src');
      const file = path.join(directory, 'owned.ts');
      mkdirSync(directory);
      writeFileSync(file, 'export {};');
      const tool = new ToolRunShell();
      const callbacks = { context: { cwd: workspace, writeMode: 'owned_paths', ownedPaths: [file] } };

      for (const cwd of [workspace, directory]) {
        const result = await tool.execute({ command: bunEval('console.log(process.cwd())'), cwd }, callbacks);
        expect(result).toContain('exit_code: 0');
        expect(result).toContain(`[stdout]\n${cwd}`);
      }
      const outside = await tool.execute({ command: 'exit 0', cwd: dirname(workspace) }, callbacks);
      expect(outside).toContain('outside subagent owned_paths');
      const invalid = await tool.execute({ command: 'exit 0', cwd: file }, callbacks);
      expect(invalid).toContain('cwd is not a directory');
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('checks the actual execution cwd when the task context uses a different workspace', async () => {
    const workspace = realpathSync(mkdtempSync(path.join(tmpdir(), 'mica-shell-cwd-context-')));
    try {
      const directory = path.join(workspace, 'packages', 'mica-tools');
      mkdirSync(directory, { recursive: true });
      const callbacks = {
        context: { cwd: workspace, writeMode: 'owned_paths', ownedPaths: [path.join(directory, 'owned.ts')] },
      };
      // 前台与后台走同一道路径检查：合并成一个工具之后两条路仍要各自验一遍。
      const runners = [
        (cwd?: string) => new ToolRunShell().execute({ command: 'echo should-not-run', cwd }, callbacks),
        (cwd?: string) =>
          new ToolBackgroundTasks().execute({ action: 'start', command: 'echo should-not-run', cwd }, callbacks),
      ];
      for (const run of runners) {
        for (const cwd of [undefined, '.', 'packages/mica-tools']) {
          const result = await run(cwd);
          expect(result).toContain('outside subagent owned_paths');
          expect(result).not.toContain('[stdout]');
          expect(result).not.toContain('输出文件:');
        }
      }
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('starts a background check from a leased file parent without broadening the lease', async () => {
    const workspace = realpathSync(mkdtempSync(path.join(tmpdir(), 'mica-file-lease-background-')));
    let outputPath: string | undefined;
    try {
      const tool = new ToolBackgroundTasks();
      const result = await tool.execute(
        { action: 'start', command: 'echo file-lease-background-ok', cwd: workspace },
        { context: { cwd: workspace, writeMode: 'owned_paths', ownedPaths: [path.join(workspace, 'new-file')] } },
      );
      outputPath = parseOutputPath(result);
      const output = await waitForFileContains(outputPath, '[mica background task exited]');
      expect(output).toContain('file-lease-background-ok');
      expect(output).toContain('exit_code: 0');
    } finally {
      if (outputPath) cleanupTask(outputPath);
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('allows cwd outside the workspace', async () => {
    const tool = new ToolRunShell();
    const cwd = realpathSync(tmpdir());

    const result = await tool.execute({
      command: bunEval('console.log(process.cwd())'),
      cwd,
    });

    expect(result).toContain(`cwd: ${cwd}`);
    expect(result).toContain(`[stdout]\n${cwd}`);
  });

  it('clamps timeout metadata to the supported range', async () => {
    const tool = new ToolRunShell();

    const result = await tool.execute({
      command: bunEval("console.log('ok')"),
      timeout_ms: -10,
    });

    expect(result).toContain('timeout_ms: 250');
  });

  it('reports stream cap and preserves tail output', async () => {
    const tool = new ToolRunShell();

    const result = await tool.execute({
      command: bunEval("process.stdout.write('A'.repeat(125000)); process.stdout.write('TAIL')"),
    });

    expect(result).toContain('stream_output_truncated: true');
    expect(result).toContain('stdout_truncated: true');
    expect(result).toContain('TAIL');
  });

  it('starts background commands with pid/cwd metadata and an output file header', async () => {
    const tool = new ToolBackgroundTasks();
    const cwd = process.cwd();

    const result = await tool.execute(
      { action: 'start', command: bunEval("console.log('background ok')") },
      { context: { agent: { taskOwnerId: 'test-agent-owner' } } },
    );
    const outputPath = parseOutputPath(result);

    try {
      expect(result).toContain('pid: ');
      expect(result).toContain(`cwd: ${cwd}`);
      expect(result).toContain('输出上限: 64.0MB');

      const taskId = parseTaskId(result);
      expect(listBackgroundTasks({ status: 'all' }).find((task) => task.id === taskId)?.agent_owner_id).toBe(
        'test-agent-owner',
      );
      expect(result).toContain(`查看输出: background_tasks(action: "read", task_id: "${taskId}")`);
      expect(result).toContain(`终止任务: background_tasks(action: "kill", task_id: "${taskId}")`);

      const content = await waitForFileContains(outputPath, '[mica background task exited]');
      expect(content).toContain('[mica background task]');
      expect(content).toContain(`cwd: ${cwd}`);
      expect(content).toContain('[mica background task spawned]');
      expect(content).toContain('background ok');
      expect(content).toContain('[mica background task exited]');

      const outputResult = await tool.execute({ action: 'read', task_id: taskId });
      expect(outputResult).toContain('status: finished');
    } finally {
      cleanupTask(outputPath);
    }
  });

  it('removes transient spawn listeners after background startup settles', async () => {
    const child = new EventEmitter();
    const resultPromise = waitForBackgroundSpawn(child as Parameters<typeof waitForBackgroundSpawn>[0]);

    child.emit('spawn');

    await expect(resultPromise).resolves.toEqual({ ok: true });
    expect(child.listenerCount('spawn')).toBe(0);
    expect(child.listenerCount('error')).toBe(0);
  });

  it('does not list background tasks from another mica process directory', () => {
    const oldTaskDir = path.join(tmpdir(), 'mica-tasks');
    const oldTaskId = 'abcdef123456';
    const oldOutputPath = path.join(oldTaskDir, `${oldTaskId}.out`);
    mkdirSync(oldTaskDir, { recursive: true });
    writeFileSync(oldOutputPath, 'old output', 'utf-8');
    writeFileSync(
      path.join(oldTaskDir, `${oldTaskId}.json`),
      JSON.stringify({
        id: oldTaskId,
        command: 'old command',
        cwd: process.cwd(),
        shell: '/bin/sh',
        output_path: oldOutputPath,
        status: 'killed',
        started_at: new Date().toISOString(),
        output_limit_bytes: 1024,
      }),
      'utf-8',
    );

    try {
      expect(getBackgroundTaskDir()).not.toBe(oldTaskDir);
      expect(listBackgroundTasks({ status: 'all' }).some((task) => task.id === oldTaskId)).toBe(false);
    } finally {
      rmSync(oldOutputPath, { force: true });
      rmSync(path.join(oldTaskDir, `${oldTaskId}.json`), { force: true });
    }
  });

  it('lists, reads, and kills background tasks by id', async () => {
    const tasks = new ToolBackgroundTasks();

    const result = await tasks.execute({
      action: 'start',
      command: bunEval("console.log('ready'); setInterval(() => console.log('tick'), 200)"),
    });
    const outputPath = parseOutputPath(result);
    const taskId = parseTaskId(result);

    try {
      await waitForFileContains(outputPath, 'ready');

      const listResult = await tasks.execute({ action: 'list', status: 'running' });
      expect(listResult).toContain(taskId);
      expect(listResult).toContain('running');

      const outputResult = await tasks.execute({ action: 'read', task_id: taskId });
      expect(outputResult).toContain(`Task ${taskId}`);
      expect(outputResult).toContain('ready');

      const killResult = await tasks.execute({ action: 'kill', task_id: taskId, force_after_ms: 100 });
      expect(killResult).toContain(`id: ${taskId}`);
      expect(killResult).toContain(`output: ${outputPath}`);
    } finally {
      cleanupTask(outputPath);
    }
  });
});
