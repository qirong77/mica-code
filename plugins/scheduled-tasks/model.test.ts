import { describe, expect, it } from 'vitest';
import {
  MAX_RUNS,
  buildTask,
  claimRun,
  parseData,
  replaceTask,
  taskAtRevision,
  toggleTask,
  type Run,
  type ScheduleData,
  type Task,
} from './model.js';

const ZONE = 'Asia/Shanghai';
const NOW = Date.UTC(2026, 0, 1, 0, 0);
const input = {
  name: '项目日报',
  prompt: '总结今天的提交，列出风险。',
  schedule: { kind: 'daily', time: '09:00' },
  enabled: true,
};

function task(patch: Partial<Task> = {}): Task {
  return {
    ...buildTask(input, { id: 'task_1', cwd: '/tmp', timeZone: ZONE, now: NOW }),
    ...patch,
  };
}

function run(id: string, status: Run['status'] = 'completed', patch: Partial<Run> = {}): Run {
  return {
    id,
    taskId: 'task_1',
    taskName: '项目日报',
    trigger: 'manual',
    status,
    dueAt: null,
    startedAt: NOW,
    finishedAt: status === 'running' ? null : NOW,
    sessionId: null,
    message: '',
    ...patch,
  };
}

function dataWith(tasks: Task[], runs: Run[] = []): ScheduleData {
  return { version: 1, tasks, runs };
}

describe('parseData', () => {
  it('accepts an empty store', () => {
    expect(parseData({ version: 1, tasks: [], runs: [] })).toEqual({ version: 1, tasks: [], runs: [] });
  });

  it('rejects unsupported versions and shapes', () => {
    expect(() => parseData({ version: 2, tasks: [], runs: [] })).toThrow('不受支持');
    expect(() => parseData({ version: 1, tasks: {}, runs: [] })).toThrow('结构无效');
    expect(() => parseData({ version: 1, tasks: [], runs: 'x' })).toThrow('结构无效');
  });

  it('rejects duplicate ids and inconsistent state', () => {
    const one = task();
    expect(() => parseData(dataWith([one, { ...one }]))).toThrow('重复 ID');
    expect(() => parseData(dataWith([{ ...one, state: 'active', nextRunAt: null }]))).toThrow('状态无效');
    expect(() => parseData(dataWith([{ ...one, state: 'paused' }]))).toThrow('状态无效');
    expect(() => parseData(dataWith([{ ...one, state: 'finished' }]))).toThrow('状态无效');
    expect(() => parseData(dataWith([{ ...one, timeZone: 'Mars/Olympus' }]))).toThrow('状态无效');
  });

  it('keeps deleted-task runs readable', () => {
    const parsed = parseData(dataWith([], [run('run_1', 'completed', { taskName: '已删除任务' })]));
    expect(parsed.runs[0]?.taskName).toBe('已删除任务');
  });
});

describe('buildTask', () => {
  it('computes the first future run for a new active task', () => {
    const created = buildTask(input, { id: 'task_1', cwd: '/tmp', timeZone: ZONE, now: NOW });
    expect(created).toMatchObject({ state: 'active', revision: 1, nextRunAt: Date.UTC(2026, 0, 1, 1, 0) });
  });

  it('builds a monthly task and keeps it recurring after a run', () => {
    const created = buildTask(
      { ...input, schedule: { kind: 'monthly', time: '09:00', day: 1 } },
      { id: 'task_1', cwd: '/tmp', timeZone: ZONE, now: NOW },
    );
    expect(created).toMatchObject({
      state: 'active',
      schedule: { kind: 'monthly', time: '09:00', day: 1 },
      nextRunAt: Date.UTC(2026, 0, 1, 1, 0),
    });
    const next = claimRun(
      dataWith([created]),
      created,
      run('run_1', 'running', { trigger: 'scheduled', dueAt: created.nextRunAt }),
      created.nextRunAt!,
    );
    expect(next.tasks[0]).toMatchObject({ state: 'active', nextRunAt: Date.UTC(2026, 1, 1, 1, 0) });
  });

  it('starts paused when asked, without a next run', () => {
    const created = buildTask({ ...input, enabled: false }, { id: 'task_1', cwd: '/tmp', timeZone: ZONE, now: NOW });
    expect(created).toMatchObject({ state: 'paused', nextRunAt: null });
  });

  it('refuses a one-off time in the past', () => {
    expect(() =>
      buildTask(
        { ...input, schedule: { kind: 'once', date: '2025-12-31', time: '09:00' } },
        { id: 'task_1', cwd: '/tmp', timeZone: ZONE, now: NOW },
      ),
    ).toThrow('将来');
  });

  it('never turns an edit into an immediate run', () => {
    const previous = { ...task(), nextRunAt: NOW - 60_000 };
    const edited = buildTask(
      { ...input, name: '改名' },
      { id: previous.id, cwd: previous.cwd, timeZone: ZONE, now: NOW, previous },
    );
    expect(edited.nextRunAt).toBe(Date.UTC(2026, 0, 1, 1, 0));
    expect(edited.revision).toBe(previous.revision + 1);
  });

  it('keeps a future next run when the schedule did not change', () => {
    const previous = task();
    const edited = buildTask(
      { ...input, name: '改名' },
      { id: previous.id, cwd: previous.cwd, timeZone: ZONE, now: NOW, previous },
    );
    expect(edited.nextRunAt).toBe(previous.nextRunAt);
  });

  it('moves a finished one-off task to paused when its date changes', () => {
    const previous = {
      ...buildTask(
        { ...input, schedule: { kind: 'once', date: '2026-01-01', time: '09:00' } },
        { id: 'task_1', cwd: '/tmp', timeZone: ZONE, now: NOW },
      ),
      state: 'finished' as const,
      nextRunAt: null,
    };
    const edited = buildTask(
      { ...input, schedule: { kind: 'once', date: '2026-02-01', time: '09:00' } },
      { id: previous.id, cwd: previous.cwd, timeZone: ZONE, now: NOW, previous },
    );
    expect(edited.state).toBe('paused');
    expect(edited.nextRunAt).toBeNull();
  });
});

describe('toggleTask', () => {
  it('recomputes the next run when resumed', () => {
    const paused = { ...task(), state: 'paused' as const, nextRunAt: null };
    const resumed = toggleTask(paused, true, NOW);
    expect(resumed).toMatchObject({ state: 'active', nextRunAt: Date.UTC(2026, 0, 1, 1, 0) });
    expect(resumed.revision).toBe(paused.revision + 1);
  });

  it('clears the next run when paused and is a no-op when already in that state', () => {
    const active = task();
    const paused = toggleTask(active, false, NOW);
    expect(paused).toMatchObject({ state: 'paused', nextRunAt: null });
    expect(toggleTask(paused, false, NOW)).toBe(paused);
    expect(toggleTask(active, true, NOW)).toBe(active);
  });

  it('will not resume a one-off task whose time has passed', () => {
    const finished = {
      ...task({ schedule: { kind: 'once', date: '2026-01-01', time: '09:00' } }),
      state: 'finished' as const,
      nextRunAt: null,
    };
    expect(() => toggleTask(finished, true, NOW + 3_600_000)).toThrow('原定时间已过');
  });
});

describe('claimRun', () => {
  it('advances a repeating task in the same write that records the run', () => {
    const current = task();
    const claimed = claimRun(
      dataWith([current]),
      current,
      run('run_1', 'running', { trigger: 'scheduled', dueAt: Date.UTC(2026, 0, 1, 1, 0) }),
      Date.UTC(2026, 0, 1, 1, 0),
    );
    expect(claimed.tasks[0]).toMatchObject({ state: 'active', nextRunAt: Date.UTC(2026, 0, 2, 1, 0) });
    expect(claimed.runs[0]).toMatchObject({ id: 'run_1', status: 'running' });
  });

  it('finishes a one-off task and leaves no next run', () => {
    const once = {
      ...task({ schedule: { kind: 'once', date: '2026-01-01', time: '09:00' } }),
      nextRunAt: Date.UTC(2026, 0, 1, 1, 0),
    };
    const claimed = claimRun(
      dataWith([once]),
      once,
      run('run_1', 'running', { trigger: 'scheduled', dueAt: Date.UTC(2026, 0, 1, 1, 0) }),
      Date.UTC(2026, 0, 1, 1, 0),
    );
    expect(claimed.tasks[0]).toMatchObject({ state: 'finished', nextRunAt: null });
  });

  it('does not change the schedule for a manual run', () => {
    const current = task();
    const claimed = claimRun(dataWith([current]), current, run('run_1', 'running'), NOW + 1000);
    expect(claimed.tasks[0]).toBe(current);
    expect(claimed.runs).toHaveLength(1);
  });

  it('keeps a running receipt when the history is full', () => {
    const current = task();
    const runs = Array.from({ length: MAX_RUNS }, (_, index) =>
      run(`run_${index}`, index === MAX_RUNS - 1 ? 'running' : 'completed'),
    );
    const claimed = claimRun(dataWith([current], runs), current, run('run_new', 'running'), Date.UTC(2026, 0, 1, 1, 0));
    expect(claimed.runs).toHaveLength(MAX_RUNS);
    expect(claimed.runs.some((item) => item.id === 'run_new')).toBe(true);
    expect(claimed.runs.some((item) => item.status === 'running' && item.id === `run_${MAX_RUNS - 1}`)).toBe(true);
  });
});

describe('revision guards', () => {
  it('finds a task only at the revision the editor loaded', () => {
    const current = task();
    const data = dataWith([current]);
    expect(taskAtRevision(data, { id: current.id, revision: current.revision })).toBe(current);
    expect(() => taskAtRevision(data, { id: current.id, revision: current.revision + 1 })).toThrow('别处修改');
    expect(() => taskAtRevision(data, { id: 'missing', revision: 1 })).toThrow('已不存在');
  });

  it('replaces only the matching task', () => {
    const first = task();
    const second = { ...task(), id: 'task_2' };
    const data = dataWith([first, second]);
    const next = replaceTask(data, { ...first, name: '新名字' });
    expect(next.tasks.map((item) => item.name)).toEqual(['新名字', second.name]);
    expect(next.tasks[1]).toBe(second);
  });
});
