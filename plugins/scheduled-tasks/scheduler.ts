import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { PluginLauncherContext } from '@packages/mica-plugin/index.js';
import { dateInZone, nextScheduledAt, parseSchedule, runtimeTimeZone, validTimeZone } from './calendar.js';
import {
  MAX_RUNS,
  MAX_TASKS,
  buildTask,
  claimRun,
  parseData,
  replaceTask,
  taskAtRevision,
  toggleTask,
  withRun,
  type Run,
  type ScheduleData,
  type Task,
} from './model.js';

/**
 * 定时任务的后台执行器。
 *
 * 只有桌面运行时加载它：`plugin.json` 声明 `desktop.background`，启用插件时由
 * `plugin-launcher-runtime` 建一个实例。它不借用当前聊天会话，也不能拿到 agent；
 * 每次执行都通过 `ctx.sessions.run` 开一条普通的新会话，和用户手动发消息走同一条
 * app-server / turn lease / 模型链路。
 *
 * 失败策略参考成熟调度器（Kubernetes CronJob / n8n / Codex automations）：
 * - 只认一次租约：先带 revision 把「下一次时间 + 运行记录」写进去，再开始执行；
 * - 错过的计划不补跑，记为 skipped 并推进到下一次；
 * - 同一个任务不并发；正在跑时又到点，同样记 skipped；
 * - 进程退出后遗留的 running 记录在下次启动时收尾为 aborted。
 */

const POLL_MS = 15_000;
/** 超过这么久才被发现的计划视为「错过」，不补跑。 */
const MISFIRE_GRACE_MS = 60_000;
const EMPTY: ScheduleData = { version: 1, tasks: [], runs: [] };

type SessionRunResult =
  | { status: 'completed'; sessionId: string }
  | { status: 'aborted' | 'failed'; sessionId: string | null; message: string };

type ActiveRun = {
  run: Run;
  taskId: string;
  cwd: string;
  prompt: string;
  controller: AbortController;
  promise: Promise<void> | null;
};

type Snapshot = { data: ScheduleData; version: string | null };

type TaskView = Task & { runningRunId: string | null };

class ConflictError extends Error {}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateCwd(value: unknown): string {
  const cwd = typeof value === 'string' ? value.trim() : '';
  if (!cwd) throw new Error('请选择工作目录');
  if (!isAbsolute(cwd)) throw new Error('工作目录必须是绝对路径');
  let stats;
  try {
    stats = statSync(cwd);
  } catch {
    throw new Error('工作目录不存在，或当前用户无权访问');
  }
  if (!stats.isDirectory()) throw new Error('工作目录不是一个文件夹');
  return cwd;
}

function successfulRun(sessionId: string | null | undefined): sessionId is string {
  return typeof sessionId === 'string' && sessionId.length > 0;
}

export function createScheduledTasks(ctx: PluginLauncherContext) {
  let disposed = false;
  let chain: Promise<unknown> = Promise.resolve();
  /** key 是 run id；一个任务同时只允许一条。 */
  const active = new Map<string, ActiveRun>();

  function enqueue<T>(job: () => Promise<T>): Promise<T> {
    const result = chain.then(job);
    chain = result.catch(() => {});
    return result;
  }

  async function load(): Promise<Snapshot> {
    const result = await ctx.readData();
    // data.json 不存在时 version 为 null；文件存在却解析不出值说明 JSON 损坏，
    // 不能当成空库继续写，否则下一次保存会把用户的任务静默清掉。
    if (result?.version != null && result.value == null) {
      throw new Error('定时任务数据文件已损坏；请修复或备份后删除 plugin-data/scheduled-tasks/data.json');
    }
    return {
      data: result?.value == null ? EMPTY : parseData(result.value),
      version: result?.version ?? null,
    };
  }

  async function save(data: ScheduleData, version: string | null): Promise<void> {
    const result: unknown = await ctx.writeData(data, { expectedVersion: version });
    if (!isRecord(result) || result.ok !== true) {
      const message = isRecord(result) && typeof result.error === 'string' ? result.error : '定时任务保存失败';
      if (isRecord(result) && result.conflict === true) throw new ConflictError(message);
      throw new Error(message);
    }
  }

  async function mutate(fn: (data: ScheduleData) => ScheduleData): Promise<ScheduleData> {
    let last: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const snapshot = await load();
      try {
        const next = fn(snapshot.data);
        await save(next, snapshot.version);
        return next;
      } catch (error) {
        last = error;
        if (!(error instanceof ConflictError)) throw error;
      }
    }
    throw last instanceof Error ? last : new Error('定时任务保存失败');
  }

  function runningFor(taskId: string): ActiveRun | undefined {
    for (const entry of active.values()) if (entry.taskId === taskId) return entry;
    return undefined;
  }

  function listValue(data: ScheduleData, now = Date.now()) {
    const timeZone = runtimeTimeZone();
    const runs = [...data.runs];
    for (const entry of active.values()) {
      if (!runs.some((run) => run.id === entry.run.id)) runs.unshift(entry.run);
    }
    const tasks: TaskView[] = data.tasks.map((task) => ({
      ...task,
      runningRunId: runningFor(task.id)?.run.id ?? null,
    }));
    return {
      tasks,
      runs: runs.slice(0, MAX_RUNS),
      now,
      today: dateInZone(now, timeZone),
      timeZone,
      available: Boolean(ctx.sessions?.run) && !disposed,
      owner: !disposed,
    };
  }

  async function list() {
    const { data } = await load();
    return listValue(data);
  }

  function makeRun(task: Task, trigger: Run['trigger'], dueAt: number | null): Run {
    return {
      id: `run_${randomUUID()}`,
      taskId: task.id,
      taskName: task.name,
      trigger,
      status: 'running',
      dueAt: trigger === 'scheduled' ? dueAt : null,
      startedAt: Date.now(),
      finishedAt: null,
      sessionId: null,
      message: '正在运行',
    };
  }

  async function finish(entry: ActiveRun, result: SessionRunResult): Promise<void> {
    active.delete(entry.run.id);
    const status = result.status === 'completed' ? 'completed' : result.status === 'aborted' ? 'aborted' : 'failed';
    const message =
      result.status === 'completed'
        ? '已完成'
        : typeof result.message === 'string' && result.message
          ? result.message
          : status === 'aborted'
            ? '已停止'
            : '运行失败';
    const sessionId = successfulRun(result.sessionId) ? result.sessionId : null;
    // 新会话已经落盘：让侧栏立刻看到它，不必等下一次手动刷新。
    if (sessionId) {
      try {
        ctx.sessionList?.changed();
      } catch {
        /* 侧栏刷新失败不影响运行记录 */
      }
    }
    try {
      await enqueue(() =>
        mutate((data) => ({
          ...data,
          runs: data.runs.map((run) =>
            run.id === entry.run.id
              ? { ...run, status, finishedAt: Date.now(), sessionId, message: message.slice(0, 500) }
              : run,
          ),
        })),
      );
      if (ctx.health.read('run-record')) ctx.health.clear('run-record');
    } catch (error) {
      // 记录写不回去时不要静默：下次启动的孤儿收尾会把它标成 aborted，
      // 插件健康里留一条原因，用户能在设置页看到。
      ctx.health.report({
        issueKey: 'run-record',
        level: 'error',
        message: '定时任务运行结果未能写入',
        hint: errorText(error),
      });
    }
  }

  function execute(entry: ActiveRun): void {
    const promise = (async () => {
      let result: SessionRunResult;
      try {
        if (!ctx.sessions?.run) throw new Error('当前桌面运行时不支持后台会话');
        if (entry.controller.signal.aborted) {
          result = { status: 'aborted', sessionId: null, message: '任务已停止' };
        } else {
          result = await ctx.sessions.run(
            { cwd: entry.cwd, prompt: entry.prompt },
            { signal: entry.controller.signal },
          );
        }
      } catch (error) {
        result = {
          status: entry.controller.signal.aborted ? 'aborted' : 'failed',
          sessionId: null,
          message: errorText(error),
        };
      }
      await finish(entry, result);
    })();
    entry.promise = promise;
    void promise.catch((error) => {
      try {
        ctx.health.report({
          issueKey: 'run-record',
          level: 'error',
          message: '定时任务运行收尾失败',
          hint: errorText(error),
        });
      } catch {
        /* 健康上报失败也不能留下未处理的 promise */
      }
    });
  }

  async function claimAndStart(
    task: Task,
    trigger: Run['trigger'],
    dueAt: number | null,
    snapshot: Snapshot,
  ): Promise<{ ok: boolean; runId?: string; skipped?: boolean; message?: string }> {
    if (runningFor(task.id)) return { ok: false, skipped: true, message: '上一次运行尚未结束' };
    const run = makeRun(task, trigger, dueAt);
    const data =
      trigger === 'scheduled'
        ? claimRun(snapshot.data, task, run, Date.now())
        : {
            ...snapshot.data,
            runs: withRun(snapshot.data.runs, run),
          };
    await save(data, snapshot.version);
    const entry: ActiveRun = {
      run,
      taskId: task.id,
      cwd: task.cwd,
      prompt: task.prompt,
      controller: new AbortController(),
      promise: null,
    };
    active.set(run.id, entry);
    execute(entry);
    return { ok: true, runId: run.id };
  }

  async function skipDue(task: Task, snapshot: Snapshot, message: string): Promise<void> {
    const run = makeRun(task, 'scheduled', task.nextRunAt);
    run.status = 'skipped';
    run.finishedAt = Date.now();
    run.message = message;
    await save(claimRun(snapshot.data, task, run, Date.now()), snapshot.version);
  }

  async function runDue(): Promise<{ outcome: 'success'; code: string }> {
    // 一次只认领一条，然后重新读版本。模型可能跑很久，期间别的窗口 / 进程也会写数据；
    // 拿着旧快照连续认领两条会让第二条整份覆盖第一条。
    for (;;) {
      const snapshot = await load();
      const now = Date.now();
      const task = snapshot.data.tasks
        .filter((item) => item.state === 'active' && item.nextRunAt !== null && item.nextRunAt <= now)
        .sort((a, b) => (a.nextRunAt ?? 0) - (b.nextRunAt ?? 0))[0];
      if (!task) return { outcome: 'success', code: 'scheduled-tasks.tick' };
      if (task.nextRunAt !== null && now - task.nextRunAt > MISFIRE_GRACE_MS) {
        await skipDue(task, snapshot, '错过执行时间，已跳过这一次');
        continue;
      }
      if (runningFor(task.id)) {
        await skipDue(task, snapshot, '上一次运行尚未结束，已跳过这一次');
        continue;
      }
      const claimed = await claimAndStart(task, 'scheduled', task.nextRunAt, snapshot);
      if (!claimed.ok) throw new Error(claimed.message || '定时任务启动失败');
    }
  }

  /**
   * 上一次进程退出时还标着 running 的记录不可能还在跑：本进程刚创建，
   * active 为空。把它们收尾，否则界面永远显示「运行中」，停止按钮也找不到执行者。
   */
  const ready = enqueue(async () => {
    let last: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const snapshot = await load();
      if (!snapshot.data.runs.some((run) => run.status === 'running')) return;
      const now = Date.now();
      try {
        await save(
          {
            ...snapshot.data,
            runs: snapshot.data.runs.map((run) =>
              run.status === 'running'
                ? {
                    ...run,
                    status: 'aborted',
                    finishedAt: now,
                    message: '应用退出，运行已中断',
                  }
                : run,
            ),
          },
          snapshot.version,
        );
        return;
      } catch (error) {
        last = error;
        if (!(error instanceof ConflictError)) throw error;
      }
    }
    throw last instanceof Error ? last : new Error('定时任务启动收尾失败');
  });
  void ready.catch(() => {});

  const scheduler = ctx.background.register({
    id: 'scheduler',
    every: POLL_MS,
    immediate: true,
    run: () => enqueue(runDue),
  });

  function snapshotValue(data: ScheduleData) {
    return listValue(data);
  }

  async function request(
    action: string,
    input: unknown = {},
    { signal }: { signal?: AbortSignal } = {},
  ): Promise<unknown> {
    if (disposed) throw new Error('定时任务插件已关闭');
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('请求已取消');
    await ready;
    const values = isRecord(input) ? input : {};
    if (action === 'list') return list();
    if (action === 'preview') {
      const zone = validTimeZone(values.timeZone) ? values.timeZone : runtimeTimeZone();
      const schedule = parseSchedule(values.schedule);
      return {
        nextRunAt: nextScheduledAt(schedule, zone, Date.now()),
        timeZone: zone,
        now: Date.now(),
      };
    }

    return enqueue(async () => {
      const now = Date.now();
      if (action === 'save') {
        const zone = validTimeZone(values.timeZone) ? values.timeZone : runtimeTimeZone();
        const cwd = validateCwd(values.cwd);
        const snapshot = await load();
        let task: Task;
        if (typeof values.id === 'string' && values.id) {
          const previous = taskAtRevision(snapshot.data, values);
          task = buildTask(values, { id: previous.id, cwd, timeZone: zone, now, previous });
        } else {
          if (snapshot.data.tasks.length >= MAX_TASKS) throw new Error(`最多保存 ${MAX_TASKS} 条定时任务`);
          task = buildTask(values, { id: `task_${randomUUID()}`, cwd, timeZone: zone, now });
        }
        const next =
          typeof values.id === 'string' && values.id
            ? replaceTask(snapshot.data, task)
            : { ...snapshot.data, tasks: [...snapshot.data.tasks, task] };
        await save(next, snapshot.version);
        return snapshotValue(next);
      }
      if (action === 'toggle') {
        const snapshot = await load();
        const task = taskAtRevision(snapshot.data, values);
        const next = replaceTask(snapshot.data, toggleTask(task, values.enabled === true, now));
        await save(next, snapshot.version);
        return snapshotValue(next);
      }
      if (action === 'remove') {
        const snapshot = await load();
        const task = taskAtRevision(snapshot.data, values);
        if (runningFor(task.id)) throw new Error('运行中的任务不能删除，请先停止');
        const next = { ...snapshot.data, tasks: snapshot.data.tasks.filter((item) => item.id !== task.id) };
        await save(next, snapshot.version);
        return snapshotValue(next);
      }
      if (action === 'run') {
        const snapshot = await load();
        const task = taskAtRevision(snapshot.data, values);
        if (runningFor(task.id)) throw new Error('这个任务正在运行');
        const result = await claimAndStart(task, 'manual', null, snapshot);
        return { ...result, ...snapshotValue((await load()).data) };
      }
      if (action === 'stop') {
        const runId = typeof values.runId === 'string' ? values.runId : '';
        const entry = active.get(runId);
        if (!entry) throw new Error('这条运行记录已经结束');
        entry.controller.abort();
        return { ok: true, ...listValue((await load()).data) };
      }
      if (action === 'cwdSuggestions') {
        const snapshot = await load();
        const seen = new Set<string>();
        const cwds: string[] = [];
        for (const task of [...snapshot.data.tasks].reverse()) {
          if (seen.has(task.cwd)) continue;
          seen.add(task.cwd);
          cwds.push(task.cwd);
          if (cwds.length >= 6) break;
        }
        return { cwds };
      }
      if (action === 'clearRuns') {
        const snapshot = await load();
        const keepRunning = snapshot.data.runs.filter((run) => run.status === 'running');
        const next = { ...snapshot.data, runs: keepRunning };
        await save(next, snapshot.version);
        return snapshotValue(next);
      }
      throw new Error(`未知定时任务动作：${action}`);
    });
  }

  return {
    request,
    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      scheduler.dispose();
      const pending = [...active.values()].map((entry) => entry.promise).filter(Boolean);
      for (const entry of active.values()) entry.controller.abort();
      await Promise.allSettled(pending);
      await chain;
      active.clear();
    },
  };
}
