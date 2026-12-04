import { isRecord } from '@packages/mica-common/guards.js';
import { nextScheduledAt, parseSchedule, validTimeZone, type Schedule } from './calendar.js';

export const MAX_TASKS = 24;
export const MAX_RUNS = 80;
export const MAX_NAME = 64;
export const MAX_PROMPT = 8000;
export const MAX_CWD = 4096;
const TASK_STATES = ['active', 'paused', 'finished'] as const;
const RUN_STATES = ['running', 'completed', 'failed', 'aborted', 'skipped'] as const;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

type TaskState = (typeof TASK_STATES)[number];
type RunStatus = (typeof RUN_STATES)[number];

export type Task = {
  id: string;
  revision: number;
  name: string;
  prompt: string;
  cwd: string;
  schedule: Schedule;
  timeZone: string;
  state: TaskState;
  nextRunAt: number | null;
};

export type Run = {
  id: string;
  taskId: string;
  taskName: string;
  trigger: 'scheduled' | 'manual';
  status: RunStatus;
  dueAt: number | null;
  startedAt: number;
  finishedAt: number | null;
  sessionId: string | null;
  message: string;
};

export type ScheduleData = { version: 1; tasks: Task[]; runs: Run[] };

function validTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15;
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && ID.test(value) && !value.includes('..');
}

function requiredText(value: unknown, max: number, label: string): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > max || text.includes('\0')) {
    throw new Error(`${label}不能为空，且不能超过 ${max} 个字符`);
  }
  return text;
}

function readTask(raw: unknown): Task {
  if (!isRecord(raw)) throw new Error('定时任务条目无效');
  const { id, revision, timeZone, state, nextRunAt } = raw;
  const schedule = parseSchedule(raw.schedule);
  if (
    !validId(id) ||
    typeof revision !== 'number' ||
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    !validTimeZone(timeZone) ||
    !TASK_STATES.some((s) => s === state) ||
    (state === 'active' ? !validTimestamp(nextRunAt) : nextRunAt !== null) ||
    (state === 'finished' && schedule.kind !== 'once')
  ) {
    throw new Error('定时任务状态无效');
  }
  return {
    id,
    revision,
    timeZone,
    state: state as TaskState,
    nextRunAt: nextRunAt as Task['nextRunAt'],
    schedule,
    name: requiredText(raw.name, MAX_NAME, '名称'),
    prompt: requiredText(raw.prompt, MAX_PROMPT, '任务指令'),
    cwd: requiredText(raw.cwd, MAX_CWD, '工作目录'),
  };
}

function readRun(raw: unknown): Run {
  if (!isRecord(raw)) throw new Error('定时任务运行记录无效');
  const { id, taskId, trigger, status, dueAt, startedAt, finishedAt, sessionId, message } = raw;
  if (
    !validId(id) ||
    !validId(taskId) ||
    !RUN_STATES.some((s) => s === status) ||
    (trigger !== 'manual' && trigger !== 'scheduled') ||
    (trigger === 'scheduled' ? !validTimestamp(dueAt) : dueAt !== null) ||
    !validTimestamp(startedAt) ||
    (status === 'running' ? finishedAt !== null : !validTimestamp(finishedAt)) ||
    (sessionId !== null && !validId(sessionId)) ||
    typeof message !== 'string' ||
    message.length > 500
  ) {
    throw new Error('定时任务运行记录无效');
  }
  return {
    id,
    taskId,
    trigger,
    status: status as RunStatus,
    dueAt: dueAt as Run['dueAt'],
    startedAt,
    finishedAt: finishedAt as Run['finishedAt'],
    sessionId,
    message,
    taskName: requiredText(raw.taskName, MAX_NAME, '任务名称'),
  };
}

export function parseData(raw: unknown): ScheduleData {
  if (!isRecord(raw) || raw.version !== 1) throw new Error('定时任务数据格式不受支持');
  if (
    !Array.isArray(raw.tasks) ||
    raw.tasks.length > MAX_TASKS ||
    !Array.isArray(raw.runs) ||
    raw.runs.length > MAX_RUNS
  ) {
    throw new Error('定时任务数据结构无效');
  }
  const tasks = raw.tasks.map(readTask);
  const runs = raw.runs.map(readRun);
  if (
    new Set(tasks.map((task) => task.id)).size !== tasks.length ||
    new Set(runs.map((run) => run.id)).size !== runs.length
  ) {
    throw new Error('定时任务数据包含重复 ID');
  }
  return { version: 1, tasks, runs };
}

export function taskAtRevision(data: ScheduleData, input: Record<string, unknown>): Task {
  const task = data.tasks.find((item) => item.id === input.id);
  if (!task) throw new Error('这条任务已不存在，请刷新列表');
  if (input.revision !== task.revision) throw new Error('这条任务已在别处修改，请刷新后重新编辑');
  return task;
}

export function replaceTask(data: ScheduleData, task: Task): ScheduleData {
  return { ...data, tasks: data.tasks.map((item) => (item.id === task.id ? task : item)) };
}

/** Prepend a run and trim the oldest finished receipt; a running record is never evicted. */
export function withRun(runs: Run[], run: Run): Run[] {
  const next = [run, ...runs];
  if (next.length > MAX_RUNS) {
    const removable = next.findLastIndex((item) => item.status !== 'running');
    if (removable >= 0) next.splice(removable, 1);
    else next.pop();
  }
  return next;
}

export function buildTask(
  input: Record<string, unknown>,
  { id, cwd, timeZone, now, previous }: { id: string; cwd: string; timeZone: string; now: number; previous?: Task },
): Task {
  const schedule = parseSchedule(input.schedule);
  const unchanged = previous && JSON.stringify(previous.schedule) === JSON.stringify(schedule);
  const state = previous
    ? previous.state === 'finished' && !unchanged
      ? 'paused'
      : previous.state
    : input.enabled === false
      ? 'paused'
      : 'active';
  // 编辑不能把一条已经到点的任务变成「保存即执行」：保留未来时间，过期就按新计划重算。
  const next =
    unchanged && previous.nextRunAt != null && previous.nextRunAt > now
      ? previous.nextRunAt
      : nextScheduledAt(schedule, timeZone, now);
  if (!unchanged && next === null) throw new Error('请选择将来存在的运行时间');
  return {
    id,
    cwd,
    timeZone,
    state,
    schedule,
    revision: (previous?.revision ?? 0) + 1,
    name: requiredText(input.name, MAX_NAME, '名称'),
    prompt: requiredText(input.prompt, MAX_PROMPT, '任务指令'),
    nextRunAt: state === 'active' ? next : null,
  };
}

export function toggleTask(task: Task, enabled: boolean, now: number): Task {
  if ((!enabled && task.state !== 'active') || (enabled && task.state === 'active')) return task;
  const nextRunAt = enabled ? nextScheduledAt(task.schedule, task.timeZone, now) : null;
  if (enabled && nextRunAt === null) throw new Error('原定时间已过，请先编辑运行时间');
  return { ...task, revision: task.revision + 1, state: enabled ? 'active' : 'paused', nextRunAt };
}

/** Persist advancing the clock and appending the run in the same CAS, before doing any work. */
export function claimRun(data: ScheduleData, task: Task, run: Run, now: number): ScheduleData {
  let next = data;
  if (run.trigger === 'scheduled') {
    const following = nextScheduledAt(task.schedule, task.timeZone, now);
    next = replaceTask(data, {
      ...task,
      state: following === null ? (task.schedule.kind === 'once' ? 'finished' : 'paused') : 'active',
      nextRunAt: following,
    });
  }
  return { ...next, runs: withRun(next.runs, run) };
}
