import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPluginDataApi, type PluginLauncherContext } from '@packages/mica-plugin/index.js';
import type { ScheduleData } from './model.js';
import { createScheduledTasks } from './scheduler.js';
import { ScheduledTaskCreateTool } from './tools.js';

const ZONE = 'Asia/Shanghai';
const NOW = Date.UTC(2026, 0, 1, 0, 0);
const CWD = tmpdir();

type RunCall = { cwd: string; prompt: string; tags?: string[]; signal?: AbortSignal };
type RecordedCall = RunCall & { signal: AbortSignal };

function runRecord(id: string, status: 'running' | 'completed' = 'running'): Record<string, unknown> {
  return {
    id,
    taskId: 'task_old',
    taskName: '旧任务',
    trigger: 'manual',
    status,
    dueAt: null,
    startedAt: NOW - 60_000,
    finishedAt: status === 'running' ? null : NOW - 50_000,
    sessionId: null,
    message: '',
  };
}

function harness(
  options: { value?: unknown; run?: (input: RunCall, ctx: { signal?: AbortSignal }) => Promise<unknown> } = {},
) {
  const store: { value: unknown; version: string | null } = {
    value: options.value ?? null,
    version: options.value ? 'v1' : null,
  };
  let revision = 1;
  const calls: RecordedCall[] = [];
  let backgroundTask: { run(context: { signal: AbortSignal; tick: number }): Promise<unknown> } | null = null;
  const health = { read: vi.fn(() => null), clear: vi.fn(), report: vi.fn() };
  const ctx = {
    pluginId: 'scheduled-tasks',
    dataDirectory: CWD,
    settings: { get: () => ({}), set: () => ({}) },
    background: {
      register: (task: { run(context: { signal: AbortSignal; tick: number }): Promise<unknown> }) => {
        backgroundTask = task;
        return { dispose: () => {} };
      },
      list: () => [],
      disposeAll: () => {},
    },
    health,
    readData: async () => ({ value: store.value, version: store.version }),
    writeData: async (value: unknown, writeOptions?: { expectedVersion?: string | null }) => {
      if (
        writeOptions &&
        Object.hasOwn(writeOptions, 'expectedVersion') &&
        writeOptions.expectedVersion !== store.version
      ) {
        return { ok: false, conflict: true, error: '插件数据已更新，请重新读取后保存' };
      }
      store.value = structuredClone(value);
      store.version = `v${++revision}`;
      return { ok: true, version: store.version };
    },
    documents: {},
    control: async () => ({}),
    sessions: {
      run: (input: RunCall, runContext: { signal?: AbortSignal } = {}) => {
        calls.push({ ...input, signal: runContext.signal as AbortSignal });
        if (options.run) return options.run(input, runContext);
        return Promise.resolve({ status: 'completed', sessionId: 'session_1' });
      },
    },
  } as unknown as PluginLauncherContext;
  return {
    ctx,
    store,
    calls,
    health,
    seed(value: unknown) {
      store.value = structuredClone(value);
      store.version = `v${++revision}`;
    },
    tick: () => {
      if (!backgroundTask) throw new Error('scheduler did not register a background task');
      return backgroundTask.run({ signal: new AbortController().signal, tick: 1 });
    },
  };
}

async function view(scheduler: { request(action: string, input?: unknown): Promise<unknown> }) {
  return (await scheduler.request('list')) as {
    tasks: Array<Record<string, unknown>>;
    runs: Array<Record<string, unknown>>;
    available: boolean;
  };
}

async function until(check: () => Promise<boolean> | boolean): Promise<void> {
  await vi.waitFor(
    async () => {
      expect(await check()).toBe(true);
    },
    { timeout: 2000, interval: 10 },
  );
}

function saveInput(patch: Record<string, unknown> = {}) {
  return {
    name: '项目日报',
    prompt: '总结今天的提交。',
    cwd: CWD,
    timeZone: ZONE,
    schedule: { kind: 'daily', time: '09:00' },
    enabled: true,
    ...patch,
  };
}

let scheduler: ReturnType<typeof createScheduledTasks> | null = null;
let nowSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  nowSpy = vi.spyOn(Date, 'now').mockReturnValue(NOW);
});

afterEach(async () => {
  await scheduler?.dispose();
  scheduler = null;
  nowSpy.mockRestore();
});

describe('scheduled task requests', () => {
  it('accepts a skill-created task in the live scheduler without disturbing other tasks or run history', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mica-task-create-'));
    try {
      const data = createPluginDataApi(home, 'scheduled-tasks');
      const h = harness();
      scheduler = createScheduledTasks({
        ...h.ctx,
        readData: async () => data.read(),
        writeData: async (value, options) => data.write(value, options),
      });
      await scheduler.request('save', saveInput());
      const original = data.read<ScheduleData>().value!;
      data.write({ ...original, runs: [runRecord('run_old', 'completed')] });
      const tool = new ScheduledTaskCreateTool(data);
      const result = await tool.execute(saveInput({ name: '检查构建', schedule: { kind: 'weekly', time: '09:30', weekdays: [4] } }));
      expect(result).toContain('已创建并启用');
      expect(result).toContain(ZONE);
      const current = await view(scheduler);
      expect(current.tasks).toHaveLength(2);
      expect(current.tasks[0]).toMatchObject(original.tasks[0]!);
      expect(current.tasks[1]).toMatchObject({ name: '检查构建', state: 'active', nextRunAt: Date.UTC(2026, 0, 1, 1, 30) });
      expect(current.runs[0]?.id).toBe('run_old');
      expect(h.calls).toHaveLength(0);
      await scheduler.dispose();
      scheduler = null;
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('rejects edits, bad time zones, past times and conflicting writes in the creation tool', async () => {
    const write = vi.fn(() => ({ ok: false as const, conflict: true as const, error: '版本冲突' }));
    const tool = new ScheduledTaskCreateTool({ read: () => ({ version: null, value: null }), write });
    expect(await tool.execute(saveInput({ id: 'task_old' }))).toContain('不能修改');
    expect(await tool.execute(saveInput({ timeZone: 'Invalid/Place' }))).toContain('时区');
    expect(await tool.execute(saveInput({ schedule: { kind: 'once', date: '2025-01-01', time: '12:00' } }))).toContain('将来');
    expect(write).not.toHaveBeenCalled();
    expect(await tool.execute(saveInput())).toContain('版本冲突');
    expect(write).toHaveBeenCalledExactlyOnceWith(expect.any(Object), { expectedVersion: null });
  });

  it('saves a task with a concrete next run and previews edits', async () => {
    const h = harness();
    scheduler = createScheduledTasks(h.ctx);
    const saved = (await scheduler.request('save', saveInput())) as {
      tasks: Array<Record<string, unknown>>;
    };
    expect(saved.tasks[0]).toMatchObject({
      name: '项目日报',
      state: 'active',
      nextRunAt: Date.UTC(2026, 0, 1, 1, 0),
    });
    const preview = (await scheduler.request('preview', {
      timeZone: ZONE,
      schedule: { kind: 'daily', time: '10:30' },
    })) as { nextRunAt: number };
    expect(preview.nextRunAt).toBe(Date.UTC(2026, 0, 1, 2, 30));
    expect(h.calls).toHaveLength(0);
  });

  it('rejects a relative or missing working directory', async () => {
    const h = harness();
    scheduler = createScheduledTasks(h.ctx);
    await expect(scheduler.request('save', saveInput({ cwd: 'relative/path' }))).rejects.toThrow('绝对路径');
    await expect(scheduler.request('save', saveInput({ cwd: '/definitely/not/here' }))).rejects.toThrow('不存在');
    expect(h.store.value).toBeNull();
  });

  it('runs a due task once and advances the schedule', async () => {
    nowSpy.mockReturnValue(Date.UTC(2026, 0, 1, 2, 0));
    const h = harness();
    scheduler = createScheduledTasks(h.ctx);
    await scheduler.request('save', saveInput());
    const task = (h.store.value as ScheduleData).tasks[0]!;
    task.nextRunAt = Date.UTC(2026, 0, 1, 2, 0) - 1000;
    await h.tick();
    await until(async () => (await view(scheduler!)).runs[0]?.status === 'completed');
    const current = await view(scheduler);
    expect(current.runs[0]).toMatchObject({
      status: 'completed',
      sessionId: 'session_1',
      trigger: 'scheduled',
      dueAt: Date.UTC(2026, 0, 1, 2, 0) - 1000,
    });
    expect(current.tasks[0]?.nextRunAt).toBe(Date.UTC(2026, 0, 2, 1, 0));
    expect(h.calls).toEqual([
      { cwd: CWD, prompt: '总结今天的提交。', tags: ['Scheduled'], signal: expect.any(AbortSignal) },
    ]);
  });

  it('records a missed schedule as skipped instead of catching up', async () => {
    nowSpy.mockReturnValue(Date.UTC(2026, 0, 1, 2, 0));
    const h = harness();
    scheduler = createScheduledTasks(h.ctx);
    await scheduler.request('save', saveInput());
    const task = (h.store.value as ScheduleData).tasks[0]!;
    task.nextRunAt = Date.UTC(2026, 0, 1, 2, 0) - 120_000;
    await h.tick();
    const current = await view(scheduler);
    expect(current.runs[0]).toMatchObject({ status: 'skipped', dueAt: Date.UTC(2026, 0, 1, 2, 0) - 120_000 });
    expect(current.runs[0]?.message).toContain('错过');
    expect(h.calls).toHaveLength(0);
    expect(current.tasks[0]?.nextRunAt).toBe(Date.UTC(2026, 0, 2, 1, 0));
  });

  it('skips an interval while the previous run is still alive', async () => {
    let release: ((value: unknown) => void) | null = null;
    const h = harness({
      run: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    });
    scheduler = createScheduledTasks(h.ctx);
    await scheduler.request('save', saveInput());
    const task = (h.store.value as ScheduleData).tasks[0]!;
    task.nextRunAt = NOW - 1000;
    await h.tick();
    await until(() => h.calls.length === 1);
    (h.store.value as ScheduleData).tasks[0]!.nextRunAt = NOW - 500;
    await h.tick();
    const during = await view(scheduler);
    expect(during.runs.some((run) => run.status === 'running')).toBe(true);
    expect(during.runs.some((run) => run.status === 'skipped')).toBe(true);
    release!({ status: 'completed', sessionId: 'session_2' });
    await until(async () => (await view(scheduler!)).runs.filter((run) => run.status === 'completed').length === 1);
  });

  it('stops a running task and records the abort', async () => {
    const h = harness({
      run: (_input, { signal }) =>
        new Promise((resolve) => {
          signal?.addEventListener('abort', () => resolve({ status: 'aborted', sessionId: null, message: '用户停止' }));
        }),
    });
    scheduler = createScheduledTasks(h.ctx);
    const saved = (await scheduler.request('save', saveInput())) as { tasks: Array<Record<string, unknown>> };
    const id = String(saved.tasks[0]?.id);
    await scheduler.request('run', { id, revision: saved.tasks[0]?.revision });
    await until(() => h.calls.length === 1);
    const running = await view(scheduler);
    const runId = String(running.runs[0]?.id);
    await scheduler.request('stop', { runId });
    await until(async () => (await view(scheduler!)).runs[0]?.status === 'aborted');
    expect(h.calls[0]?.signal?.aborted).toBe(true);
  });

  it('runs manually without changing the plan', async () => {
    const h = harness();
    scheduler = createScheduledTasks(h.ctx);
    const saved = (await scheduler.request('save', saveInput())) as { tasks: Array<Record<string, unknown>> };
    const task = saved.tasks[0]!;
    await scheduler.request('run', { id: task.id, revision: task.revision });
    await until(async () => (await view(scheduler!)).runs[0]?.status === 'completed');
    const current = await view(scheduler);
    expect(current.runs[0]?.trigger).toBe('manual');
    expect(current.tasks[0]?.nextRunAt).toBe(task.nextRunAt);
  });

  it('finishes runs left behind by a previous process', async () => {
    const h = harness({ value: { version: 1, tasks: [], runs: [runRecord('run_old')] } });
    scheduler = createScheduledTasks(h.ctx);
    const current = await view(scheduler);
    expect(current.runs[0]).toMatchObject({ status: 'aborted', message: '应用退出，运行已中断' });
  });

  it('does not treat a corrupt data file as an empty store', async () => {
    const h = harness();
    h.store.value = null;
    h.store.version = 'corrupt';
    scheduler = createScheduledTasks(h.ctx);
    await expect(scheduler.request('list')).rejects.toThrow('数据文件已损坏');
  });

  it('suggests recent directories without duplicates', async () => {
    const h = harness();
    scheduler = createScheduledTasks(h.ctx);
    await scheduler.request('save', saveInput({ name: '一' }));
    await scheduler.request('save', saveInput({ name: '二', cwd: tmpdir() }));
    await scheduler.request('save', saveInput({ name: '三' }));
    const suggestions = (await scheduler.request('cwdSuggestions')) as { cwds: string[] };
    expect(suggestions.cwds).toEqual([CWD]);
  });
});
